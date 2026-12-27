import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	isOperationSnapshot,
	type JsonValue,
	type OperationSnapshot,
	type OperationStatus,
} from "@lystar/code-web-protocol";
import { logRuntimeConnection } from "./connection-log.ts";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;

export class OperationPayloadMismatchError extends Error {
	readonly code = "operation_request_conflict" as const;
	readonly retryable = false as const;

	constructor() {
		super("同一客户端请求 ID 不能用于不同载荷");
		this.name = "OperationPayloadMismatchError";
	}
}

export class OperationJournalCorruptError extends Error {
	readonly code = "operation_journal_corrupt" as const;
	readonly retryable = false as const;
	readonly journalPath: string;

	constructor(journalPath: string, options?: ErrorOptions) {
		super(`Operation journal is corrupt: ${journalPath}`, options);
		this.name = "OperationJournalCorruptError";
		this.journalPath = journalPath;
	}
}

export function hashOperationPayload(payload: JsonValue): string {
	return createHash("sha256").update(stableJson(payload)).digest("base64url");
}

function stableJson(value: JsonValue): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	return `{${Object.keys(value)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
		.join(",")}}`;
}

function requestKey(clientInstanceId: string, clientRequestId: string): string {
	return `${clientInstanceId}\0${clientRequestId}`;
}

type CompactFileOperations = {
	rename(from: string, to: string): void;
	fsyncParentDirectory(path: string): void;
};

const defaultCompactFileOperations: CompactFileOperations = {
	rename: renameSync,
	fsyncParentDirectory,
};

type OperationInput = Pick<
	OperationSnapshot,
	"clientInstanceId" | "clientRequestId" | "sessionPath" | "type" | "payloadHash"
>;

function acceptedOperation(input: OperationInput): OperationSnapshot {
	const now = Date.now();
	const operation: OperationSnapshot = {
		operationId: randomUUID(),
		clientInstanceId: input.clientInstanceId,
		clientRequestId: input.clientRequestId,
		sessionPath: input.sessionPath,
		type: input.type,
		status: "accepted",
		acceptedAt: now,
		updatedAt: now,
		payloadHash: input.payloadHash,
	};
	return operation;
}

function nextOperation(
	current: OperationSnapshot,
	status: OperationStatus,
	options?: { progress?: JsonValue; result?: JsonValue; error?: string },
): OperationSnapshot {
	const { result: _result, error: _error, ...base } = current;
	const operation: OperationSnapshot = {
		...base,
		status,
		updatedAt: Math.max(Date.now(), current.updatedAt + 1),
		...(options?.progress !== undefined ? { progress: options.progress } : {}),
		...(options?.result !== undefined ? { result: options.result } : {}),
		...(options?.error !== undefined ? { error: options.error } : {}),
	};
	return operation;
}

export class OperationJournal {
	private pendingCreations = 0;
	private compactAt = MAX_JOURNAL_BYTES;
	readonly path: string;
	private readonly byId = new Map<string, OperationSnapshot>();
	private readonly byRequest = new Map<string, OperationSnapshot>();
	private corruptError?: OperationJournalCorruptError;
	private readonly compactFileOperations: CompactFileOperations;

	constructor(path: string, options: { compactFileOperations?: CompactFileOperations } = {}) {
		this.path = path;
		this.compactFileOperations = options.compactFileOperations ?? defaultCompactFileOperations;
		this.load();
	}

	/** Move first-file allocation off the first interactive write. Never truncate an existing journal. */
	async prepare(): Promise<void> {
		if (existsSync(this.path)) return;
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		const handle = await open(this.path, "a", 0o600);
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
	}

	accept(input: OperationInput): { operation: OperationSnapshot; duplicate: boolean } {
		this.assertWritable();
		const existing = this.find(input.clientInstanceId, input.clientRequestId, input.payloadHash);
		if (existing) return { operation: existing, duplicate: true };
		const operation = acceptedOperation(input);
		this.append(operation);
		this.logAccepted(operation);
		return { operation, duplicate: false };
	}

	private logAccepted(operation: OperationSnapshot): void {
		logRuntimeConnection("operation_accepted", {
			operationId: operation.operationId,
			clientInstanceId: operation.clientInstanceId,
			clientRequestId: operation.clientRequestId,
			sessionPath: operation.sessionPath,
			command: operation.type,
		});
	}

	update(
		operationId: string,
		status: OperationStatus,
		options?: { progress?: JsonValue; result?: JsonValue; error?: string },
	): OperationSnapshot {
		this.assertWritable();
		const current = this.byId.get(operationId);
		if (!current) throw new Error(`Unknown operation: ${operationId}`);
		const operation = nextOperation(current, status, options);
		this.append(operation);
		this.logUpdated(operation);
		return operation;
	}

	private logUpdated(operation: OperationSnapshot): void {
		logRuntimeConnection("operation_updated", {
			operationId: operation.operationId,
			clientInstanceId: operation.clientInstanceId,
			clientRequestId: operation.clientRequestId,
			sessionPath: operation.sessionPath,
			command: operation.type,
			status: operation.status,
			elapsedMs: operation.updatedAt - operation.acceptedAt,
			...(operation.error ? { error: operation.error } : {}),
		});
	}

	get(operationId: string): OperationSnapshot | undefined {
		return this.byId.get(operationId);
	}

	find(clientInstanceId: string, clientRequestId: string, payloadHash: string): OperationSnapshot | undefined {
		const operation = this.byRequest.get(requestKey(clientInstanceId, clientRequestId));
		if (operation && operation.payloadHash !== payloadHash) throw new OperationPayloadMismatchError();
		return operation;
	}

	list(sessionPath?: string): OperationSnapshot[] {
		return [...this.byId.values()]
			.filter((operation) => !sessionPath || operation.sessionPath === sessionPath)
			.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	markInterrupted(): OperationSnapshot[] {
		this.assertWritable();
		const interrupted: OperationSnapshot[] = [];
		for (const operation of this.byId.values()) {
			if (!["accepted", "running", "waiting_for_input"].includes(operation.status)) continue;
			interrupted.push(this.update(operation.operationId, "interrupted", { error: "runtime_restarted" }));
		}
		return interrupted;
	}

	private load(): void {
		if (!existsSync(this.path)) return;
		try {
			const lines = readFileSync(this.path, "utf8").split("\n");
			for (const line of lines) {
				if (!line.trim()) continue;
				const record: unknown = JSON.parse(line);
				if (!isOperationSnapshot(record)) throw new Error("invalid operation record");
				this.index(record);
			}
		} catch (error) {
			this.corruptError = new OperationJournalCorruptError(this.path, { cause: error });
		}
	}

	assertWritable(): void {
		if (this.corruptError) throw this.corruptError;
	}

	/** Reserve the request synchronously so retries join the same per-project write queue. */
	reserveCreation(input: OperationInput): OperationSnapshot {
		this.assertWritable();
		const operation = acceptedOperation(input);
		this.byRequest.set(requestKey(operation.clientInstanceId, operation.clientRequestId), operation);
		this.pendingCreations++;
		return operation;
	}

	/** Both transitions must be durable before creating the session file. */
	async startCreation(accepted: OperationSnapshot): Promise<void> {
		const running = nextOperation(accepted, "running");
		try {
			await this.appendCreation([accepted, running]);
		} catch (error) {
			this.pendingCreations--;
			this.byRequest.delete(requestKey(accepted.clientInstanceId, accepted.clientRequestId));
			throw error;
		}
		this.logAccepted(accepted);
		this.index(running);
		this.logUpdated(running);
	}

	async finishCreation(
		id: string,
		outcome: { status: "completed"; result: JsonValue } | { status: "failed"; error: string },
	): Promise<OperationSnapshot> {
		const operation = nextOperation(this.byId.get(id)!, outcome.status, outcome);
		try {
			await this.appendCreation([operation]);
			this.index(operation);
			this.logUpdated(operation);
			return operation;
		} finally {
			this.pendingCreations--;
			this.compactIfNeeded();
		}
	}

	private async appendCreation(entries: OperationSnapshot[]): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		const handle = await open(this.path, "a", 0o600);
		try {
			await handle.appendFile(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
			await handle.sync();
		} finally {
			await handle.close();
		}
	}

	private append(operation: OperationSnapshot): void {
		mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
		const fd = openSync(this.path, "a", 0o600);
		try {
			appendFileSync(fd, `${JSON.stringify(operation)}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		this.index(operation);
		this.compactIfNeeded();
	}

	private compactIfNeeded(): void {
		// Do not rename the journal while an asynchronous append still targets its inode.
		if (this.pendingCreations || statSync(this.path).size <= this.compactAt) return;
		this.compact();
		// A retained set larger than the threshold must not trigger a full rewrite on every append.
		this.compactAt = Math.max(MAX_JOURNAL_BYTES, statSync(this.path).size + MAX_JOURNAL_BYTES / 4);
	}

	private index(operation: OperationSnapshot): void {
		this.byId.set(operation.operationId, operation);
		this.byRequest.set(requestKey(operation.clientInstanceId, operation.clientRequestId), operation);
	}

	private compact(): void {
		const cutoff = Date.now() - RETENTION_MS;
		const kept = [...this.byId.values()].filter(
			(operation) =>
				operation.updatedAt >= cutoff || ["accepted", "running", "waiting_for_input"].includes(operation.status),
		);
		const tempPath = join(dirname(this.path), `.${basename(this.path)}.${process.pid}.${randomUUID()}.tmp`);
		let renamed = false;
		try {
			const fd = openSync(tempPath, "wx", 0o600);
			try {
				writeFileSync(
					fd,
					kept.map((operation) => JSON.stringify(operation)).join("\n") + (kept.length ? "\n" : ""),
				);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			this.compactFileOperations.rename(tempPath, this.path);
			renamed = true;
			this.compactFileOperations.fsyncParentDirectory(this.path);
		} finally {
			if (existsSync(tempPath)) unlinkSync(tempPath);
			if (renamed) {
				this.byId.clear();
				this.byRequest.clear();
				for (const operation of kept) this.index(operation);
			}
		}
	}
}

function fsyncParentDirectory(path: string): void {
	if (process.platform === "win32") return;
	const directory = openSync(dirname(path), "r");
	try {
		fsyncSync(directory);
	} finally {
		closeSync(directory);
	}
}
