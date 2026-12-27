// 会话宿主的线程侧客户端：负责拉起 worker、配对请求与响应、转发事件与交互请求，
// 并在线程崩溃时让调用方看到一个明确的错误，而不是悬挂的 Promise。
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { SessionCoordinator } from "@earendil-works/pi-coding-agent/core";
import type {
	SessionInfoResult,
	SessionStateSnapshot,
	SessionTreeNode,
	SettingSummary,
	SubagentSnapshot,
} from "@lystar/code-web-protocol";
import {
	type CoordinatorCall,
	fromSessionHostFailure,
	type SessionHostFailure,
	type SessionHostMessage,
	type SessionHostOptions,
	type SessionHostUiResponseMessage,
	toSessionHostFailure,
} from "./session-host-protocol.ts";
import type { LiveMessageBlocks, RichTextRenderRequest, RuntimeEvent, UiRequestHandler } from "./types.ts";

/** 交互请求转交给网关侧处理；返回值必须与浏览器语义一致。 */
export type SessionHostUiHandler = UiRequestHandler;

export interface SessionHost {
	readonly sessionPath: string;
	ownsSessionWriter(): boolean;
	readonly ready: Promise<void>;
	call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
	onEvent(listener: (event: RuntimeEvent) => void): () => void;
	/**
	 * 会话快照由宿主在 state_changed 里推送，主线程只保留最新一份；
	 * 调用方要的是"当前状态"，因此返回缓存并按本次询问覆盖 writeAccess。
	 */
	getSnapshot(writeAccess: SessionStateSnapshot["writeAccess"]): SessionStateSnapshot;
	getLiveMessage(): LiveMessageBlocks | undefined;
	/** 按需让宿主重算一次 live message（取得租约、巡检快照时调用）。 */
	refreshLiveMessage(): Promise<LiveMessageBlocks | undefined>;
	isConnected(): boolean;
	/** 同步读取成员在宿主里的等价异步入口；调用点必须改成 await。 */
	readSettings(): Promise<SettingSummary[]>;
	readSessionTree(): Promise<SessionTreeNode[]>;
	readSessionInfo(): Promise<SessionInfoResult>;
	readForkMessages(): Promise<Array<{ entryId: string; text: string }>>;
	readSubagents(): Promise<SubagentSnapshot[]>;
	readSubagent(agentId: string): Promise<{ transcript?: SubagentSnapshot; live?: SubagentSnapshot }>;
	completeText(text: string, cursor: number): Promise<unknown>;
	renderRichText(request: RichTextRenderRequest): Promise<unknown>;
	dispose(): Promise<void>;
}

interface PendingCall {
	timer?: ReturnType<typeof setTimeout>;
	onChunk?: (chunk: string) => void;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

const CALL_TIMEOUT_MS = 10 * 60 * 1000;
// 线程加载失败时 worker 不一定发出 error（例如打包后入口缺失），ready 必须自带上限。
const READY_TIMEOUT_MS = 60 * 1000;
// dispose 需要等宿主释放会话写锁，给足时间；超过上限才强杀线程。
const DISPOSE_TIMEOUT_MS = 30 * 1000;

export function sessionHostWorkerSpecifier(): URL | string {
	// 打包后的 Bun 可执行文件按字符串路径解析 worker 入口，源码与 dist 走 URL。
	if (import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN") || import.meta.url.includes("%7EBUN"))
		return "./src/bun/session-host-worker.mjs";
	return new URL(
		import.meta.url.endsWith(".ts") ? "./session-host-worker.ts" : "./session-host-worker.js",
		import.meta.url,
	);
}

async function coordinate(coordinator: SessionCoordinator, message: CoordinatorCall): Promise<void> {
	const { port, input } = message;
	const controller = new AbortController();
	port.on("close", () => controller.abort());
	port.on("message", () => controller.abort());
	try {
		const invoke = message.scope === "room" ? coordinator.room[message.method] : coordinator[message.method];
		if (!invoke) throw new Error("不支持的协作请求");
		const args =
			message.scope === "session"
				? { ...input, signal: controller.signal, onProgress: (progress: unknown) => port.postMessage({ progress }) }
				: input;
		const result = await invoke(args as never);
		port.postMessage({ result });
	} catch (error) {
		port.postMessage({ failure: toSessionHostFailure(error) });
	} finally {
		port.close();
	}
}

export function createSessionHost(
	options: SessionHostOptions,
	onUiRequest: SessionHostUiHandler,
	coordinator: SessionCoordinator,
): SessionHost {
	const worker = new Worker(sessionHostWorkerSpecifier(), {
		workerData: options,
		stdout: false,
		...(process.versions.bun || process.env.NODE_COMPILE_CACHE
			? {}
			: { env: { ...process.env, NODE_COMPILE_CACHE: join(options.agentDir, "cache", "session-host") } }),
	});
	let ownsWriter = false;
	const pending = new Map<number, PendingCall>();
	const uiRequests = new Map<number, AbortController>();
	let disposal: Promise<void> | undefined;
	const listeners = new Set<(event: RuntimeEvent) => void>();
	let latestSnapshot: SessionStateSnapshot | undefined;
	let latestLiveMessage: LiveMessageBlocks | undefined;
	let connected = true;
	let nextRequestId = 1;
	let failure: SessionHostFailure | undefined;
	let sessionPath = options.sessionPath;
	let resolveReady: () => void;
	let rejectReady: (error: Error) => void;
	const ready = new Promise<void>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	const readyTimer = setTimeout(() => {
		const error = Object.assign(new Error("会话宿主线程启动超时"), { code: "session_host_ready_timeout" });
		failure = { code: "session_host_ready_timeout", message: error.message };
		rejectReady(error);
		settleAll(error);
	}, READY_TIMEOUT_MS);
	readyTimer.unref?.();

	const cancelUi = () => {
		for (const controller of uiRequests.values()) controller.abort();
		uiRequests.clear();
	};
	const settleAll = (error: Error) => {
		cancelUi();
		for (const entry of pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		pending.clear();
	};

	worker.on("message", (message: SessionHostMessage) => {
		if (message.type === "coordinate") {
			void coordinate(coordinator, message);
			return;
		}
		if (message.type === "bash_chunk") {
			pending.get(message.id)?.onChunk?.(message.chunk);
			return;
		}
		if (message.type === "ready") {
			clearTimeout(readyTimer);
			sessionPath = message.sessionPath;
			ownsWriter = message.ownsWriter;
			resolveReady();
			return;
		}
		if (message.type === "event") {
			if (
				message.event.type === "state_changed" &&
				message.event.payload &&
				typeof message.event.payload === "object"
			)
				latestSnapshot = message.event.payload as unknown as SessionStateSnapshot;
			if (message.event.type === "disconnected") connected = false;
			for (const listener of listeners) listener(message.event);
			return;
		}
		if (message.type === "ui_cancel") {
			uiRequests.get(message.id)?.abort();
			uiRequests.delete(message.id);
			return;
		}
		if (message.type === "ui_request") {
			if (disposal || failure) return;
			const { id, request } = message;
			const controller = new AbortController();
			uiRequests.set(id, controller);
			const reply = (result: Pick<SessionHostUiResponseMessage, "response" | "failure">) => {
				if (uiRequests.delete(id))
					worker.postMessage({ type: "ui_response", id, ...result } satisfies SessionHostUiResponseMessage);
			};
			void onUiRequest({ ...request, signal: controller.signal }).then(
				(response) => reply({ response }),
				(error: unknown) => reply({ failure: toSessionHostFailure(error) }),
			);
			return;
		}
		if (message.type === "fatal") {
			clearTimeout(readyTimer);
			failure = message.failure;
			rejectReady(fromSessionHostFailure(message.failure));
			settleAll(fromSessionHostFailure(message.failure));
			return;
		}
		const entry = pending.get(message.id);
		if (!entry) return;
		pending.delete(message.id);
		clearTimeout(entry.timer);
		if (message.type === "result") {
			entry.resolve(message.value);
			return;
		}
		if (message.type === "error") entry.reject(fromSessionHostFailure(message.failure));
	});

	const onWorkerFailure = (error: Error) => {
		clearTimeout(readyTimer);
		connected = false;
		if (failure) return;
		failure = {
			code: "session_host_crashed",
			message: error.message,
			...(error.stack ? { stack: error.stack } : {}),
		};
		rejectReady(error);
		settleAll(error);
	};
	worker.on("error", onWorkerFailure);
	worker.on("exit", (code) => {
		if (failure) return;
		onWorkerFailure(
			Object.assign(new Error(`会话宿主线程已退出（退出码 ${code}）`), {
				code: "session_host_exited",
			}),
		);
	});

	const call = <T>(method: string, ...args: unknown[]): Promise<T> => host.call<T>(method, ...args);

	const close = async () => {
		connected = false;
		cancelUi();
		try {
			if (!failure) {
				const id = nextRequestId++;
				// 拿到释放写锁的确认后再终止线程，避免快速重开时撞锁。
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, DISPOSE_TIMEOUT_MS);
					timer.unref?.();
					pending.set(id, { timer, resolve: () => resolve(), reject: () => resolve() });
					worker.postMessage({ type: "dispose", id } satisfies SessionHostMessage);
				});
			}
		} finally {
			clearTimeout(readyTimer);
			const error = new Error("会话宿主已关闭");
			rejectReady(error);
			settleAll(error);
			await worker.terminate();
			listeners.clear();
			latestLiveMessage = undefined;
			latestSnapshot = undefined;
			ownsWriter = false;
		}
	};

	const host: SessionHost = {
		get sessionPath() {
			return sessionPath;
		},
		ready,
		async call<T>(method: string, ...args: unknown[]): Promise<T> {
			if (failure) throw fromSessionHostFailure(failure);
			await ready;
			if (failure) throw fromSessionHostFailure(failure);
			if (disposal) throw new Error("会话宿主已关闭");
			const id = nextRequestId++;
			const signal = method === "shareSession" ? (args.shift() as AbortSignal | undefined) : undefined;
			const onChunk = method === "runBash" ? (args.pop() as (chunk: string) => void) : undefined;
			signal?.throwIfAborted();
			const cancel = () => worker.postMessage({ type: "cancel", id });
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				return await new Promise<T>((resolve, reject) => {
					const timer = setTimeout(() => {
						pending.delete(id);
						if (method === "shareSession") cancel();
						reject(Object.assign(new Error(`会话宿主请求超时：${method}`), { code: "session_host_timeout" }));
					}, CALL_TIMEOUT_MS);
					pending.set(id, { timer, resolve: resolve as (value: unknown) => void, reject, onChunk });
					try {
						worker.postMessage({ type: "call", id, method, args });
					} catch (error) {
						clearTimeout(timer);
						pending.delete(id);
						reject(error);
					}
				});
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		},
		onEvent(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getSnapshot(writeAccess) {
			if (!latestSnapshot) throw new Error("会话宿主尚未推送快照");
			return { ...latestSnapshot, writeAccess };
		},
		// live message 是低频读取（取得租约、巡检快照时），按需向宿主取一次并缓存。
		getLiveMessage() {
			return latestLiveMessage;
		},
		ownsSessionWriter: () => ownsWriter,
		isConnected() {
			return connected && !failure;
		},
		readSettings: () => call("listSettings"),
		refreshLiveMessage: async () => {
			latestLiveMessage = await call<LiveMessageBlocks | undefined>("getLiveMessage");
			return latestLiveMessage;
		},
		readSessionTree: () => call("getSessionTree"),
		readSessionInfo: () => call("getSessionInfo"),
		readForkMessages: () => call("listForkMessages"),
		readSubagents: () => call("listSubagents"),
		readSubagent: (agentId) => call("readSubagent", agentId),
		completeText: (text, cursor) => call("getCompletions", text, cursor),
		renderRichText: (request) => call("renderRichText", request),
		dispose() {
			disposal ??= close();
			return disposal;
		},
	};
	return host;
}
