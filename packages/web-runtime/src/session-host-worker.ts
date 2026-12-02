// 会话宿主线程入口：一个 worker 只承载一个会话，主线程通过 MessagePort 收发命令、事件与交互请求。
// 会话对象、扩展实例、工具执行都留在本线程，任何同步 IO 只阻塞自己。
import { type MessagePort, parentPort, workerData } from "node:worker_threads";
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
import type { RuntimeSession, UiRequest } from "./types.ts";

if (!parentPort) throw new Error("会话宿主线程缺少通信端口");
const port: MessagePort = parentPort;

const options = workerData as SessionHostOptions;
const pendingUiRequests = new Map<number, (message: SessionHostUiResponseMessage) => void>();
let nextUiRequestId = 1;

// 交互请求必须能跨线程等待浏览器回答；超时与取消由请求自带的时间约束决定。
function requestUserInput(request: UiRequest): Promise<{
	value?: unknown;
	confirmed?: boolean;
	cancelled?: boolean;
}> {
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
			reject(new Error("交互请求已取消"));
		};
		pendingUiRequests.set(id, (message) => {
			settle();
			if (message.failure) reject(fromSessionHostFailure(message.failure));
			else resolve(message.response ?? { cancelled: true });
		});
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		if (request.timeoutMs !== undefined)
			timer = setTimeout(() => {
				settle();
				resolve({ cancelled: true });
			}, request.timeoutMs);
		port.postMessage({ type: "ui_request", id, request: serializable } satisfies SessionHostUiRequestMessage);
	});
}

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
	adapter = new CodingAgentRuntimeAdapter({ agentDir: options.agentDir });
	phase("adapter_create", adapterStartedAt);
	const openStartedAt = performance.now();
	session = await adapter.openSession(options.sessionPath, (request) => requestUserInput(request) as never);
	phase("session_open", openStartedAt);
	if (disposed) {
		await session.dispose();
		return;
	}
	session.onEvent((event) => port.postMessage({ type: "event", event } satisfies SessionHostMessage));
	// 先给基线快照再 ready：主线程的 getSnapshot 依赖它，顺序反了首个读取就会落空。
	port.postMessage({
		type: "event",
		event: { type: "state_changed", payload: session.getSnapshot("owned") as never },
	} satisfies SessionHostMessage);
	port.postMessage({ type: "ready", sessionPath: session.sessionPath } satisfies SessionHostMessage);
}

port.on("message", (message: SessionHostMessage) => {
	if (message.type === "ui_response") {
		pendingUiRequests.get(message.id)?.(message);
		return;
	}
	if (message.type === "dispose") {
		disposed = true;
		void (async () => {
			try {
				await session?.dispose();
				await adapter?.dispose();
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
	void Promise.resolve()
		.then(() => target[method]!.apply(session, args))
		.then((value) => port.postMessage({ type: "result", id, value: value ?? null } satisfies SessionHostMessage))
		.catch((error: unknown) =>
			port.postMessage({ type: "error", id, failure: toSessionHostFailure(error) } satisfies SessionHostMessage),
		);
});

void start().catch((error: unknown) => {
	reportFatal(error);
	port.close();
});
