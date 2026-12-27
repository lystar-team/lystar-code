// 会话宿主线程入口：一个 worker 只承载一个会话，主线程通过 MessagePort 收发命令、事件与交互请求。
// 会话对象、扩展实例、工具执行都留在本线程，任何同步 IO 只阻塞自己。
import { MessageChannel, type MessagePort, parentPort, workerData } from "node:worker_threads";
import type { SessionCoordinator } from "@earendil-works/pi-coding-agent/core";
import { CodingAgentRuntimeAdapter } from "./runtime-adapter.ts";
import {
	fromSessionHostFailure,
	isSessionHostCallMethod,
	type SessionHostMessage,
	type SessionHostOptions,
	type SessionHostUiRequestMessage,
	type SessionHostUiResponseMessage,
	toSessionHostFailure,
} from "./session-host-protocol.ts";
import type { RuntimeSession, UiRequest, UiRequestHandler } from "./types.ts";

if (!parentPort) throw new Error("会话宿主线程缺少通信端口");
const port: MessagePort = parentPort;

const options = workerData as SessionHostOptions;
const pendingUiRequests = new Map<number, (message: SessionHostUiResponseMessage) => void>();
let nextUiRequestId = 1;

// 交互请求必须能跨线程等待浏览器回答；超时与取消由请求自带的时间约束决定。
function requestUserInput(request: UiRequest): ReturnType<UiRequestHandler> {
	if (disposed || request.signal?.aborted) return Promise.resolve({ cancelled: true });
	const id = nextUiRequestId++;
	const { signal, ...serializable } = request;
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = () => {
			pendingUiRequests.delete(id);
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			settle();
			port.postMessage({ type: "ui_cancel", id } satisfies SessionHostMessage);
			resolve({ cancelled: true });
		};
		pendingUiRequests.set(id, (message) => {
			settle();
			if (message.failure) reject(fromSessionHostFailure(message.failure));
			else resolve(message.response ?? { cancelled: true });
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		if (request.timeoutMs !== undefined) timer = setTimeout(onAbort, request.timeoutMs);
		port.postMessage({ type: "ui_request", id, request: serializable } satisfies SessionHostUiRequestMessage);
	});
}

// One reply port per collaboration operation keeps progress and cancellation scoped to that call.
function coordinatorRequest<T>(scope: "session" | "room", method: string, options: object): Promise<T> {
	const { signal, onProgress, ...input } = options as { signal?: AbortSignal; onProgress?: (value: unknown) => void };
	signal?.throwIfAborted();
	const { port1, port2 } = new MessageChannel();
	const cancel = () => port1.postMessage("cancel");
	signal?.addEventListener("abort", cancel, { once: true });
	return new Promise<T>((resolve, reject) => {
		port1.once("close", () => reject(new Error("协作连接已关闭")));
		port1.on("message", (message) => {
			if ("progress" in message) onProgress?.(message.progress);
			else if (message.failure) reject(fromSessionHostFailure(message.failure));
			else resolve(message.result);
		});
		port.postMessage({ type: "coordinate", scope, method, input, port: port2 }, [port2]);
	}).finally(() => {
		signal?.removeEventListener("abort", cancel);
		port1.close();
	});
}
const coordinator: SessionCoordinator = {
	create: (input) => coordinatorRequest("session", "create", input),
	send: (input) => coordinatorRequest("session", "send", input),
	wait: (input) => coordinatorRequest("session", "wait", input),
	list: (input) => coordinatorRequest("session", "list", input),
	profiles: (input) => coordinatorRequest("session", "profiles", input),
	stop: (input) => coordinatorRequest("session", "stop", input),
	accept: (input) => coordinatorRequest("session", "accept", input),
	workspaces: (input) => coordinatorRequest("session", "workspaces", input),
	room: {
		create: (input) => coordinatorRequest("room", "create", input),
		join: (input) => coordinatorRequest("room", "join", input),
		leave: (input) => coordinatorRequest("room", "leave", input),
		rename: (input) => coordinatorRequest("room", "rename", input),
		list: (input) => coordinatorRequest("room", "list", input),
		listAll: (input) => coordinatorRequest("room", "listAll", input),
		send: (input) => coordinatorRequest("room", "send", input),
		read: (input) => coordinatorRequest("room", "read", input),
		taskCreate: (input) => coordinatorRequest("room", "taskCreate", input),
		taskList: (input) => coordinatorRequest("room", "taskList", input),
		taskClaim: (input) => coordinatorRequest("room", "taskClaim", input),
		taskUpdate: (input) => coordinatorRequest("room", "taskUpdate", input),
		taskEdit: (input) => coordinatorRequest("room", "taskEdit", input),
		taskComment: (input) => coordinatorRequest("room", "taskComment", input),
	},
};
const shareRequests = new Map<number, AbortController>();
let session: RuntimeSession | undefined;
let adapter: CodingAgentRuntimeAdapter | undefined;
let disposed = false;

function reportFatal(error: unknown): void {
	port.postMessage({ type: "fatal", failure: toSessionHostFailure(error) } satisfies SessionHostMessage);
}

// 宿主冷启动耗时（适配器构造 / 会话打开）落到 stderr，供打包后定位慢在哪里。
function phase(label: string, startedAt: number): void {
	process.stderr.write(
		`${JSON.stringify({ event: "session_host_phase", label, ms: Math.round(performance.now() - startedAt) })}\n`,
	);
}

async function start(): Promise<void> {
	const adapterStartedAt = performance.now();
	adapter = new CodingAgentRuntimeAdapter({ agentDir: options.agentDir, sessionCoordinator: coordinator });
	phase("adapter_create", adapterStartedAt);
	const openStartedAt = performance.now();
	session = await adapter.openSession(options.sessionPath, requestUserInput, {
		deferExtensionLifecycle: options.deferExtensionLifecycle,
	});
	phase("session_open", openStartedAt);
	if (disposed) return;
	session.onEvent((event) => port.postMessage({ type: "event", event } satisfies SessionHostMessage));
	// 先给基线快照再 ready：主线程的 getSnapshot 依赖它，顺序反了首个读取就会落空。
	port.postMessage({
		type: "event",
		event: { type: "state_changed", payload: session.getSnapshot("owned") as never },
	} satisfies SessionHostMessage);
	port.postMessage({
		type: "ready",
		sessionPath: session.sessionPath,
		ownsWriter: session.ownsSessionWriter?.() === true,
	} satisfies SessionHostMessage);
}

port.on("message", (message: SessionHostMessage) => {
	if (message.type === "ui_response") {
		pendingUiRequests.get(message.id)?.(message);
		return;
	}
	if (message.type === "dispose") {
		disposed = true;
		for (const controller of shareRequests.values()) controller.abort();
		for (const [id, respond] of pendingUiRequests)
			respond({ type: "ui_response", id, response: { cancelled: true } });
		void (async () => {
			try {
				// 初始化可能刚拿到写锁，等它完成再确认释放，避免主线程过早强杀。
				await startup;
				try {
					await session?.dispose();
				} finally {
					await adapter?.dispose();
				}
				port.postMessage({ type: "result", id: message.id, value: null } satisfies SessionHostMessage);
			} catch (error) {
				port.postMessage({
					type: "error",
					id: message.id,
					failure: toSessionHostFailure(error),
				} satisfies SessionHostMessage);
			} finally {
				port.close();
			}
		})();
		return;
	}
	if (message.type === "cancel") {
		shareRequests.get(message.id)?.abort();
		return;
	}
	if (message.type !== "call") return;
	const { id, method, args } = message;
	const target = session as unknown as Record<string, ((...callArgs: unknown[]) => unknown) | undefined>;
	if (!isSessionHostCallMethod(method) || typeof target?.[method] !== "function") {
		port.postMessage({
			type: "error",
			id,
			failure: { code: "session_host_method_unsupported", message: `会话宿主不支持方法：${method}` },
		} satisfies SessionHostMessage);
		return;
	}
	if (method === "runBash")
		args.push((chunk: string) => port.postMessage({ type: "bash_chunk", id, chunk } satisfies SessionHostMessage));
	if (method === "shareSession") {
		const controller = new AbortController();
		shareRequests.set(id, controller);
		args.push(controller.signal);
	}
	void Promise.resolve()
		.then(() => target[method]!.apply(session, args))
		.then((value) => port.postMessage({ type: "result", id, value: value ?? null } satisfies SessionHostMessage))
		.catch((error: unknown) =>
			port.postMessage({ type: "error", id, failure: toSessionHostFailure(error) } satisfies SessionHostMessage),
		)
		.finally(() => shareRequests.delete(id));
});

const startup = start().catch((error: unknown) => {
	if (disposed) return;
	reportFatal(error);
	port.close();
});
