import { useCallback } from "react";
import { createUuid } from "@lystar/code-web-protocol/uuid";
import { webApi } from "../adapters/host-protocol/api.ts";
import { recordBrowserDiagnostic } from "../lib/browser-diagnostics.ts";
import { clearInteractiveUiSession } from "../components/interactive-ui/state";
import type {
	PromptAttachment,
	PromptAttachmentPreview,
	QueuedUserPrompt,
	SubagentConfig,
} from "../types.ts";
import {
	applyPromptAccepted,
	canSendPrompt,
	clearUncommittedUserPrompts,
	hasActiveSessionSnapshot,
	hasActiveSessionWork,
	promptDisplayText,
	removeQueuedUserPrompt,
	reconcilePendingUserPrompts,
	submitPromptWithFollowUpFallback,
	type PendingUserPrompt,
} from "./chat-lifecycle.ts";
import {
	ACTIVE_OPERATION_STATUSES,
	errorMessage,
	operationForSessionSnapshot,
	projectInspectorStateForSelection,
	updateSessionActivity,
	updateSessionSummaryFirstMessage,
	updateSessionSummaryName,
} from "./workbench-state.ts";
import {
	cacheSessionDetail,
	invalidateCachedSessionSubscription,
	pendingSessionRelease,
	readCachedSessionDetail,
	releaseIdleSession,
	sessionDetailCacheFromState,
	type CachedSessionDetail,
} from "./workbench-session-cache.ts";
import {
	appendLiveUserPrompt,
	removeLiveUserPrompt,
	restoreRuntimeActivities,
	runningAgentStepId,
	withPromptSendTimes,
} from "./workbench-live-state.ts";
import { isOlderSessionSnapshot } from "./session-sync.ts";
import { sessionResultRevision } from "./session-result-state.ts";
import type { ShowToast, ComposerMode, WorkbenchState } from "./workbench-types.ts";

type StateRef = { current: WorkbenchState };
type StateUpdate = WorkbenchState | ((current: WorkbenchState) => WorkbenchState);
type UpdateState = (update: StateUpdate) => WorkbenchState;
type Ref<T> = { current: T };
type PromiseMapRef = { current: Map<string, Promise<void>> };
type StringSetRef = { current: Set<string> };
type SessionSubscriptionResult = "ready" | "gap" | "timeout" | "closed";

const SESSION_CONTROL_RECOVERY_MS = 130_000;
const SESSION_CONTROL_RETRY_MS = 1_000;
const SESSION_CONTROL_MAX_RETRY_MS = 5_000;
/** 临时不可取控制的错误码；其他错误不在当前会话上重试。 */
const RETRYABLE_SESSION_CONTROL_CODES = new Set([
	"session_coordination_unavailable",
	"session_locked",
	"session_control_locked",
	"session_handoff_in_progress",
]);
function setSessionStopping(current: WorkbenchState, sessionId: string, stopping: boolean): WorkbenchState {
	if (stopping) {
		if (current.stoppingSessionIds[sessionId]) return current;
		return { ...current, stoppingSessionIds: { ...current.stoppingSessionIds, [sessionId]: true } };
	}
	if (!current.stoppingSessionIds[sessionId]) return current;
	const stoppingSessionIds = { ...current.stoppingSessionIds };
	delete stoppingSessionIds[sessionId];
	return { ...current, stoppingSessionIds };
}
function updatePendingSessionControl(
	current: WorkbenchState,
	sessionId: string,
	delta: 1 | -1,
	controlled?: Awaited<ReturnType<typeof webApi.control>>,
): WorkbenchState {
	const pendingSessionControls = { ...current.pendingSessionControls };
	const pending = pendingSessionControls[sessionId] ?? 0;
	if (delta > 0) {
		pendingSessionControls[sessionId] = pending + 1;
	} else if (pending <= 1) {
		delete pendingSessionControls[sessionId];
	} else {
		pendingSessionControls[sessionId] = pending - 1;
	}
	return {
		...current,
		...(controlled && current.sessionId === sessionId
			? { lease: controlled.lease, readOnly: controlled.owned === false }
			: {}),
		pendingSessionControls,
	};
}

export interface WorkbenchSessionActionsContext {
	stateRef: StateRef;
	updateState: UpdateState;
	transitionState: (update: StateUpdate | ((current: WorkbenchState) => WorkbenchState)) => void;
	showToast: ShowToast;
	refreshProjectSessions: (projectId: string) => Promise<void>;
	loadTranscript: (sessionId?: string, cursor?: string, deferCommit?: boolean, completeTurn?: boolean) => Promise<void>;
	loadSubagents: (sessionId?: string) => Promise<void>;
	loadSessionOperations: (sessionId: string) => Promise<void>;
	loadSessionSnapshot: (sessionId: string) => Promise<void>;
	readSelectedSession: <T>(sessionId: string, read: (signal: AbortSignal) => Promise<T>) => Promise<T | undefined>;
	subscribeSessionAndWait: (sessionId: string) => Promise<SessionSubscriptionResult>;
	completeSessionSubscription: (sessionId: string, result: SessionSubscriptionResult) => Promise<boolean>;
	restoreCachedSession: (sessionId: string) => boolean;
	flushPendingTextProgress: () => void;
	scheduleTranscriptRefresh: (sessionId?: string) => void;
	selectionRef: Ref<number>;
	selectionInFlightRef: Ref<string | undefined>;
	socketRef: Ref<WebSocket | undefined>;
	fileRequestRef: Ref<number>;
	fileMetadataPromisesRef: PromiseMapRef;
	projectTreeRefreshPromisesRef: PromiseMapRef;
	gitStatusPromiseRef: Ref<Promise<void> | undefined>;
	gitStatusRequestRef: Ref<number>;
	gitBranchesRequestRef: Ref<number>;
	gitHistoryRequestRef: Ref<number>;
	gitCommitRequestRef: Ref<number>;
	gitDiffRequestRef: Ref<number>;
	gitStatsRepositoryRef: StringSetRef;
	projectTreeGenerationRef: Ref<number>;
	sessionTreeRequestRef: Ref<number>;
	transcriptTimerRef: Ref<number | undefined>;
	transcriptRequestRef: Ref<number>;
	pendingUserPromptRef: Ref<number>;
	sessionDetailCacheRef: Ref<Map<string, CachedSessionDetail>>;
	sessionDetailSeqRef: Ref<Map<string, number>>;
	loadProjectTreeRef: Ref<(path?: string) => Promise<void>>;
	loadGitStatusRef: Ref<(silent?: boolean) => Promise<void>>;
	loadProjectTrustRef: Ref<() => Promise<void>>;
	loadSessionTreeRef: Ref<() => Promise<void>>;
}

export function useWorkbenchSessionActions({
	stateRef,
	updateState,
	transitionState,
	showToast,
	refreshProjectSessions,
	loadTranscript,
	loadSubagents,
	loadSessionOperations,
	loadSessionSnapshot,
	readSelectedSession,
	subscribeSessionAndWait,
	completeSessionSubscription,
	restoreCachedSession,
	flushPendingTextProgress,
	scheduleTranscriptRefresh,
	selectionRef,
	selectionInFlightRef,
	socketRef,
	fileRequestRef,
	fileMetadataPromisesRef,
	projectTreeRefreshPromisesRef,
	gitStatusPromiseRef,
	gitStatusRequestRef,
	gitBranchesRequestRef,
	gitHistoryRequestRef,
	gitCommitRequestRef,
	gitDiffRequestRef,
	gitStatsRepositoryRef,
	projectTreeGenerationRef,
	sessionTreeRequestRef,
	transcriptTimerRef,
	transcriptRequestRef,
	pendingUserPromptRef,
	sessionDetailCacheRef,
	sessionDetailSeqRef,
	loadProjectTreeRef,
	loadGitStatusRef,
	loadProjectTrustRef,
	loadSessionTreeRef,
}: WorkbenchSessionActionsContext) {
	const acquireSelectedSessionControl = useCallback(
		async (
			sessionId: string,
			applyControl: (current: WorkbenchState, controlled: Awaited<ReturnType<typeof webApi.control>>) => WorkbenchState,
		) => {
			const selection = selectionRef.current;
			const deadline = Date.now() + SESSION_CONTROL_RECOVERY_MS;
			let retryDelay = SESSION_CONTROL_RETRY_MS;
			let pending = false;
			try {
				while (stateRef.current.sessionId === sessionId && selectionRef.current === selection) {
					if (!pending) {
						updateState((current) => updatePendingSessionControl(current, sessionId, 1));
						pending = true;
					}
					try {
						const releasing = pendingSessionRelease(sessionId);
						if (releasing) {
							await releasing;
							if (selectionRef.current !== selection) return;
						}
						const controlled = await webApi.control(sessionId);
						if (stateRef.current.sessionId === sessionId && selectionRef.current === selection) {
							updateState((current) => applyControl(updatePendingSessionControl(current, sessionId, -1, controlled), controlled));
							pending = false;
						} else if (controlled.owned && stateRef.current.sessionId !== sessionId && !sessionDetailCacheRef.current.get(sessionId)?.subscription) {
							releaseIdleSession(sessionId);
						}
						return controlled;
					} catch (error) {
						if (stateRef.current.sessionId !== sessionId || selectionRef.current !== selection) return;
						const code = error instanceof Error && "code" in error ? error.code : undefined;
						if (
							(code !== undefined && !RETRYABLE_SESSION_CONTROL_CODES.has(String(code))) ||
							!stateRef.current.connected ||
							Date.now() >= deadline
						)
							throw error;
						// 进程重启或交接期间继续恢复，不把临时写锁固化为只读。
						await new Promise<void>((resolve) =>
							window.setTimeout(resolve, Math.min(retryDelay, deadline - Date.now())),
						);
						retryDelay = Math.min(retryDelay * 2, SESSION_CONTROL_MAX_RETRY_MS);
						if (!stateRef.current.connected) return;
					}
				}
				return;
			} finally {
				if (pending) updateState((current) => updatePendingSessionControl(current, sessionId, -1));
			}
		},
		[updateState],
	);

	const selectSession = useCallback(
		async (sessionId: string) => {
			if (selectionInFlightRef.current === sessionId) return;
			const currentSelection = stateRef.current;
			if (
				currentSelection.sessionId === sessionId &&
				currentSelection.session &&
				currentSelection.lease &&
				!currentSelection.transcriptLoading &&
				!currentSelection.sessionError &&
				!currentSelection.transcriptError &&
				currentSelection.sessionReady
			)
				return;
			flushPendingTextProgress();
			selectionInFlightRef.current = sessionId;
			const request = ++selectionRef.current;
			const startedAt = Date.now();
			recordBrowserDiagnostic("session.selection.started", { sessionId, selection: request });
			try {
				const previous = stateRef.current;
				const selectedProjectId = previous.projects.find((project) =>
					project.sessions.some((session) => session.id === sessionId),
				)?.id;
				const projectChanged = selectedProjectId !== undefined && selectedProjectId !== previous.currentProjectId;
				const sessionChanged = previous.sessionId !== sessionId;
				if (projectChanged) {
					fileRequestRef.current++;
					fileMetadataPromisesRef.current.clear();
					projectTreeRefreshPromisesRef.current.clear();
					gitStatusPromiseRef.current = undefined;
					gitStatusRequestRef.current++;
					gitBranchesRequestRef.current++;
					gitHistoryRequestRef.current++;
					gitCommitRequestRef.current++;
					gitDiffRequestRef.current++;
					gitStatsRepositoryRef.current.clear();
					projectTreeGenerationRef.current++;
				}
				if (sessionChanged) sessionTreeRequestRef.current++;
				const socket = socketRef.current;
				const previousSeq = previous.sessionId ? sessionDetailSeqRef.current.get(previous.sessionId) : undefined;
				// 先提升目标会话的 LRU 顺序，避免缓存当前页时把即将恢复的 Worker 淘汰。
				const cached = readCachedSessionDetail(sessionDetailCacheRef.current, sessionId);
				const previousSubscription = socket?.readyState === WebSocket.OPEN && previous.sessionReady &&
					previous.lease && !previous.readOnly && !previous.transcriptLoading &&
					!previous.sessionError && !previous.transcriptError && !previous.subagentsError &&
					previous.transcriptPageLoaded && previousSeq !== undefined
						? { socket, seq: previousSeq, idle: !hasActiveSessionWork(previous) } : undefined;
				if (previous.sessionId && previous.sessionId !== sessionId) {
					cacheSessionDetail(
						sessionDetailCacheRef.current,
						previous.sessionId,
						sessionDetailCacheFromState(previous),
						previousSubscription,
						sessionId,
					);
				}
				if (socket && selectedProjectId) {
					if (previous.currentProjectId && previous.currentProjectId !== selectedProjectId) {
						webApi.unsubscribeProject(socket, previous.currentProjectId);
					}
					webApi.subscribeProject(socket, selectedProjectId);
				}
				if (transcriptTimerRef.current) {
					window.clearTimeout(transcriptTimerRef.current);
					transcriptTimerRef.current = undefined;
				}
				transcriptRequestRef.current++;
				(cached?.transcriptPageLoaded ? transitionState : updateState)((current) => ({
					...current,
					...projectInspectorStateForSelection(previous.currentProjectId, selectedProjectId),
					...(selectedProjectId ? { currentProjectId: selectedProjectId } : {}),
					sessionId,
					session: cached?.session,
					lastOutputSpeed: cached?.lastOutputSpeed,
					sessionError: undefined,
					transcriptLoading: !cached?.transcriptPageLoaded,
					transcriptError: undefined,
					...(cached
						? cached
						: current.sessionId !== sessionId
							? {
									transcript: [],
									agentSteps: {},
									transcriptPageLoaded: false,
									transcriptGeneration: undefined,
									toolActivityEpoch: undefined,
									toolActivityRevision: undefined,
									transcriptRevision: undefined,
									transcriptLeafId: undefined,
									previousCursor: undefined,
									hasMorePrevious: false,
									liveTools: {},
									liveSteps: {},
									liveTurnItems: [],
									liveTurnActive: undefined,
												liveTurnStartRevision: undefined,
												subagents: [],
												subagentsLoading: false,
												subagentsError: undefined,
												selectedSubagentId: undefined,
												subagentViews: {},
											}
									: {}),
					lease: undefined,
					readOnly: true,
					sessionReady: false,
					loadingEarlier: false,
					pendingUserPrompts:
						current.sessionId === sessionId ? current.pendingUserPrompts : (cached?.pendingUserPrompts ?? []),
					queuedUserPrompts:
						current.sessionId === sessionId ? current.queuedUserPrompts : (cached?.queuedUserPrompts ?? []),
					statusText: cached ? "" : "正在打开会话",
					currentOperation: operationForSessionSnapshot(current.operations, cached?.session),
					liveCompaction: cached?.liveCompaction,
					...(sessionChanged
						? {
								subagents: cached?.subagents ?? [],
								subagentsLoading: false,
								subagentsError: undefined,
								selectedSubagentId: undefined,
								subagentViews: cached?.subagentViews ?? {},
						  }
						: {}),
					sessionTree: sessionChanged ? [] : current.sessionTree,
					sessionTreeLoading: sessionChanged ? false : current.sessionTreeLoading,
				}));
				// 切换会话会清空已展示结果版本；缓存窗口仍对应当前结果时恢复，落后时交给补读更新。
				const cachedResultRevision = cached?.displayedResultRevision;
				if (cached?.transcriptPageLoaded && cachedResultRevision !== undefined &&
					sessionResultRevision(stateRef.current.projects, sessionId) === cachedResultRevision)
					updateState((current) => current.sessionId === sessionId
						? { ...current, displayedResultRevision: cachedResultRevision }
						: current);
				if (socket && previous.sessionId && sessionChanged && !previousSubscription)
					webApi.unsubscribeSession(socket, previous.sessionId);
				if (previous.sessionId && sessionChanged && !previousSubscription && !hasActiveSessionWork(previous))
					releaseIdleSession(previous.sessionId);
				if (projectChanged && previous.inspectorOpen) {
					const projectReviewRefresh =
						previous.inspectorMode === "git"
							? loadGitStatusRef.current()
							: previous.inspectorMode === "files"
								? loadProjectTreeRef.current()
								: Promise.resolve();
					void projectReviewRefresh.catch((error) => showToast(errorMessage(error), "error"));
				}
				if (sessionChanged && restoreCachedSession(sessionId)) {
					// 缓存里的 activity 与直播步骤可能已落后于运行端：切回后补一次快照复核。
					// 快照确认会话已结束时再补读尾页，让残留的直播内容按落盘结果收口。
					void loadSessionSnapshot(sessionId)
						.then(() => {
							if (stateRef.current.sessionId !== sessionId) return;
							const snapshot = stateRef.current.session;
							if (!snapshot || hasActiveSessionSnapshot(snapshot)) return;
							if (cached?.liveTurnActive || (cached?.session && hasActiveSessionSnapshot(cached.session)) ||
								snapshot.transcriptGeneration !== cached?.transcriptGeneration ||
								snapshot.transcriptRevision !== cached?.transcriptRevision || snapshot.leafId !== cached?.session?.leafId)
								scheduleTranscriptRefresh(sessionId);
						})
						.catch(() => {});
					if (stateRef.current.inspectorMode === "tree")
						void loadSessionTreeRef.current().catch((error) => showToast(errorMessage(error), "error"));
					return;
				}
				const cachedEntry = sessionDetailCacheRef.current.get(sessionId);
				if (cachedEntry) invalidateCachedSessionSubscription(sessionId, cachedEntry, false);
				const subscriptionPromise = subscribeSessionAndWait(sessionId);
				const validateCachedTranscript = Boolean(cached?.session && cached.transcriptPageLoaded &&
					cached.transcriptGeneration !== undefined && cached.transcriptRevision !== undefined);
				let transcriptPromise = validateCachedTranscript ? undefined : loadTranscript(sessionId, undefined, true);
				const subagentsPromise = loadSubagents(sessionId);
				void transcriptPromise?.catch(() => {});
				void subagentsPromise.catch(() => {});
				try {
					const controlled = await acquireSelectedSessionControl(sessionId, (current, controlled) => {
						if (isOlderSessionSnapshot(current.session, controlled.snapshot))
							return { ...current, sessionError: undefined };
						const next: WorkbenchState = {
							...current,
							projects: updateSessionActivity(
								updateSessionSummaryName(current.projects, sessionId, controlled.snapshot.name),
								sessionId,
								controlled.snapshot.activity,
							),
							session: controlled.snapshot,
							transcriptGeneration: current.transcriptGeneration,
							transcriptRevision: current.transcriptRevision,
							transcriptLeafId: current.transcriptLeafId,
							sessionError: undefined,
							currentOperation: operationForSessionSnapshot(current.operations, controlled.snapshot),
						};
						return restoreRuntimeActivities(next, controlled.snapshot);
					});
					if (!controlled || request !== selectionRef.current) return;
				} catch (error) {
					if (request !== selectionRef.current) return;
					try {
						const result = await readSelectedSession(sessionId, (signal) => webApi.session(sessionId, signal));
						if (!result) {
							return;
						}
						const snapshot = result.session;
						if (request !== selectionRef.current) {
							return;
						}
						updateState((current) => {
							const next: WorkbenchState = {
								...current,
								projects: updateSessionActivity(
									updateSessionSummaryName(current.projects, sessionId, snapshot.name),
									sessionId,
									snapshot.activity,
								),
								session: snapshot,
								transcriptGeneration: current.transcriptGeneration,
								transcriptRevision: current.transcriptRevision,
								transcriptLeafId: current.transcriptLeafId,
								sessionError: undefined,
								// 取控制失败不直接固定为只读：以快照的写权限为准，后台继续尝试取回控制权。
								readOnly: snapshot.writeAccess !== "owned",
								currentOperation: operationForSessionSnapshot(current.operations, snapshot),
							};
							return restoreRuntimeActivities(next, snapshot);
						});
						showToast(errorMessage(error), "error");
					} catch (snapshotError) {
						if (request !== selectionRef.current) {
							return;
						}
						const message = errorMessage(snapshotError);
						updateState((current) => ({
							...current,
							session: undefined,
							lease: undefined,
							readOnly: true,
							transcriptLoading: false,
							sessionError: message,
							statusText: "",
						}));
						return;
					}
				}
				if (request !== selectionRef.current) {
					return;
				}
				const subscriptionResult = await subscriptionPromise;
				if (request !== selectionRef.current) return;
				if (validateCachedTranscript && subscriptionResult !== "gap") {
					const snapshot = stateRef.current.session;
					// 文件代际、修订和活动分支都没变时，保留整个窗口及其分页游标。
					const historyUnchanged = snapshot && cached?.session &&
						cached.transcriptGeneration === snapshot.transcriptGeneration &&
						cached.transcriptRevision === snapshot.transcriptRevision &&
						cached.session.leafId === snapshot.leafId;
					// 确认已读依赖本次读取返回的结果版本，缓存窗口落后于当前结果时必须重新读取。
					const resultUnchanged = sessionResultRevision(stateRef.current.projects, sessionId) === cached?.displayedResultRevision;
					if (!historyUnchanged || !resultUnchanged) transcriptPromise = loadTranscript(sessionId, undefined, true);
				}
				try {
					await transcriptPromise;
				} catch (error) {
					if (request === selectionRef.current) showToast(errorMessage(error), "error");
				}
				if (request !== selectionRef.current) return;
				let subscriptionReady = false;
				try {
					subscriptionReady = await completeSessionSubscription(sessionId, subscriptionResult);
					if (request !== selectionRef.current) return;
					if (subscriptionResult !== "gap" && subscriptionReady) await loadSessionOperations(sessionId);
				} catch (error) {
					if (request !== selectionRef.current) return;
					showToast(errorMessage(error), "error");
					updateState((current) => ({ ...current, sessionReady: false, sessionError: errorMessage(error), statusText: "" }));
					return;
				}
				if (request !== selectionRef.current) return;
				const supplementalLoads = [loadProjectTrustRef.current()];
				if (stateRef.current.inspectorMode === "tree") supplementalLoads.push(loadSessionTreeRef.current());
				void Promise.allSettled(supplementalLoads);
				updateState((current) =>
					current.sessionId === sessionId
						? { ...current, statusText: "", sessionReady: !current.sessionError && !current.transcriptError && !current.subagentsError && (current.sessionReady || subscriptionReady) }
						: current,
				);
			} catch (error) {
				if (request !== selectionRef.current) return;
				updateState((current) => ({ ...current, sessionReady: false, sessionError: errorMessage(error), transcriptLoading: false, statusText: "" }));
				showToast(errorMessage(error), "error");
			} finally {
				if (request === selectionRef.current && selectionInFlightRef.current === sessionId)
					selectionInFlightRef.current = undefined;
				recordBrowserDiagnostic("session.selection.finished", {
					sessionId, selection: request, elapsedMs: Date.now() - startedAt,
					outcome: request !== selectionRef.current ? "superseded" : stateRef.current.sessionReady ? "ready" : "not_ready",
					error: request === selectionRef.current ? stateRef.current.sessionError ?? stateRef.current.transcriptError : undefined,
				});
			}
		},
		[
			acquireSelectedSessionControl,
			completeSessionSubscription,
			restoreCachedSession,
			flushPendingTextProgress,
			loadSessionOperations,
			loadSessionSnapshot,
			loadSubagents,
			loadTranscript,
			readSelectedSession,
			showToast,
			subscribeSessionAndWait,
			scheduleTranscriptRefresh,
			transitionState,
			updateState,
		],
	);

	const beginProjectSelection = useCallback(
		(projectId: string, newSessionDraft?: WorkbenchState["newSessionDraft"]) => {
			flushPendingTextProgress();
			const request = ++selectionRef.current;
			const previous = stateRef.current;
			const projectChanged = projectId !== previous.currentProjectId;
			const socket = socketRef.current;
			if (socket && (projectChanged || !newSessionDraft)) {
				if (previous.currentProjectId && previous.currentProjectId !== projectId) {
					webApi.unsubscribeProject(socket, previous.currentProjectId);
				}
				webApi.subscribeProject(socket, projectId);
			}
			if (projectChanged) {
				fileRequestRef.current++;
				fileMetadataPromisesRef.current.clear();
				projectTreeRefreshPromisesRef.current.clear();
				gitStatusPromiseRef.current = undefined;
				gitStatusRequestRef.current++;
				gitBranchesRequestRef.current++;
				gitHistoryRequestRef.current++;
				gitCommitRequestRef.current++;
				gitDiffRequestRef.current++;
				gitStatsRepositoryRef.current.clear();
				projectTreeGenerationRef.current++;
				sessionTreeRequestRef.current++;
			}
			if (previous.sessionId) {
				cacheSessionDetail(
					sessionDetailCacheRef.current,
					previous.sessionId,
					sessionDetailCacheFromState(previous),
				);
				if (socketRef.current) webApi.unsubscribeSession(socketRef.current, previous.sessionId);
			}
			if (previous.sessionId && !hasActiveSessionWork(previous)) {
				releaseIdleSession(previous.sessionId);
			}
			updateState((current) => ({
				...current,
				...projectInspectorStateForSelection(previous.currentProjectId, projectId),
				currentProjectId: projectId,
				newSessionDraft,
				statusText: "",
				...(!newSessionDraft || projectChanged ? { fileTree: undefined, fileTreeRootPath: undefined, fileTreeCache: {} } : {}),
				sessionId: undefined,
				loadingEarlier: false,
				session: undefined,
				sessionError: undefined,
				lease: undefined,
				readOnly: false,
				sessionReady: false,
				pendingUserPrompts: [],
				queuedUserPrompts: [],
				transcript: [],
				agentSteps: {},
				transcriptPageLoaded: false,
				transcriptLoading: false,
				transcriptError: undefined,
				transcriptGeneration: undefined,
				toolActivityEpoch: undefined,
				toolActivityRevision: undefined,
				transcriptRevision: undefined,
				transcriptLeafId: undefined,
				previousCursor: undefined,
				hasMorePrevious: false,
				currentOperation: undefined,
				liveTurnActive: false,
				liveTurnStartRevision: undefined,
				lastOutputSpeed: undefined,
				liveTools: {},
				liveSteps: {},
				liveTurnItems: [],
				liveCompaction: undefined,
				subagents: [],
				subagentsLoading: false,
				subagentsError: undefined,
				selectedSubagentId: undefined,
				subagentViews: {},
				sessionTree: [],
				sessionTreeLoading: false,
			}));
			return request;
		},
		[flushPendingTextProgress, updateState],
	);

	const selectProject = useCallback(
		async (projectId: string) => {
			const request = beginProjectSelection(projectId);
			try {
				await refreshProjectSessions(projectId);
			} catch (error) {
				showToast(errorMessage(error), "error");
			}
			if (request !== selectionRef.current) return;
			await loadProjectTreeRef.current();
			if (stateRef.current.inspectorOpen && stateRef.current.inspectorMode === "git")
				await loadGitStatusRef.current();
		},
		[beginProjectSelection, refreshProjectSessions, updateState, showToast],
	);

	const loadEarlier = useCallback(async () => {
		const current = stateRef.current;
		if (!current.sessionId || !current.previousCursor || current.loadingEarlier) return;
		const sessionId = current.sessionId;
		updateState((value) => ({ ...value, loadingEarlier: true, transcriptError: undefined }));
		try {
			await loadTranscript(sessionId, current.previousCursor, false, true);
		} finally {
			updateState((value) => (value.sessionId === sessionId ? { ...value, loadingEarlier: false } : value));
		}
	}, [loadTranscript, updateState]);

	const createSession = useCallback(async (
		agentProfile?: Pick<SubagentConfig, "id" | "name" | "icon">,
		projectId = stateRef.current.currentProjectId,
	) => {
		if (!projectId) return;
		const previous = stateRef.current;
		const draft = previous.newSessionDraft;
		const sameDraft = draft && draft.projectId === projectId && draft.profileId === agentProfile?.id && !draft.sessionId;
		if (sameDraft && !draft.failed) return draft.ready;
		const startedAt = Date.now();
		const key = sameDraft ? draft.key : createUuid();
		const clientRequestId = sameDraft ? draft.retryRequestId ?? createUuid() : key;
		let finish!: (id: string | undefined) => void;
		const ready = new Promise<string | undefined>((resolve) => { finish = resolve; });
		const pending = { key, projectId, profileId: agentProfile?.id, startedAt, ready, current: () => stateRef.current };
		const selection = beginProjectSelection(projectId, pending);
		recordBrowserDiagnostic("session.create.started", { projectId, selection });
		let createdId: string | undefined;
		try {
			const result = await webApi.createSession(projectId, agentProfile?.id, { deferActivation: !agentProfile, clientRequestId });
			const sessionId = result.session.id;
			if (selectionRef.current !== selection || stateRef.current.currentProjectId !== projectId) {
				releaseIdleSession(sessionId);
				return;
			}
			createdId = sessionId;
			recordBrowserDiagnostic("session.create.record", { sessionId, selection, elapsedMs: Date.now() - startedAt });
			updateState((current) => ({
				...current,
				projects: current.projects.map((project) =>
					project.id === projectId
						? {
								...project,
								sessions: [
									{
										...result.session,
										...(agentProfile
											? {
												profileId: agentProfile.id,
												profileName: agentProfile.name,
												...(agentProfile.icon ? { profileIcon: agentProfile.icon } : {}),
											}
											: {}),
										firstMessage: "",
										messageCount: 0,
									},
									...project.sessions.filter((session) => session.id !== result.session.id),
								],
							}
						: project,
				),
				sessionId,
				newSessionDraft: { ...pending, sessionId },
				session: result.session,
				lease: result.lease,
				transcriptPageLoaded: !agentProfile,
				transcriptGeneration: result.session.transcriptGeneration,
				transcriptRevision: result.session.transcriptRevision,
				transcriptLeafId: result.session.leafId,
			}));
			const subscription = subscribeSessionAndWait(sessionId);
			if (previous.currentProjectId !== projectId) {
				const inspector = stateRef.current;
				if (!inspector.projects.find((project) => project.id === projectId)?.sessionsLoaded)
					void refreshProjectSessions(projectId).catch((error) => showToast(errorMessage(error), "error"));
				if (inspector.inspectorOpen && inspector.inspectorMode === "files") void loadProjectTreeRef.current().catch(() => {});
				if (inspector.inspectorOpen && inspector.inspectorMode === "git") void loadGitStatusRef.current().catch(() => {});
			}
			const outcome = await subscription;
			if (selectionRef.current !== selection || !(await completeSessionSubscription(sessionId, outcome))) return;
			if (agentProfile && outcome !== "gap") {
				void Promise.all([loadSessionSnapshot(sessionId), loadSessionOperations(sessionId), loadTranscript(sessionId), loadSubagents(sessionId)])
					.catch((error) => showToast(errorMessage(error), "error"));
			}
			return sessionId;
		} catch (error) {
			if (selectionRef.current !== selection) return;
			if (!createdId) {
				// A failed fetch may have lost the response to a committed create. Reuse its ID on retry.
				const retryRequestId = error instanceof TypeError ? clientRequestId : undefined;
				updateState((current) => ({ ...current, newSessionDraft: { ...pending, failed: true, retryRequestId } }));
			}
			throw error;
		} finally {
			const current = stateRef.current;
			const usable = selectionRef.current === selection && current.sessionId === createdId && canSendPrompt(current);
			finish(usable ? createdId : undefined);
			recordBrowserDiagnostic("session.create.finished", { sessionId: createdId, selection, ready: usable, elapsedMs: Date.now() - startedAt });
		}
	}, [beginProjectSelection, completeSessionSubscription, loadSessionOperations, loadSessionSnapshot, loadSubagents,
		loadTranscript, refreshProjectSessions, showToast, subscribeSessionAndWait, updateState]);

	const sendMessage = useCallback(
		async (
			text: string,
			mode: ComposerMode = stateRef.current.composerMode,
			attachments?: PromptAttachment[],
			attachmentPreviews?: PromptAttachmentPreview[],
			displayText?: string,
		) => {
			const current = stateRef.current;
			if (!current.sessionId || current.stoppingSessionIds[current.sessionId] || !canSendPrompt(current)) return;
			if (hasActiveSessionWork(current) && mode === "prompt") mode = "follow-up";
			const value = text.trim();
			const fallbackDisplayText = attachmentPreviews?.length
				? `附件：${attachmentPreviews.map((attachment) => attachment.filename).join("、")}`
				: undefined;
			const visibleValue = displayText?.trim() || promptDisplayText(value) || fallbackDisplayText || value;
			if (!value) return;
			const queueId = createUuid();
			const queuedPrompt: QueuedUserPrompt | undefined =
				mode === "steer" || mode === "follow-up"
					? {
							id: queueId,
							text: value,
							displayText: visibleValue,
							delivery: mode,
							attachments: attachmentPreviews ?? [],
						}
					: undefined;
			const optimisticPrompt: PendingUserPrompt | undefined =
				mode === "prompt"
					? {
							id: `optimistic-user:${pendingUserPromptRef.current++}`,
							text: visibleValue,
							attachments: attachmentPreviews ?? [],
							afterEntryId: current.transcript.at(-1)?.entryId,
							queueId,
							sentAt: Date.now(),
						}
					: undefined;
			if (optimisticPrompt || queuedPrompt)
				updateState((next) =>
					next.sessionId === current.sessionId
						? {
								...next,
								...(optimisticPrompt
									? { pendingUserPrompts: [...next.pendingUserPrompts, optimisticPrompt] }
									: {}),
								...(queuedPrompt ? { queuedUserPrompts: [...next.queuedUserPrompts, queuedPrompt] } : {}),
								...(queuedPrompt?.delivery === "steer"
									? {
											liveTurnItems: appendLiveUserPrompt(
												next.liveTurnItems,
												queuedPrompt,
												next.liveTurnId,
												next.transcript.at(-1)?.entryId,
												runningAgentStepId(next.liveSteps),
											),
										}
									: {}),
								...(optimisticPrompt || queuedPrompt?.delivery === "steer"
									? { promptScrollRequest: (next.promptScrollRequest ?? 0) + 1 }
									: {}),
							}
						: next,
				);
			try {
				const { result, submittedMode } = await submitPromptWithFollowUpFallback(mode, (candidateMode) =>
					webApi.prompt(current.sessionId!, value, candidateMode, attachments, queueId),
				);
				updateState((next) => {
					if (next.sessionId !== current.sessionId) return next;
					const accepted = applyPromptAccepted(next, current.sessionId!, result.operation);
					const acceptedAsFollowUp =
						submittedMode === "follow-up" || result.operation?.type === "follow_up";
					const optimisticStillPending = Boolean(
						optimisticPrompt && accepted.pendingUserPrompts.some((prompt) => prompt.id === optimisticPrompt.id),
					);
					const pendingUserPrompts = reconcilePendingUserPrompts(accepted.pendingUserPrompts, accepted.transcript);
					const convertedQueuedPrompt =
						acceptedAsFollowUp && !queuedPrompt && queueId && optimisticStillPending
							? {
									id: queueId,
									text: value,
									displayText: visibleValue,
									delivery: "follow-up" as const,
									attachments: attachmentPreviews ?? [],
								}
							: undefined;
					const queuedUserPrompts = convertedQueuedPrompt
						? accepted.queuedUserPrompts.some((prompt) => prompt.id === convertedQueuedPrompt.id)
							? accepted.queuedUserPrompts.map((prompt) =>
									prompt.id === convertedQueuedPrompt.id ? convertedQueuedPrompt : prompt,
								)
							: [...accepted.queuedUserPrompts, convertedQueuedPrompt]
						: accepted.queuedUserPrompts;
					return {
						...accepted,
						pendingUserPrompts:
							acceptedAsFollowUp && optimisticPrompt
								? pendingUserPrompts.filter((prompt) => prompt.id !== optimisticPrompt.id)
								: pendingUserPrompts,
						promptSendTimes: withPromptSendTimes(accepted, accepted.transcript),
						queuedUserPrompts,
						projects: acceptedAsFollowUp
							? accepted.projects
							: updateSessionSummaryFirstMessage(accepted.projects, current.sessionId!, visibleValue),
					};
				});
			} catch (error) {
				if (optimisticPrompt || queuedPrompt)
					updateState((next) =>
						next.sessionId === current.sessionId
							? {
									...next,
									...(optimisticPrompt
										? {
												pendingUserPrompts: next.pendingUserPrompts.filter(
													(prompt) => prompt.id !== optimisticPrompt.id,
												),
											}
										: {}),
									...(queuedPrompt
										? {
												queuedUserPrompts: removeQueuedUserPrompt(next.queuedUserPrompts, queuedPrompt.id),
												liveTurnItems: removeLiveUserPrompt(next.liveTurnItems, queuedPrompt.id),
											}
										: {}),
								}
							: next,
					);
				throw error;
			}
		},
		[updateState],
	);

	const queueAction = useCallback(
		async (queueId: string, action: "remove" | "steer") => {
			const current = stateRef.current;
			if (!current.sessionId || !canSendPrompt(current)) return;
			const promptIndex = current.queuedUserPrompts.findIndex((prompt) => prompt.id === queueId);
			const prompt = promptIndex >= 0 ? current.queuedUserPrompts[promptIndex] : undefined;
			const livePromptIndex = current.liveTurnItems.findIndex(
				(item) => item.kind === "user" && item.queueId === queueId,
			);
			const livePrompt = livePromptIndex >= 0 ? current.liveTurnItems[livePromptIndex] : undefined;
			if (prompt) {
				updateState((next) => {
					if (next.sessionId !== current.sessionId) return next;
					const steeringPrompt = action === "steer" ? { ...prompt, delivery: "steer" as const } : undefined;
					return {
						...next,
						queuedUserPrompts:
							action === "remove"
								? removeQueuedUserPrompt(next.queuedUserPrompts, queueId)
								: next.queuedUserPrompts.map((candidate) =>
										candidate.id === queueId ? steeringPrompt! : candidate,
									),
						liveTurnItems:
							action === "remove"
								? removeLiveUserPrompt(next.liveTurnItems, queueId)
								: appendLiveUserPrompt(
										next.liveTurnItems,
									steeringPrompt!,
									next.liveTurnId,
									next.transcript.at(-1)?.entryId,
									runningAgentStepId(next.liveSteps),
								),
						...(action === "steer" && !livePrompt
							? { promptScrollRequest: (next.promptScrollRequest ?? 0) + 1 }
							: {}),
					};
				});
			}
			try {
				await webApi.queueAction(current.sessionId, queueId, action);
			} catch (error) {
				if (prompt) {
					updateState((next) => {
						if (next.sessionId !== current.sessionId) return next;
						let queuedUserPrompts = next.queuedUserPrompts;
						const existingIndex = queuedUserPrompts.findIndex((candidate) => candidate.id === queueId);
						if (existingIndex >= 0) {
							queuedUserPrompts = queuedUserPrompts.map((candidate) =>
								candidate.id === queueId ? prompt : candidate,
							);
						} else {
							queuedUserPrompts = [...queuedUserPrompts];
							queuedUserPrompts.splice(Math.min(promptIndex, queuedUserPrompts.length), 0, prompt);
						}
						let liveTurnItems = removeLiveUserPrompt(next.liveTurnItems, queueId);
						if (livePrompt) {
							liveTurnItems = [...liveTurnItems];
							liveTurnItems.splice(Math.min(livePromptIndex, liveTurnItems.length), 0, livePrompt);
						}
						return { ...next, queuedUserPrompts, liveTurnItems };
					});
				}
				throw error;
			}
		},
		[updateState],
	);

	const abort = useCallback(async () => {
		const current = stateRef.current;
		const sessionId = current.sessionId;
		if (!sessionId || current.stoppingSessionIds[sessionId]) return;
		updateState((next) => setSessionStopping(next, sessionId, true));
		try {
			const result = await webApi.abort(sessionId);
			updateState((next) => {
				const cleared = setSessionStopping(next, sessionId, false);
				if (cleared.sessionId !== sessionId) return cleared;
				const settled = clearUncommittedUserPrompts(cleared);
				const session = result.session ?? settled.session;
				if (!session || isOlderSessionSnapshot(settled.session, session)) return settled;
				return restoreRuntimeActivities(
					{
						...settled,
						session,
						currentOperation: operationForSessionSnapshot(settled.operations, session),
					},
					session,
				);
			});
			scheduleTranscriptRefresh(sessionId);
		} catch (error) {
			updateState((next) => setSessionStopping(next, sessionId, false));
			showToast(errorMessage(error), "error");
		}
	}, [scheduleTranscriptRefresh, showToast, updateState]);

	const renameSession = useCallback(
		async (sessionId: string, name: string) => {
			const current = stateRef.current;
			let temporaryLease = false;
			try {
				if (current.sessionId !== sessionId || !current.lease || current.readOnly) {
					const trackControl = current.sessionId === sessionId;
					if (trackControl)
						updateState((next) => updatePendingSessionControl(next, sessionId, 1));
					let controlled: Awaited<ReturnType<typeof webApi.control>>;
					try {
						controlled = await webApi.control(sessionId);
					} catch (error) {
						if (trackControl)
							updateState((next) => updatePendingSessionControl(next, sessionId, -1));
						throw error;
					}
					if (trackControl)
						updateState((next) => updatePendingSessionControl(next, sessionId, -1, controlled));
					if (!controlled.owned) {
						showToast("当前会话暂时无法修改", "warning");
						return;
					}
					temporaryLease = current.sessionId !== sessionId;
					if (current.sessionId === sessionId) {
						updateState((next) => ({
							...next,
							projects: updateSessionSummaryName(next.projects, sessionId, controlled.snapshot.name),
							session: controlled.snapshot,
							lease: controlled.lease,
							readOnly: false,
						}));
					}
				}
				const result = await webApi.renameSession(sessionId, name);
				updateState((next) => ({
					...next,
					projects: next.workspaceRevision === current.workspaceRevision ? updateSessionSummaryName(next.projects, sessionId, result.session.name) : next.projects,
					...(next.sessionId === sessionId ? { session: result.session } : {}),
				}));
				if (current.currentProjectId) await refreshProjectSessions(current.currentProjectId);
			} catch (error) {
				showToast(errorMessage(error), "error");
			} finally {
				if (temporaryLease) await webApi.release(sessionId).catch(() => {});
			}
		},
		[refreshProjectSessions, showToast, updateState],
	);

	const setSessionPinned = useCallback(
		async (sessionId: string, pinned: boolean) => {
			const current = stateRef.current;
			const project = current.projects.find((candidate) =>
				candidate.sessions.some((session) => session.id === sessionId),
			);
			if (!project) return;
			try {
				const result = await webApi.setSessionPinned(project.id, sessionId, pinned);
				updateState((next) => ({
					...next,
					projects: next.workspaceRevision !== current.workspaceRevision ? next.projects : next.projects.map((candidate) =>
						candidate.id === result.project.id ? result.project : candidate,
					),
				}));
				await refreshProjectSessions(project.id);
			} catch (error) {
				showToast(errorMessage(error), "error");
			}
		},
		[refreshProjectSessions, showToast, updateState],
	);

	const deleteSessions = useCallback(
		async (sessionIds: string[]): Promise<string[]> => {
			const ids = [...new Set(sessionIds)];
			if (ids.length === 0) return [];
			try {
				const result = await webApi.deleteSessions(ids);
				const deletedIds = result.deletedIds;
				const deleted = new Set(deletedIds);
				if (deleted.size > 0) {
					const current = stateRef.current;
					const currentSessionDeleted = Boolean(current.sessionId && deleted.has(current.sessionId));
					const currentProject = current.projects.find((project) => project.id === current.currentProjectId);
					const nextSessionId = currentProject?.sessions.find((session) => !deleted.has(session.id))?.id;
					for (const sessionId of deleted) {
						sessionDetailCacheRef.current.delete(sessionId);
						sessionDetailSeqRef.current.delete(sessionId);
						try { clearInteractiveUiSession(sessionId); }
						catch (error) { showToast(`会话已删除，但本浏览器交互状态未清除：${errorMessage(error)}`, "warning"); }
					}
					updateState((next) => {
						const projects = next.projects.map((project) => ({
							...project,
							sessions: project.sessions.filter((session) => !deleted.has(session.id)),
						}));
						if (!next.sessionId || !deleted.has(next.sessionId)) return { ...next, projects };
						return {
							...next,
							projects,
							sessionId: nextSessionId,
							loadingEarlier: false,
							session: undefined,
							lease: undefined,
							readOnly: false,
							sessionReady: false,
							pendingUserPrompts: [],
							queuedUserPrompts: [],
							transcript: [],
							agentSteps: {},
							transcriptPageLoaded: false,
							transcriptLoading: false,
							transcriptError: undefined,
							transcriptGeneration: undefined,
							toolActivityEpoch: undefined,
							toolActivityRevision: undefined,
							transcriptRevision: undefined,
							transcriptLeafId: undefined,
							previousCursor: undefined,
							hasMorePrevious: false,
							currentOperation: undefined,
							liveTurnActive: false,
							liveTurnStartRevision: undefined,
							lastOutputSpeed: undefined,
							liveTools: {},
							liveSteps: {},
							liveTurnItems: [],
							statusText: "",
							unreadSessionIds: Object.fromEntries(
								Object.entries(next.unreadSessionIds).filter(([id]) => !deleted.has(id)),
							) as Record<string, true>,
						};
					});
					if (currentSessionDeleted) {
						if (nextSessionId) await selectSession(nextSessionId);
						else await loadProjectTreeRef.current();
					}
				}
				if (result.failures.length === 1) showToast(result.failures[0]!.message, "error");
				else if (result.failures.length > 1) {
					showToast(`${result.failures.length} 个会话删除失败：${result.failures[0]!.message}`, "error");
				}
				return deletedIds;
			} catch (error) {
				showToast(errorMessage(error), "error");
				return [];
			}
		},
		[selectSession, showToast, updateState],
	);

	const deleteSession = useCallback(
		async (sessionId: string): Promise<boolean> => (await deleteSessions([sessionId])).includes(sessionId),
		[deleteSessions],
	);

	const fork = useCallback(
		async (entryId: string) => {
			const current = stateRef.current;
			if (!current.sessionId || current.readOnly) return;
			const oldSessionId = current.sessionId;
			const selectionRequest = selectionRef.current;
			const result = await webApi.fork(oldSessionId, entryId);
			if (selectionRef.current !== selectionRequest || stateRef.current.sessionId !== oldSessionId) {
				await webApi.release(result.session.id).catch(() => {});
				return;
			}
			selectionRef.current++;
			if (oldSessionId !== result.session.id) {
				cacheSessionDetail(sessionDetailCacheRef.current, oldSessionId, sessionDetailCacheFromState(current));
			}
			const socket = socketRef.current;
			if (socket && oldSessionId !== result.session.id) webApi.unsubscribeSession(socket, oldSessionId);
			updateState((next) => ({
				...next,
				sessionId: result.session.id,
				session: result.session,
				lease: result.lease,
				readOnly: false,
				sessionReady: false,
				pendingUserPrompts: [],
				queuedUserPrompts: [],
				transcript: [],
				agentSteps: {},
				transcriptPageLoaded: false,
				transcriptLoading: true,
				loadingEarlier: false,
				transcriptError: undefined,
				sessionError: undefined,
				toolActivityEpoch: undefined,
				toolActivityRevision: undefined,
				transcriptGeneration: undefined,
				transcriptRevision: undefined,
				transcriptLeafId: undefined,
				previousCursor: undefined,
				hasMorePrevious: false,
				currentOperation: undefined,
				liveTurnActive: false,
				liveTurnStartRevision: undefined,
				lastOutputSpeed: undefined,
				liveTools: {},
				liveSteps: {},
				liveTurnItems: [],
				liveCompaction: undefined,
			}));
			if (current.currentProjectId) await refreshProjectSessions(current.currentProjectId);
			if (socket && oldSessionId !== result.session.id) {
				const subscriptionResult = await subscribeSessionAndWait(result.session.id);
				await completeSessionSubscription(result.session.id, subscriptionResult);
			}
			await loadTranscript(result.session.id);
			await loadSessionTreeRef.current();
		},
		[
			completeSessionSubscription,
			loadTranscript,
			refreshProjectSessions,
			subscribeSessionAndWait,
			updateState,
		],
	);

	const reloadResources = useCallback(async () => {
		const { sessionId, currentProjectId } = stateRef.current;
		if (!sessionId) throw new Error("请先选择一个会话");
		showToast("正在重新加载会话资源…", "info");
		const result = await webApi.reloadResources(sessionId);
		if (stateRef.current.sessionId !== sessionId) return;
		updateState((current) => ({ ...current, session: result.session }));
		try {
			const [instructions, skills] = await Promise.all([
				webApi.hostInstructions(),
				currentProjectId ? webApi.projectSkills(currentProjectId) : undefined,
			]);
			if (stateRef.current.sessionId !== sessionId) return;
			updateState((current) => ({
				...current,
				hostInstructions: instructions.instructions,
				hostInstructionsError: undefined,
				...(skills ? { skills: skills.skills, skillDiagnostics: skills.diagnostics, skillsError: undefined } : {}),
			}));
			showToast("会话资源已重新加载，后续消息使用更新后的 AGENTS.md 和 Skill", "success");
		} catch (error) {
			showToast(`会话资源已重新加载，但资源列表刷新失败：${errorMessage(error)}`, "warning");
		}
	}, [showToast, updateState]);

	const compact = useCallback(
		async (customInstructions?: string) => {
			const current = stateRef.current;
			if (!current.sessionId || current.readOnly) return;
			const result = await webApi.compact(current.sessionId, customInstructions);
			updateState((next) =>
				next.sessionId === current.sessionId && result.operation.sessionId === current.sessionId
					? { ...next, currentOperation: result.operation }
					: next,
			);
		},
		[updateState],
	);

	const exportSession = useCallback(async () => {
		const current = stateRef.current;
		if (!current.sessionId || current.readOnly) return;
		const result = await webApi.exportSession(current.sessionId);
		showToast(`会话已导出：${result.path.split(/[\\/]/).at(-1) ?? "文件"}`, "success");
	}, [showToast]);

	const ensureSessionControl = useCallback(
		async (sessionId: string, options: { silent?: boolean } = {}): Promise<boolean> => {
			const current = stateRef.current;
			if (current.sessionId !== sessionId) return false;
			if (!current.readOnly && current.lease) return true;
			try {
				const selection = selectionRef.current;
				const controlled = await acquireSelectedSessionControl(sessionId, (next, controlled) => {
					const updated: WorkbenchState = {
						...next,
						projects: updateSessionSummaryName(next.projects, sessionId, controlled.snapshot.name),
						session: controlled.snapshot,
						currentOperation: operationForSessionSnapshot(next.operations, controlled.snapshot),
					};
					return restoreRuntimeActivities(updated, controlled.snapshot);
				});
				if (!controlled || stateRef.current.sessionId !== sessionId || selectionRef.current !== selection) return false;
				if (controlled.owned) return true;
				if (!options.silent) showToast("当前会话暂时无法修改", "warning");
				return false;
			} catch (error) {
				if (!options.silent) showToast(errorMessage(error), "error");
				return false;
			}
		},
		[acquireSelectedSessionControl, showToast, updateState],
	);

	const updateModel = useCallback(
		async (provider: string, id: string, contextWindow?: number) => {
			const sessionId = stateRef.current.sessionId;
			if (!sessionId || !(await ensureSessionControl(sessionId))) return;
			if (stateRef.current.sessionId !== sessionId) return;
			try {
				const result = await webApi.model(sessionId, provider, id, contextWindow);
				if (stateRef.current.sessionId !== sessionId) return;
				updateState((next) => ({
					...next,
					session: result.session,
					readOnly: result.session.writeAccess !== "owned",
				}));
			} catch (error) {
				showToast(errorMessage(error), "error");
			}
		},
		[ensureSessionControl, showToast, updateState],
	);

	const updateThinking = useCallback(
		async (level: string) => {
			const sessionId = stateRef.current.sessionId;
			if (!sessionId || !(await ensureSessionControl(sessionId))) return;
			if (stateRef.current.sessionId !== sessionId) return;
			try {
				const result = await webApi.thinking(sessionId, level);
				if (stateRef.current.sessionId !== sessionId) return;
				updateState((next) => ({
					...next,
					session: result.session,
					readOnly: result.session.writeAccess !== "owned",
				}));
			} catch (error) {
				showToast(errorMessage(error), "error");
			}
		},
		[ensureSessionControl, showToast, updateState],
	);

	const updateFastMode = useCallback(
		async (enabled: boolean) => {
			const sessionId = stateRef.current.sessionId;
			if (!sessionId || !(await ensureSessionControl(sessionId))) return;
			if (stateRef.current.sessionId !== sessionId) return;
			try {
				const result = await webApi.fastMode(sessionId, enabled);
				if (stateRef.current.sessionId !== sessionId) return;
				updateState((next) => ({
					...next,
					session: result.session,
					readOnly: result.session.writeAccess !== "owned",
				}));
				showToast(enabled ? "已切换至快速模式" : "已切换至普通模式", "success");
			} catch (error) {
				showToast(errorMessage(error), "error");
			}
		},
		[ensureSessionControl, showToast, updateState],
	);

	return {
		selectSession,
		selectProject,
		loadEarlier,
		createSession,
		sendMessage,
		queueAction,
		abort,
		renameSession,
		setSessionPinned,
		deleteSessions,
		deleteSession,
		fork,
		reloadResources,
		compact,
		exportSession,
		ensureSessionControl,
		updateModel,
		updateThinking,
		updateFastMode,
	};
}
