// 主线程侧的会话门面：把 worker 承载的会话映射成 RuntimeSession。
// 同步读取走快照缓存，其余命令走宿主调用；未映射的成员保持缺省，让调用方走既有降级路径，
// 不用抛错冒充“支持”。
import type {
	CompletionResult,
	SessionInfoResult,
	SessionStateSnapshot,
	SessionTreeNode,
	SettingSummary,
	SubagentSnapshot,
} from "@lystar/code-web-protocol";
import type { SessionHost } from "./session-host-client.ts";
import type { RuntimeEvent, RuntimeSession } from "./types.ts";

export function createHostedSession(host: SessionHost): RuntimeSession {
	const call = host.call.bind(host);
	// 同步读取成员在 worker 边界上没有等价实现：service 会优先取 *Async 变体，
	// 真被调用说明有调用点没走异步入口，直接报错而不是返回陈旧数据。
	const syncUnsupported = (name: string) => (): never => {
		throw Object.assign(new Error(`会话宿主不支持同步读取：${name}`), { code: "session_host_sync_unsupported" });
	};
	const session: RuntimeSession = {
		sessionPath: host.sessionPath,
		isConnected: () => host.isConnected(),
		ownsSessionWriter: () => host.ownsSessionWriter(),
		getReadState: () => host.getSnapshot("available"),
		getSnapshot: (writeAccess: SessionStateSnapshot["writeAccess"]) => host.getSnapshot(writeAccess),
		// 异步读取：service 会优先取 *Async 变体。
		listSettingsAsync: () => call<SettingSummary[]>("listSettings"),
		getSessionTreeAsync: () => call<SessionTreeNode[]>("getSessionTree"),
		getSessionInfoAsync: () => call<SessionInfoResult>("getSessionInfo"),
		listForkMessagesAsync: () => call<Array<{ entryId: string; text: string }>>("listForkMessages"),
		listSubagentsAsync: () => call<SubagentSnapshot[]>("listSubagents"),
		readSubagentAsync: (agentId: string) =>
			call<{ transcript?: SubagentSnapshot; live?: SubagentSnapshot }>("readSubagent", agentId),
		getLastAssistantTextAsync: () => call<string | undefined>("getLastAssistantText"),
		// 命令：一次性 RPC。
		prompt: (text, images, queueId) => call<void>("prompt", text, images, queueId),
		promptWithOrigin: (text, images, options) => call("promptWithOrigin", text, images, options),
		getTurnResultAsync: (turnId) => call("getTurnResultAsync", turnId),
		activateExtensionLifecycle: () => call<void>("activateExtensionLifecycle"),
		steer: (text, images, queueId) => call<void>("steer", text, images, queueId),
		followUp: (text, images, queueId) => call<void>("followUp", text, images, queueId),
		abort: () => call<void>("abort"),
		compact: (customInstructions) => call<void>("compact", customInstructions),
		rename: (name) => call<void>("rename", name),
		setModel: (model) => call<void>("setModel", model),
		setThinkingLevel: (level) => call<void>("setThinkingLevel", level),
		setFastMode: (enabled) => call<void>("setFastMode", enabled),
		cycleModel: (direction) => call<{ changed: boolean; isScoped: boolean }>("cycleModel", direction),
		cycleThinkingLevel: () => call<{ changed: boolean; supported: boolean }>("cycleThinkingLevel"),
		reloadResources: () => call<void>("reloadResources"),
		setSetting: (id, value) => call<{ setting: SettingSummary; requiresRestart: boolean }>("setSetting", id, value),
		queueAction: (queueId, action) => call<void>("queueAction", queueId, action),
		clearQueue: () => call<{ steering: string[]; followUp: string[] }>("clearQueue"),
		navigateSessionTree: (entryId, summarize) =>
			call<{ editorText?: string; cancelled: boolean; newLeafId?: string }>(
				"navigateSessionTree",
				entryId,
				summarize,
			),
		setEntryLabel: (entryId, label) => call<void>("setEntryLabel", entryId, label),
		abortSubagent: (agentId) => call<void>("abortSubagent", agentId),
		continueSubagent: (agentId, text) => call<void>("continueSubagent", agentId, text),
		runBash: (command, excludeFromContext, onChunk) => call<never>("runBash", command, excludeFromContext, onChunk),
		listSettings: syncUnsupported("listSettings"),
		getSessionTree: syncUnsupported("getSessionTree"),
		getSessionInfo: syncUnsupported("getSessionInfo"),
		listForkMessages: syncUnsupported("listForkMessages"),
		listSubagents: syncUnsupported("listSubagents"),
		readSubagent: syncUnsupported("readSubagent"),
		getLastAssistantText: syncUnsupported("getLastAssistantText"),
		// live message 由宿主按需重算后缓存；同步读取返回最近一次结果。
		getLiveMessage: () => host.getLiveMessage(),
		readLiveMessage: async () => {
			await host.refreshLiveMessage();
		},
		updateCollaborationWorkspace: (workspace) => call<void>("updateCollaborationWorkspace", workspace),
		recordCollaborationResult: (result) => call<void>("recordCollaborationResult", result),
		// 诊断数据缺失是可见的，不为此阻断端点。
		getToolRecoveryDiagnostics: () => undefined,
		exportSession: (outputPath?: string) => call<{ path: string }>("exportSession", outputPath),
		importSession: (inputPath: string, cwdOverride?: string) =>
			call<{ cancelled: boolean; sessionPath?: string }>("importSession", inputPath, cwdOverride),
		shareSession: (signal?: AbortSignal) => call<{ previewUrl: string; gistUrl: string }>("shareSession", signal),
		fork: (entryId: string, position?: "before" | "at") =>
			call<{ sessionPath: string; selectedText?: string }>("fork", entryId, position),
		getCompletions: (text: string, cursor: number) =>
			call<CompletionResult | undefined>("getCompletions", text, cursor),
		onEvent: (listener: (event: RuntimeEvent) => void) => host.onEvent(listener),
		dispose: () => host.dispose(),
	};
	return session;
}
