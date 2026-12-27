import { startTransition, useCallback, useRef } from "react";
import type { SessionProgress } from "@lystar/code-web-protocol";
import { webApi } from "../adapters/host-protocol/api.ts";
import { recordBrowserDiagnostic } from "../lib/browser-diagnostics.ts";
import { notifySettledTurn } from "../lib/turn-notification.ts";
import type {
	GatewayEvent,
	ProjectGroup,
	UiRequestEvent,
	WebLease,
	WebOperation,
	WebProject,
} from "../types.ts";
import {
	hasActiveSessionSnapshot,
	hasActiveSessionWork,
	reconcileCommittedTurn,
	reconcilePendingUserPrompts,
} from "./chat-lifecycle.ts";
import { reconcileCompactionState } from "./compaction-state.ts";
import {
	connectionStateAfterHostUpdate,
	connectionStateAfterSessionSubscription,
} from "./connection-recovery.ts";
import {
	isOlderSessionSnapshot,
	isSameSessionSnapshot,
	needsTranscriptRefreshForCommit,
	runtimeHistoryChanged,
} from "./session-sync.ts";
import { agentStepIndexChanged, mergeAgentStepIndex } from "./session-timeline.ts";
import {
	restoreLiveMessage,
	applySubagentProgress,
	createSubagentConversationState,
	mergeSubagentSnapshots,
	reconcileLiveUserPrompts,
	restoreRuntimeActivities,
	withPromptSendTimes,
} from "./workbench-live-state.ts";
import { useWorkbenchProgressActions } from "./workbench-progress-actions.ts";
import {
	ACTIVE_OPERATION_STATUSES,
	TERMINAL_OPERATION_STATUSES,
	browserNetworkOnline,
	changedFilePaths,
	errorMessage,
	eventIsObject,
	operationForSessionSnapshot,
	mergeProjectSessions,
	sessionActivityFromProgress,
	shouldRefreshCompletedTurn,
	updateSessionActivity,
	updateSessionSummaryName,
} from "./workbench-state.ts";
import {

	cacheSessionEvent,
	invalidateCachedSessionSubscription,
	type CachedSessionDetail,
} from "./workbench-session-cache.ts";
import {
	mergeTranscriptEntries,
	mergeTranscriptPage,
	transcriptRenderIdOverrides,
} from "./transcript-state.ts";
import type {
	LiveTurnItem,
	ShowToast,
	WorkbenchState,
} from "./workbench-types.ts";
import { applySessionResult, sessionResultRevision } from "./session-result-state.ts";

import { applyWorkspaceSnapshot } from "./workspace-state.ts";
type StateRef = { current: WorkbenchState };
type StateUpdate = WorkbenchState | ((current: WorkbenchState) => WorkbenchState);
type UpdateState = (update: StateUpdate) => WorkbenchState;
type Ref<T> = { current: T };
type LiveTextProgress = Extract<SessionProgress, { type: "assistant_delta" | "thinking_delta" }>;
type PendingTextProgress = { selection: number; sessionId: string; progress: LiveTextProgress };
type SessionSubscriptionResult = "ready" | "gap" | "timeout" | "closed";
type SessionSubscriptionWaiter = {
	resolve: (result: SessionSubscriptionResult) => void;
	timeoutId: number;
	selection?: number;
};
const SESSION_SUBSCRIPTION_RETRY_MS = 1500;
const SESSION_SUBSCRIPTION_TIMEOUT_MS = 15_000;
const MAX_HANDLED_NOTIFY_IDS = 256;

export interface WorkbenchStreamActionsContext {
	stateRef: StateRef;
	updateState: UpdateState;
	showToast: ShowToast;
	applyBootstrap: (data: {
		workspaceRevision: number;
		projects: WebProject[];
		projectGroups: ProjectGroup[];
		capabilities: readonly string[];
		connection: { connected: boolean; host: string; productVersion?: string };
		pendingUiRequests: UiRequestEvent[];
		operations: WebOperation[];
		leases?: Array<{ sessionId: string; lease: WebLease }>;
	}) => void;
	refreshBootstrap: () => Promise<void>;
	refreshProjectSessions: (projectId: string) => Promise<void>;
	loadTranscript: (sessionId?: string, cursor?: string, deferCommit?: boolean) => Promise<void>;
	loadSessionOperations: (sessionId: string) => Promise<void>;
	loadSessionSnapshot: (sessionId: string) => Promise<void>;
	loadSubagents: (sessionId?: string) => Promise<void>;
	refreshProjectFilesRef: Ref<(paths: readonly string[]) => Promise<void>>;
	refreshModelOptionsRef: Ref<() => Promise<void>>;
	refreshModelSettingsRef: Ref<() => Promise<void>>;
	selectionRef: Ref<number>;
	selectionInFlightRef: Ref<string | undefined>;
	socketRef: Ref<WebSocket | undefined>;
	reconnectAttemptRef: Ref<number>;
	liveToolBatchRef: Ref<number>;
	liveTurnItemRef: Ref<number>;
	pendingTextProgressRef: Ref<PendingTextProgress[]>;
	pendingTextFrameRef: Ref<number | undefined>;
	pendingTextTimeoutRef: Ref<number | undefined>;
	transcriptTimerRef: Ref<number | undefined>;
	sessionDetailCacheRef: Ref<Map<string, CachedSessionDetail>>;
	sessionDetailSeqRef: Ref<Map<string, number>>;
	scheduleSubagentTranscriptRefresh: (agentId: string, sessionId?: string) => void;
	sessionSubscriptionWaitersRef: Ref<Map<string, Set<SessionSubscriptionWaiter>>>;
	handledNotifyIdsRef: Ref<Set<string>>;
}

export function useWorkbenchStreamActions({
	stateRef,
	updateState,
	showToast,
	applyBootstrap,
	refreshBootstrap,
	refreshProjectSessions,
	loadTranscript,
	loadSessionOperations,
	loadSessionSnapshot,
	loadSubagents,
	refreshProjectFilesRef,
	refreshModelOptionsRef,
	refreshModelSettingsRef,
	selectionRef,
	selectionInFlightRef,
	socketRef,
	reconnectAttemptRef,
	liveToolBatchRef,
	liveTurnItemRef,
	pendingTextProgressRef,
	pendingTextFrameRef,
	pendingTextTimeoutRef,
	transcriptTimerRef,
	sessionDetailCacheRef,
	sessionDetailSeqRef,
	scheduleSubagentTranscriptRefresh,
	sessionSubscriptionWaitersRef,
	handledNotifyIdsRef,
}: WorkbenchStreamActionsContext) {
	const gapRecoveryRef = useRef(new Map<string, Promise<unknown>>());
	const lastSubscriptionAckRef = useRef<{ sessionId: string; socket?: WebSocket; selection: number; seq: number; gap: boolean }>(undefined);
	const scheduleTranscriptRefresh = useCallback(
		(sessionId = stateRef.current.sessionId) => {
			if (!sessionId) return;
			if (transcriptTimerRef.current) window.clearTimeout(transcriptTimerRef.current);
			transcriptTimerRef.current = window.setTimeout(() => {
				transcriptTimerRef.current = undefined;
				void loadTranscript(sessionId).catch((error) => showToast(errorMessage(error), "error"));
			}, 140);
		},
		[loadTranscript, showToast],
	);

	const cancelScheduledTranscriptRefresh = useCallback((sessionId: string) => {
		if (stateRef.current.sessionId !== sessionId) return;
		if (transcriptTimerRef.current) {
			window.clearTimeout(transcriptTimerRef.current);
			transcriptTimerRef.current = undefined;
		}
	}, []);

	const { flushPendingTextProgress, applyProgress } = useWorkbenchProgressActions({
		stateRef,
		updateState,
		selectionRef,
		liveToolBatchRef,
		liveTurnItemRef,
		pendingTextProgressRef,
		pendingTextFrameRef,
		pendingTextTimeoutRef,
	});

	const settleSessionSubscriptionWaiters = useCallback((result: SessionSubscriptionResult): void => {
		for (const waiters of [...sessionSubscriptionWaitersRef.current.values()]) {
			for (const waiter of [...waiters]) waiter.resolve(result);
		}
		sessionSubscriptionWaitersRef.current.clear();
	}, []);

	const subscribeSessionAndWait = useCallback((sessionId: string): Promise<SessionSubscriptionResult> => {
		const selection = selectionRef.current;
		for (const [waitingSessionId, waiters] of [...sessionSubscriptionWaitersRef.current]) {
			for (const waiter of [...waiters]) {
				if (waitingSessionId !== sessionId || waiter.selection !== selection) waiter.resolve("closed");
			}
		}
		const socket = socketRef.current;
		if (!socket || (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING))
			return Promise.resolve("closed");
		return new Promise((resolve) => {
			const waiters = sessionSubscriptionWaitersRef.current.get(sessionId) ?? new Set<SessionSubscriptionWaiter>();
			const shouldSubscribe = waiters.size === 0;
			const startedAt = Date.now();
			let retries = 0;
			let settled = false;
			const waiter: SessionSubscriptionWaiter = {
				selection,
				timeoutId: 0,
				resolve: (result) => {
					if (settled) return;
					settled = true;
					window.clearTimeout(waiter.timeoutId);
					waiters.delete(waiter);
					if (!waiters.size && sessionSubscriptionWaitersRef.current.get(sessionId) === waiters)
						sessionSubscriptionWaitersRef.current.delete(sessionId);
					recordBrowserDiagnostic("session.subscription", {
						sessionId, selection, result, retries, elapsedMs: Date.now() - startedAt,
						socketState: socket.readyState,
					});
					if (result === "timeout" && selectionRef.current === selection && stateRef.current.sessionId === sessionId) {
						selectionInFlightRef.current = undefined;
						updateState((current) => ({ ...current, sessionReady: false, sessionError: "会话同步超时，请重试", statusText: "" }));
					}
					resolve(result);
				},
			};
			const retry = () => {
				if (settled) return;
				if (socketRef.current !== socket || selectionRef.current !== selection || stateRef.current.sessionId !== sessionId) {
					waiter.resolve("closed");
					return;
				}
				const remaining = SESSION_SUBSCRIPTION_TIMEOUT_MS - (Date.now() - startedAt);
				if (remaining <= 0) {
					waiter.resolve("timeout");
					return;
				}
				if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) {
					waiter.resolve("closed");
					return;
				}
				if (socket.readyState === WebSocket.OPEN && waiters.values().next().value === waiter) {
					retries++;
					webApi.subscribeSession(socket, sessionId, sessionDetailSeqRef.current.get(sessionId));
				}
				waiter.timeoutId = window.setTimeout(retry, Math.min(SESSION_SUBSCRIPTION_RETRY_MS, remaining));
			};
			waiters.add(waiter);
			sessionSubscriptionWaitersRef.current.set(sessionId, waiters);
			waiter.timeoutId = window.setTimeout(retry, SESSION_SUBSCRIPTION_RETRY_MS);
			if (shouldSubscribe) webApi.subscribeSession(socket, sessionId, sessionDetailSeqRef.current.get(sessionId));
		});
	}, []);

	const completeSessionSubscription = useCallback(
		async (sessionId: string, result: SessionSubscriptionResult): Promise<boolean> => {
			const subscribedSocket = socketRef.current;
			const selection = selectionRef.current;
			if (stateRef.current.sessionId !== sessionId || result === "closed") return false;
			if (result === "timeout") {
				const message = "会话同步超时，请重试";
				updateState((current) => ({ ...current, sessionReady: false, sessionError: message, statusText: "" }));
				throw new Error(message);
			}
			if (result === "gap") {
				const key = `${sessionId}:${selection}`;
				let recovery = gapRecoveryRef.current.get(key);
				if (!recovery) {
					const startedAt = Date.now();
					recordBrowserDiagnostic("session.reconcile.started", { sessionId, selection });
					recovery = Promise.all([
						loadSessionSnapshot(sessionId),
						loadSessionOperations(sessionId),
						loadTranscript(sessionId),
						loadSubagents(sessionId),
					]).then(() => {
						recordBrowserDiagnostic("session.reconcile.finished", { sessionId, selection, elapsedMs: Date.now() - startedAt });
						if (stateRef.current.sessionId === sessionId && selectionRef.current === selection) {
							const current = stateRef.current;
							if (current.sessionError || current.transcriptError || current.subagentsError)
								throw new Error(current.sessionError ?? current.transcriptError ?? current.subagentsError);
						}
					});
					gapRecoveryRef.current.set(key, recovery);
				}
				try {
					await recovery;
				} catch (error) {
					recordBrowserDiagnostic("session.reconcile.failed", { sessionId, selection, error: errorMessage(error) });
					if (socketRef.current === subscribedSocket && selectionRef.current === selection && stateRef.current.sessionId === sessionId)
						updateState((current) => ({ ...current, sessionReady: false, sessionError: errorMessage(error), statusText: "" }));
					throw error;
				} finally {
					if (gapRecoveryRef.current.get(key) === recovery) gapRecoveryRef.current.delete(key);
				}
			}
			if (socketRef.current !== subscribedSocket || selectionRef.current !== selection) return false;
			if (stateRef.current.sessionId === sessionId) {
				const next = updateState((current) => ({
					...current,
					...connectionStateAfterSessionSubscription(current, browserNetworkOnline()),
					sessionError: undefined,
				}));
				if (next.connected && !next.reconnecting) reconnectAttemptRef.current = 0;
			}
			return true;
		},
		[loadSessionOperations, loadSessionSnapshot, loadSubagents, loadTranscript, updateState],
	);

	const restoreSelectedSessionSubscription = useCallback(
		(sessionId: string): void => {
			if (sessionSubscriptionWaitersRef.current.has(sessionId)) return;
			const selection = selectionRef.current;
			const socket = socketRef.current;
			void subscribeSessionAndWait(sessionId)
				.then(async (result) => {
					if (selectionRef.current !== selection || stateRef.current.sessionId !== sessionId || socketRef.current !== socket) return;
					const ready = await completeSessionSubscription(sessionId, result);
					if (ready && result !== "gap" && stateRef.current.sessionId === sessionId) {
						if (selectionInFlightRef.current === sessionId) return;
						const current = stateRef.current;
						if (
							current.session &&
							current.transcriptPageLoaded &&
							!current.transcriptLoading &&
							!current.sessionError &&
							!current.transcriptError &&
							!current.subagentsLoading &&
							!current.subagentsError
						) {
							void loadSessionOperations(sessionId).catch((error) => showToast(errorMessage(error), "error"));
							return;
						}
						void Promise.all([
							loadSessionSnapshot(sessionId),
							loadSessionOperations(sessionId),
							loadTranscript(sessionId),
							loadSubagents(sessionId),
						]).catch((error) => showToast(errorMessage(error), "error"));
					}
				})
				.catch((error) => {
					if (selectionRef.current !== selection || stateRef.current.sessionId !== sessionId || socketRef.current !== socket) return;
					showToast(errorMessage(error), "error");
					updateState((current) => ({ ...current, sessionReady: false, sessionError: errorMessage(error), statusText: "" }));
				});
		},
		[
			completeSessionSubscription,
			loadSessionOperations,
			loadSessionSnapshot,
			loadSubagents,
			loadTranscript,
			showToast,
			subscribeSessionAndWait,
		],
	);

	const handleEvent = useCallback(
		(event: GatewayEvent) => {
			if (event.type === "session_subscription") {
				const selected = stateRef.current.sessionId === event.sessionId;
				const waiters = sessionSubscriptionWaitersRef.current.get(event.sessionId);
				const previousAck = lastSubscriptionAckRef.current;
				if (selected && !waiters && previousAck?.sessionId === event.sessionId &&
					previousAck.socket === socketRef.current && previousAck.selection === selectionRef.current &&
					previousAck.seq === event.seq && previousAck.gap === event.gap) return;
				recordBrowserDiagnostic("session.subscription.ack", { sessionId: event.sessionId, selection: selectionRef.current, seq: event.seq, gap: event.gap });
				if (selected) lastSubscriptionAckRef.current = {
					sessionId: event.sessionId, socket: socketRef.current, selection: selectionRef.current, seq: event.seq, gap: event.gap,
				};
				const cached = sessionDetailCacheRef.current.get(event.sessionId);
				if (event.gap && cached) invalidateCachedSessionSubscription(event.sessionId, cached, !selected);
				const previousSeq = sessionDetailSeqRef.current.get(event.sessionId);
				if (selected && !event.gap && previousSeq !== undefined && event.seq < previousSeq) return;
				if (selected) sessionDetailSeqRef.current.set(event.sessionId, event.seq);
				if (waiters) {
					for (const waiter of [...waiters])
						waiter.resolve(selected && waiter.selection === selectionRef.current ? event.gap ? "gap" : "ready" : "closed");
				}
				if (selected) {
					const selectionIsPending = selectionInFlightRef.current === event.sessionId || gapRecoveryRef.current.has(`${event.sessionId}:${selectionRef.current}`);
					const next = updateState((current) =>
						event.gap || selectionIsPending || Boolean(current.sessionError || current.transcriptError || current.subagentsError)
							? { ...current, sessionReady: false }
							: {
									...current,
									...connectionStateAfterSessionSubscription(current, browserNetworkOnline()),
								},
					);
					if (next.connected && !next.reconnecting) reconnectAttemptRef.current = 0;
				}
				if (event.gap && selected && !waiters && selectionInFlightRef.current !== event.sessionId) {
					const selection = selectionRef.current;
					void completeSessionSubscription(event.sessionId, "gap").catch((error) => {
						if (selectionRef.current === selection && stateRef.current.sessionId === event.sessionId)
							showToast(errorMessage(error), "error");
					});
				}
				return;
			}
			const sequenceSessionId =
				"sessionId" in event
					? event.sessionId
					: event.type === "operation_updated"
						? event.operation.sessionId
						: undefined;
			if (sequenceSessionId && sequenceSessionId !== stateRef.current.sessionId &&
				(("seq" in event && typeof event.seq === "number") || event.type === "session_lease")) {
				const cached = sessionDetailCacheRef.current.get(sequenceSessionId);
				if (cached?.subscription?.socket === socketRef.current) {
					cacheSessionEvent(sessionDetailCacheRef.current, sequenceSessionId, event);
				} else if ("seq" in event && socketRef.current?.readyState === WebSocket.OPEN) {
					webApi.unsubscribeSession(socketRef.current, sequenceSessionId);
				}
			}
			if (
				sequenceSessionId &&
				sequenceSessionId === stateRef.current.sessionId &&
				"seq" in event &&
				typeof event.seq === "number"
			) {
				const previousSeq = sessionDetailSeqRef.current.get(sequenceSessionId);
				if (previousSeq !== undefined && event.seq <= previousSeq) return;
				sessionDetailSeqRef.current.set(sequenceSessionId, event.seq);
			}
			if (event.type === "session_stream") {
				if (event.sessionId !== stateRef.current.sessionId) return;
				flushPendingTextProgress();
				updateState((current) => restoreLiveMessage(current, event.blocks, event.stepId));
				return;
			}
			if (event.type === "bootstrap") {
				applyBootstrap(event.data);
				return;
			}
			if (event.type === "workspace_updated") {
				// 后台列表同步允许 React 分段渲染，让输入和滚动先响应。
				startTransition(() => { updateState((current) => applyWorkspaceSnapshot(current, event)); });
				return;
			}
			if (event.type === "project_updated") {
				updateState((current) => {
					if ((event.workspaceRevision ?? 0) < (current.workspaceRevision ?? 0)) return current;
					const previous = current.projects.find((project) => project.id === event.project.id);
					if (!previous) return current;
					const project = mergeProjectSessions([previous], [event.project])[0];
					if (project === previous) return current;
					return { ...current, projects: current.projects.map((value) => value.id === project.id ? project : value) };
				});
				return;
			}
			if (event.type === "connection_state") {
				console.info("Web Runtime 连接状态", { connected: event.connected, message: event.message, time: new Date().toISOString() });
				if (!event.connected) {
					for (const [sessionId, cached] of sessionDetailCacheRef.current)
						invalidateCachedSessionSubscription(sessionId, cached);
				}
				const current = stateRef.current;
				const sessionId = current.sessionId;
				const shouldRestoreSubscription = event.connected && Boolean(sessionId) && !current.sessionReady;
				const next = updateState((value) => {
					const connection = connectionStateAfterHostUpdate(
						value,
						event.connected,
						Boolean(value.sessionId),
						browserNetworkOnline(),
						event.message,
					);
					return {
						...value,
						...connection,
						...(event.connected
							? {}
							: { lease: undefined, readOnly: Boolean(value.sessionId), sessionReady: false }),
					};
				});
				if (event.connected) {
					void refreshModelOptionsRef.current().catch((error) => showToast(errorMessage(error), "error"));
					if (next.settingsOpen && next.settingsTab === "models")
						void refreshModelSettingsRef.current().catch((error) => showToast(errorMessage(error), "error"));
				}
				if (event.connected && !sessionId && next.connected) reconnectAttemptRef.current = 0;
				if (
					event.connected &&
					next.inspectorOpen &&
					next.inspectorMode === "files" &&
					next.currentProjectId &&
					next.fileTree
				)
					void refreshProjectFilesRef.current([""]).catch(() => {});
				if (shouldRestoreSubscription && sessionId) restoreSelectedSessionSubscription(sessionId);
				return;
			}
			if (event.type === "session_lease") {
				updateState((current) =>
					current.sessionId === event.sessionId
						? { ...current, lease: event.lease, readOnly: false }
						: current,
				);
				return;
			}
			if (event.type === "model_catalog_changed") {
				if (event.revision === stateRef.current.modelCatalogRevision) return;
				void refreshModelOptionsRef.current().catch((error) => showToast(errorMessage(error), "error"));
				if (stateRef.current.settingsOpen && stateRef.current.settingsTab === "models") {
					void refreshModelSettingsRef.current().catch((error) => showToast(errorMessage(error), "error"));
				}
				return;
			}
			if (event.type === "project_files_changed") {
				if (event.projectId === stateRef.current.currentProjectId) {
					void refreshProjectFilesRef.current(event.paths).catch(() => {});
				}
				return;
			}
			if (event.type === "sessions_changed") {
				if (event.projectId) {
					// A directory notification can follow the create response that already inserted these rows.
					if (event.addedSessionIds?.length) {
						const project = stateRef.current.projects.find((item) => item.id === event.projectId);
						if (project && event.addedSessionIds.every((id) => project.sessions.some((session) => session.id === id))) return;
					}
					void refreshProjectSessions(event.projectId).catch((error) => showToast(errorMessage(error), "error"));
				} else {
					void refreshBootstrap().catch((error) => showToast(errorMessage(error), "error"));
				}
				return;
			}
			if (event.type === "session_result") {
				updateState((current) => applySessionResult(current, event.result));
				if (event.result.sessionId === stateRef.current.sessionId &&
					event.result.revision !== stateRef.current.displayedResultRevision)
					scheduleTranscriptRefresh(event.result.sessionId);
				return;
			}
			if (event.type === "session_summary") {
				updateState((current) => {
					const projects = Object.hasOwn(event, "name")
						? updateSessionSummaryName(current.projects, event.sessionId, event.name)
						: current.projects;
					return { ...current, projects: updateSessionActivity(projects, event.sessionId, event.activity, event.operationUpdatedAt) };
				});
				return;
			}
			if (event.type === "session_snapshot") {
				const current = stateRef.current;
				const selected = event.sessionId === current.sessionId;
				const snapshotActive = hasActiveSessionSnapshot(event.snapshot);
				const shouldSettleSelectedSession = selected && !snapshotActive && hasActiveSessionWork(current);
				if (
					selected &&
					(isOlderSessionSnapshot(current.session, event.snapshot) ||
						(isSameSessionSnapshot(current.session, event.snapshot) && !shouldSettleSelectedSession))
				)
					return;
				if (selected && !snapshotActive) flushPendingTextProgress();
				if (event.sessionId !== current.sessionId) {
					const summary = current.projects
						.flatMap((project) => project.sessions)
						.find((session) => session.id === event.sessionId);
					if (summary?.activity === event.snapshot.activity && summary.name === event.snapshot.name) return;
				}
				updateState((current) => {
					const projects = updateSessionActivity(
						updateSessionSummaryName(current.projects, event.sessionId, event.snapshot.name),
						event.sessionId,
						event.snapshot.activity,
					);
					if (event.sessionId !== current.sessionId) return { ...current, projects };
					const historyChanged =
						runtimeHistoryChanged(current.session, event.snapshot) ||
						(event.snapshot.transcriptRevision >= (current.transcriptRevision ?? 0) &&
							event.snapshot.leafId !== current.transcriptLeafId &&
							current.transcript.some((item) => item.entryId === event.snapshot.leafId) &&
							current.transcript.at(-1)?.entryId !== event.snapshot.leafId);
					const next: WorkbenchState = {
						...current,
						projects,
						session: event.snapshot,
						readOnly: event.snapshot.writeAccess !== "owned",
						currentOperation: operationForSessionSnapshot(current.operations, event.snapshot),
						transcriptGeneration: current.transcriptGeneration,
						transcriptRevision: current.transcriptRevision,
						transcriptLeafId: current.transcriptLeafId,
						...(historyChanged
							? {
									// 历史换代时保留当前窗口，等新 Transcript 返回后再整体替换，避免界面短暂空白。
									transcriptGeneration: undefined,
									transcriptRevision: undefined,
									transcriptLeafId: event.snapshot.leafId,
									previousCursor: undefined,
									hasMorePrevious: false,
									agentSteps: {},
									toolActivityEpoch: undefined,
									toolActivityRevision: undefined,
									liveTools: {},
									liveSteps: {},
									liveTurnItems: [],
								}
							: {}),
					};
					return restoreRuntimeActivities(next, event.snapshot);
				});
				if (
					event.sessionId === stateRef.current.sessionId &&
					(event.snapshot.transcriptRevision > (stateRef.current.transcriptRevision ?? -1) ||
						!stateRef.current.transcriptPageLoaded)
				)
					scheduleTranscriptRefresh(event.sessionId);
				return;
			}
			if (event.type === "session_removed") {
				sessionDetailCacheRef.current.delete(event.sessionId);
				sessionDetailSeqRef.current.delete(event.sessionId);
				updateState((current) => {
					const unreadSessionIds = { ...current.unreadSessionIds };
					delete unreadSessionIds[event.sessionId];
					return event.sessionId === current.sessionId
						? {
								...current,
								unreadSessionIds,
								sessionId: undefined,
								session: undefined,
								lease: undefined,
								sessionReady: false,
								pendingUserPrompts: [],
								queuedUserPrompts: [],
								transcript: [],
								transcriptPageLoaded: false,
								transcriptLoading: false,
								transcriptError: undefined,
								sessionError: undefined,
								transcriptGeneration: undefined,
								transcriptRevision: undefined,
								transcriptLeafId: undefined,
								previousCursor: undefined,
								hasMorePrevious: false,
								agentSteps: {},
								toolActivityEpoch: undefined,
								toolActivityRevision: undefined,
								liveTools: {},
								liveSteps: {},
								liveTurnItems: [],
							liveTurnActive: false,
							lastOutputSpeed: undefined,
							liveCompaction: undefined,
								subagents: [],
								subagentsLoading: false,
								subagentsError: undefined,
								selectedSubagentId: undefined,
								subagentViews: {},
								currentOperation: undefined,
								statusText: "",
							}
						: { ...current, unreadSessionIds };
				});
				void refreshBootstrap();
				return;
			}
			if (event.type === "transcript_changed" || event.type === "transcript_committed") {
				if (event.sessionId !== stateRef.current.sessionId) return;
				if (event.type === "transcript_changed") {
					scheduleTranscriptRefresh(event.sessionId);
					return;
				}
				const transcriptRefreshNeeded = needsTranscriptRefreshForCommit(
					{
						pageLoaded: stateRef.current.transcriptPageLoaded,
						revision: stateRef.current.transcriptRevision,
						runtimeGeneration: stateRef.current.session?.transcriptGeneration,
					},
					event,
				);
				const refreshNeeded =
					transcriptRefreshNeeded ||
					Boolean(event.agentSteps?.length && agentStepIndexChanged(stateRef.current.agentSteps, event.agentSteps));
				// 提交前应用缓存，再按块映射交接；未属于本次提交的 delta 不能被丢弃。
				flushPendingTextProgress();
				updateState((current) => {
					if (current.sessionId !== event.sessionId) return current;
					const sameHistory =
						current.session === undefined || current.session.transcriptGeneration === event.transcriptGeneration;
					if (!sameHistory) return current;
					const stale = event.toRevision < (current.transcriptRevision ?? 0);
					const renderIdOverrides = transcriptRenderIdOverrides(
						current.liveTurnItems,
						current.liveCompaction ? `live-compaction:${current.liveTurnId}` : undefined,
						event.items,
						event.blockMappings,
					);
				const next = !stale ? reconcileCommittedTurn(current, event.items, event.toRevision, event.blockMappings) : current;
				const transcript = stale
					? current.transcript
					: mergeTranscriptPage(
							current,
							{
								items: event.items,
								hasMorePrevious: current.hasMorePrevious,
							},
							false,
							sameHistory,
							renderIdOverrides,
						).transcript;
					const updated = {
						...next,
						agentSteps: mergeAgentStepIndex(current.agentSteps, event.agentSteps),
						transcript,
						transcriptPageLoaded: current.transcriptPageLoaded,
						previousCursor: current.previousCursor,
						hasMorePrevious: current.hasMorePrevious,
						pendingUserPrompts: reconcilePendingUserPrompts(current.pendingUserPrompts, transcript),
						promptSendTimes: withPromptSendTimes(current, transcript),
						liveTurnItems: reconcileLiveUserPrompts(next.liveTurnItems, transcript),
						transcriptGeneration: current.transcriptGeneration,
						// 断档提交只能补入收到的条目，不能确认缺失区间已同步；补读完成前保留已确认版本。
						transcriptRevision: stale || transcriptRefreshNeeded ? current.transcriptRevision : event.toRevision,
					};
					return {
						...updated,
						liveCompaction: reconcileCompactionState(updated.liveCompaction, updated.transcript),
					};
				});
				if (refreshNeeded) scheduleTranscriptRefresh(event.sessionId);
				else cancelScheduledTranscriptRefresh(event.sessionId);
				return;
			}
			if (event.type === "subagent_updated") {
				if (event.sessionId !== stateRef.current.sessionId) return;
				const snapshot = event.snapshot;
				updateState((current) => {
					const previous = current.subagentViews[snapshot.agentId];
					const base = previous ?? createSubagentConversationState(snapshot);
					const snapshotIsNew =
						snapshot.runId !== base.snapshot.runId || snapshot.updatedAt >= base.snapshot.updatedAt;
					let view = snapshotIsNew ? { ...base, snapshot } : base;
					for (const progress of event.progress ?? []) {
						view = applySubagentProgress(
							view,
							progress,
							() => `subagent-item:${liveTurnItemRef.current++}`,
							() => `subagent-batch:${liveToolBatchRef.current++}`,
						);
					}
					if (snapshot.state !== "queued" && snapshot.state !== "running" && snapshot.state !== "waiting") {
						view = { ...view, liveTurnActive: false };
					}
					if (snapshot.currentAction) view = { ...view, statusText: snapshot.currentAction };
					return {
						...current,
						subagents: mergeSubagentSnapshots(current.subagents, [snapshot]),
						subagentViews: { ...current.subagentViews, [snapshot.agentId]: view },
					};
				});
				if (stateRef.current.selectedSubagentId === snapshot.agentId) {
					scheduleSubagentTranscriptRefresh(snapshot.agentId, event.sessionId);
				}
				return;
			}
			if (event.type === "session_progress") {
				const activity = sessionActivityFromProgress(event.progress);
				if (activity) {
					updateState((current) => {
						const projects = updateSessionActivity(current.projects, event.sessionId, activity);
						return projects === current.projects ? current : { ...current, projects };
					});
				}
				if (event.sessionId === stateRef.current.sessionId) {
					applyProgress(event.progress, event.sessionId);
					const changedPaths = changedFilePaths(event.progress);
					if (changedPaths.length > 0) void refreshProjectFilesRef.current(changedPaths).catch(() => {});
					if (
						event.progress.type === "phase" &&
						["idle", "interrupted"].includes(event.progress.phase) &&
						shouldRefreshCompletedTurn(stateRef.current)
					)
						scheduleTranscriptRefresh(event.sessionId);
				}
				return;
			}
			if (event.type === "operation_updated") {				const operationSessionId = event.operation.sessionId;
				const operationIsActive = ACTIVE_OPERATION_STATUSES.has(event.operation.status);
				const operationIsTerminal = TERMINAL_OPERATION_STATUSES.has(event.operation.status);
				if (operationIsTerminal && operationSessionId === stateRef.current.sessionId) flushPendingTextProgress();
				updateState((current) => {
					const index = current.operations.findIndex(
						(operation) => operation.operationId === event.operation.operationId,
					);
					const operations =
						index === -1
							? [...current.operations, event.operation]
							: current.operations.map((operation, operationIndex) =>
									operationIndex === index ? event.operation : operation,
								);
					const selected = operationSessionId === current.sessionId;
					const terminalActivity =
						event.operation.status === "completed" ||
						event.operation.status === "failed" ||
						event.operation.status === "aborted" ||
						event.operation.status === "interrupted"
							? event.operation.status
							: undefined;
					const activity = operationSessionId
						? operationIsActive
							? event.operation.status === "waiting_for_input"
								? ("waiting_for_input" as const)
								: ("running" as const)
							: terminalActivity
						: undefined;
					return {
						...current,
						projects:
							operationSessionId && activity
								? updateSessionActivity(
										current.projects,
										operationSessionId,
										activity,
										event.operation.updatedAt,
									)
								: current.projects,
						operations,
						...(selected ? { currentOperation: event.operation } : {}),
						...(selected &&
						operationIsTerminal &&
						["prompt", "compact", "run_bash"].includes(event.operation.type)
							? { liveTurnActive: false }
							: {}),
						...(selected &&
						event.operation.status === "completed" &&
						["prompt", "compact", "run_bash"].includes(event.operation.type)
							? { statusText: "" }
							: {}),
						...(selected &&
						(event.operation.status === "failed" ||
							event.operation.status === "aborted" ||
							event.operation.status === "interrupted")
							? {
									statusText:
										event.operation.error ??
										(event.operation.status === "aborted" ? "任务已取消" : "任务已停止"),
								}
							: {}),
					};
				});
				if (operationSessionId === stateRef.current.sessionId || !operationSessionId) {
					if (operationIsTerminal && shouldRefreshCompletedTurn(stateRef.current))
						scheduleTranscriptRefresh(operationSessionId ?? stateRef.current.sessionId);
				}
				return;
			}
			if (event.type === "turn_settled") {
				if (event.sessionId !== stateRef.current.sessionId) return;
				// 回合结束关系来自 Runtime：记录终态 outcome，后续渲染按该终态折叠，不再由窗口末条文本推断。
				updateState((current) =>
					current.sessionId === event.sessionId
						? {
								...current,
								settledTurns: { ...current.settledTurns, [event.turnId]: event.outcome },
							}
						: current,
				);
				if (event.outcome !== "aborted") {
					const project = stateRef.current.projects.find((candidate) =>
						candidate.sessions.some((session) => session.id === event.sessionId),
					);
					if (project)
						void notifySettledTurn({
							projectName: project.name,
							sessionName:
								project.sessions.find((session) => session.id === event.sessionId)?.name ?? "未命名会话",
							sessionId: event.sessionId,
							turnId: event.turnId,
							outcome: event.outcome,
							text: event.text,
						}).catch((error: unknown) => recordBrowserDiagnostic("turn-notification", error));
				}
				return;
			}
			if (event.type === "ui_request") {
				if (event.kind === "notify") {
					if (handledNotifyIdsRef.current.has(event.id)) return;
					handledNotifyIdsRef.current.add(event.id);
					if (handledNotifyIdsRef.current.size > MAX_HANDLED_NOTIFY_IDS) {
						const oldestId = handledNotifyIdsRef.current.values().next().value;
						if (oldestId !== undefined) handledNotifyIdsRef.current.delete(oldestId);
					}
					const payload = eventIsObject(event.payload) ? event.payload : undefined;
					// 扩展提示由 Runtime 写入所属会话；终端状态更新不触发全局提示。
					if (payload?.method !== "auth_auth_url" && payload?.method !== "auth_device_code" && payload?.method !== "auth_progress") return;
					const message = typeof payload.message === "string" ? payload.message.trim() : event.title.trim();
					if (message) showToast(message, "info");
					return;
				}
				updateState((current) =>
					current.pendingUiRequests.some((request) => request.id === event.id)
						? current
						: { ...current, pendingUiRequests: [...current.pendingUiRequests, event] },
				);
			}
		},
		[
			applyBootstrap,
			applyProgress,
			cancelScheduledTranscriptRefresh,
			completeSessionSubscription,
			refreshBootstrap,
			flushPendingTextProgress,
			loadTranscript,
			refreshProjectSessions,
			scheduleSubagentTranscriptRefresh,
			restoreSelectedSessionSubscription,
			scheduleTranscriptRefresh,
			showToast,
			updateState,
		],
	);

	const restoreCachedSession = useCallback((sessionId: string): boolean => {
		const cached = sessionDetailCacheRef.current.get(sessionId);
		const subscription = cached?.subscription;
		const current = stateRef.current;
		if (!cached || !subscription || subscription.socket !== socketRef.current ||
			subscription.socket.readyState !== WebSocket.OPEN || !current.connected || current.reconnecting ||
			!cached.detail.sessionReady || !cached.detail.transcriptPageLoaded || !cached.detail.lease ||
			cached.detail.readOnly || current.sessionId !== sessionId) return false;
		const events = cached.pendingEvents;
		invalidateCachedSessionSubscription(sessionId, cached, false);
		updateState((value) => ({ ...value, lease: cached.detail.lease, readOnly: false, statusText: cached.detail.statusText }));
		for (const event of events) handleEvent(event);
		flushPendingTextProgress();
		const restored = stateRef.current;
		if (restored.readOnly || !restored.lease || restored.sessionError || restored.transcriptError || restored.subagentsError)
			return false;
		sessionDetailSeqRef.current.set(sessionId, subscription.seq);
		updateState((value) => ({ ...value, sessionReady: true }));
		// 缓存窗口落后于当前结果版本时补读尾页；确认已读靠本次读取返回的结果版本，不能只依赖事件回放。
		if (sessionResultRevision(restored.projects, sessionId) !== cached.detail.displayedResultRevision)
			scheduleTranscriptRefresh(sessionId);
		recordBrowserDiagnostic("session.selection.cached", { sessionId, selection: selectionRef.current, events: events.length, seq: subscription.seq });
		return true;
	}, [flushPendingTextProgress, handleEvent, scheduleTranscriptRefresh, updateState]);
	return {
		scheduleTranscriptRefresh,
		cancelScheduledTranscriptRefresh,
		flushPendingTextProgress,
		settleSessionSubscriptionWaiters,
		subscribeSessionAndWait,
		completeSessionSubscription,
		restoreSelectedSessionSubscription,
		restoreCachedSession,
		handleEvent,
	};
}
