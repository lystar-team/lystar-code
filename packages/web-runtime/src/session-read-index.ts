import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { Socket } from "node:net";
import { join, resolve as resolvePath } from "node:path";
import { getSessionIndexBinaryPath, type SessionInfo } from "@earendil-works/pi-coding-agent/core";
import type { ContentChunk, ReadImageContentResult, SubagentSnapshot, TranscriptItem } from "@lystar/code-web-protocol";
import { ResourceLane } from "./resource-budget.ts";
import type {
	SessionIndexMetadata,
	SessionIndexRequest,
	SessionIndexResponse,
	SessionIndexTranscriptPage,
	SessionTranscriptOptions,
} from "./session-read-index-protocol.ts";

// 同时向索引进程发出的列表请求数：足够重叠等待，也不会集中打开几百个大文件。
const SESSION_LIST_CONCURRENCY = 4;
const SESSION_LIST_CACHE_LIMIT = 1024;

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	let failure: { error: unknown } | undefined;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (failure === undefined) {
			const index = next++;
			if (index >= items.length) return;
			try {
				results[index] = await run(items[index]!);
			} catch (error) {
				// 首个失败就停止继续拉取，仍把原始错误交给调用方。
				failure = { error };
			}
		}
	});
	await Promise.all(workers);
	if (failure) throw failure.error;
	return results;
}

export class SessionReadIndex {
	private worker?: ChildProcessWithoutNullStreams;
	private nextId = 0;
	private disposed = false;
	private readonly pending = new Map<
		number,
		{
			resolve(value: SessionIndexResponse["result"]): void;
			reject(error: Error): void;
			cancel?(): void;
			transcript?: { items: TranscriptItem[]; stepItems: TranscriptItem[]; contextCalls: TranscriptItem[] };
		}
	>();
	private readonly databasePath: string;
	private readonly listMetadata = new Map<string, { file: Stats; info: SessionIndexMetadata }>();
	private readonly scans = new ResourceLane();
	private readonly largeResponses = new WeakSet<object>();
	private cachePausedUntil = 0;

	trimCache(): void {
		this.listMetadata.clear();
		this.cachePausedUntil = performance.now() + 15_000;
	}

	constructor(agentDir?: string) {
		this.databasePath = agentDir ? join(agentDir, "web", "session-read-index.sqlite") : ":memory:";
	}

	async inspect(path: string, writerLocked: boolean): Promise<SessionIndexMetadata> {
		return (await this.request("metadata", path, writerLocked)) as SessionIndexMetadata;
	}

	async listSubagents(path: string, writerLocked: boolean): Promise<SubagentSnapshot[]> {
		const snapshots = (await this.request("subagents", path, writerLocked)) as SubagentSnapshot[];
		return snapshots.sort(
			(left, right) =>
				right.updatedAt - left.updatedAt ||
				left.runId.localeCompare(right.runId) ||
				left.agentId.localeCompare(right.agentId),
		);
	}

	async readTranscript(
		path: string,
		options: SessionTranscriptOptions,
		maxJsonlLineBytes: number,
		signal?: AbortSignal,
	): Promise<SessionIndexTranscriptPage> {
		return (await this.request(
			"history",
			path,
			false,
			{
				transcript: { ...options, maxJsonlLineBytes },
			},
			signal,
		)) as SessionIndexTranscriptPage;
	}

	async readContent(path: string, contentRef: string, offset: number, limit: number): Promise<ContentChunk> {
		return (await this.request("history_content", path, false, { contentRef, offset, limit })) as ContentChunk;
	}

	async readImage(path: string, contentRef: string): Promise<ReadImageContentResult> {
		return (await this.request("history_image", path, false, { contentRef })) as ReadImageContentResult;
	}

	async resolveJoinedText<T extends Pick<TranscriptItem, "view">>(
		path: string,
		items: readonly T[],
		signal?: AbortSignal,
	): Promise<readonly T[]> {
		signal?.throwIfAborted();
		const joins = new Set<string>();
		for (const { view } of items) {
			if (view && "contentRef" in view && view.contentRef?.startsWith("native:join:")) joins.add(view.contentRef);
		}
		if (joins.size === 0) return items;
		const resolved = (await this.request("history_join", path, false, { joins: [...joins] }, signal)) as Record<
			string,
			string
		>;
		return items.map((item) => {
			const view = item.view;
			if (!view || !("contentRef" in view) || !view.contentRef?.startsWith("native:join:")) return item;
			const contentRef = resolved[view.contentRef];
			if (!contentRef) throw new Error("Go history backend did not resolve a joined text reference");
			return { ...item, view: { ...view, contentRef } };
		});
	}

	async remove(path: string): Promise<void> {
		this.listMetadata.delete(path);
		if (!this.worker) return;
		await this.request("remove", path, false);
	}

	async list(
		directory: string,
		writerLocked: (path: string) => boolean,
		metadataOnly: boolean,
	): Promise<SessionInfo[]> {
		return this.scans.run(() => this.scan(directory, writerLocked, metadataOnly));
	}

	private async scan(
		directory: string,
		writerLocked: (path: string) => boolean,
		metadataOnly: boolean,
	): Promise<SessionInfo[]> {
		if (this.disposed) throw new Error("会话读取索引已关闭");
		let files: string[];
		try {
			files = await readdir(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const paths = files.filter((name) => name.endsWith(".jsonl")).map((name) => resolvePath(directory, name));
		// 逐文件请求一个来回，大项目单次列表要等几百次往返；侧车进程本身按请求并发处理，
		// 这里限制并发数，既能重叠等待，也不会一次打开该项目的全部历史大文件。
		const inspected = await mapWithConcurrency(paths, SESSION_LIST_CONCURRENCY, async (file) => {
			try {
				// Active writers can change the indexed tail without a stable snapshot. Never cache those reads.
				const locked = writerLocked(file);
				const cached = this.listMetadata.get(file);
				const current = locked ? undefined : await stat(file);
				if (
					cached &&
					current &&
					cached.file.dev === current.dev &&
					cached.file.ino === current.ino &&
					cached.file.size === current.size &&
					cached.file.mtimeMs === current.mtimeMs &&
					cached.file.ctimeMs === current.ctimeMs
				) {
					this.listMetadata.delete(file);
					this.listMetadata.set(file, cached);
					return { file, info: cached.info };
				}
				this.listMetadata.delete(file);
				const info = await this.inspect(file, locked);
				if (
					current &&
					current.size === info.snapshot.revision &&
					!this.disposed &&
					performance.now() >= this.cachePausedUntil &&
					!this.largeResponses.has(info)
				) {
					if (this.listMetadata.size >= SESSION_LIST_CACHE_LIMIT)
						this.listMetadata.delete(this.listMetadata.keys().next().value!);
					this.listMetadata.set(file, { file: current, info });
				}
				return { file, info };
			} catch (error) {
				if (["ENOENT", "session_invalid"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
				throw error;
			}
		});
		const sessions: SessionInfo[] = [];
		for (const entry of inspected) {
			if (!entry) continue;
			const { file, info } = entry;
			const header = info.header;
			sessions.push({
				path: file,
				id: header.id,
				cwd: header.cwd,
				name: metadataOnly && info.nameResolved ? (info.name?.trim() ?? "") : info.name?.trim(),
				parentSessionPath: header.parentSession,
				relation: header.relation,
				profile: header.profile,
				...(header.collaborationWorkspace ? { collaborationWorkspace: header.collaborationWorkspace } : {}),
				...(header.collaborationTask ? { collaborationTask: header.collaborationTask } : {}),
				...(info.collaborationResult ? { collaborationResult: info.collaborationResult } : {}),
				created: new Date(header.timestamp),
				modified: new Date(info.modifiedMs || Date.parse(header.timestamp)),
				messageCount: metadataOnly ? 0 : info.messageCount,
				firstMessage: info.firstMessage || "(no messages)",
				allMessagesText: "",
				...(info.lastOutcome ? { lastOutcome: info.lastOutcome } : {}),
			});
		}
		return sessions.sort((left, right) => right.modified.getTime() - left.modified.getTime());
	}

	private request(
		command: SessionIndexRequest["command"],
		path: string,
		writerLocked: boolean,
		fields: Pick<SessionIndexRequest, "transcript" | "contentRef" | "offset" | "limit" | "joins"> = {},
		signal?: AbortSignal,
	): Promise<SessionIndexResponse["result"]> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (this.disposed) return Promise.reject(new Error("会话读取索引已关闭"));
		if (!this.worker) {
			const worker = spawn(getSessionIndexBinaryPath(), ["--database", this.databasePath], {
				env: {
					...process.env,
					GOMEMLIMIT: process.env.GOMEMLIMIT ?? "256MiB",
					GOMAXPROCS: process.env.GOMAXPROCS ?? "2",
				},
				stdio: "pipe",
				windowsHide: true,
			});
			this.worker = worker;
			let responseChunks: Buffer[] = [];
			let responseBytes = 0;
			worker.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
			worker.stdout.on("data", (chunk: Buffer) => {
				let offset = 0;
				while (offset < chunk.length) {
					const newline = chunk.indexOf(10, offset);
					if (newline < 0) {
						responseChunks.push(chunk.subarray(offset));
						responseBytes += chunk.length - offset;
						break;
					}
					const tail = chunk.subarray(offset, newline);
					const line = responseChunks.length
						? Buffer.concat([...responseChunks, tail], responseBytes + tail.length).toString("utf8")
						: tail.toString("utf8");
					responseChunks = [];
					responseBytes = 0;
					offset = newline + 1;
					let response: SessionIndexResponse;
					try {
						response = JSON.parse(line) as SessionIndexResponse;
					} catch (error) {
						this.fail(worker, error instanceof Error ? error : new Error(String(error)));
						return;
					}
					const pending = this.pending.get(response.id);
					if (!pending) continue;
					if (response.transcriptPart && response.item && pending.transcript) {
						pending.transcript[response.transcriptPart].push(response.item);
						continue;
					}
					this.pending.delete(response.id);
					if (response.error)
						pending.reject(
							Object.assign(new Error(response.error.message), {
								code: response.error.code,
								retryable: response.error.retryable,
							}),
						);
					else if (pending.transcript) {
						const { items, stepItems, contextCalls } = pending.transcript;
						pending.resolve({
							...(response.result as SessionIndexTranscriptPage),
							items,
							stepItems,
							...(contextCalls.length ? { contextCalls } : {}),
						});
					} else {
						// Bound cached metadata by the existing wire length without serializing the object again.
						if (line.length > 32 * 1024 && response.result) this.largeResponses.add(response.result);
						pending.resolve(response.result);
					}
					this.releaseWorker(worker);
				}
			});
			for (const stream of [worker.stdin, worker.stdout, worker.stderr]) {
				stream.on("error", (error: Error) => this.fail(worker, error));
			}
			worker.on("error", (error: Error) => this.fail(worker, error));
			worker.on("exit", (code, signal) => this.fail(worker, new Error(`会话读取索引进程已退出：${signal ?? code}`)));
		}
		const id = ++this.nextId;
		const worker = this.worker;
		worker.ref();
		for (const stream of [worker.stdin, worker.stdout, worker.stderr]) {
			if (stream instanceof Socket) stream.ref();
		}
		const result = new Promise<SessionIndexResponse["result"]>((resolve, reject) => {
			const cleanup = () => signal?.removeEventListener("abort", onAbort);
			const onAbort = () => {
				const pending = this.pending.get(id);
				if (!pending) return;
				this.pending.delete(id);
				pending.cancel?.();
				pending.reject(signal?.reason);
				this.releaseWorker(worker);
			};
			this.pending.set(id, {
				resolve(value) {
					cleanup();
					resolve(value);
				},
				reject(error) {
					cleanup();
					reject(error);
				},
				...(command === "history"
					? {
							transcript: { items: [], stepItems: [], contextCalls: [] },
							cancel: () => {
								worker.stdin.write(
									`${JSON.stringify({ id, command: "cancel", path: resolvePath(path), writerLocked: false } satisfies SessionIndexRequest)}\n`,
									(error) => {
										if (error) this.fail(worker, error);
									},
								);
							},
						}
					: {}),
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			worker.stdin.write(
				`${JSON.stringify({ id, command, path: resolvePath(path), writerLocked, ...fields } satisfies SessionIndexRequest)}\n`,
				(error) => {
					if (error) this.fail(worker, error);
				},
			);
		});
		// A client can disconnect before this read settles; disposal must not become an unhandled rejection.
		void result.catch(() => {});
		return result;
	}

	private releaseWorker(worker: ChildProcessWithoutNullStreams): void {
		if (this.worker !== worker || this.pending.size > 0) return;
		worker.unref();
		for (const stream of [worker.stdin, worker.stdout, worker.stderr]) {
			if (stream instanceof Socket) stream.unref();
		}
	}

	private fail(worker: ChildProcessWithoutNullStreams, error: Error): void {
		if (this.worker !== worker) return;
		this.worker = undefined;
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
		worker.stdin.destroy();
		worker.stdout.destroy();
		worker.stderr.destroy();
		worker.kill();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.listMetadata.clear();
		const worker = this.worker;
		if (!worker) return;
		const closed = new Promise<void>((resolve) => worker.once("close", () => resolve()));
		worker.ref();
		for (const stream of [worker.stdin, worker.stdout, worker.stderr]) {
			if (stream instanceof Socket) stream.ref();
		}
		for (const pending of this.pending.values()) {
			pending.cancel?.();
			pending.reject(new Error("会话读取索引已关闭"));
		}
		this.pending.clear();
		// 取消读取后发送 EOF，让 Go 回收任务及临时内容文件。
		worker.stdin.end();
		await closed;
	}
}
