// 会话宿主线程的边界协议：主线程发命令，宿主回结果、运行时事件与交互请求。
// 只放行可结构化克隆的数据；会话对象本身不跨边界。
import type { MessagePort } from "node:worker_threads";
import type { SessionCoordinator } from "@earendil-works/pi-coding-agent/core";
import type { RuntimeEvent, UiRequest, UiRequestHandler } from "./types.ts";

export interface SessionHostOptions {
	sessionPath: string;
	agentDir: string;
	deferExtensionLifecycle?: boolean;
}

export interface SessionHostFailure {
	code?: string;
	message: string;
	stack?: string;
}

export interface SessionHostCallMessage {
	type: "call";
	id: number;
	method: string;
	args: unknown[];
}

export interface SessionHostCancelMessage {
	type: "cancel";
	id: number;
}

export interface SessionHostDisposeMessage {
	type: "dispose";
	id: number;
}

export type SessionHostRequest = SessionHostCallMessage | SessionHostCancelMessage | SessionHostDisposeMessage;

export interface SessionHostReadyMessage {
	type: "ready";
	sessionPath: string;
	ownsWriter: boolean;
}

export interface SessionHostResultMessage {
	type: "result";
	id: number;
	value: unknown;
}

export interface SessionHostErrorMessage {
	type: "error";
	id: number;
	failure: SessionHostFailure;
}

export interface SessionHostEventMessage {
	type: "event";
	event: RuntimeEvent;
}

export interface SessionHostUiRequestMessage {
	type: "ui_request";
	id: number;
	request: Omit<UiRequest, "signal">;
}

export interface SessionHostUiResponseMessage {
	type: "ui_response";
	id: number;
	response?: Awaited<ReturnType<UiRequestHandler>>;
	failure?: SessionHostFailure;
}

export interface SessionHostFatalMessage {
	type: "fatal";
	failure: SessionHostFailure;
}

export type CoordinatorCall = {
	type: "coordinate";
	port: MessagePort;
	input: object;
} & (
	| { scope: "room"; method: keyof SessionCoordinator["room"] }
	| { scope: "session"; method: Exclude<keyof SessionCoordinator, "room"> }
);

export type SessionHostMessage =
	| CoordinatorCall
	| { type: "bash_chunk"; id: number; chunk: string }
	| SessionHostRequest
	| SessionHostReadyMessage
	| SessionHostResultMessage
	| SessionHostErrorMessage
	| SessionHostEventMessage
	| { type: "ui_cancel"; id: number }
	| SessionHostUiRequestMessage
	| SessionHostUiResponseMessage
	| SessionHostFatalMessage;

/**
 * S1 只放行不需要跨帧一致性的会话命令；同步读取（getSnapshot 等）留在主线程，
 * 由 S2 用快照缓存替换，不能靠一次 RPC 冒充同步。
 */
export const SESSION_HOST_CALL_METHODS = [
	"prompt",
	"promptWithOrigin",
	"getTurnResultAsync",
	"activateExtensionLifecycle",
	"steer",
	"followUp",
	"abort",
	"compact",
	"rename",
	"setModel",
	"setThinkingLevel",
	"setFastMode",
	"reloadResources",
	"getLastAssistantText",
	// 同步读取成员的宿主侧实现：主线程以 async 调用，或由缓存视图提供。
	"listSettings",
	"getSessionTree",
	"getSessionInfo",
	"listForkMessages",
	"listSubagents",
	"readSubagent",
	"getCompletions",
	"renderRichText",
	"exportSession",
	"importSession",
	"shareSession",
	"fork",
	"setSetting",
	"setEntryLabel",
	"navigateSessionTree",
	"abortSubagent",
	"continueSubagent",
	"queueAction",
	"clearQueue",
	"cycleModel",
	"cycleThinkingLevel",
	"runBash",
	"getLiveMessage",
	"readLiveMessage",
	"updateCollaborationWorkspace",
	"recordCollaborationResult",
] as const;

export type SessionHostCallMethod = (typeof SESSION_HOST_CALL_METHODS)[number];

const CALL_METHODS: ReadonlySet<string> = new Set(SESSION_HOST_CALL_METHODS);

export function isSessionHostCallMethod(method: string): method is SessionHostCallMethod {
	return CALL_METHODS.has(method);
}

export function toSessionHostFailure(error: unknown): SessionHostFailure {
	if (error instanceof Error) {
		const code = (error as NodeJS.ErrnoException).code;
		return {
			...(typeof code === "string" ? { code } : {}),
			message: error.message,
			...(error.stack ? { stack: error.stack } : {}),
		};
	}
	return { message: String(error) };
}

export function fromSessionHostFailure(failure: SessionHostFailure): Error {
	const error = new Error(failure.message) as NodeJS.ErrnoException;
	if (failure.code) error.code = failure.code;
	if (failure.stack) error.stack = failure.stack;
	return error;
}
