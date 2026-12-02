import { Check } from "typebox/value";
import { encodeClientMessage, ServerMessageDecoder, TrustedServerMessageDecoder } from "./framing.ts";
import {
	assertWorkspaceCommandResult,
	type Command,
	type JsonValue,
	type OperationSnapshot,
	RUNTIME_PROTOCOL_VERSION,
	type ServerEvent,
	type ServerHello,
	type ServerMessage,
	type SessionStateSnapshot,
	type TranscriptPage,
	TranscriptPageSchema,
	WorkspaceCommandResultSchemas,
} from "./schemas.ts";
import { createUuid } from "./uuid.ts";

export interface ByteTransport {
	send(bytes: Uint8Array): Promise<void>;
	close(): Promise<void>;
	onBytes(listener: (bytes: Uint8Array) => void): () => void;
	onClose(listener: (error?: Error) => void): () => void;
}

export interface TranscriptHead {
	generation: string;
	revision: number;
	stale: boolean;
}

export interface RuntimeRequestDiagnostic {
	clientInstanceId: string;
	requestId: string;
	command: Command["command"];
	phase: "start" | "end";
	outcome?: "ok" | "error" | "timeout" | "disconnected" | "cancelled";
	elapsedMs?: number;
	errorCode?: string;
}

export interface RequestOptions {
	/** 取消历史分页读取，同时保留共享连接。 */
	signal?: AbortSignal;
	/** Use 0 only for a command that intentionally has no deadline. */
	timeoutMs?: number;
	timeoutMessage?: string;
	/** 仅用于已发送的只读请求：超时后忽略迟到响应，不关闭其他请求的连接。 */
	keepConnectionOnTimeout?: boolean;
	/** 在响应帧位置建立同步基线，必须先于同批后续事件执行。 */
	onResult?: (value: unknown) => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** 只在创建一项用户逻辑写入动作时调用；重试必须复用返回值。 */
export function createClientRequestId(): string {
	return createUuid();
}

export interface RuntimeClientSnapshot {
	connected: boolean;
	hello?: ServerHello;
	sessions: ReadonlyMap<string, SessionStateSnapshot>;
	operations: ReadonlyMap<string, OperationSnapshot>;
	transcripts: ReadonlyMap<string, TranscriptHead>;
	lastError?: string;
}

export class RuntimeProtocolError extends Error {
	readonly code: string;
	readonly retryable: boolean;

	constructor(code: string, message: string, retryable = false) {
		super(message);
		this.name = "RuntimeProtocolError";
		this.code = code;
		this.retryable = retryable;
	}
}

export class RuntimeProtocolClient {
	private readonly decoder: ServerMessageDecoder | TrustedServerMessageDecoder;
	private readonly pending = new Map<
		string,
		{
			resolve: (value: unknown) => void;
			reject: (error: Error) => void;
			onResult?: (value: unknown) => void;
			finish: (outcome: NonNullable<RuntimeRequestDiagnostic["outcome"]>, errorCode?: string) => void;
		}
	>();
	private readonly listeners = new Set<() => void>();
	private readonly eventListeners = new Set<(event: ServerEvent) => void>();
	private sessions = new Map<string, SessionStateSnapshot>();
	private operations = new Map<string, OperationSnapshot>();
	private transcripts = new Map<string, TranscriptHead>();
	private snapshot: RuntimeClientSnapshot = {
		connected: false,
		sessions: this.sessions,
		operations: this.operations,
		transcripts: this.transcripts,
	};
	private unsubscribeBytes?: () => void;
	private unsubscribeClose?: () => void;
	private readonly transport: ByteTransport;
	private readonly trustedServerMessages: boolean;
	private readonly protocolVersion: number;
	private readonly onRequestDiagnostic?: (diagnostic: RuntimeRequestDiagnostic) => void;
	private readonly keepConnectionOnRequestTimeout?: (request: Command) => boolean;
	private closed = false;
	readonly clientInstanceId: string;

	constructor(
		transport: ByteTransport,
		clientInstanceId: string,
		options: {
			trustedServerMessages?: boolean;
			protocolVersion?: number;
			onRequestDiagnostic?: (diagnostic: RuntimeRequestDiagnostic) => void;
			keepConnectionOnRequestTimeout?: (request: Command) => boolean;
		} = {},
	) {
		const protocolVersion = options.protocolVersion ?? RUNTIME_PROTOCOL_VERSION;
		if (!Number.isInteger(protocolVersion) || protocolVersion < 0)
			throw new RangeError("Web Runtime Protocol version must be a non-negative integer");
		this.transport = transport;
		this.clientInstanceId = clientInstanceId;
		this.trustedServerMessages = options.trustedServerMessages === true;
		this.protocolVersion = protocolVersion;
		this.onRequestDiagnostic = options.onRequestDiagnostic;
		this.keepConnectionOnRequestTimeout = options.keepConnectionOnRequestTimeout;
		this.decoder = options.trustedServerMessages ? new TrustedServerMessageDecoder() : new ServerMessageDecoder();
	}

	getSnapshot = (): RuntimeClientSnapshot => this.snapshot;

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	onEvent(listener: (event: ServerEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	async connect(): Promise<void> {
		this.unsubscribeBytes = this.transport.onBytes((bytes) => {
			if (this.closed) return;
			try {
				for (const message of this.decoder.push(bytes)) this.handleMessage(message);
			} catch (error) {
				this.handleClose(error instanceof Error ? error : new Error(String(error)));
				void this.transport.close().catch(() => {});
			}
		});
		this.unsubscribeClose = this.transport.onClose((error) => this.handleClose(error));
		await this.transport.send(
			encodeClientMessage({
				type: "hello",
				version: this.protocolVersion,
				clientInstanceId: this.clientInstanceId,
			}),
		);
	}

	async request<T = unknown>(request: Command, options: RequestOptions = {}): Promise<T> {
		if (this.closed) throw new Error("Web Runtime 连接已关闭");
		if (options.signal && request.command !== "read_transcript") throw new TypeError("取消信号仅适用于历史分页读取");
		options.signal?.throwIfAborted();
		const id = createClientRequestId();
		const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		const keepConnectionOnTimeout =
			options.keepConnectionOnTimeout ?? this.keepConnectionOnRequestTimeout?.(request) ?? false;
		const startedAt = Date.now();
		let sendStarted = false;
		let sent = false;
		const transportFailed = (error: unknown) => {
			this.handleClose(error instanceof Error ? error : new Error(String(error)));
			void this.transport.close().catch(() => {});
		};
		const sendCancel = () => {
			if (sendStarted && request.command === "read_transcript")
				void this.transport.send(encodeClientMessage({ type: "cancel_read", id })).catch(transportFailed);
		};
		const report = (
			phase: RuntimeRequestDiagnostic["phase"],
			outcome?: RuntimeRequestDiagnostic["outcome"],
			errorCode?: string,
		) => {
			try {
				this.onRequestDiagnostic?.({
					clientInstanceId: this.clientInstanceId,
					requestId: id,
					command: request.command,
					phase,
					...(outcome ? { outcome, elapsedMs: Date.now() - startedAt } : {}),
					...(errorCode ? { errorCode } : {}),
				});
			} catch {
				// 诊断回调不能改变请求的结果或传输状态。
			}
		};
		report("start");
		const result = new Promise<T>((resolve, reject) => {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => {
				if (!this.pending.delete(id)) return;
				pending.finish("cancelled", "request_cancelled");
				reject(options.signal?.reason);
				sendCancel();
			};
			const pending = {
				resolve: (value: unknown) => resolve(value as T),
				reject,
				onResult: options.onResult,
				finish: (outcome: NonNullable<RuntimeRequestDiagnostic["outcome"]>, errorCode?: string) => {
					if (timeout) globalThis.clearTimeout(timeout);
					options.signal?.removeEventListener("abort", onAbort);
					report("end", outcome, errorCode);
				},
			};
			if (timeoutMs > 0) {
				timeout = globalThis.setTimeout(() => {
					if (!this.pending.delete(id)) return;
					const error = new Error(options.timeoutMessage ?? `Web Runtime请求超时：${request.command}`);
					pending.finish("timeout", "request_timeout");
					reject(error);
					if (keepConnectionOnTimeout && sent) sendCancel();
					else transportFailed(error);
				}, timeoutMs);
			}
			this.pending.set(id, pending);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (options.signal?.aborted) onAbort();
		});
		// 发送前取消则不再发出请求；发送中取消的帧排在原请求之后。
		void Promise.resolve()
			.then(() => {
				if (request.command === "read_transcript" && !this.pending.has(id)) return;
				sendStarted = true;
				return this.transport.send(encodeClientMessage({ type: "request", id, request }));
			})
			.then(() => {
				sent = true;
			})
			.catch(transportFailed);
		const value = await result;
		if (request.command === "read_transcript") {
			if (this.trustedServerMessages) {
				const page = value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
				if (
					page &&
					typeof (page as Record<string, unknown>).transcriptGeneration === "string" &&
					Number.isInteger((page as Record<string, unknown>).transcriptRevision)
				)
					this.applyTranscriptPage(request.sessionPath, value as TranscriptPage);
			} else if (Check(TranscriptPageSchema, value)) {
				this.applyTranscriptPage(request.sessionPath, value);
			}
		}
		if (request.command in WorkspaceCommandResultSchemas) {
			assertWorkspaceCommandResult(request.command as keyof typeof WorkspaceCommandResultSchemas, value);
		}
		return value;
	}

	async respondToUi(
		id: string,
		response: { value?: JsonValue; confirmed?: boolean; cancelled?: boolean },
	): Promise<void> {
		// 未赋值的字段不能出现在帧里：带上 value: undefined 会让 ClientMessageSchema 校验失败。
		await this.transport.send(
			encodeClientMessage({
				type: "ui_response",
				id,
				...(response.value === undefined ? {} : { value: response.value }),
				...(response.confirmed === undefined ? {} : { confirmed: response.confirmed }),
				...(response.cancelled === undefined ? {} : { cancelled: response.cancelled }),
			}),
		);
	}

	async close(): Promise<void> {
		this.unsubscribeBytes?.();
		this.unsubscribeClose?.();
		this.handleClose();
		await this.transport.close();
	}

	private handleMessage(message: ServerMessage): void {
		if (message.type === "hello") {
			this.publish({ connected: true, hello: message, lastError: undefined });
			return;
		}
		if (message.type === "hello_error") {
			this.handleClose(new RuntimeProtocolError(message.error.code, message.error.message, message.error.retryable));
			return;
		}
		if (message.type === "response") {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			if (message.ok) {
				try {
					pending.onResult?.(message.result);
					pending.finish("ok");
					pending.resolve(message.result);
				} catch (error) {
					pending.finish("error", "result_callback_error");
					pending.reject(error instanceof Error ? error : new Error(String(error)));
					throw error;
				}
			} else {
				pending.finish("error", message.error.code);
				pending.reject(
					new RuntimeProtocolError(message.error.code, message.error.message, message.error.retryable),
				);
			}
			return;
		}
		this.applyEvent(message.event);
	}

	private applyEvent(event: ServerEvent): void {
		if (event.type === "session_snapshot") {
			const current = this.sessions.get(event.snapshot.path);
			if (current && event.snapshot.revision < current.revision) return;
			this.sessions = new Map(this.sessions);
			this.sessions.set(event.snapshot.path, event.snapshot);
		}
		if (event.type === "session_removed") {
			if (this.sessions.has(event.sessionPath)) {
				this.sessions = new Map(this.sessions);
				this.sessions.delete(event.sessionPath);
			}
			if (this.transcripts.has(event.sessionPath)) {
				this.transcripts = new Map(this.transcripts);
				this.transcripts.delete(event.sessionPath);
			}
		}
		if (event.type === "transcript_committed") {
			const current = this.transcripts.get(event.sessionPath);
			let next: TranscriptHead;
			if (!current) {
				next = {
					generation: event.transcriptGeneration,
					revision: event.toRevision,
					stale: event.fromRevision !== 0,
				};
			} else if (event.transcriptGeneration !== current.generation) {
				next = {
					generation: event.transcriptGeneration,
					revision: event.toRevision,
					stale: true,
				};
			} else if (event.toRevision <= current.revision) {
				return;
			} else {
				next = {
					generation: current.generation,
					revision: event.toRevision,
					stale: current.stale || event.fromRevision !== current.revision,
				};
			}
			this.transcripts = new Map(this.transcripts);
			this.transcripts.set(event.sessionPath, next);
		}
		if (event.type === "operation_updated") {
			const current = this.operations.get(event.operation.operationId);
			if (current && event.operation.updatedAt < current.updatedAt) return;
			this.operations = new Map(this.operations);
			this.operations.set(event.operation.operationId, event.operation);
		}
		for (const listener of this.eventListeners) listener(event);
		this.publish();
	}

	private applyTranscriptPage(sessionPath: string, page: TranscriptPage): void {
		this.transcripts = new Map(this.transcripts);
		this.transcripts.set(sessionPath, {
			generation: page.transcriptGeneration,
			revision: page.transcriptRevision,
			stale: false,
		});
		this.publish();
	}

	private handleClose(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		const reason = error ?? new Error("Web Runtime连接已关闭");
		for (const pending of this.pending.values()) {
			pending.finish("disconnected", error instanceof RuntimeProtocolError ? error.code : "connection_closed");
			pending.reject(reason);
		}
		this.pending.clear();
		this.publish({ connected: false, lastError: reason.message });
	}

	private publish(update?: Partial<Pick<RuntimeClientSnapshot, "connected" | "hello" | "lastError">>): void {
		this.snapshot = {
			...this.snapshot,
			...update,
			sessions: this.sessions,
			operations: this.operations,
			transcripts: this.transcripts,
		};
		this.emit();
	}

	private emit(): void {
		for (const listener of this.listeners) listener();
	}
}
