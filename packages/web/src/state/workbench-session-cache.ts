import type { GatewayEvent } from "../types.ts";
import { webApi } from "../adapters/host-protocol/api.ts";
import type { WorkbenchState } from "./workbench-types.ts";

export type SessionDetailCache = Pick<
	WorkbenchState,
	| "session"
	| "lease"
	| "readOnly"
	| "sessionReady"
	| "subagents"
	| "subagentViews"
	| "transcript"
	| "agentSteps"
	| "settledTurns"
	| "transcriptPageLoaded"
	| "displayedResultRevision"
	| "transcriptGeneration"
	| "transcriptRevision"
	| "transcriptLeafId"
	| "previousCursor"
	| "previousCursorLeafId"
	| "toolActivityEpoch"
	| "toolActivityRevision"
	| "hasMorePrevious"
	| "liveTools"
	| "liveSteps"
	| "liveTurnItems"
	| "liveTurnId"
	| "liveTurnStartRevision"
	| "liveTurnActive"
	| "lastOutputSpeed"
	| "liveCompaction"
	| "pendingUserPrompts"
	| "promptSendTimes"
	| "queuedUserPrompts"
	| "statusText"
>;

export function sessionDetailCacheFromState(state: WorkbenchState): SessionDetailCache {
	return {
		session: state.session,
		lease: state.lease,
		readOnly: state.readOnly,
		sessionReady: state.sessionReady,
		subagents: state.subagents,
		subagentViews: state.subagentViews,
		transcript: state.transcript,
		agentSteps: state.agentSteps,
		settledTurns: state.settledTurns,
		transcriptPageLoaded: state.transcriptPageLoaded,
		displayedResultRevision: state.displayedResultRevision,
		transcriptGeneration: state.transcriptGeneration,
		transcriptRevision: state.transcriptRevision,
		transcriptLeafId: state.transcriptLeafId,
		previousCursor: state.previousCursor,
		previousCursorLeafId: state.previousCursorLeafId,
		toolActivityEpoch: state.toolActivityEpoch,
		toolActivityRevision: state.toolActivityRevision,
		hasMorePrevious: state.hasMorePrevious,
		liveTools: state.liveTools,
		liveSteps: state.liveSteps,
		liveTurnItems: state.liveTurnItems,
		liveTurnId: state.liveTurnId,
		liveTurnStartRevision: state.liveTurnStartRevision,
		liveTurnActive: state.liveTurnActive,
		lastOutputSpeed: state.lastOutputSpeed,
		liveCompaction: state.liveCompaction,
		pendingUserPrompts: state.pendingUserPrompts,
		promptSendTimes: state.promptSendTimes,
		queuedUserPrompts: state.queuedUserPrompts,
		statusText: state.statusText,
	};
}

// 详情、渲染、滚动和展开状态共用数量上限，详情和渲染仍各自受字节预算约束。
export const SESSION_DETAIL_CACHE_LIMIT = 10;
export const SESSION_DETAIL_CACHE_BYTES_LIMIT = 24 * 1024 * 1024;

// 超出预算后使用已有的快照恢复路径，避免切换时同步重放整轮工具事件。
const MAX_REPLAY_EVENTS = 48;
const MAX_REPLAY_BYTES = 512 * 1024;
const transcriptSizes = new WeakMap<SessionDetailCache["transcript"], number>();

export type CachedSessionDetail = {
	detail: SessionDetailCache;
	bytes: number;
	detailBytes: number;
	subscription?: { socket: WebSocket; seq: number; idle?: boolean };
	idleTimer?: number;
	pendingEvents: GatewayEvent[];
};

// 只短时保留最近两个空闲 Worker，历史窗口仍使用独立的数量和字节预算。
const IDLE_SESSION_LIMIT = 2;
const IDLE_SESSION_MS = 90_000;
const releases = new Map<string, Promise<void>>();

export function releaseIdleSession(sessionId: string): void {
	if (releases.has(sessionId)) return;
	const pending = webApi.release(sessionId).catch(() => {}).finally(() => releases.delete(sessionId));
	releases.set(sessionId, pending);
}

export function pendingSessionRelease(sessionId: string): Promise<void> | undefined {
	return releases.get(sessionId);
}

export function invalidateCachedSessionSubscription(
	sessionId: string,
	entry: CachedSessionDetail,
	unsubscribe = true,
): void {
	if (entry.idleTimer !== undefined) window.clearTimeout(entry.idleTimer);
	entry.idleTimer = undefined;
	const socket = entry.subscription?.socket;
	if (unsubscribe && entry.subscription?.idle && socket?.readyState === WebSocket.OPEN) releaseIdleSession(sessionId);
	if (unsubscribe && socket?.readyState === WebSocket.OPEN) webApi.unsubscribeSession(socket, sessionId);
	entry.subscription = undefined;
	entry.pendingEvents = [];
	entry.bytes = entry.detailBytes;
}

function trimSessionDetailCache(cache: Map<string, CachedSessionDetail>): void {
	let totalBytes = 0;
	for (const entry of cache.values()) totalBytes += entry.bytes;
	while (cache.size > SESSION_DETAIL_CACHE_LIMIT || totalBytes > SESSION_DETAIL_CACHE_BYTES_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		const removed = cache.get(oldest);
		cache.delete(oldest);
		totalBytes -= removed?.bytes ?? 0;
		if (removed) invalidateCachedSessionSubscription(oldest, removed);
	}
}

export function cacheSessionEvent(
	cache: Map<string, CachedSessionDetail>,
	sessionId: string,
	event: GatewayEvent,
): void {
	const entry = cache.get(sessionId);
	if (!entry?.subscription) return;
	if ("seq" in event && typeof event.seq === "number") {
		if (event.seq <= entry.subscription.seq) return;
		if (event.seq !== entry.subscription.seq + 1) {
			invalidateCachedSessionSubscription(sessionId, entry);
			return;
		}
		entry.subscription.seq = event.seq;
	}
	const previous = entry.pendingEvents.at(-1);
	if (event.type === "session_progress" && previous?.type === "session_progress" &&
		(event.progress.type === "assistant_delta" || event.progress.type === "thinking_delta") &&
		previous.progress.type === event.progress.type && previous.progress.stepId === event.progress.stepId &&
		previous.progress.blockId === event.progress.blockId) {
		entry.pendingEvents[entry.pendingEvents.length - 1] = {
			...event, progress: { ...event.progress, text: previous.progress.text + event.progress.text },
		};
		entry.bytes += event.progress.text.length * 2;
	} else {
		entry.pendingEvents.push(event);
		entry.bytes += approximateValueBytes(event);
	}
	if (entry.pendingEvents.length > MAX_REPLAY_EVENTS || entry.bytes - entry.detailBytes > MAX_REPLAY_BYTES ||
		entry.bytes > SESSION_DETAIL_CACHE_BYTES_LIMIT) {
		invalidateCachedSessionSubscription(sessionId, entry);
		return;
	}
	trimSessionDetailCache(cache);
}

export function approximateValueBytes(value: unknown, seen = new WeakSet<object>(), depth = 0): number {
	if (typeof value === "string") return value.length * 2;
	if (typeof value === "number" || typeof value === "bigint") return 8;
	if (typeof value === "boolean") return 4;
	if (!value || typeof value !== "object") return 0;
	if (seen.has(value) || depth > 12) return 0;
	seen.add(value);
	if (Array.isArray(value)) {
		return 24 + value.reduce((total, item) => total + approximateValueBytes(item, seen, depth + 1), 0);
	}
	let bytes = 48;
	const record = value as Record<string, unknown>;
	for (const key in record) {
		if (Object.hasOwn(record, key)) bytes += key.length * 2 + approximateValueBytes(record[key], seen, depth + 1);
	}
	return bytes;
}

export function cacheSessionDetail(
	cache: Map<string, CachedSessionDetail>,
	sessionId: string,
	detail: SessionDetailCache,
	subscription?: CachedSessionDetail["subscription"],
	selectedSessionId?: string,
): void {
	cache.delete(sessionId);
	const { transcript, ...rest } = detail;
	let transcriptBytes = transcriptSizes.get(transcript);
	if (transcriptBytes === undefined) {
		transcriptBytes = approximateValueBytes(transcript);
		transcriptSizes.set(transcript, transcriptBytes);
	}
	const detailBytes = transcriptBytes + approximateValueBytes(rest);
	const entry: CachedSessionDetail = { detail, bytes: detailBytes, detailBytes, subscription, pendingEvents: [] };
	// 单条放不下时直接退订，不能先把其他会话全部淘汰再淘汰自己。
	if (detailBytes > SESSION_DETAIL_CACHE_BYTES_LIMIT) {
		invalidateCachedSessionSubscription(sessionId, entry);
		return;
	}
	cache.set(sessionId, entry);
	trimSessionDetailCache(cache);
	if (!entry.subscription?.idle) return;
	const timer = window.setTimeout(() => {
		const current = cache.get(sessionId);
		if (current?.idleTimer === timer) invalidateCachedSessionSubscription(sessionId, current);
	}, IDLE_SESSION_MS);
	entry.idleTimer = timer;
	// 保存旧页时，目标页还没接回自己的订阅，不占后台名额。
	const idle = [...cache].filter(([id, cached]) => id !== selectedSessionId && cached.subscription?.idle);
	for (const [id, cached] of idle.slice(0, -IDLE_SESSION_LIMIT)) invalidateCachedSessionSubscription(id, cached);
}

export function readCachedSessionDetail(
	cache: Map<string, CachedSessionDetail>,
	sessionId: string,
): SessionDetailCache | undefined {
	const entry = cache.get(sessionId);
	if (!entry) return undefined;
	cache.delete(sessionId);
	cache.set(sessionId, entry);
	return entry.detail;
}
