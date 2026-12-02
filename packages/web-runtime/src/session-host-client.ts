// 会话宿主的线程侧客户端：负责拉起 worker、配对请求与响应、转发事件与交互请求，
// 并在线程崩溃时让调用方看到一个明确的错误，而不是悬挂的 Promise。
import { Worker } from "node:worker_threads";
import type {
	SessionInfoResult,
	SessionStateSnapshot,
	SessionTreeNode,
	SettingSummary,
	SubagentSnapshot,
} from "@lystar/code-web-protocol";
import {
	fromSessionHostFailure,
	type SessionHostFailure,
	type SessionHostMessage,
	type SessionHostOptions,
	type SessionHostUiResponseMessage,
} from "./session-host-protocol.ts";
import type { LiveMessageBlocks, RichTextRenderRequest, RuntimeEvent, UiRequest } from "./types.ts";

/** 交互请求转交给网关侧处理；返回值必须与浏览器语义一致。 */
export type SessionHostUiHandler = (request: UiRequest) => Promise<{
	value?: unknown;
	confirmed?: boolean;
	cancelled?: boolean;
}>;

export interface SessionHost {
	readonly sessionPath: string;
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

export function createSessionHost(options: SessionHostOptions, onUiRequest: SessionHostUiHandler): SessionHost {
	const worker = new Worker(sessionHostWorkerSpecifier(), { workerData: options, stdout: false });
	const pending = new Map<number, PendingCall>();
	const timers = new Map<number, ReturnType<typeof setTimeout>>();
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

	const settleAll = (error: Error) => {
		for (const [id, entry] of pending) {
			const timer = timers.get(id);
			if (timer) clearTimeout(timer);
			entry.reject(error);
		}
		pending.clear();
		timers.clear();
	};

	worker.on("message", (message: SessionHostMessage) => {
		if (message.type === "ready") {
			clearTimeout(readyTimer);
			sessionPath = message.sessionPath;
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
		if (message.type === "ui_request") {
			void onUiRequest({ ...message.request, signal: undefined } as UiRequest)
				.then((response) => {
					worker.postMessage({
						type: "ui_response",
						id: message.id,
						response: response as SessionHostUiResponseMessage["response"],
					} satisfies SessionHostMessage);
				})
				.catch((error: unknown) =>
					worker.postMessage({
						type: "ui_response",
						id: message.id,
						failure: { message: error instanceof Error ? error.message : String(error) },
					} satisfies SessionHostMessage),
				);
			return;
		}
		if (message.type === "fatal") {
			failure = message.failure;
			rejectReady(fromSessionHostFailure(message.failure));
			settleAll(fromSessionHostFailure(message.failure));
			return;
		}
		const entry = pending.get(message.id);
		if (!entry) return;
		pending.delete(message.id);
		const timer = timers.get(message.id);
		if (timer) clearTimeout(timer);
		timers.delete(message.id);
		if (message.type === "result") {
			entry.resolve(message.value);
			return;
		}
		if (message.type === "error") entry.reject(fromSessionHostFailure(message.failure));
	});

	const onWorkerFailure = (error: Error) => {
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

	const host: SessionHost = {
		get sessionPath() {
			return sessionPath;
		},
		ready,
		async call<T>(method: string, ...args: unknown[]): Promise<T> {
			if (failure) throw fromSessionHostFailure(failure);
			await ready;
			const id = nextRequestId++;
			return await new Promise<T>((resolve, reject) => {
				pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
				timers.set(
					id,
					setTimeout(() => {
						pending.delete(id);
						timers.delete(id);
						reject(Object.assign(new Error(`会话宿主请求超时：${method}`), { code: "session_host_timeout" }));
					}, CALL_TIMEOUT_MS),
				);
				worker.postMessage({ type: "call", id, method, args });
			});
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
		async dispose(): Promise<void> {
			if (!failure) {
				const id = nextRequestId++;
				// 必须等宿主把写锁释放完再 terminate：提前杀线程会把 .lock 留在磁盘上，
				// 紧接着重开同一会话就会撞锁（release → acquire 竞态）。
				const closed = new Promise<void>((resolve) => {
					pending.set(id, { resolve: () => resolve(), reject: () => resolve() });
					worker.postMessage({ type: "dispose", id });
				});
				const timeout = new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, DISPOSE_TIMEOUT_MS);
					timer.unref?.();
				});
				await Promise.race([closed, timeout]);
				pending.clear();
			}
			await worker.terminate();
		},
	};
	return host;
}
