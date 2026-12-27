import type { Readable, Writable } from "node:stream";
import {
	ClientMessageDecoder,
	type Command,
	encodeTrustedServerMessage,
	type ServerMessage,
} from "@lystar/code-web-protocol";
import { logRuntimeConnection, measureRuntimePhase, withRuntimeRequest } from "./connection-log.ts";
import type { WebRuntimeService } from "./service.ts";
import { TranscriptReadQueue } from "./transcript-read-queue.ts";

export const MAX_RUNTIME_WRITE_BYTES = 32 * 1024 * 1024;
const WRITE_TIMEOUT_MS = 10_000;
// Keep one slot available for control/file reads while project lists or Git reads run.
const CONTROL_READ_SLOT_RESERVE = 1;
const CONCURRENT_GIT_READ_COMMANDS = new Set<Command["command"]>([
	"get_git_status",
	"get_git_diff",
	"get_git_stats",
	"get_git_branches",
	"get_git_history",
	"get_git_commit",
]);

// Only list_sessions updates watched facts. Project session lists share the observation Promise
// in WebRuntimeService and keep Room stale-task recovery behind the Room operation queue.
const CONCURRENT_READ_COMMANDS = new Set<Command["command"]>([
	...CONCURRENT_GIT_READ_COMMANDS,
	"get_project_trust",
	"get_about",
	"get_connection_status",
	"get_operation",
	"list_operations",
	"list_project_sessions",
	"inspect_session",
	"list_directories",
	"list_project_instructions",
	"resolve_project_resource",
	"read_project_resource",
	"read_project_resource_preview",
	"read_project_image",
	"list_project_files",
	"read_project_file_chunk",
]);

// Session reconciliation must not share the list-scanning / ordered-write barrier.
const SESSION_SYNC_READ_COMMANDS = new Set<Command["command"]>([
	"get_session_info",
	"inspect_session",
	"list_operations",
	"list_subagents",
]);

type ReadBatch = {
	add(handler: () => Promise<void>, kind: "control" | "background" | "sessionList"): void;
	start(): void;
	seal(): void;
	done: Promise<void>;
};

function createReadBatch(onError: (error: unknown) => void, maxConcurrentReads: number): ReadBatch {
	const handlers: Array<{ run: () => Promise<void>; kind: "control" | "background" | "sessionList" }> = [];
	const maxBackgroundReads = Math.max(1, maxConcurrentReads - CONTROL_READ_SLOT_RESERVE);
	let activeHandlers = 0;
	let activeBackgroundReads = 0;
	let activeSessionList = false;
	let started = false;
	let sealed = false;
	let failed = false;
	let resolveDone!: () => void;
	let rejectDone!: (error: unknown) => void;
	const done = new Promise<void>((resolve, reject) => {
		resolveDone = resolve;
		rejectDone = reject;
	});
	const pump = () => {
		if (!started || failed) return;
		while (activeHandlers < maxConcurrentReads && handlers.length > 0) {
			const next = handlers.findIndex((handler) => {
				if (handler.kind === "background") return activeBackgroundReads < maxBackgroundReads;
				return handler.kind === "control" || !activeSessionList;
			});
			if (next < 0) break;
			const [handler] = handlers.splice(next, 1);
			activeHandlers++;
			if (handler.kind === "background") activeBackgroundReads++;
			if (handler.kind === "sessionList") activeSessionList = true;
			void Promise.resolve()
				.then(handler.run)
				.catch((error: unknown) => {
					if (failed) return;
					failed = true;
					rejectDone(error);
					onError(error);
				})
				.finally(() => {
					activeHandlers--;
					if (handler.kind === "background") activeBackgroundReads--;
					if (handler.kind === "sessionList") activeSessionList = false;
					pump();
				});
		}
		if (sealed && activeHandlers === 0 && handlers.length === 0) resolveDone();
	};
	return {
		done,
		add(run, kind) {
			handlers.push({ run, kind });
			pump();
		},
		start() {
			started = true;
			pump();
		},
		seal() {
			sealed = true;
			pump();
		},
	};
}

export function writeBounded(stream: Writable, bytes: Uint8Array): Promise<void> {
	return new Promise((resolve, reject) => {
		if (stream.destroyed || !stream.writable) {
			reject(new Error("Runtime 输出连接已关闭"));
			return;
		}
		const finish = (error?: Error) => {
			clearTimeout(timer);
			stream.off("drain", onDrain);
			stream.off("error", onError);
			stream.off("close", onClose);
			if (error) reject(error);
			else resolve();
		};
		const onDrain = () => finish();
		const onError = (error: Error) => finish(error);
		const onClose = () => finish(new Error("Runtime 输出连接已关闭"));
		const timer = setTimeout(() => finish(new Error("Runtime 输出连接发送超时")), WRITE_TIMEOUT_MS);
		timer.unref?.();
		stream.once("drain", onDrain);
		stream.once("error", onError);
		stream.once("close", onClose);
		try {
			if (stream.write(bytes)) finish();
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
		}
	});
}

export function createBoundedWriter(stream: Writable): (bytes: Uint8Array) => Promise<void> {
	const queue: Array<{ bytes: Uint8Array; resolve(): void; reject(error: Error): void }> = [];
	let queuedBytes = 0;
	let writing = false;
	let failure: Error | undefined;
	const fail = (error: Error) => {
		if (failure) return;
		failure = error;
		for (const entry of queue.splice(0)) entry.reject(error);
		queuedBytes = 0;
		stream.destroy(error);
	};
	stream.on("error", fail);
	stream.once("close", () => {
		fail(new Error("Runtime 输出连接已关闭"));
		stream.off("error", fail);
	});
	const pump = async () => {
		if (writing) return;
		writing = true;
		try {
			while (!failure && queue.length > 0) {
				const entry = queue[0];
				await writeBounded(stream, entry.bytes);
				if (failure) break;
				queue.shift();
				queuedBytes -= entry.bytes.byteLength;
				entry.resolve();
			}
		} catch (error) {
			fail(error instanceof Error ? error : new Error(String(error)));
		} finally {
			writing = false;
		}
	};
	return (bytes) => {
		if (failure) return Promise.reject(failure);
		if (queuedBytes + bytes.byteLength > MAX_RUNTIME_WRITE_BYTES) {
			fail(new Error("Runtime 输出队列超过大小限制，需要重新同步"));
			return Promise.reject(failure);
		}
		const result = new Promise<void>((resolve, reject) => {
			queue.push({ bytes, resolve, reject });
			queuedBytes += bytes.byteLength;
		});
		void pump();
		return result;
	};
}

export async function runRuntimeStream(service: WebRuntimeService, input: Readable, output: Writable): Promise<void> {
	const write = createBoundedWriter(output);
	let clientInstanceId: string | undefined;
	const connection = service.createConnection((message: ServerMessage) => {
		if (message.type === "response" && !message.ok)
			logRuntimeConnection("request_error", {
				clientInstanceId,
				requestId: message.id,
				errorCode: message.error.code,
				error: message.error.message,
				retryable: message.error.retryable,
			});
		const bytes = measureRuntimePhase(
			"transport.encode",
			{
				clientInstanceId,
				messageType: message.type,
				...(message.type === "response" ? { requestId: message.id } : {}),
				...(message.type === "event" ? { eventType: message.event.type } : {}),
			},
			() => encodeTrustedServerMessage(message),
		);
		return write(bytes);
	});
	const decoder = new ClientMessageDecoder();
	let processing = Promise.resolve();
	let handshake = Promise.resolve();
	// Session control waits for preceding mutations, not for unrelated read batches.
	let lastMutation = handshake;
	let updateCheckProcessing = Promise.resolve();
	let archiveProcessing = Promise.resolve();
	const acquisitions = new Set<Promise<void>>();
	const sessionLifecycle = new Map<string, Promise<void>>();
	const pendingSyncReads = new Set<Promise<void>>();
	const syncReadPaths = new WeakMap<Promise<void>, string | undefined>();
	const pendingSessionReads = (sessionPath?: string) =>
		[...pendingSyncReads].filter((read) => sessionPath === undefined || syncReadPaths.get(read) === sessionPath);
	let queuedRequests = 0;
	let queuedBytes = 0;
	let closed = false;
	const transcriptReads = new TranscriptReadQueue(fail);
	function fail(error: unknown) {
		closed = true;
		transcriptReads.close();
		logRuntimeConnection("connection_failure", {
			clientInstanceId,
			queuedRequests,
			queuedBytes,
			error: error instanceof Error ? error.message : String(error),
		});
		input.destroy(error instanceof Error ? error : new Error(String(error)));
	}
	const syncReads = createReadBatch(fail, 2);
	void syncReads.done.catch(fail);
	let readBatch: ReadBatch | undefined;
	const sealReadBatch = () => {
		readBatch?.seal();
		readBatch = undefined;
	};
	const onData = (chunk: Buffer) => {
		try {
			for (const message of decoder.push(chunk)) {
				if (message.type === "cancel_read") {
					transcriptReads.cancel(message.id);
					continue;
				}
				if (message.type === "hello") {
					clientInstanceId = message.clientInstanceId;
					logRuntimeConnection("connection_open", { clientInstanceId });
				}
				const receivedAt = performance.now();
				const requestFields =
					message.type === "request"
						? {
								...("sessionPath" in message.request && typeof message.request.sessionPath === "string"
									? { sessionPath: message.request.sessionPath }
									: {}),
								...("sessionId" in message.request && typeof message.request.sessionId === "string"
									? { sessionId: message.request.sessionId }
									: {}),
								...("clientRequestId" in message.request && typeof message.request.clientRequestId === "string"
									? { clientRequestId: message.request.clientRequestId }
									: {}),
							}
						: {};
				const sessionPath = "sessionPath" in requestFields ? requestFields.sessionPath : undefined;
				const lifecycleBarrier = sessionPath ? sessionLifecycle.get(sessionPath) : undefined;
				const priorityMutation =
					message.type === "request" &&
					(message.request.command === "create_session" ||
						message.request.command === "prompt" ||
						message.request.command === "stop_session" ||
						message.request.command === "abort_operation");
				const queueLane = priorityMutation
					? "session_control"
					: message.type !== "request"
						? "ordered"
						: SESSION_SYNC_READ_COMMANDS.has(message.request.command)
							? "session_sync"
							: message.request.command === "acquire_session" || message.request.command === "release_session"
								? "session_control"
								: message.request.command === "read_transcript"
									? "transcript"
									: message.request.command === "archive_project_files"
										? "project_archive"
										: "ordered";
				const byteLength = Buffer.byteLength(JSON.stringify(message));
				queuedBytes += byteLength;
				if (++queuedRequests > 128 || queuedBytes > MAX_RUNTIME_WRITE_BYTES)
					throw new Error("Runtime 输入队列超过限制");
				if (message.type === "request")
					logRuntimeConnection("request_queued", {
						clientInstanceId,
						requestId: message.id,
						command: message.request.command,
						...requestFields,
						queueDepth: queuedRequests,
						queuedBytes,
						queueLane,
					});
				const release = () => {
					queuedRequests--;
					queuedBytes -= byteLength;
				};
				const handle = async (signal?: AbortSignal) => {
					const startedAt = performance.now();
					const handled = !closed && !signal?.aborted;
					try {
						if (handled && message.type === "request")
							logRuntimeConnection("request_started", {
								clientInstanceId,
								requestId: message.id,
								command: message.request.command,
								...requestFields,
								queueWaitMs: Math.round(startedAt - receivedAt),
								queueLane,
								queueDepth: queuedRequests,
								queuedBytes,
							});
						if (handled)
							await withRuntimeRequest(
								{
									clientInstanceId,
									...requestFields,
									...(message.type === "request"
										? { requestId: message.id, command: message.request.command, queueLane }
										: {}),
								},
								() => connection.handle(message, signal),
							);
					} finally {
						if (message.type === "request")
							logRuntimeConnection(handled ? "request_finished" : "request_skipped", {
								clientInstanceId,
								requestId: message.id,
								command: message.request.command,
								...requestFields,
								queueWaitMs: Math.round(startedAt - receivedAt),
								queueLane,
								queueDepth: queuedRequests,
								queuedBytes,
								...(handled
									? {
											processMs: Math.round(performance.now() - startedAt),
											elapsedMs: Math.round(performance.now() - receivedAt),
										}
									: {}),
							});
						if (!signal) release();
					}
				};
				if (message.type === "ui_response") {
					void handle().catch(fail);
				} else if (message.type === "request" && SESSION_SYNC_READ_COMMANDS.has(message.request.command)) {
					let resolveRead!: () => void;
					const read = new Promise<void>((resolve) => {
						resolveRead = resolve;
					});
					pendingSyncReads.add(read);
					syncReadPaths.set(read, sessionPath);
					void Promise.all([handshake, lifecycleBarrier])
						.then(() => {
							if (closed) {
								pendingSyncReads.delete(read);
								resolveRead();
								return;
							}
							syncReads.add(async () => {
								try {
									await handle();
								} finally {
									pendingSyncReads.delete(read);
									resolveRead();
								}
							}, "control");
							syncReads.start();
						})
						.catch((error: unknown) => {
							pendingSyncReads.delete(read);
							resolveRead();
							fail(error);
						});
				} else if (message.type === "request" && message.request.command === "archive_project_files") {
					archiveProcessing = Promise.all([handshake, archiveProcessing])
						.then(() => handle())
						.catch(fail);
				} else if (message.type === "request" && message.request.command === "check_for_updates") {
					updateCheckProcessing = Promise.all([handshake, updateCheckProcessing])
						.then(() => handle())
						.catch(fail);
				} else if (message.type === "request" && message.request.command === "read_transcript") {
					transcriptReads.add(
						message.id,
						async (signal) => {
							await handshake;
							await handle(signal);
						},
						release,
					);
				} else if (
					message.type === "request" &&
					(message.request.command === "acquire_session" || message.request.command === "release_session")
				) {
					if (message.request.command === "release_session") sealReadBatch();
					const acquisition = Promise.all([
						handshake,
						lifecycleBarrier,
						...(message.request.command === "release_session"
							? [lastMutation, ...pendingSessionReads(sessionPath)]
							: []),
					])
						.then(() => handle())
						.catch(fail);
					acquisitions.add(acquisition);
					if (sessionPath) sessionLifecycle.set(sessionPath, acquisition);
					void acquisition.finally(() => {
						acquisitions.delete(acquisition);
						if (sessionPath && sessionLifecycle.get(sessionPath) === acquisition)
							sessionLifecycle.delete(sessionPath);
					});
				} else if (priorityMutation) {
					sealReadBatch();
					lastMutation = Promise.all([
						handshake,
						lastMutation,
						lifecycleBarrier,
						...(message.request.command === "prompt" ? pendingSessionReads(sessionPath) : []),
					])
						.then(() => handle())
						.catch(fail);
					processing = Promise.all([processing, lastMutation]).then(() => undefined);
				} else if (
					message.type === "request" &&
					(message.request.command === "list_sessions" || CONCURRENT_READ_COMMANDS.has(message.request.command))
				) {
					if (!readBatch) {
						const batch = createReadBatch(fail, service.getRuntimeReadConcurrency?.().effective ?? 4);
						readBatch = batch;
						processing = processing
							.then(() => {
								batch.start();
								return batch.done;
							})
							.catch(fail);
					}
					readBatch.add(
						handle,
						message.request.command === "list_sessions"
							? "sessionList"
							: message.request.command === "list_project_sessions" ||
									CONCURRENT_GIT_READ_COMMANDS.has(message.request.command)
								? "background"
								: "control",
					);
				} else {
					sealReadBatch();
					processing = Promise.all([processing, lifecycleBarrier, ...pendingSessionReads(sessionPath)])
						.then(() => handle())
						.catch(fail);
					lastMutation = processing;
					if (message.type === "hello") handshake = processing;
				}
			}
		} catch (error) {
			fail(error);
		}
	};
	try {
		await new Promise<void>((resolve, reject) => {
			const cleanup = () => {
				input.off("end", onEnd);
				input.off("close", onClose);
				input.off("error", onError);
			};
			const onEnd = () => {
				try {
					decoder.end();
					sealReadBatch();
					syncReads.seal();
					void Promise.all([
						processing,
						transcriptReads.idle(),
						updateCheckProcessing,
						archiveProcessing,
						...acquisitions,
						...pendingSyncReads,
						syncReads.done,
					]).then(() => {
						cleanup();
						resolve();
					}, onError);
				} catch (error) {
					onError(error instanceof Error ? error : new Error(String(error)));
				}
			};
			const onClose = () => {
				closed = true;
				transcriptReads.close();
				sealReadBatch();
				syncReads.seal();
				cleanup();
				resolve();
			};
			const onError = (error: Error) => {
				cleanup();
				reject(error);
			};
			input.on("data", onData);
			input.once("end", onEnd);
			input.once("close", onClose);
			input.once("error", onError);
		});
	} finally {
		closed = true;
		transcriptReads.close();
		logRuntimeConnection("connection_closed", { clientInstanceId, queuedRequests, queuedBytes });
		input.off("data", onData);
		await connection.close();
	}
}
