import { randomUUID } from "node:crypto";
import { existsSync, type FSWatcher, realpathSync, statSync, watch } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { raceWithAbortSignal } from "@earendil-works/pi-ai/utils/abort";
import {
	discoverSessionProfiles,
	readSessionHeader,
	type SessionCollaborationResult,
	type SessionCoordinator,
	type SessionCoordinatorProfile,
	type SessionCoordinatorResult,
	type SessionCoordinatorSummary,
	type SessionRoomMessage,
	type SessionRoomSummary,
	type SessionRoomTask,
	type SessionSendMode,
	type SessionWorkspaceMode,
	type SessionWorkspaceSnapshot,
	SettingsManager,
} from "@earendil-works/pi-coding-agent/core";
import {
	type AgentStep,
	assertWorkspaceCommandResult,
	type Capability,
	type ClientMessage,
	type CompletionResult,
	isSessionProgress,
	isSessionResultOperation,
	type JsonValue,
	type OperationSnapshot,
	RUNTIME_PROTOCOL_VERSION,
	type ServerEvent,
	type ServerMessage,
	type SessionActivity,
	type SessionProgress,
	type SessionStateSnapshot,
	type SessionSummary,
	type StartupInput,
	type SubagentSnapshot,
	type TranscriptItem,
} from "@lystar/code-web-protocol";
import { CollaborationWorkspaceManager } from "./collaboration-workspace.ts";
import { logRuntimeConnection, measureRuntimePhase, measureRuntimePhaseAsync } from "./connection-log.ts";
import { ContentStore } from "./content-store.ts";
import { type ControlLease, LeaseManager } from "./lease-manager.ts";
import { hashOperationPayload, OperationJournal, OperationJournalCorruptError } from "./operation-journal.ts";
import { ProjectFiles } from "./project-files.ts";
import { RuntimeBudget } from "./resource-budget.ts";
import { BUILTIN_SLASH_COMMANDS } from "./runtime-adapter.ts";
import { type RuntimeReadConcurrency, resolveRuntimeReadConcurrency } from "./runtime-read-concurrency.ts";
import { WebSessionHandoffServer } from "./session-handoff-server.ts";
import { createSessionHost, type SessionHost } from "./session-host-client.ts";
import { createHostedSession } from "./session-host-session.ts";
import {
	mergeSessionProgress,
	sessionProgressKey,
	shouldSendProgressImmediately,
} from "./session-progress-coalescing.ts";
import { SessionReadIndex } from "./session-read-index.ts";
import { roomAttachmentInput } from "./session-room-attachments.ts";
import { SessionRoomCoordinator } from "./session-room-coordinator.ts";
import { SESSION_ROOM_EXECUTION_RENEW_MS, SessionRoomStore } from "./session-room-store.ts";
import { observeSessionWait } from "./session-wait.ts";
import { isDiffTool } from "./tool-progress.ts";
import { readTranscriptPageWithinFrameBudget } from "./transcript-page-budget.ts";
import {
	projectTranscriptBatch,
	promptDisplayText,
	type TranscriptToolCallProjection,
} from "./transcript-projection.ts";
import { TranscriptReader } from "./transcript-reader.ts";
import type { RuntimeAdapter, RuntimeSession, SessionSummaryBase, UiRequestHandler } from "./types.ts";

const BASE_CAPABILITIES: Capability[] = [
	"session-paging",
	"session-control",
	"operation-journal",
	"project-trust-ui",
	"models",
	"models-auth",
	"skills",
	"git-inspector",
	"content-ref",
	"about",
	"diagnostics",
	"connections",
	"updates",
	"session-observation",
	"project-instructions",
	"host-instructions",
	"harness-import",
	"completion",
	"project-resources",
	"directory-browser",
	"external-resources",
	"workspace-api",
];

const SESSION_FILE_WATCH_DEBOUNCE_MS = 150;
const PROJECT_SESSION_CACHE_TTL_MS = 2_000;
const SESSION_FILE_FALLBACK_MIN_MS = 5_000;
const UPDATE_CHECK_CACHE_TTL_MS = 30_000;
const SESSION_FILE_FALLBACK_MAX_MS = 60_000;
const CONTENT_CLEANUP_INTERVAL_MS = 60_000;
const PROGRESS_BATCH_MS = 50;
const MAX_PENDING_PROGRESS = 64;
const MAX_OPERATION_MESSAGE_LENGTH = 16 * 1024;
const SESSION_HANDOFF_RECONNECT_INTERVAL_MS = 100;
const HOSTED_SESSION_OPEN_ATTEMPTS = 3;
const HOSTED_SESSION_OPEN_RETRY_MS = 400;
/** 会话宿主形态：默认进程内，只有显式设置 PI_WEB_SESSION_HOST=worker 才走独立线程。 */
function sessionHostMode(): "inline" | "worker" {
	return process.env.PI_WEB_SESSION_HOST === "worker" ? "worker" : "inline";
}

const SESSION_HANDOFF_RECONNECT_TIMEOUT_MS = 60_000;
const SESSION_HANDOFF_LOCAL_FALLBACK_MS = 5_000;

const ACTIVE_OPERATION_STATUSES = new Set<OperationSnapshot["status"]>(["accepted", "running", "waiting_for_input"]);
const BOOTSTRAP_OPERATION_LIMIT = 200;
const TERMINAL_OPERATION_STATUSES = new Set<OperationSnapshot["status"]>([
	"completed",
	"failed",
	"aborted",
	"interrupted",
]);

function operationMessageProgress(text: string, imageCount: number): JsonValue {
	const displayText = promptDisplayText(text);
	return {
		type: "message",
		text: displayText.slice(0, MAX_OPERATION_MESSAGE_LENGTH),
		...(displayText.length > MAX_OPERATION_MESSAGE_LENGTH ? { truncated: true } : {}),
		...(imageCount > 0 ? { imageCount } : {}),
	};
}

function sessionActivityFromOperation(status: OperationSnapshot["status"]): SessionActivity {
	switch (status) {
		case "accepted":
		case "running":
			return "running";
		case "waiting_for_input":
			return "waiting_for_input";
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "aborted":
			return "aborted";
		case "interrupted":
			return "interrupted";
	}
}

function isActiveSessionActivity(activity: SessionActivity): boolean {
	return activity === "running" || activity === "waiting_for_input";
}

const WORKSPACE_COMMANDS = {
	session_workspaces: true,
	session_accept_result: true,
	list_skills: true,
	list_harness_imports: true,
	import_harness_resources: true,
	list_subagent_configs: true,
	save_subagent_config: true,
	delete_subagent_config: true,
	set_skill_enabled: true,
	list_project_instructions: true,
	save_project_instruction: true,
	list_host_instructions: true,
	save_host_instruction: true,
	get_git_status: true,
	get_git_diff: true,
	get_git_stats: true,
	get_git_branches: true,
	get_git_history: true,
	get_git_commit: true,
	mutate_git: true,
	save_project_file: true,
	list_project_files: true,
	rename_project_file: true,
	delete_project_files: true,
	archive_project_files: true,
	read_project_file_chunk: true,
	start_project_upload: true,
	write_project_upload: true,
	cancel_project_upload: true,
	watch_project_files: true,
	unwatch_project_files: true,
	check_for_updates: true,
	list_settings: true,
	set_setting: true,
	list_models: true,
	list_model_providers: true,
	list_model_options: true,
	get_image_model_settings: true,
	set_image_model_settings: true,
	test_model_provider: true,
	remove_model_provider: true,
	set_provider_model_enabled: true,
	set_session_model: true,
	set_session_thinking: true,
	set_session_fast_mode: true,
	cycle_session_model: true,
	cycle_session_thinking: true,
	login_model_provider: true,
	logout_model_provider: true,
	get_project_trust: true,
	set_project_trust: true,
	list_packages: true,
	install_package: true,
	remove_package: true,
	update_packages: true,
	get_session_tree: true,
	get_session_info: true,
	list_fork_messages: true,
	fork_session: true,
	set_entry_label: true,
	navigate_session_tree: true,
	list_subagents: true,
	read_subagent: true,
	abort_subagent: true,
	continue_subagent: true,
	read_clipboard_text: true,
	read_clipboard_image: true,
	read_project_image: true,
	write_clipboard_text: true,
	get_changelog: true,
	render_rich_text: true,
	read_image_content: true,
	get_completions: true,
} as const;

function fallbackResourceCompletions(
	text: string,
	cursor: number,
	skills: ReadonlyArray<{ name: string; description?: string }>,
): CompletionResult | undefined {
	const before = text.slice(0, cursor);
	const slash = /^\/([^\s]*)$/.exec(before);
	if (slash) {
		const query = slash[1].toLowerCase();
		const items: CompletionResult["items"] = [
			...BUILTIN_SLASH_COMMANDS.map((command) => ({
				value: `/${command.name} `,
				label: command.name,
				description: command.description,
				kind: "command" as const,
			})),
			...skills.map((skill) => ({
				value: `/skill:${skill.name} `,
				label: `skill:${skill.name}`,
				description: skill.description,
				kind: "skill" as const,
			})),
		];
		return {
			prefixStart: 0,
			prefixEnd: cursor,
			items: items
				.filter((item) => `${item.label} ${item.description ?? ""}`.toLowerCase().includes(query))
				.slice(0, 50),
		};
	}

	const skill = /(?:^|\s)\$(\[?)([a-z0-9-]*)$/i.exec(before);
	if (!skill) return undefined;
	const query = skill[2].toLowerCase();
	const prefix = `$${skill[1]}${skill[2]}`;
	return {
		prefixStart: cursor - prefix.length,
		prefixEnd: cursor,
		items: skills
			.filter((candidate) => `${candidate.name} ${candidate.description ?? ""}`.toLowerCase().includes(query))
			.slice(0, 30)
			.map((candidate) => ({
				value: `$[${candidate.name}] `,
				label: candidate.name,
				description: candidate.description,
				kind: "skill" as const,
			})),
	};
}

function projectSessionProgress(value: JsonValue | SessionProgress): SessionProgress {
	if (isSessionProgress(value)) return value;
	const record =
		value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>) : undefined;
	return {
		type: "status",
		status: record?.type === "extension_error" ? "扩展运行失败" : "运行状态已更新",
	};
}

interface PendingSessionProgress {
	key?: string;
	progress: SessionProgress;
}

interface ClientConnection {
	id: string;
	clientInstanceId?: string;
	activeSessionCwd?: string;
	fileAbort: AbortController;
	send(message: ServerMessage): Promise<void>;
}

interface PendingUiRequest {
	operationId: string;
	clientInstanceId?: string;
	event: Extract<ServerEvent, { type: "ui_request" }>;
	resolve(response: { value?: JsonValue; confirmed?: boolean; cancelled?: boolean }): void;
	timer?: ReturnType<typeof setTimeout>;
	cleanup?: () => void;
}

interface SessionFileFact {
	updatedAt: number;
	messageCount: number;
	name?: string;
	writerLocked: boolean;
	transcriptGeneration?: string;
	transcriptRevision?: number;
}

interface RuntimeTranscriptFact {
	generation: string;
	revision: number;
}

interface SessionHandoffHost {
	runtime: RuntimeSession;
	server: WebSessionHandoffServer;
	ready: Promise<void>;
}

function protocolError(error: unknown): { code: string; message: string; retryable?: boolean; details?: JsonValue } {
	if (typeof error === "object" && error !== null) {
		const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown; details?: unknown };
		return {
			code: typeof candidate.code === "string" ? candidate.code : "internal_error",
			message: typeof candidate.message === "string" ? candidate.message : String(error),
			retryable: typeof candidate.retryable === "boolean" ? candidate.retryable : undefined,
			...(candidate.details === undefined ? {} : { details: jsonValue(candidate.details) }),
		};
	}
	return { code: "internal_error", message: String(error) };
}

function canonicalSessionPath(sessionPath: string): string {
	const resolvedPath = resolve(sessionPath);
	if (existsSync(resolvedPath)) return realpathSync(resolvedPath);
	return join(realpathSync(dirname(resolvedPath)), basename(resolvedPath));
}

function canonicalProjectCwd(cwd: string): string {
	return realpathSync(resolve(cwd));
}

function jsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}
function runtimeReadState(runtime: RuntimeSession): SessionStateSnapshot {
	return runtime.getReadState?.() ?? runtime.getSnapshot("available");
}

function projectFileCompletion(text: string, cursor: number): { prefixStart: number; query: string } | undefined {
	const before = text.slice(0, cursor);
	const match = /(?:^|[\s=(])(@"[^"]*|@[^\s]*)$/.exec(before);
	if (!match) return undefined;
	return {
		prefixStart: cursor - match[1].length,
		query: match[1].startsWith('@"') ? match[1].slice(2) : match[1].slice(1),
	};
}

function attachFileCompletion(text: string, cursor: number): { prefixStart: number; query: string } | undefined {
	const before = text.slice(0, cursor);
	const match = /^\/attach\s+(?:"([^"]*)|([^\n]*))$/.exec(before);
	if (!match) return undefined;
	const query = match[1] ?? match[2] ?? "";
	return { prefixStart: cursor - query.length - (match[1] === undefined ? 0 : 1), query };
}

function attachCompletionValue(value: string): string {
	const candidate = value.startsWith("@") ? value.slice(1).trimEnd() : value;
	return candidate.startsWith('"') && candidate.endsWith('"') ? candidate.slice(1, -1) : candidate;
}

type ObservedSessionSummary = Omit<SessionSummary, "writeAccess">;

type ProjectSessionSnapshot = {
	sessions: readonly ObservedSessionSummary[];
	rooms: readonly SessionRoomSummary[];
	expiresAt: number;
};

export class WebRuntimeService {
	readonly serverInstanceId = randomUUID();
	readonly hostInstanceId = randomUUID();
	readonly hostStartedAt = Date.now();
	private readonly clients = new Map<string, ClientConnection>();
	private readonly runtimes = new Map<string, RuntimeSession>();
	private readonly budget: RuntimeBudget;
	private readonly runtimeOpenings = new Map<string, Promise<RuntimeSession>>();
	private readonly runtimeDisposals = new Map<string, Promise<void>>();
	private readonly workspaceTransitions = new Map<string, Promise<unknown>>();
	private disposed = false;
	private readonly runtimeUnsubscribers = new Map<string, () => void>();
	private readonly activeOperationBySession = new Map<string, string>();
	private readonly scheduledOperations = new Set<string>();
	private readonly operationAbortControllers = new Map<string, AbortController>();
	private readonly operationRunPromises = new Map<string, Promise<void>>();
	private readonly operationAbortPromises = new Map<string, Promise<OperationSnapshot>>();
	private readonly runtimeAbortPromises = new Map<string, Promise<void>>();
	private readonly sessionStopPromises = new Map<string, Promise<{ stopped: boolean }>>();
	private readonly sessionStopCounts = new Map<string, number>();
	private readonly journalWritePromises = new Map<string, Promise<JsonValue>>();
	private readonly writeScopeQueues = new Map<string, Promise<void>>();
	private readonly snapshotRevisions = new Map<string, number>();
	private readonly snapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly progressTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly pendingProgress = new Map<string, { entries: PendingSessionProgress[]; textBytes: number }>();
	private readonly pendingUi = new Map<string, PendingUiRequest>();
	private readonly deferredLeases = new WeakSet<ReturnType<LeaseManager["acquire"]>>();
	private readonly browserLeases = new WeakSet<ControlLease>();
	private readonly idleSince = new WeakMap<RuntimeSession, number>();
	private executingRequests = 0;
	private readonly leases = new LeaseManager();
	private readonly transcriptReader: TranscriptReader;
	private readonly sessionReadIndex: SessionReadIndex;
	private readonly contentStore = new ContentStore();
	private readonly projectFiles = new ProjectFiles();
	private readonly collaborationWorkspaces: CollaborationWorkspaceManager;
	private readonly roomCoordinator: SessionRoomCoordinator;
	private readonly journal: OperationJournal;
	private readonly adapter: RuntimeAdapter;
	private updateCheckCache?: { expiresAt: number; value: JsonValue };
	private updateCheckPromise?: Promise<JsonValue>;
	private readonly runtimeSettings: SettingsManager;
	private readonly capabilities: Capability[];
	private readonly persistent: boolean;
	private readonly startupInput?: StartupInput;
	private readonly startupSessionPath?: string;
	private readonly watchedSessionFacts = new Map<string, Map<string, SessionFileFact>>();
	private readonly observedAt = new Map<string, number>();
	private readonly dirtyProjects = new Set<string>();
	private readonly pendingPolls = new Set<string>();
	private readonly repeatPolls = new Set<string>();
	private readonly sessionObservationQueues = new Map<string, Promise<void>>();
	private readonly sessionSummaryRequests = new Map<string, Promise<ObservedSessionSummary[]>>();
	private readonly projectSessionSnapshots = new Map<string, ProjectSessionSnapshot>();
	private readonly projectSessionRequests = new Map<string, Promise<ProjectSessionSnapshot>>();
	private readonly reconciledWorkspaceProjects = new Set<string>();
	private readonly pendingWorkspaceReleases = new Map<string, { cwd: string; sessionId: string }>();
	private readonly runtimeTranscriptFacts = new Map<string, RuntimeTranscriptFact>();
	private readonly sessionHandoffHosts = new Map<string, SessionHandoffHost>();
	private readonly sessionHandoffRecoveries = new Map<string, Promise<void>>();
	private readonly sessionsInHandoff = new Set<string>();
	private readonly coordinatorTasks = new Map<string, Promise<SessionCoordinatorResult | undefined>>();
	private readonly coordinatorTaskErrors = new Map<string, Error>();
	private readonly coordinatorDemand = new Set<string>();
	private readonly coordinatorWaitAbort = new AbortController();
	private readonly coordinatorSessionListeners = new Set<(sessionPath: string) => void>();
	private readonly roomDeliveryDemand = new Set<string>();
	private readonly roomDeliveryQueues = new Map<string, Promise<void>>();
	private readonly roomModelTurns = new Map<string, Set<Promise<void>>>();
	private readonly roomStore: SessionRoomStore;
	private readonly sessionsBeingDeleted = new Set<string>();
	private modelCatalogRevision = 1;
	private readonly sessionWatchers = new Map<string, FSWatcher>();
	private sessionRefreshTimer?: ReturnType<typeof setTimeout>;
	private sessionFallbackTimer?: ReturnType<typeof setTimeout>;
	private sessionFallbackDelay = SESSION_FILE_FALLBACK_MIN_MS;
	private readonly contentCleanupTimer: ReturnType<typeof setInterval>;
	private readonly agentDir: string;
	/** 会话宿主按 sessionPath 唯一：同一会话不允许两个线程同时持锁。 */
	private readonly sessionHosts = new Map<string, SessionHost>();

	constructor(
		adapter: RuntimeAdapter,
		options: {
			agentDir: string;
			journalPath?: string;
			persistent?: boolean;
			startupInput?: StartupInput;
			startupSessionPath?: string;
		},
	) {
		this.adapter = adapter;
		this.agentDir = options.agentDir;
		this.sessionReadIndex = adapter.getSessionReadIndex?.() ?? new SessionReadIndex(options.agentDir);
		this.transcriptReader = new TranscriptReader(undefined, this.sessionReadIndex);
		this.budget = new RuntimeBudget(() => {
			this.projectSessionSnapshots.clear();
			this.transcriptReader.clearSearchCache();
			this.sessionReadIndex.trimCache();
		});
		this.runtimeSettings = SettingsManager.create(this.agentDir, this.agentDir);
		this.collaborationWorkspaces = new CollaborationWorkspaceManager(this.agentDir);
		this.roomStore = new SessionRoomStore(join(this.agentDir, "host", "collaboration-rooms.jsonl"), (change) => {
			void this.broadcast({ type: "room_updated", ...change });
		});
		this.roomCoordinator = new SessionRoomCoordinator({
			store: this.roomStore,
			getAvailability: (cwd, sessionId) => this.getSessionRoomAvailability(cwd, sessionId),
			getProfileDescription: (cwd, profileId) =>
				discoverSessionProfiles(cwd, this.agentDir).find((profile) => profile.id === profileId)?.description,
			acceptTaskResult: (task, ownerSessionId) => this.acceptRoomTaskResult(task, ownerSessionId),
			onDeliverySettled: (cwd) => this.retryPendingWorkspaceReleases(cwd),
			deliver: (input) =>
				measureRuntimePhaseAsync(
					"room.deliver",
					{ roomId: input.message.roomId, messageId: input.message.id, targetSessionId: input.targetSessionId },
					() => this.deliverSessionRoomMessage(input.cwd, input.targetSessionId, input.message, input.messages),
				),
		});
		this.adapter.setSessionCoordinator?.(this.createSessionCoordinator());
		this.persistent = options.persistent === true;
		this.startupInput = options.startupInput;
		this.startupSessionPath = options.startupSessionPath
			? canonicalSessionPath(options.startupSessionPath)
			: undefined;
		this.capabilities = options.persistent ? [...BASE_CAPABILITIES, "remote-detach"] : BASE_CAPABILITIES;
		this.journal = new OperationJournal(options.journalPath ?? join(options.agentDir, "host", "operations.jsonl"));
		try {
			this.journal.markInterrupted();
		} catch (error) {
			if (!(error instanceof OperationJournalCorruptError)) throw error;
		}
		if (this.persistent) {
			void this.journal.prepare().catch((error: unknown) => {
				logRuntimeConnection("journal_prepare_failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
		this.contentCleanupTimer = setInterval(() => {
			this.contentStore.evictExpired();
			if (this.persistent)
				void this.reclaimIdleRuntime().catch((error: unknown) => {
					logRuntimeConnection("idle_reclaim_failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
		}, CONTENT_CLEANUP_INTERVAL_MS);
		this.contentCleanupTimer.unref?.();
	}

	getRuntimeReadConcurrency(): RuntimeReadConcurrency {
		const globalSettings = this.runtimeSettings.getGlobalSettings() as { runtimeReadConcurrency?: unknown };
		const configured =
			typeof globalSettings.runtimeReadConcurrency === "number" ? globalSettings.runtimeReadConcurrency : 0;
		return resolveRuntimeReadConcurrency(configured);
	}

	private createSessionCoordinator(): SessionCoordinator {
		return {
			room: this.roomCoordinator.api(),
			create: (input) => this.createCoordinatorSession(input),
			send: (input) => this.sendCoordinatorMessage(input),
			wait: (input) => this.waitForCoordinatorSessions(input),
			list: (input) => this.listCoordinatorSessions(input),
			profiles: (input) => this.listCoordinatorProfiles(input),
			stop: (input) => this.stopCoordinatorSession(input),
			accept: (input) => this.acceptCoordinatorResult(input.cwd, input.sessionId, input.callerSessionId),
			workspaces: (input) => this.sessionWorkspaces(input.cwd, input.action, input.sessionIds),
		};
	}

	private coordinatorUiHandler(
		sessionPath?: string,
		options: { suppressInfoNotifications?: boolean } = {},
	): UiRequestHandler {
		return this.createUiRequestHandler(
			() => `session-coordinator:${sessionPath ?? "pending"}`,
			sessionPath,
			undefined,
			options,
		);
	}

	private coordinatorSummary(
		base: Awaited<ReturnType<RuntimeAdapter["listSessions"]>>[number],
		runtime?: RuntimeSession,
	): SessionCoordinatorSummary {
		const snapshot = runtime?.getSnapshot("available");
		const pendingTask = this.coordinatorTasks.has(canonicalSessionPath(base.path));
		const observedActivity =
			snapshot && isActiveSessionActivity(snapshot.activity)
				? snapshot.activity
				: base.activity !== "idle"
					? base.activity
					: (base.collaborationResult?.outcome ?? base.activity);
		// 协作任务包含结果持久化和工作区交付，尚未结束时不复用上一轮结果。
		const activity = pendingTask && observedActivity !== "waiting_for_input" ? "running" : observedActivity;
		return {
			id: base.id,
			...(base.name ? { name: base.name } : {}),
			cwd: base.cwd,
			...(base.parentId ? { parentId: base.parentId } : {}),
			...(base.profileId ? { profileId: base.profileId } : {}),
			...(base.profileName ? { profileName: base.profileName } : {}),
			...(base.profileIcon ? { profileIcon: base.profileIcon } : {}),
			activity,
			messageCount: base.messageCount,
			firstMessage: base.firstMessage,
			...(base.workspace ? { workspace: base.workspace } : {}),
			...(base.taskId ? { taskId: base.taskId } : {}),
			...(base.taskDescription ? { taskDescription: base.taskDescription } : {}),
			...(!pendingTask && base.collaborationResult
				? { result: { ...base.collaborationResult, sessionId: base.id } }
				: {}),
		};
	}

	private runtimeCoordinatorBase(runtime: RuntimeSession): SessionSummaryBase {
		const snapshot = runtime.getSnapshot("available");
		const header = existsSync(runtime.sessionPath) ? readSessionHeader(runtime.sessionPath) : undefined;
		return {
			path: runtime.sessionPath,
			id: snapshot.id,
			cwd: snapshot.cwd,
			createdAt: snapshot.createdAt,
			updatedAt: snapshot.updatedAt,
			messageCount: 0,
			firstMessage: "未命名会话",
			activity: snapshot.activity,
			...(snapshot.name ? { name: snapshot.name } : {}),
			...(header?.profile
				? { profileId: header.profile.id, profileName: header.profile.name, profileIcon: header.profile.icon }
				: {}),
			...(header?.collaborationWorkspace ? { workspace: header.collaborationWorkspace } : {}),
			...(header?.collaborationTask
				? {
						taskId: header.collaborationTask.id,
						taskDescription: header.collaborationTask.description,
						parentId: header.collaborationTask.parentSessionId,
					}
				: {}),
		};
	}

	private async findCoordinatorSession(
		cwd: string,
		sessionId: string,
	): Promise<{ base: Awaited<ReturnType<RuntimeAdapter["listSessions"]>>[number]; path: string }> {
		const sessions = await this.adapter.listSessions(cwd);
		const live = [...this.runtimes.values()].find((runtime) => runtimeReadState(runtime).id === sessionId);
		const session =
			sessions.find((item) => item.id === sessionId) ?? (live ? this.runtimeCoordinatorBase(live) : undefined);
		if (!session) throw Object.assign(new Error(`未找到会话：${sessionId}`), { code: "session_not_found" });
		return { base: session, path: canonicalSessionPath(session.path) };
	}

	private async persistCoordinatorResult(runtime: RuntimeSession, result: SessionCollaborationResult): Promise<void> {
		if (!runtime.recordCollaborationResult) {
			throw Object.assign(new Error("当前会话运行时不支持持久化协作结果"), {
				code: "session_result_persistence_unavailable",
				retryable: true,
			});
		}
		await runtime.recordCollaborationResult(result);
	}

	private async runCoordinatorPrompt(
		runtime: RuntimeSession,
		taskId: string,
		text: string,
		workspace?: SessionWorkspaceSnapshot,
		roomMessage?: SessionRoomMessage,
	): Promise<SessionCoordinatorResult> {
		const snapshot = runtime.getSnapshot("available");
		let promptSucceeded = false;
		let errorMessage: string | undefined;
		try {
			if (workspace && workspace.status !== "active") {
				if (!runtime.updateCollaborationWorkspace) throw new Error("Runtime 不支持更新任务基线");
				workspace = await this.collaborationWorkspaces.resume(workspace);
				await runtime.updateCollaborationWorkspace(workspace);
			}
			const promptText =
				workspace?.mode === "shared"
					? `${text}\n\n当前工作区用于只读调查或评审。可使用角色配置中的工具完成查询，不修改项目文件；需要写入时向主会话说明，由用户选择直接工作或隔离模式。`
					: text;
			if (roomMessage) {
				if (!runtime.promptWithOrigin) throw new Error("任务执行会话不支持结构化输入");
				await this.runRoomModelTurn(runtime, () =>
					runtime.promptWithOrigin!(promptText, undefined, {
						inputId: roomMessage.id,
						origin: {
							type: "room",
							roomId: roomMessage.roomId,
							messageId: roomMessage.id,
							seq: roomMessage.seq,
							kind: "task",
							senderSessionId: roomMessage.senderSessionId,
							taskId: roomMessage.taskId,
						},
					}),
				);
			} else await runtime.prompt(promptText);
			promptSucceeded = true;
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : String(error);
		}

		const sessions = await this.adapter.listSessions(workspace?.projectCwd ?? snapshot.cwd);
		const base = sessions.find(
			(session) => canonicalSessionPath(session.path) === canonicalSessionPath(runtime.sessionPath),
		);
		const outcome: SessionCoordinatorResult["outcome"] = promptSucceeded
			? base?.activity === "completed" ||
				base?.activity === "failed" ||
				base?.activity === "aborted" ||
				base?.activity === "interrupted"
				? base.activity
				: "completed"
			: base?.activity === "failed" || base?.activity === "aborted" || base?.activity === "interrupted"
				? base.activity
				: "failed";
		const resultText = promptSucceeded
			? runtime.getLastAssistantTextAsync
				? await runtime.getLastAssistantTextAsync()
				: runtime.getLastAssistantText()
			: undefined;
		let delivery: Awaited<ReturnType<CollaborationWorkspaceManager["collect"]>> | undefined;
		if (workspace) {
			try {
				delivery = await this.collaborationWorkspaces.collect(workspace, outcome);
			} catch (error) {
				const deliveryError = error instanceof Error ? error.message : String(error);
				errorMessage = [errorMessage, `工作区交付失败：${deliveryError}`].filter(Boolean).join("\n");
			}
		}
		const result: SessionCoordinatorResult = {
			taskId,
			sessionId: snapshot.id,
			outcome,
			...(resultText ? { resultText } : {}),
			...(errorMessage ? { error: errorMessage } : {}),
			completedAt: new Date().toISOString(),
			...(delivery
				? {
						workspace: delivery.workspace,
						changedFiles: delivery.changedFiles,
						...(delivery.deliveryCommit ? { deliveryCommit: delivery.deliveryCommit } : {}),
						...(delivery.patchPath ? { patchPath: delivery.patchPath } : {}),
					}
				: {}),
		};
		await this.persistCoordinatorResult(runtime, result);
		return result;
	}

	private async recoverCoordinatorTask(
		found: Awaited<ReturnType<WebRuntimeService["findCoordinatorSession"]>>,
	): Promise<void> {
		if (!found.base.taskId || found.base.collaborationResult || this.coordinatorTasks.has(found.path)) return;
		const live = this.runtimes.get(found.path);
		// 任务记录缺失不代表任务已停止；活跃 Runtime 或外部 Writer 仍是执行事实源。
		if (
			(live?.isConnected?.() !== false && live && isActiveSessionActivity(runtimeReadState(live).activity)) ||
			this.adapter.isSessionWriterLocked(found.path)
		)
			return;
		const runtime = await this.ensureRuntime(found.path, this.coordinatorUiHandler(found.path), {
			deferExtensionLifecycle: true,
		});
		if (isActiveSessionActivity(runtimeReadState(runtime).activity)) return;
		const outcome: SessionCoordinatorResult["outcome"] =
			found.base.activity === "completed" ||
			found.base.activity === "failed" ||
			found.base.activity === "aborted" ||
			found.base.activity === "interrupted"
				? found.base.activity
				: "interrupted";
		const resultText = runtime.getLastAssistantTextAsync
			? await runtime.getLastAssistantTextAsync()
			: runtime.getLastAssistantText();
		let delivery: Awaited<ReturnType<CollaborationWorkspaceManager["collect"]>> | undefined;
		let errorMessage = outcome === "interrupted" ? "Runtime 重启后任务未完成" : undefined;
		if (found.base.workspace) {
			try {
				delivery = await this.collaborationWorkspaces.collect(found.base.workspace, outcome);
			} catch (error) {
				const deliveryError = error instanceof Error ? error.message : String(error);
				errorMessage = [errorMessage, `工作区交付失败：${deliveryError}`].filter(Boolean).join("\n");
			}
		}
		await this.persistCoordinatorResult(runtime, {
			taskId: found.base.taskId,
			outcome,
			...(resultText ? { resultText } : {}),
			...(errorMessage ? { error: errorMessage } : {}),
			completedAt: new Date().toISOString(),
			...(delivery
				? {
						workspace: delivery.workspace,
						changedFiles: delivery.changedFiles,
						...(delivery.deliveryCommit ? { deliveryCommit: delivery.deliveryCommit } : {}),
						...(delivery.patchPath ? { patchPath: delivery.patchPath } : {}),
					}
				: {}),
		});
	}

	private trackCoordinatorTask(sessionPath: string, task: Promise<SessionCoordinatorResult | undefined>): void {
		this.coordinatorDemand.add(sessionPath);
		this.coordinatorTaskErrors.delete(sessionPath);
		const tracked = task
			.catch((error: unknown) => {
				const failure = error instanceof Error ? error : new Error(String(error));
				if (this.coordinatorTasks.get(sessionPath) === tracked)
					this.coordinatorTaskErrors.set(sessionPath, failure);
				logRuntimeConnection("coordinator_task_failed", { sessionPath, error: failure.message });
				throw failure;
			})
			.finally(async () => {
				if (this.coordinatorTasks.get(sessionPath) !== tracked) return;
				this.coordinatorDemand.delete(sessionPath);
				try {
					const runtime = this.runtimes.get(sessionPath);
					if (runtime) {
						await this.sendSessionSnapshots(runtime);
						await this.broadcast({ type: "transcript_changed", sessionPath });
						await this.broadcast({ type: "sessions_changed", cwd: runtimeReadState(runtime).cwd });
					}
					await this.disposeRuntimeIfUnused(sessionPath);
				} finally {
					if (this.coordinatorTasks.get(sessionPath) === tracked) {
						this.coordinatorTasks.delete(sessionPath);
						this.notifyCoordinatorSessionChanged(sessionPath);
					}
				}
			});
		this.coordinatorTasks.set(sessionPath, tracked);
		void tracked.catch(() => {});
	}

	private async createCoordinatorSession(
		input: Parameters<SessionCoordinator["create"]>[0],
		options: { deferTask?: boolean; workspace?: SessionWorkspaceSnapshot } = {},
	): Promise<Awaited<ReturnType<SessionCoordinator["create"]>>> {
		const profileId = input.profileId;
		const taskText = input.task?.trim();
		if (input.workspaceMode && !taskText) {
			throw Object.assign(new Error("指定工作区模式时必须提供任务"), {
				code: "workspace_task_required",
				retryable: false,
			});
		}
		const collaborationTask = taskText
			? {
					id: randomUUID(),
					description: taskText,
					...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
					createdAt: new Date().toISOString(),
				}
			: undefined;
		const profile = profileId
			? discoverSessionProfiles(input.cwd, this.agentDir).find((candidate) => candidate.id === profileId)
			: undefined;
		const workspaceMode: SessionWorkspaceMode | undefined = collaborationTask
			? (input.workspaceMode ?? profile?.workspaceMode ?? "direct")
			: undefined;
		let workspace: SessionWorkspaceSnapshot | undefined;
		if (options.workspace) {
			workspace =
				options.workspace.status === "released"
					? await this.collaborationWorkspaces.create(input.cwd, options.workspace.mode, randomUUID())
					: options.workspace;
		} else if (workspaceMode) {
			workspace = await this.collaborationWorkspaces.create(input.cwd, workspaceMode, randomUUID());
		}
		let runtime: RuntimeSession;
		try {
			runtime = await this.budget.open(() =>
				this.adapter.createSession(workspace?.cwd ?? input.cwd, this.coordinatorUiHandler(), {
					parentSession: input.parentSessionFile,
					...(profileId ? { profileId } : {}),
					...(collaborationTask ? { collaborationTask } : {}),
					...(workspace ? { collaborationWorkspace: workspace } : {}),
					...(this.adapter.getSessionDirectory ? { sessionDir: this.adapter.getSessionDirectory(input.cwd) } : {}),
				}),
			);
		} catch (error) {
			if (workspace) await this.collaborationWorkspaces.release(workspace).catch(() => {});
			throw error;
		}
		const sessionPath = canonicalSessionPath(runtime.sessionPath);
		this.attachRuntime(runtime);
		await this.ensureSessionHandoffServer(runtime);
		if (collaborationTask && !options.deferTask) {
			this.trackCoordinatorTask(
				sessionPath,
				this.runCoordinatorPrompt(runtime, collaborationTask.id, collaborationTask.description, workspace),
			);
		}
		const base = {
			...this.runtimeCoordinatorBase(runtime),
			...(input.parentSessionId ? { parentId: input.parentSessionId } : {}),
		};
		await this.broadcast({ type: "sessions_changed", cwd: input.cwd });
		return {
			session: this.coordinatorSummary(base, runtime),
			accepted: true,
			...(collaborationTask ? { taskId: collaborationTask.id } : {}),
		};
	}

	private getSessionRoomAvailability(_cwd: string, sessionId: string): SessionActivity | undefined {
		for (const runtime of this.runtimes.values()) {
			const snapshot = runtime.getSnapshot("available");
			if (snapshot.id === sessionId) return snapshot.activity;
		}
		return undefined;
	}

	private async runRoomModelTurn<T>(runtime: RuntimeSession, run: () => Promise<T>): Promise<T> {
		const provider = runtimeReadState(runtime).model?.provider ?? "default";
		const turns = this.roomModelTurns.get(provider) ?? new Set<Promise<void>>();
		this.roomModelTurns.set(provider, turns);
		while (turns.size >= 2) await Promise.race(turns);
		if (this.disposed) throw new Error("Web Runtime 已关闭");
		let release!: () => void;
		const turn = new Promise<void>((resolve) => {
			release = resolve;
		});
		turns.add(turn);
		try {
			return await run();
		} finally {
			turns.delete(turn);
			release();
		}
	}

	private async acceptRoomTaskResult(
		task: SessionRoomTask,
		ownerSessionId: string,
	): Promise<SessionCollaborationResult> {
		const current = this.roomStore.validateTaskUpdate(task.roomId, task.id, ownerSessionId, "done", "验收执行成果");
		if (this.roomStore.room(task.roomId).ownerSessionId !== ownerSessionId)
			throw Object.assign(new Error("只有协作负责人可以接收任务产物"), {
				code: "room_task_owner_required",
				retryable: false,
			});
		if (
			current.execution?.sessionId !== task.execution?.sessionId ||
			current.execution?.result?.taskId !== task.execution?.result?.taskId
		)
			throw Object.assign(new Error("任务执行结果已变化，请重新查看"), {
				code: "room_task_execution_conflict",
				retryable: false,
			});
		const result = current.execution?.result;
		if (!result || result.outcome !== "completed" || result.error)
			throw Object.assign(new Error("任务没有可接收的成功结果"), {
				code: "room_task_result_invalid",
				retryable: false,
			});
		if (!task.execution?.sessionId) throw new Error("任务缺少执行会话");
		const cwd = this.roomStore.room(task.roomId).cwd;
		return this.acceptCoordinatorResult(cwd, task.execution.sessionId, ownerSessionId);
	}

	private async transitionWorkspace<T>(sessionPath: string, run: () => Promise<T>): Promise<T> {
		const previous = this.workspaceTransitions.get(sessionPath);
		const transition = Promise.resolve(previous)
			.catch(() => {})
			.then(run);
		this.workspaceTransitions.set(sessionPath, transition);
		try {
			return await transition;
		} finally {
			if (this.workspaceTransitions.get(sessionPath) === transition) this.workspaceTransitions.delete(sessionPath);
		}
	}

	private workspaceBusyReason(base: SessionSummaryBase, includePending = true): string | undefined {
		const path = canonicalSessionPath(base.path);
		const runtime = this.runtimes.get(path);
		if (
			this.coordinatorTasks.has(path) ||
			this.runtimeOpenings.has(path) ||
			this.sessionsInHandoff.has(path) ||
			this.isSessionStopping(path) ||
			this.sessionsBeingDeleted.has(path)
		)
			return "任务正在执行或切换工作区";
		if (runtime && this.isRuntimeActive(runtime)) return "任务正在执行或等待回复";
		if (isActiveSessionActivity(base.activity) && !runtime) return "会话仍在执行或等待回复";
		if (!runtime && this.adapter.isSessionWriterLocked(path)) return "工作区仍由其他会话占用";
		if (runtime?.hasExternalClients?.()) return "会话仍由其他客户端使用";
		if (includePending && (this.coordinatorDemand.has(path) || this.roomDeliveryDemand.has(path)))
			return "会话还有待处理任务";
		if (
			includePending &&
			this.journal.list(path).some((operation) => ACTIVE_OPERATION_STATUSES.has(operation.status))
		)
			return "还有排队任务";
		if (
			includePending &&
			this.roomStore
				.pending()
				.some((pending) => pending.targetSessionId === base.id || pending.targetSessionId === base.parentId)
		)
			return "还有待处理的协作消息";
		return undefined;
	}

	private async releaseCoordinatorWorkspace(base: SessionSummaryBase): Promise<SessionWorkspaceSnapshot | undefined> {
		const workspace = base.workspace;
		if (!workspace) return undefined;
		const path = canonicalSessionPath(base.path);
		if (workspace.status === "accepted" && workspace.mode !== "direct" && workspace.mode !== "shared")
			this.pendingWorkspaceReleases.set(path, { cwd: workspace.projectCwd, sessionId: base.id });
		else this.pendingWorkspaceReleases.delete(path);
		const reason =
			this.workspaceBusyReason(base) ??
			(this.leases.has(path) ? "会话当前已打开" : await this.collaborationWorkspaces.canRelease(workspace));
		if (reason) return { ...workspace, retainedReason: reason };
		if (!this.adapter.relocateSession) return { ...workspace, retainedReason: "Runtime 不支持工作区恢复" };
		await this.disposeRuntime(path);
		if (this.runtimes.has(path) || this.adapter.isSessionWriterLocked(path))
			return { ...workspace, retainedReason: "工作区仍由其他会话占用" };
		const released: SessionWorkspaceSnapshot = {
			...workspace,
			cwd: workspace.projectCwd,
			status: "released",
			sizeBytes: 0,
			retainedReason: undefined,
		};
		// writer lease 贯穿记录更新和目录移除，阻止其他 Runtime 提前续接。
		await this.adapter.relocateSession(path, released, async () => {
			await this.collaborationWorkspaces.release(workspace);
		});
		this.pendingWorkspaceReleases.delete(path);
		for (const summary of this.roomStore.listAllRooms(workspace.projectCwd)) {
			for (const task of this.roomStore.listTasks(summary.room.id)) {
				if (task.execution?.sessionId !== base.id || !task.execution.result) continue;
				this.roomStore.recordTaskAcceptance(summary.room.id, task.id, summary.room.ownerSessionId, {
					...task.execution.result,
					workspace: released,
				});
			}
		}
		await this.broadcast({ type: "sessions_changed", cwd: workspace.projectCwd });
		return released;
	}

	private async acceptCoordinatorResult(
		cwd: string,
		sessionId: string,
		callerSessionId?: string,
	): Promise<SessionCollaborationResult> {
		const found = await this.findCoordinatorSession(cwd, sessionId);
		return this.transitionWorkspace(found.path, async () => {
			const current = await this.findCoordinatorSession(cwd, sessionId);
			const roomTasks = this.roomStore.listAllRooms(cwd).flatMap(({ room }) =>
				this.roomStore
					.listTasks(room.id)
					.filter((task) => task.execution?.sessionId === sessionId)
					.map((task) => ({ room, task })),
			);
			if (
				callerSessionId &&
				(roomTasks.length
					? roomTasks.some(({ room }) => room.ownerSessionId !== callerSessionId)
					: current.base.parentId !== callerSessionId)
			)
				throw new Error(roomTasks.length ? "只有协作负责人可以接收任务产物" : "只能接收自己的子会话产物");
			for (const { room, task } of roomTasks)
				this.roomStore.validateTaskUpdate(room.id, task.id, room.ownerSessionId, "done", "验收执行成果");
			const result = current.base.collaborationResult;
			if (!result || result.outcome !== "completed" || result.error) throw new Error("会话没有可接收的成功结果");
			if (!result.workspace || result.workspace.status === "released") return result;
			const busy = this.workspaceBusyReason(current.base, false);
			if (busy) throw Object.assign(new Error(busy), { code: "workspace_busy", retryable: true });
			const runtime = await this.ensureRuntime(current.path, this.coordinatorUiHandler(current.path), {
				workspaceTransition: true,
			});
			const workspace = await this.enqueueWriteScope(`workspace-project:${cwd}`, () =>
				this.collaborationWorkspaces.receive(result.workspace!, result.changedFiles),
			);
			const accepted = { ...result, workspace };
			await this.persistCoordinatorResult(runtime, accepted);
			const updated = await this.findCoordinatorSession(cwd, sessionId);
			const released = await this.releaseCoordinatorWorkspace({ ...updated.base, workspace });
			const finalResult = { ...accepted, workspace: released ?? workspace };
			const live = this.runtimes.get(current.path);
			if (live) await this.persistCoordinatorResult(live, finalResult);
			for (const { room, task } of roomTasks) {
				this.roomStore.recordTaskAcceptance(room.id, task.id, room.ownerSessionId, finalResult);
				this.roomStore.updateTask(room.id, task.id, room.ownerSessionId, "done", "已验收并接收执行成果");
			}
			await this.broadcast({ type: "sessions_changed", cwd });
			return finalResult;
		});
	}

	private async sessionWorkspaces(cwd: string, action: "preview" | "cleanup", sessionIds?: readonly string[]) {
		const sessions = await this.adapter.listSessions(cwd);
		const selected = sessionIds ? new Set(sessionIds) : undefined;
		const workspaces = [];
		const released: string[] = [];
		for (const base of sessions) {
			if (!base.workspace || (selected && !selected.has(base.id))) continue;
			const workspace = { ...base.workspace, ...(await this.collaborationWorkspaces.describe(base.workspace)) };
			let reason =
				this.workspaceBusyReason(base) ??
				(this.leases.has(canonicalSessionPath(base.path))
					? "会话当前已打开"
					: await this.collaborationWorkspaces.canRelease(workspace));
			let finalWorkspace = workspace;
			if (action === "cleanup" && !reason) {
				try {
					const next = await this.transitionWorkspace(canonicalSessionPath(base.path), async () => {
						const fresh = await this.findCoordinatorSession(cwd, base.id);
						return this.releaseCoordinatorWorkspace(fresh.base);
					});
					if (next) finalWorkspace = { ...next, sizeBytes: next.sizeBytes ?? workspace.sizeBytes };
					if (next?.status === "released") released.push(base.id);
					else reason = next?.retainedReason;
				} catch (error) {
					reason = error instanceof Error ? error.message : String(error);
				}
			}
			workspaces.push({
				sessionId: base.id,
				sessionPath: base.path,
				workspace: { ...finalWorkspace, retainedReason: reason },
				canRelease: !reason && finalWorkspace.status !== "released",
				...(reason ? { reason } : {}),
				...(base.collaborationResult ? { result: base.collaborationResult } : {}),
			});
		}
		return { workspaces, ...(action === "cleanup" ? { released } : {}) };
	}

	private async executeRoomTask(cwd: string, targetSessionId: string, message: SessionRoomMessage): Promise<number> {
		const task = this.roomStore.task(message.roomId, message.taskId!);
		if (
			task.assigneeSessionId !== targetSessionId ||
			(task.status !== "doing" && task.execution?.messageId !== message.id)
		)
			return message.seq;
		const context = this.roomCoordinator.contextForSession(message.roomId, targetSessionId);
		const availability = this.getSessionRoomAvailability(cwd, targetSessionId);
		let existingExecutionSession: Awaited<ReturnType<WebRuntimeService["findCoordinatorSession"]>> | undefined;
		if (task.execution?.sessionId) {
			try {
				existingExecutionSession = await this.findCoordinatorSession(cwd, task.execution.sessionId);
			} catch {
				// 执行会话可能已被清理，过期租约时允许恢复到同一工作区。
			}
		}
		const allowRecovery = existingExecutionSession
			? !["running", "waiting_for_input"].includes(existingExecutionSession.base.activity)
			: availability === undefined ||
				["offline", "failed", "aborted", "interrupted", "completed"].includes(availability);
		const claimed = this.roomStore.claimTaskExecution(
			message.roomId,
			task.id,
			targetSessionId,
			message.id,
			this.serverInstanceId,
			allowRecovery,
		);
		if (!claimed.execution) throw new Error("任务执行租约没有建立");
		let execution = claimed.execution;
		let executionSessionPath: string | undefined;
		if (execution.sessionId) {
			try {
				const found = await this.findCoordinatorSession(cwd, execution.sessionId);
				executionSessionPath = found.path;
			} catch {
				// 旧执行会话已不可见，下面复用原工作区创建新的执行会话。
			}
		}
		const attachment = await roomAttachmentInput(message);
		const description = `${context.text}\n\n${this.roomCoordinator.formatMessageIdentity(message)}\n${attachment.text}\n\n提交任务产物和验证结果，未完成时说明阻塞。不要创建下级会话。`;
		if (!executionSessionPath) {
			const member = this.roomStore.member(message.roomId, targetSessionId);
			const parent = await this.findCoordinatorSession(cwd, targetSessionId);
			const created = await this.createCoordinatorSession(
				{
					cwd,
					parentSessionFile: parent.path,
					parentSessionId: targetSessionId,
					profileId: member.profileId,
					task: description,
					workspaceMode: execution.workspace?.mode ?? task.workspaceMode,
				},
				{ deferTask: true, ...(execution.workspace ? { workspace: execution.workspace } : {}) },
			);
			const bound = {
				...execution,
				sessionId: created.session.id,
				taskId: created.taskId!,
				messageId: message.id,
				...(created.session.workspace ? { workspace: created.session.workspace } : {}),
			};
			const updated = this.roomStore.bindTaskExecution(
				message.roomId,
				task.id,
				targetSessionId,
				bound,
				this.serverInstanceId,
			);
			execution = updated.execution!;
			const child = await this.findCoordinatorSession(cwd, created.session.id);
			executionSessionPath = child.path;
			const runtime = this.runtimes.get(executionSessionPath);
			if (!runtime) throw new Error("任务执行会话运行时未建立");
			this.trackCoordinatorTask(
				executionSessionPath,
				this.runCoordinatorPrompt(runtime, execution.taskId!, description, execution.workspace, message),
			);
		} else if (!execution.result && !this.coordinatorTasks.has(executionSessionPath)) {
			const path = executionSessionPath;
			await this.transitionWorkspace(path, async () => {
				const runtime = await this.ensureRuntime(path, this.coordinatorUiHandler(path), {
					workspaceTransition: true,
				});
				if (this.isRuntimeActive(runtime)) return;
				const workspace = readSessionHeader(path)?.collaborationWorkspace ?? execution.workspace;
				const bound = { ...execution, workspace, taskId: execution.taskId ?? randomUUID(), messageId: message.id };
				const updated = this.roomStore.bindTaskExecution(
					message.roomId,
					task.id,
					targetSessionId,
					bound,
					this.serverInstanceId,
				);
				execution = updated.execution!;
				this.trackCoordinatorTask(
					path,
					this.runCoordinatorPrompt(runtime, execution.taskId!, description, workspace, message),
				);
			});
		}
		let leaseLost = false;
		const leaseHeartbeat =
			execution.sessionId && execution.ownerId && execution.leaseId
				? setInterval(() => {
						if (
							!this.roomStore.renewTaskExecution(
								message.roomId,
								task.id,
								execution.sessionId!,
								execution.ownerId!,
								execution.leaseId!,
							)
						)
							leaseLost = true;
					}, SESSION_ROOM_EXECUTION_RENEW_MS)
				: undefined;
		leaseHeartbeat?.unref?.();
		try {
			const result =
				execution.result ??
				(await this.waitForCoordinatorSessions({ cwd, sessionIds: [execution.sessionId!] }))[0]?.result;
			if (!result) throw new Error("任务执行会话没有提交结果");
			if (leaseLost)
				throw Object.assign(new Error("任务执行租约已被其他 Runtime 接管"), {
					code: "room_task_execution_claimed",
					retryable: true,
				});
			if (
				!execution.result &&
				!this.roomStore.recordTaskExecution(
					message.roomId,
					task.id,
					execution.sessionId!,
					result,
					execution.ownerId,
					execution.leaseId,
				)
			)
				throw Object.assign(new Error("任务执行结果已被其他 Runtime 接管"), {
					code: "room_task_execution_claimed",
					retryable: true,
				});
			const text = [
				result.resultText?.trim(),
				result.error ? `执行失败：${result.error}` : undefined,
				result.changedFiles?.length ? `变更文件：${result.changedFiles.join("、")}` : undefined,
				result.deliveryCommit ? `交付提交：${result.deliveryCommit}` : undefined,
				result.patchPath ? `交付补丁：${result.patchPath}` : undefined,
				result.outcome === "completed" && !result.error
					? "结果已提交，等待验收。"
					: `任务未完成（${result.outcome}）。`,
			]
				.filter(Boolean)
				.join("\n");
			await this.roomCoordinator.api().send({
				cwd,
				roomId: message.roomId,
				senderSessionId: targetSessionId,
				route: "direct",
				targetSessionIds: [this.roomStore.room(message.roomId).ownerSessionId],
				kind: "result",
				body: text,
				taskId: task.id,
				replyToMessageId: message.id,
				idempotencyKey: `room-task-result:${message.id}:${execution.sessionId}`,
			});
			return message.seq;
		} finally {
			if (leaseHeartbeat) clearInterval(leaseHeartbeat);
		}
	}

	private async deliverSessionRoomMessage(
		cwd: string,
		targetSessionId: string,
		envelope: SessionRoomMessage,
		messages: readonly SessionRoomMessage[] = [envelope],
	): Promise<number> {
		const message = messages.findLast((input) => input.kind !== "system" && input.kind !== "status");
		const member = this.roomStore.member(envelope.roomId, targetSessionId);
		if (member.leftAt || !message) return envelope.seq;
		const request = messages.findLast(
			(input) => input.kind === "task" || input.kind === "message" || input.kind === "question",
		);
		if (message.kind === "task" && message.taskId && message.taskAction === "execute")
			return this.executeRoomTask(cwd, targetSessionId, message);
		const found = await this.findCoordinatorSession(cwd, targetSessionId);
		const sessionPath = canonicalSessionPath(found.path);
		const previousDelivery = this.roomDeliveryQueues.get(sessionPath);
		let releaseDelivery!: () => void;
		const delivery = new Promise<void>((resolve) => {
			releaseDelivery = resolve;
		});
		this.roomDeliveryQueues.set(sessionPath, delivery);
		this.roomDeliveryDemand.add(sessionPath);
		try {
			await previousDelivery;
			if (
				message.taskAction === "offer" &&
				message.taskId &&
				this.roomStore.task(message.roomId, message.taskId).status !== "todo"
			) {
				return message.seq;
			}
			const runtime = await this.ensureRuntime(
				sessionPath,
				this.coordinatorUiHandler(sessionPath, { suppressInfoNotifications: true }),
				{ deferExtensionLifecycle: true },
			);
			if (!runtime.promptWithOrigin)
				throw Object.assign(new Error("当前智能体协作成员的运行时不支持结构化输入"), {
					code: "room_structured_input_unsupported",
					retryable: false,
				});
			await runtime.activateExtensionLifecycle?.();
			const options = {
				inputId: message.id,
				origin: {
					type: "room" as const,
					roomId: message.roomId,
					messageId: message.id,
					seq: message.seq,
					kind: message.kind,
					senderSessionId: message.senderSessionId,
					...(message.taskId ? { taskId: message.taskId } : {}),
				},
				...(message.capabilities ? { activeToolNames: message.capabilities.allowedTools } : {}),
			};
			const reservation = runtime.reservePromptWithOrigin?.(options);
			try {
				return await this.runRoomModelTurn(runtime, async () => {
					const context = this.roomCoordinator.contextForSession(message.roomId, targetSessionId);
					const attachments = await Promise.all(messages.map((input) => roomAttachmentInput(input)));
					const inputs = attachments.map(
						(input, index) => `${this.roomCoordinator.formatMessageIdentity(messages[index]!)}\n${input.text}`,
					);
					const instruction = request
						? `处理本轮输入；回复对象是消息 ${request.id} 的发送者（${request.senderType === "user" ? "真人用户" : "同事智能体"}），涉及执行工作时创建或认领任务卡。`
						: message.kind === "answer"
							? "这是同事答复；直接使用答复，继续此前未完成的工作，不重新询问同一问题。涉及执行工作时创建或认领任务卡。"
							: "这是团队结果通知；检查产物并更新任务，不需要回复收到，也不重复原结论。";
					const text = `${context.text}\n\n共享记录只作背景，只处理本轮输入。已有回答直接使用，成功发送的问题不要重复发送；需要同事回答时发出一次问题，结束当前回合等待答复。工具以当前工具定义和调用结果为准，不从旧记录推断工具缺失。\n\n本轮输入：\n${inputs.join("\n\n")}\n${instruction}`;
					const images = attachments.flatMap((input) => input.images ?? []);
					const turn = reservation
						? await reservation.submit(text, images)
						: await runtime.promptWithOrigin!(text, images, options);
					if (!turn) throw new Error("协作输入没有开始执行");
					await this.waitForRuntimeIdle(runtime, 10 * 60 * 1000);
					await this.sendSessionSnapshots(runtime);
					const result = runtime.getTurnResultAsync ? await runtime.getTurnResultAsync(turn.turnId) : undefined;
					if (!result || result.inputId !== message.id || result.turnId !== turn.turnId)
						throw Object.assign(new Error("智能体协作回复没有绑定到当前输入 Turn"), {
							code: "room_turn_result_mismatch",
						});
					if (result.outcome !== "completed")
						throw Object.assign(new Error(`协作输入执行${result.outcome}`), {
							code: "room_turn_failed",
							retryable: result.outcome !== "aborted",
						});
					const answered =
						request &&
						this.roomStore
							.readMessages(message.roomId, targetSessionId, context.seq, Number.MAX_SAFE_INTEGER)
							.messages.some(
								(reply) =>
									reply.senderSessionId === targetSessionId &&
									reply.kind === "answer" &&
									reply.replyToMessageId === request.id,
							);
					if (result.finalText?.trim() && request && request.taskAction !== "offer" && !answered) {
						await this.roomCoordinator.api().send({
							cwd,
							roomId: message.roomId,
							senderSessionId: targetSessionId,
							route: "direct",
							targetSessionIds: [request.senderSessionId],
							kind: "answer",
							body: result.finalText.trim(),
							...(request.taskId ? { taskId: request.taskId } : {}),
							replyToMessageId: request.id,
							basedOnSeq: context.seq,
							idempotencyKey: `room-answer:${request.id}:${targetSessionId}`,
						});
					}
					return context.seq;
				});
			} finally {
				reservation?.cancel();
			}
		} finally {
			releaseDelivery();
			if (this.roomDeliveryQueues.get(sessionPath) === delivery) {
				this.roomDeliveryQueues.delete(sessionPath);
				this.roomDeliveryDemand.delete(sessionPath);
				const nextDelivery = this.roomStore
					.pending()
					.some(
						(pending) =>
							pending.targetSessionId === targetSessionId &&
							!messages.some((input) => input.id === pending.message.id),
					);
				if (!nextDelivery) await this.disposeRuntimeIfUnused(sessionPath);
			}
		}
	}

	private async sendCoordinatorMessage(
		input: Parameters<SessionCoordinator["send"]>[0],
	): Promise<SessionCoordinatorSummary> {
		const found = await this.findCoordinatorSession(input.cwd, input.sessionId);
		return this.transitionWorkspace(found.path, async () => {
			const runtime = await this.ensureRuntime(found.path, this.coordinatorUiHandler(found.path), {
				workspaceTransition: true,
			});
			input.onProgress?.(this.coordinatorSummary(found.base, runtime));
			const mode: SessionSendMode = input.mode ?? "auto";
			const active = this.isRuntimeActive(runtime) || this.coordinatorTasks.has(found.path);
			if (active && (mode === "steer" || (mode === "auto" && runtimeReadState(runtime).activity === "running"))) {
				await runtime.steer(input.text);
			} else if (
				active &&
				(mode === "follow_up" || (mode === "auto" && runtimeReadState(runtime).activity === "waiting_for_input"))
			) {
				await runtime.followUp(input.text);
			} else {
				const task = found.base.taskId
					? this.runCoordinatorPrompt(
							runtime,
							found.base.taskId,
							input.text,
							readSessionHeader(found.path)?.collaborationWorkspace ?? found.base.workspace,
						)
					: runtime.prompt(input.text).then(() => undefined);
				this.trackCoordinatorTask(found.path, task);
			}
			await this.sendSessionSnapshots(runtime);
			const summary = this.coordinatorSummary(found.base, runtime);
			delete summary.result;
			return summary;
		});
	}

	private async waitForRuntimeIdle(runtime: RuntimeSession, timeoutMs: number): Promise<void> {
		const terminal = new Set(["idle", "completed", "failed", "aborted", "interrupted"]);
		if (terminal.has(runtimeReadState(runtime).activity)) return;
		await new Promise<void>((resolvePromise, rejectPromise) => {
			let settled = false;
			const finish = (error?: Error) => {
				if (settled) return;
				settled = true;
				unsubscribe();
				clearTimeout(timer);
				if (error) rejectPromise(error);
				else resolvePromise();
			};
			const unsubscribe = runtime.onEvent(() => {
				if (terminal.has(runtimeReadState(runtime).activity)) finish();
			});
			const timer = setTimeout(
				() =>
					finish(Object.assign(new Error("等待会话完成超时"), { code: "session_wait_timeout", retryable: true })),
				timeoutMs,
			);
		});
	}

	private notifyCoordinatorSessionChanged(sessionPath: string): void {
		for (const listener of this.coordinatorSessionListeners) listener(sessionPath);
	}

	private hasPendingCoordinatorInput(sessionPath: string): boolean {
		if (this.roomDeliveryDemand.has(sessionPath)) return true;
		const runtime = this.runtimes.get(sessionPath);
		if (!runtime) return false;
		const snapshot = runtime.getSnapshot("available");
		return snapshot.queuedSteerCount > 0 || snapshot.queuedFollowUpCount > 0;
	}

	private async waitForCoordinatorSessions(
		input: Parameters<SessionCoordinator["wait"]>[0],
	): Promise<SessionCoordinatorSummary[]> {
		const signal = input.signal
			? AbortSignal.any([input.signal, this.coordinatorWaitAbort.signal])
			: this.coordinatorWaitAbort.signal;
		signal.throwIfAborted();
		const sessionIds = [...new Set(input.sessionIds)];
		if (sessionIds.length === 0 || sessionIds.length > 32)
			throw Object.assign(new Error("等待对象必须是 1 到 32 个会话"), { code: "session_wait_targets_invalid" });
		const found = await raceWithAbortSignal(
			Promise.all(sessionIds.map((sessionId) => this.findCoordinatorSession(input.cwd, sessionId))),
			signal,
		);
		const caller = input.callerSessionId
			? await raceWithAbortSignal(this.findCoordinatorSession(input.cwd, input.callerSessionId), signal)
			: undefined;
		const targetPaths = new Set(found.map((item) => item.path));
		const watchedPaths = new Set(targetPaths);
		if (caller) watchedPaths.add(caller.path);
		const waitId = randomUUID();
		const startedAt = performance.now();
		let lastLogAt = 0;
		let lastState = "";
		logRuntimeConnection("coordinator_wait_started", {
			waitId,
			sessionIds: sessionIds.join(","),
			targetCount: sessionIds.length,
		});
		try {
			const result = await observeSessionWait({
				signal,
				subscribe: (changed) => {
					const listener = (sessionPath: string) => {
						if (watchedPaths.has(sessionPath)) changed();
					};
					this.coordinatorSessionListeners.add(listener);
					return () => this.coordinatorSessionListeners.delete(listener);
				},
				hasPendingInput: caller ? () => this.hasPendingCoordinatorInput(caller.path) : undefined,
				read: async () => {
					signal.throwIfAborted();
					let sessions = await this.adapter.listSessions(input.cwd);
					let recovered = false;
					for (const item of found) {
						signal.throwIfAborted();
						const taskError = this.coordinatorTaskErrors.get(item.path);
						if (taskError) throw taskError;
						const base = sessions.find((session) => session.id === item.base.id);
						const runtime = this.runtimes.get(item.path);
						if (
							base?.taskId &&
							!base.collaborationResult &&
							!this.coordinatorTasks.has(item.path) &&
							(!runtime || !isActiveSessionActivity(runtimeReadState(runtime).activity)) &&
							!this.adapter.isSessionWriterLocked(item.path)
						) {
							await this.recoverCoordinatorTask({ base, path: item.path });
							recovered = true;
						}
					}
					if (recovered) sessions = await this.adapter.listSessions(input.cwd);
					const summaries = await Promise.all(
						found.map(async (item) => {
							const runtime = this.runtimes.get(item.path);
							const base =
								sessions.find((session) => session.id === item.base.id) ??
								(runtime ? this.runtimeCoordinatorBase(runtime) : undefined);
							if (!base)
								throw Object.assign(new Error(`未找到会话：${item.base.id}`), { code: "session_not_found" });
							const observedBase = runtime
								? base
								: {
										...base,
										activity: await this.resolveSessionActivity(
											item.path,
											base.activity,
											this.latestOperation(item.path),
										),
									};
							return this.coordinatorSummary(observedBase, runtime);
						}),
					);
					for (const item of found) {
						const taskError = this.coordinatorTaskErrors.get(item.path);
						if (taskError) throw taskError;
					}
					return summaries;
				},
				onProgress: (progress) => {
					const states = progress.sessions.map((session) => `${session.id}:${session.activity}`).join(",");
					if (states !== lastState || progress.elapsedMs - lastLogAt >= 30_000) {
						logRuntimeConnection("coordinator_wait_progress", {
							waitId,
							durationMs: progress.elapsedMs,
							state: progress.state,
							sessionStates: states,
						});
						lastState = states;
						lastLogAt = progress.elapsedMs;
					}
					input.onProgress?.(progress);
				},
			});
			logRuntimeConnection("coordinator_wait_finished", {
				waitId,
				outcome: result.some((session) => session.activity === "waiting_for_input")
					? "needs_input"
					: "result_available",
				durationMs: Math.round(performance.now() - startedAt),
			});
			return result;
		} catch (error) {
			logRuntimeConnection("coordinator_wait_ended", {
				waitId,
				outcome: signal.aborted ? "cancelled" : "failed",
				error: error instanceof Error ? error.message : String(error),
				durationMs: Math.round(performance.now() - startedAt),
			});
			throw error;
		}
	}

	private async listCoordinatorSessions(
		input: Parameters<SessionCoordinator["list"]>[0],
	): Promise<SessionCoordinatorSummary[]> {
		const sessions = await this.adapter.listSessions(input.cwd);
		return sessions
			.filter((session) => !input.parentSessionId || session.parentId === input.parentSessionId)
			.map((session) => this.coordinatorSummary(session, this.runtimes.get(canonicalSessionPath(session.path))));
	}

	private async listCoordinatorProfiles(input: { cwd: string }): Promise<SessionCoordinatorProfile[]> {
		return discoverSessionProfiles(input.cwd, this.agentDir).map((profile) => ({
			id: profile.id,
			name: profile.name,
			description: profile.description,
			scope: profile.scope,
			...(profile.icon ? { icon: profile.icon } : {}),
			workspaceMode: profile.workspaceMode ?? "direct",
		}));
	}

	private async stopCoordinatorSession(
		input: Parameters<SessionCoordinator["stop"]>[0],
	): Promise<SessionCoordinatorSummary> {
		if (
			input.callerSessionId &&
			((input.reason !== "user_requested" && input.reason !== "task_cancelled") || !input.note?.trim())
		)
			throw Object.assign(
				new Error("停止智能体必须有明确的用户停止要求或任务撤销原因；等待时间长不能作为停止理由"),
				{ code: "session_stop_reason_required", retryable: false },
			);
		const found = await this.findCoordinatorSession(input.cwd, input.sessionId);
		const runtime = await this.ensureRuntime(found.path, this.coordinatorUiHandler(found.path), {
			deferExtensionLifecycle: true,
		});
		const release = this.beginSessionStop(found.path);
		try {
			input.onProgress?.(this.coordinatorSummary(found.base, runtime));
			logRuntimeConnection("coordinator_stop_requested", {
				sessionId: input.sessionId,
				callerSessionId: input.callerSessionId,
				reason: input.reason ?? "user_requested",
			});
			const stopped = await this.stopSession(runtime);
			const taskError = this.coordinatorTaskErrors.get(found.path);
			if (taskError) throw taskError;
			let refreshed = await this.adapter.listSessions(input.cwd);
			let base = refreshed.find((session) => session.id === input.sessionId) ?? found.base;
			if (!this.coordinatorTasks.has(found.path) && base.taskId && !base.collaborationResult) {
				await this.recoverCoordinatorTask({ base, path: found.path });
				refreshed = await this.adapter.listSessions(input.cwd);
				base = refreshed.find((session) => session.id === input.sessionId) ?? base;
			}
			logRuntimeConnection("coordinator_stop_finished", {
				sessionId: input.sessionId,
				stopped: stopped.stopped,
				outcome: this.coordinatorSummary(base, runtime).activity,
			});
			return {
				...this.coordinatorSummary(base, runtime),
				...(input.reason ? { stopReason: input.reason } : {}),
				...(input.note ? { stopNote: input.note.trim() } : {}),
			};
		} finally {
			release();
			void this.disposeRuntimeIfUnused(found.path).catch(() => {});
		}
	}

	createConnection(send: (message: ServerMessage) => Promise<void>): {
		id: string;
		handle(message: ClientMessage, signal?: AbortSignal): Promise<void>;
		close(): Promise<void>;
	} {
		const connection: ClientConnection = { id: randomUUID(), send, fileAbort: new AbortController() };
		this.clients.set(connection.id, connection);
		return {
			id: connection.id,
			handle: (message, signal) => this.handle(connection, message, signal),
			close: () => this.detachConnection(connection),
		};
	}

	private abortClientAuthenticationOperations(clientInstanceId: string): void {
		for (const operation of this.journal.list()) {
			if (
				operation.type !== "login_model_provider" ||
				operation.clientInstanceId !== clientInstanceId ||
				TERMINAL_OPERATION_STATUSES.has(operation.status) ||
				this.activeOperationBySession.get(operation.sessionPath) !== operation.operationId
			)
				continue;
			this.updateOperation(operation.operationId, "aborted");
			this.cancelPendingUi(operation.operationId);
			this.operationAbortControllers.get(operation.operationId)?.abort();
		}
	}

	private async detachConnection(connection: ClientConnection): Promise<void> {
		this.clients.delete(connection.id);
		if (!this.clients.size) {
			for (const cwd of this.watchedSessionFacts.keys()) this.releaseSessionDirectory(cwd);
		}
		connection.fileAbort.abort();
		await this.projectFiles.release(connection.id);
		if (!connection.clientInstanceId) return;
		if ([...this.clients.values()].some((client) => client.clientInstanceId === connection.clientInstanceId)) return;
		this.abortClientAuthenticationOperations(connection.clientInstanceId);
		for (const sessionPath of this.leases.releaseClient(connection.clientInstanceId)) {
			const runtime = this.runtimes.get(sessionPath);
			if (runtime) await this.sendSessionSnapshots(runtime, this.leases.has(sessionPath));
			this.releaseAcceptedReservation(sessionPath);
			await this.disposeRuntimeIfUnused(sessionPath);
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.budget.close();
		for (const connection of this.clients.values()) connection.fileAbort.abort();
		await this.projectFiles.dispose();
		this.coordinatorWaitAbort.abort(new DOMException("Web Runtime 已关闭，等待已取消", "AbortError"));
		const roomDisposal = this.roomCoordinator.dispose();
		const coordinatorTasks = [...this.coordinatorTasks.values()];
		const activePaths = new Set([...this.coordinatorTasks.keys(), ...this.roomDeliveryDemand]);
		await Promise.allSettled(
			[...activePaths].map(async (sessionPath) => {
				const runtime = this.runtimes.get(sessionPath);
				if (runtime) await runtime.abort();
			}),
		);
		await Promise.allSettled(coordinatorTasks);
		await roomDisposal;
		this.roomDeliveryDemand.clear();
		this.coordinatorTasks.clear();
		this.coordinatorTaskErrors.clear();
		this.coordinatorDemand.clear();
		if (this.sessionRefreshTimer) clearTimeout(this.sessionRefreshTimer);
		if (this.sessionFallbackTimer) clearTimeout(this.sessionFallbackTimer);
		this.observedAt.clear();
		this.dirtyProjects.clear();
		this.watchedSessionFacts.clear();
		this.projectSessionSnapshots.clear();
		for (const watcher of this.sessionWatchers.values()) watcher.close();
		this.sessionWatchers.clear();
		clearInterval(this.contentCleanupTimer);
		await Promise.allSettled([...this.sessionHandoffHosts.values()].map((host) => host.server.dispose()));
		this.sessionHandoffHosts.clear();
		await Promise.allSettled(this.sessionHandoffRecoveries.values());
		this.sessionHandoffRecoveries.clear();
		this.sessionsInHandoff.clear();
		await Promise.allSettled(this.runtimeOpenings.values());
		await Promise.allSettled(this.runtimeDisposals.values());
		for (const controller of this.operationAbortControllers.values()) controller.abort();
		this.operationAbortControllers.clear();
		for (const [path, runtime] of this.runtimes) {
			this.detachRuntimeProjection(path);
			await runtime.dispose();
		}
		for (const request of this.pendingUi.values()) {
			if (request.timer) clearTimeout(request.timer);
			request.cleanup?.();
			request.resolve({ cancelled: true });
		}
		this.pendingUi.clear();
		this.snapshotRevisions.clear();
		for (const timer of this.snapshotTimers.values()) clearTimeout(timer);
		this.snapshotTimers.clear();
		for (const timer of this.progressTimers.values()) clearTimeout(timer);
		this.progressTimers.clear();
		this.pendingProgress.clear();
		this.contentStore.clear();
		await this.sessionReadIndex.dispose();
		await this.adapter.dispose?.();
	}

	private checkForUpdates(): Promise<JsonValue> {
		const cached = this.updateCheckCache;
		if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
		if (this.updateCheckPromise) return this.updateCheckPromise;
		const pending = this.adapter
			.checkForUpdates()
			.then((value) => {
				this.updateCheckCache = { expiresAt: Date.now() + UPDATE_CHECK_CACHE_TTL_MS, value };
				return value;
			})
			.finally(() => {
				if (this.updateCheckPromise === pending) this.updateCheckPromise = undefined;
			});
		this.updateCheckPromise = pending;
		return pending;
	}

	private async handle(connection: ClientConnection, message: ClientMessage, signal?: AbortSignal): Promise<void> {
		// 取消帧由读取队列处理，不作为业务命令执行。
		if (message.type === "cancel_read") return;
		if (message.type === "hello") {
			if (message.version !== RUNTIME_PROTOCOL_VERSION) {
				await connection.send({
					type: "hello_error",
					error: {
						code: "version",
						message: `Web Runtime Protocol ${message.version} is unsupported; Host requires ${RUNTIME_PROTOCOL_VERSION}`,
						retryable: false,
					},
				});
				return;
			}
			connection.clientInstanceId = message.clientInstanceId;
			const about = this.adapter.getAbout() as { productVersion?: JsonValue };
			await connection.send({
				type: "hello",
				version: RUNTIME_PROTOCOL_VERSION,
				productVersion: typeof about.productVersion === "string" ? about.productVersion : "unknown",
				protocolVersion: RUNTIME_PROTOCOL_VERSION,
				serverInstanceId: this.serverInstanceId,
				hostInstanceId: this.hostInstanceId,
				hostStartedAt: this.hostStartedAt,
				capabilities: this.capabilities,
			});
			return;
		}

		if (message.type === "ui_response") {
			if (!connection.clientInstanceId) return;
			const pending = this.pendingUi.get(message.id);
			if (!pending || (pending.clientInstanceId && pending.clientInstanceId !== connection.clientInstanceId)) return;
			const operation = this.journal.get(pending.operationId);
			if (operation && operation.clientInstanceId !== connection.clientInstanceId) return;
			this.pendingUi.delete(message.id);
			if (pending.timer) clearTimeout(pending.timer);
			pending.cleanup?.();
			this.restoreOperationAfterUi(pending.operationId);
			pending.resolve({ value: message.value, confirmed: message.confirmed, cancelled: message.cancelled });
			return;
		}

		if (!connection.clientInstanceId) {
			await connection.send({
				type: "response",
				id: message.id,
				ok: false,
				error: { code: "hello_required", message: "Client hello must be sent first", retryable: false },
			});
			return;
		}

		const readSignal =
			message.request.command === "read_transcript"
				? signal
					? AbortSignal.any([signal, connection.fileAbort.signal])
					: connection.fileAbort.signal
				: undefined;
		let afterResponse: (() => void) | undefined;
		let result: JsonValue;
		this.executingRequests++;
		try {
			readSignal?.throwIfAborted();
			const activation = this.activateDeferredSession(connection, message.request);
			if (activation) await activation;
			const value = await this.executeCommand(
				connection,
				message.request,
				(action) => {
					afterResponse = action;
				},
				readSignal,
			);
			readSignal?.throwIfAborted();
			// transcript 在分页边界完成规范化，不再把整页转成 JSON 重建一次。
			result = message.request.command === "read_transcript" ? (value as JsonValue) : jsonValue(value);
			if (message.request.command in WORKSPACE_COMMANDS) {
				assertWorkspaceCommandResult(
					message.request.command as Parameters<typeof assertWorkspaceCommandResult>[0],
					result,
				);
			}
		} catch (error) {
			if (readSignal?.aborted) return;
			await connection.send({ type: "response", id: message.id, ok: false, error: protocolError(error) });
			return;
		} finally {
			this.executingRequests--;
		}
		try {
			if (
				message.request.command === "acquire_session" &&
				result &&
				typeof result === "object" &&
				!Array.isArray(result)
			) {
				const sessionPath = canonicalSessionPath(message.request.sessionPath);
				const liveMessage = this.runtimes.get(sessionPath)?.getLiveMessage?.();
				if (liveMessage) result.liveMessage = JSON.parse(JSON.stringify(liveMessage));
				// 快照基线之前的增量先入发送队列，之后的增量只能排在响应之后。
				this.flushSessionProgress(sessionPath);
			}
			await connection.send({ type: "response", id: message.id, ok: true, result });
			afterResponse?.();
		} catch {
			// 回包失败时不启动 accepted operation；同一请求在重新取得租约后可安全补调度。
		}
	}

	// Only commands addressed to a lease need an execution environment. Reads and release stay lightweight.
	private activateDeferredSession(
		connection: ClientConnection,
		request: { command: string; sessionPath?: string; leaseId?: string },
	): Promise<void> | undefined {
		if (!request.leaseId || !request.sessionPath || request.command === "release_session") return;
		const path = canonicalSessionPath(request.sessionPath);
		const lease = this.leases.get(path, connection.clientInstanceId);
		if (!lease || lease.leaseId !== request.leaseId || !this.deferredLeases.has(lease)) return;
		return measureRuntimePhaseAsync("session.activate", { sessionPath: path }, async () => {
			if (
				request.command === "get_session_info" &&
				!this.runtimeOpenings.has(path) &&
				!(await this.budget.allowWarmup())
			) {
				throw Object.assign(new Error("资源紧张，跳过空会话预热"), { code: "runtime_busy", retryable: true });
			}
			try {
				await this.ensureRuntime(
					path,
					this.createUiRequestHandler(
						() => this.activeOperationBySession.get(path) ?? `control:${lease.leaseId}`,
						path,
						connection.clientInstanceId,
					),
				);
				this.deferredLeases.delete(lease);
				this.leases.assert(path, lease.leaseId, connection.clientInstanceId);
			} finally {
				if (!this.leases.has(path)) await this.disposeRuntimeIfUnused(path);
			}
		});
	}

	private async executeCommand(
		connection: ClientConnection,
		request: Extract<ClientMessage, { type: "request" }>["request"],
		afterResponse: (action: () => void) => void,
		signal?: AbortSignal,
	): Promise<JsonValue> {
		switch (request.command) {
			case "session_workspaces": {
				const cwd = canonicalProjectCwd(request.cwd);
				if (request.action === "preview")
					return jsonValue(await this.sessionWorkspaces(cwd, "preview", request.sessionIds));
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `project:${cwd}`,
					payload: { cwd, ...(request.sessionIds ? { sessionIds: request.sessionIds } : {}) },
					run: async () => jsonValue(await this.sessionWorkspaces(cwd, "cleanup", request.sessionIds)),
				});
			}
			case "session_accept_result": {
				const cwd = canonicalProjectCwd(request.cwd);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `project:${cwd}`,
					payload: { cwd, sessionId: request.sessionId },
					run: async () => jsonValue(await this.acceptCoordinatorResult(cwd, request.sessionId)),
				});
			}
			case "get_snapshot": {
				let startupSession: { path: string; cwd: string } | undefined;
				if (this.startupSessionPath) {
					try {
						const snapshot = await this.adapter.inspectSession(this.startupSessionPath);
						startupSession = { path: snapshot.path, cwd: snapshot.cwd };
					} catch {
						// 交接文件可能已被删除，普通 Web Runtime 启动仍应继续。
					}
				}
				return jsonValue({
					operations: this.journal
						.list()
						.slice(0, BOOTSTRAP_OPERATION_LIMIT)
						.map(({ result: _result, ...operation }) => operation),
					pendingUiRequests: [...this.pendingUi.values()]
						.filter(
							(request) => !request.clientInstanceId || request.clientInstanceId === connection.clientInstanceId,
						)
						.map((request) => request.event),
					sessions: [...this.runtimes.values()].map((runtime) =>
						this.runtimeSnapshot(
							runtime,
							this.writeAccess(canonicalSessionPath(runtime.sessionPath), connection),
						),
					),
					...(startupSession ? { startupSessionPath: startupSession.path, startupCwd: startupSession.cwd } : {}),
				});
			}
			case "list_sessions": {
				const cwd = canonicalProjectCwd(request.cwd);
				connection.activeSessionCwd = cwd;
				this.observedAt.set(cwd, Date.now());
				const sessions = await this.listSessionSummaries(cwd, connection, request.metadataOnly === true);
				if (!request.query) return sessions;
				const query = request.query.toLowerCase();
				return sessions.filter((session) => JSON.stringify(session).toLowerCase().includes(query));
			}
			case "list_project_sessions": {
				const cwd = canonicalProjectCwd(request.cwd);
				this.observedAt.set(cwd, Date.now());
				const snapshot = await this.listProjectSessionSnapshot(cwd);
				return jsonValue({
					sessions: snapshot.sessions.map((session) => ({
						...session,
						writeAccess: this.sessionWriteAccess(session.path, connection),
					})),
					rooms: snapshot.rooms,
				});
			}
			case "room_create":
				return jsonValue(
					await this.roomCoordinator.api().create({
						cwd: canonicalProjectCwd(request.cwd),
						ownerSessionId: request.ownerSessionId,
						...(request.title !== undefined ? { title: request.title } : {}),
						...(request.mode !== undefined ? { mode: request.mode } : {}),
					}),
				);
			case "room_list":
				return jsonValue(
					await this.roomCoordinator.api().list({
						cwd: canonicalProjectCwd(request.cwd),
						sessionId: request.sessionId,
					}),
				);
			case "room_project_list":
				return jsonValue(await this.roomCoordinator.api().listAll({ cwd: canonicalProjectCwd(request.cwd) }));
			case "room_join":
				return jsonValue(
					await this.roomCoordinator.api().join({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						sessionId: request.sessionId,
						...(request.nickname ? { nickname: request.nickname } : {}),
						...(request.profileId ? { profileId: request.profileId } : {}),
						...(request.profileName ? { profileName: request.profileName } : {}),
						...(request.profileIcon ? { profileIcon: request.profileIcon } : {}),
					}),
				);
			case "room_leave":
				return jsonValue(
					await this.roomCoordinator.api().leave({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						sessionId: request.sessionId,
					}),
				);
			case "room_member_rename":
				return jsonValue(
					await this.roomCoordinator.api().rename({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						sessionId: request.sessionId,
						nickname: request.nickname,
					}),
				);
			case "room_send":
				return jsonValue(
					await this.roomCoordinator.api().send({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						senderSessionId: request.senderSessionId,
						...(request.senderType ? { senderType: request.senderType } : {}),
						route: request.route,
						...(request.targetSessionIds ? { targetSessionIds: request.targetSessionIds } : {}),
						...(request.kind ? { kind: request.kind } : {}),
						body: request.body,
						...(request.attachments?.length ? { attachments: request.attachments } : {}),
						...(request.taskId ? { taskId: request.taskId } : {}),
						...(request.capabilities ? { capabilities: request.capabilities } : {}),
						...(request.replyToMessageId ? { replyToMessageId: request.replyToMessageId } : {}),
						...(request.basedOnSeq !== undefined ? { basedOnSeq: request.basedOnSeq } : {}),
						...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
					}),
				);
			case "room_read":
				return jsonValue(
					await this.roomCoordinator.api().read({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						sessionId: request.sessionId,
						...(request.afterSeq !== undefined ? { afterSeq: request.afterSeq } : {}),
						...(request.limit !== undefined ? { limit: request.limit } : {}),
						...(request.markRead !== undefined ? { markRead: request.markRead } : {}),
					}),
				);
			case "room_task_create":
				return jsonValue(
					await this.roomCoordinator.api().taskCreate({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						sessionId: request.sessionId,
						title: request.title,
						description: request.description,
						workspaceMode: request.workspaceMode,
					}),
				);
			case "room_task_list":
				return jsonValue(
					await this.roomCoordinator.api().taskList({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						sessionId: request.sessionId,
					}),
				);
			case "room_task_claim":
				return jsonValue(
					await this.roomCoordinator.api().taskClaim({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						taskId: request.taskId,
						sessionId: request.sessionId,
					}),
				);
			case "room_task_edit":
				return jsonValue(
					await this.roomCoordinator.api().taskEdit({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						taskId: request.taskId,
						sessionId: request.sessionId,
						...(request.title !== undefined ? { title: request.title } : {}),
						...(request.description !== undefined ? { description: request.description } : {}),
						...(request.assigneeSessionId !== undefined ? { assigneeSessionId: request.assigneeSessionId } : {}),
					}),
				);
			case "room_task_comment":
				return jsonValue(
					await this.roomCoordinator.api().taskComment({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						taskId: request.taskId,
						sessionId: request.sessionId,
						body: request.body,
					}),
				);
			case "room_task_update":
				return jsonValue(
					await this.roomCoordinator.api().taskUpdate({
						cwd: canonicalProjectCwd(request.cwd),
						roomId: request.roomId,
						taskId: request.taskId,
						sessionId: request.sessionId,
						status: request.status,
						note: request.note,
					}),
				);
			case "read_transcript": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				const runtimeState = runtime ? runtimeReadState(runtime) : undefined;
				const emptyGeneration = runtimeState?.transcriptGeneration;
				return readTranscriptPageWithinFrameBudget(
					request.limit,
					async (limit, byteBudget) => {
						const page = await measureRuntimePhaseAsync("transcript.native_read", { sessionPath, limit }, () =>
							this.transcriptReader.read(
								sessionPath,
								{
									...request,
									limit,
									byteBudget,
									compact: true,
									emptyGeneration,
									...(runtimeState ? { leafId: runtimeState.leafId } : {}),
								},
								signal,
							),
						);
						const { contextCalls, ...transcriptPage } = page;
						const items = measureRuntimePhase(
							"transcript.project",
							{ sessionPath, items: page.items.length },
							() =>
								this.projectTranscriptItems(
									sessionPath,
									page.items,
									page.agentSteps,
									contextCalls,
									undefined,
									true,
								).map(({ payload: _payload, ...item }) => item),
						);
						const resolvedItems = await measureRuntimePhaseAsync("transcript.content_join", { sessionPath }, () =>
							this.sessionReadIndex.resolveJoinedText(sessionPath, items, signal),
						);
						return { ...transcriptPage, requestContext: request.context, items: resolvedItems };
					},
					signal,
				);
			}
			case "search_transcript": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				const runtimeState = runtime ? runtimeReadState(runtime) : undefined;
				return jsonValue(
					await this.transcriptReader.search(sessionPath, {
						...request,
						emptyGeneration: runtimeState?.transcriptGeneration,
						...(runtimeState ? { leafId: runtimeState.leafId } : {}),
					}),
				);
			}
			case "create_session": {
				const cwd = canonicalProjectCwd(request.cwd);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,

					scope: `session-collection:${cwd}`,
					payload: {
						cwd,
						...(request.deferActivation ? { deferActivation: true } : {}),
						...(request.profileId ? { profileId: request.profileId } : {}),
						...(request.roomAgent ? { roomAgent: true } : {}),
					},
					run: async () => {
						if (
							request.deferActivation &&
							!request.profileId &&
							!request.roomAgent &&
							this.adapter.createSessionRecord
						) {
							const create = this.adapter.createSessionRecord.bind(this.adapter);
							const snapshot = await measureRuntimePhaseAsync("session.create.record", { cwd }, () =>
								create(cwd),
							);
							const lease = this.leases.acquire(canonicalSessionPath(snapshot.path), request.clientInstanceId);
							this.deferredLeases.add(lease);
							this.browserLeases.add(lease);
							return jsonValue({ lease, snapshot });
						}
						let sessionPath: string | undefined;
						const controlOperationId = `control:${request.clientInstanceId}`;
						const runtime = await this.budget.open(() =>
							this.adapter.createSession(
								cwd,
								this.createUiRequestHandler(
									() =>
										sessionPath
											? (this.activeOperationBySession.get(sessionPath) ?? controlOperationId)
											: controlOperationId,
									() => sessionPath,
									request.clientInstanceId,
									{ suppressInfoNotifications: request.suppressInfoNotifications === true },
								),
								request.profileId || request.roomAgent
									? {
											...(request.profileId ? { profileId: request.profileId } : {}),
											...(request.roomAgent ? { roomAgent: true } : {}),
										}
									: undefined,
							),
						);
						sessionPath = canonicalSessionPath(runtime.sessionPath);
						let lease: ReturnType<LeaseManager["acquire"]> | undefined;
						try {
							lease = this.leases.acquire(sessionPath, request.clientInstanceId);
							this.attachRuntime(runtime);
							await this.ensureSessionHandoffServer(runtime);
							await this.sendSessionSnapshots(runtime);
							return jsonValue({ lease, snapshot: this.runtimeSnapshot(runtime, "owned") });
						} catch (error) {
							if (lease) this.leases.release(sessionPath, lease.leaseId);
							if (this.runtimes.get(sessionPath) === runtime) await this.disposeRuntime(sessionPath);
							else await runtime.dispose();
							throw error;
						}
					},
				});
			}
			case "acquire_session": {
				this.assertClient(request.clientInstanceId, connection);
				this.journal.assertWritable();
				const sessionPath = canonicalSessionPath(request.sessionPath);
				if (this.sessionsBeingDeleted.has(sessionPath)) {
					throw Object.assign(new Error("会话正在删除"), {
						code: "session_delete_in_progress",
						retryable: true,
					});
				}
				const lease = this.leases.acquire(sessionPath, request.clientInstanceId);
				try {
					// A browser selection needs the indexed snapshot, not a writer or a restored Agent.
					if (
						request.deferActivation &&
						this.persistent &&
						this.startupSessionPath !== sessionPath &&
						!this.runtimeOpenings.has(sessionPath) &&
						!this.runtimeDisposals.has(sessionPath) &&
						!this.sessionsInHandoff.has(sessionPath) &&
						!this.workspaceTransitions.has(sessionPath)
					) {
						const header = existsSync(sessionPath) ? readSessionHeader(sessionPath) : undefined;
						if (
							header &&
							!header.profile &&
							!header.roomAgent &&
							!header.collaborationWorkspace &&
							!header.collaborationTask
						) {
							this.browserLeases.add(lease);
							if (
								!this.runtimes.has(sessionPath) &&
								!this.runtimeOpenings.has(sessionPath) &&
								!this.runtimeDisposals.has(sessionPath) &&
								!this.adapter.isSessionWriterLocked(sessionPath)
							) {
								const snapshot = await this.adapter.inspectSession(sessionPath);
								this.leases.assert(sessionPath, lease.leaseId, request.clientInstanceId);
								if (
									snapshot.writeAccess === "available" &&
									!this.runtimes.has(sessionPath) &&
									!this.runtimeOpenings.has(sessionPath) &&
									!this.sessionsInHandoff.has(sessionPath) &&
									!this.workspaceTransitions.has(sessionPath) &&
									!this.sessionsBeingDeleted.has(sessionPath) &&
									!this.adapter.isSessionWriterLocked(sessionPath)
								) {
									this.deferredLeases.add(lease);
									return jsonValue({ lease, snapshot: { ...snapshot, writeAccess: "owned" } });
								}
							}
						}
					}
					const runtime = await this.ensureRuntime(
						sessionPath,
						this.createUiRequestHandler(
							() => this.activeOperationBySession.get(sessionPath) ?? `control:${lease.leaseId}`,
							sessionPath,
							request.clientInstanceId,
						),
					);
					await this.ensureSessionHandoffServer(runtime);
					await runtime.readLiveMessage?.();
					await this.sendSessionSnapshots(runtime);
					return jsonValue({
						lease,
						snapshot: this.runtimeSnapshot(runtime, "owned"),
						...(this.startupInput && this.startupSessionPath === sessionPath
							? { startupInput: this.startupInput }
							: {}),
					});
				} catch (error) {
					this.leases.release(sessionPath, lease.leaseId);
					throw error;
				}
			}
			case "inspect_session": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				if (runtime && runtime.isConnected?.() !== false) await runtime.readLiveMessage?.();
				const snapshot =
					runtime && runtime.isConnected?.() !== false
						? this.runtimeSnapshot(runtime, this.sessionWriteAccess(sessionPath, connection))
						: await this.adapter.inspectSession(sessionPath);
				return jsonValue({
					...snapshot,
					path: sessionPath,
					writeAccess: this.sessionWriteAccess(sessionPath, connection),
				});
			}
			case "release_session": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				this.leases.assert(sessionPath, request.leaseId, connection.clientInstanceId);
				this.releaseAcceptedReservation(sessionPath);
				const activeOperationId = this.activeOperationBySession.get(sessionPath);
				const active = activeOperationId
					? ACTIVE_OPERATION_STATUSES.has(this.journal.get(activeOperationId)?.status ?? "completed")
					: false;
				if (active) {
					throw Object.assign(new Error("会话存在正在执行的任务"), {
						code: "session_operation_active",
						retryable: true,
					});
				}
				this.leases.release(sessionPath, request.leaseId);
				const runtime = this.runtimes.get(sessionPath);
				if (runtime) await this.sendSessionSnapshots(runtime, this.leases.has(sessionPath));
				await this.disposeRuntimeIfUnused(sessionPath);
				return { released: true };
			}
			case "prompt":
				return this.acceptOperation(
					connection,
					request,
					{ text: request.text, images: request.images ?? [] },
					async (runtime, operation) => {
						await runtime.prompt(request.text, request.images, request.clientRequestId);
						return { sessionPath: canonicalSessionPath(runtime.sessionPath), operationId: operation.operationId };
					},
					afterResponse,
				);
			case "steer":
				return this.acceptQueueOperation(
					connection,
					request,
					{ text: request.text, images: request.images ?? [], queueId: request.queueId ?? null },
					async (runtime) => {
						await runtime.steer(request.text, request.images, request.queueId);
						return {};
					},
				);
			case "follow_up":
				return this.acceptQueueOperation(
					connection,
					request,
					{ text: request.text, images: request.images ?? [], queueId: request.queueId ?? null },
					async (runtime) => {
						await runtime.followUp(request.text, request.images, request.queueId);
						return {};
					},
				);
			case "queue_action":
				return this.acceptQueueOperation(
					connection,
					request,
					{ queueId: request.queueId, action: request.action },
					async (runtime) => {
						await runtime.queueAction(request.queueId, request.action);
						return {};
					},
				);
			case "clear_queue":
				return this.acceptQueueOperation(connection, request, {}, async (runtime) =>
					jsonValue(await runtime.clearQueue()),
				);
			case "compact":
				return this.acceptOperation(
					connection,
					request,
					{ customInstructions: request.customInstructions ?? null },
					async (runtime, operation) => {
						await runtime.compact(request.customInstructions);
						return { sessionPath: canonicalSessionPath(runtime.sessionPath), operationId: operation.operationId };
					},
					afterResponse,
				);
			case "share_session":
				return this.acceptOperation(
					connection,
					request,
					{},
					async (runtime, _operation, signal) => runtime.shareSession(signal),
					afterResponse,
				);
			case "export_session": {
				const { runtime, sessionPath } = this.assertExtensionSession(connection, request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `export:${sessionPath}`,
					payload: { sessionPath, outputPath: request.outputPath ?? null },
					run: async () => jsonValue(await runtime.exportSession(request.outputPath)),
				});
			}
			case "run_bash":
				return this.acceptOperation(
					connection,
					request,
					{ commandText: request.commandText, excludeFromContext: request.excludeFromContext },
					async (runtime, operation, signal) => {
						let output = "";
						let truncated = false;
						let dirty = false;
						let flushTimer: ReturnType<typeof setTimeout> | undefined;
						const flush = () => {
							if (flushTimer) clearTimeout(flushTimer);
							flushTimer = undefined;
							if (signal.aborted || !dirty || this.journal.get(operation.operationId)?.status !== "running")
								return;
							dirty = false;
							this.updateOperation(operation.operationId, "running", {
								progress: {
									type: "bash",
									command: request.commandText.slice(0, 16 * 1024),
									output,
									...(truncated ? { truncated: true } : {}),
								},
							});
						};
						this.updateOperation(operation.operationId, "running", {
							progress: { type: "bash", command: request.commandText.slice(0, 16 * 1024), output },
						});
						try {
							return await runtime.runBash(request.commandText, request.excludeFromContext, (chunk) => {
								if (signal.aborted) return;
								output += chunk;
								if (output.length > 16 * 1024) {
									output = output.slice(-16 * 1024);
									truncated = true;
								}
								dirty = true;
								flushTimer ??= setTimeout(flush, 100);
							});
						} finally {
							flush();
						}
					},
					afterResponse,
				);
			case "abort_operation": {
				this.journal.assertWritable();
				const operation = this.journal.get(request.operationId);
				if (!operation) throw Object.assign(new Error("未找到任务"), { code: "not_found" });
				if (operation.type === "login_model_provider") {
					if (operation.clientInstanceId !== connection.clientInstanceId) {
						throw Object.assign(new Error("客户端无权取消此任务"), {
							code: "client_instance_mismatch",
							retryable: false,
						});
					}
				} else {
					this.leases.assert(operation.sessionPath, request.leaseId, connection.clientInstanceId);
				}
				if (TERMINAL_OPERATION_STATUSES.has(operation.status)) return operation;
				return this.abortOperation(operation);
			}
			case "stop_session": {
				const matches = [...this.runtimes.values()].filter(
					(runtime) => runtimeReadState(runtime).id === request.sessionId,
				);
				if (matches.length === 0)
					throw Object.assign(new Error(`未找到正在运行的会话：${request.sessionId}`), {
						code: "session_not_running",
					});
				if (matches.length > 1) throw new Error(`会话 ID 不唯一：${request.sessionId}`);
				return this.stopSession(matches[0]!);
			}
			case "get_operation": {
				const operation = this.journal.get(request.operationId);
				if (!operation) throw Object.assign(new Error("未找到任务"), { code: "not_found" });
				return operation;
			}
			case "list_operations":
				return this.journal.list(request.sessionPath ? canonicalSessionPath(request.sessionPath) : undefined);
			case "list_models":
				return jsonValue(await this.adapter.listModels());
			case "list_model_providers":
				return jsonValue(await this.adapter.listModelProviders());
			case "get_image_model_settings": {
				const imageModelProviders = await this.adapter.getImageModelSettings();
				return jsonValue(imageModelProviders ? { imageModelProviders } : {});
			}
			case "set_image_model_settings":
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: "image-model",
					payload: request,
					run: async () =>
						jsonValue({
							imageModelProviders: await this.adapter.setImageModelSettings({
								providers: request.providers,
								...(request.profiles ? { profiles: request.profiles } : {}),
							}),
						}),
				});
			case "list_model_options":
				return jsonValue(await this.adapter.listModelOptions({ includeProviders: request.includeProviders }));
			case "test_model_provider":
				return jsonValue(await this.adapter.testModelProvider(request));
			case "add_model_provider":
			case "remove_model_provider":
			case "add_provider_model":
			case "set_provider_model_enabled":
			case "sync_model_provider":
			case "login_model_provider":
			case "logout_model_provider": {
				const provider = request.provider;
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `provider:${provider}`,
					lockSessionPath: request.command === "login_model_provider" ? `provider:${provider}` : undefined,
					payload: request,
					run: async (operation, signal) => {
						let result: JsonValue;
						switch (request.command) {
							case "add_model_provider":
								result = jsonValue(await this.adapter.addModelProvider(request));
								break;
							case "remove_model_provider":
								result = jsonValue(await this.adapter.removeModelProvider(request.provider));
								break;
							case "add_provider_model":
								result = jsonValue(await this.adapter.addProviderModel(request));
								break;
							case "set_provider_model_enabled":
								result = jsonValue(
									await this.adapter.setProviderModelEnabled(request.provider, request.id, request.enabled),
								);
								break;
							case "sync_model_provider":
								result = jsonValue(await this.adapter.syncModelProvider(request.provider));
								break;
							case "login_model_provider":
								result = jsonValue(
									await this.adapter.loginModelProvider(
										request.provider,
										request.authType,
										this.createUiRequestHandler(operation.operationId, undefined, request.clientInstanceId),
										signal,
									),
								);
								break;
							case "logout_model_provider":
								result = jsonValue(await this.adapter.logoutModelProvider(request.provider));
								break;
						}
						this.modelCatalogRevision += 1;
						await this.broadcast({ type: "model_catalog_changed", revision: this.modelCatalogRevision });
						return result;
					},
				});
			}
			case "rename_session": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { sessionPath, name: request.name },
					run: async () => {
						const { runtime } = this.assertSessionControl(sessionPath, request.leaseId, connection);
						await runtime.rename(request.name);
						await this.sendSessionSnapshots(runtime);
						return this.runtimeSnapshot(runtime, "owned");
					},
				});
			}
			case "set_session_model": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { sessionPath, model: request.model },
					run: async () => {
						const { runtime } = this.assertSessionControl(sessionPath, request.leaseId, connection);
						await runtime.setModel(request.model);
						await this.sendSessionSnapshots(runtime);
						return this.runtimeSnapshot(runtime, "owned");
					},
				});
			}
			case "set_session_thinking": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { sessionPath, level: request.level },
					run: async () => {
						const { runtime } = this.assertSessionControl(sessionPath, request.leaseId, connection);
						await runtime.setThinkingLevel(request.level);
						await this.sendSessionSnapshots(runtime);
						return this.runtimeSnapshot(runtime, "owned");
					},
				});
			}
			case "set_session_fast_mode": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { sessionPath, enabled: request.enabled },
					run: async () => {
						const { runtime } = this.assertSessionControl(sessionPath, request.leaseId, connection);
						await runtime.setFastMode(request.enabled);
						await this.sendSessionSnapshots(runtime);
						return this.runtimeSnapshot(runtime, "owned");
					},
				});
			}
			case "cycle_session_model": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { sessionPath, direction: request.direction },
					run: async () => {
						const { runtime } = this.assertSessionControl(sessionPath, request.leaseId, connection);
						const result = await runtime.cycleModel(request.direction);
						await this.sendSessionSnapshots(runtime);
						return { snapshot: this.runtimeSnapshot(runtime, "owned"), ...result };
					},
				});
			}
			case "cycle_session_thinking": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { sessionPath },
					run: async () => {
						const { runtime } = this.assertSessionControl(sessionPath, request.leaseId, connection);
						const result = await runtime.cycleThinkingLevel();
						await this.sendSessionSnapshots(runtime);
						return { snapshot: this.runtimeSnapshot(runtime, "owned"), ...result };
					},
				});
			}
			case "reload_resources": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				this.assertExtensionSession(connection, request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					lockSessionPath: sessionPath,
					payload: { sessionPath },
					run: async () => {
						const { runtime } = this.assertExtensionSession(connection, request);
						const snapshot = runtime.getSnapshot("owned");
						if (snapshot.activity !== "idle" || snapshot.phase !== "idle") {
							throw Object.assign(new Error("请等待当前任务结束或停止任务后重新加载资源"), {
								code: "session_operation_active",
								retryable: true,
							});
						}
						await runtime.reloadResources();
						await this.sendSessionSnapshots(runtime);
						return this.runtimeSnapshot(runtime, "owned");
					},
				});
			}
			case "fork_session": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					lockSessionPath: sessionPath,
					payload: {
						sessionPath,
						entryId: request.entryId,
						...(request.position ? { position: request.position } : {}),
					},
					run: async (operation) => {
						const { runtime } = this.assertExtensionSession(connection, request);
						const detachedCompanion = this.isDetachedCompanion(runtime, "session_fork");
						if (!detachedCompanion) {
							await this.disposeSessionHandoffServer(sessionPath, runtime);
							this.detachRuntimeProjection(sessionPath);
						}
						let result: Awaited<ReturnType<RuntimeSession["fork"]>> | undefined;
						let failure: unknown;
						try {
							result = await runtime.fork(request.entryId, request.position);
						} catch (error) {
							failure = error;
						}
						const nextSessionPath = canonicalSessionPath(result?.sessionPath ?? runtime.sessionPath);
						if (failure) throw failure;
						if (!result) throw new Error("会话分叉未返回结果");
						if (detachedCompanion && nextSessionPath !== sessionPath && runtime.sessionPath === sessionPath) {
							const nextRuntime = await this.openDetachedRuntime(
								nextSessionPath,
								operation.operationId,
								request.clientInstanceId,
							);
							const lease = this.leases.move(sessionPath, nextSessionPath, request.leaseId);
							this.activeOperationBySession.set(nextSessionPath, operation.operationId);
							this.snapshotRevisions.delete(sessionPath);
							await this.sendSessionSnapshots(nextRuntime);
							await this.broadcast({
								type: "sessions_changed",
								cwd: nextRuntime.getSnapshot("available").cwd,
							});
							return jsonValue({
								lease,
								snapshot: this.runtimeSnapshot(nextRuntime, "owned"),
								selectedText: result.selectedText,
							});
						}
						if (nextSessionPath !== sessionPath) {
							this.leases.move(sessionPath, nextSessionPath, request.leaseId);
							const operationId = this.activeOperationBySession.get(sessionPath);
							if (operationId) this.activeOperationBySession.set(nextSessionPath, operationId);
							this.snapshotRevisions.delete(sessionPath);
							await this.broadcast({ type: "session_removed", sessionPath });
						}
						this.attachRuntime(runtime);
						await this.ensureSessionHandoffServer(runtime);
						await this.sendSessionSnapshots(runtime);
						if (failure) throw failure;
						if (!result) throw new Error("会话分叉未返回结果");
						return jsonValue({
							lease: this.leases.get(nextSessionPath, request.clientInstanceId),
							snapshot: this.runtimeSnapshot(runtime, "owned"),
							selectedText: result.selectedText,
						});
					},
				});
			}
			case "import_session": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: {
						sessionPath,
						inputPath: request.inputPath,
						cwdOverride: request.cwdOverride ?? null,
					},
					run: async (operation) => {
						const { runtime } = this.assertSessionControl(sessionPath, request.leaseId, connection);
						const detachedCompanion = this.isDetachedCompanion(runtime, "session_import");
						if (!detachedCompanion) {
							await this.disposeSessionHandoffServer(sessionPath, runtime);
							this.detachRuntimeProjection(sessionPath);
						}
						let result: Awaited<ReturnType<RuntimeSession["importSession"]>> | undefined;
						let failure: unknown;
						try {
							result = await runtime.importSession(request.inputPath, request.cwdOverride);
						} catch (error) {
							failure = error;
						}
						if (failure) {
							if (canonicalSessionPath(runtime.sessionPath) === sessionPath) {
								this.attachRuntime(runtime);
								await this.ensureSessionHandoffServer(runtime);
								await this.sendSessionSnapshots(runtime);
							}
							throw failure;
						}
						if (!result) throw new Error("会话导入未返回结果");
						if (result.cancelled) return { cancelled: true };
						const nextSessionPath = canonicalSessionPath(result.sessionPath ?? runtime.sessionPath);
						if (detachedCompanion && nextSessionPath !== sessionPath && runtime.sessionPath === sessionPath) {
							const nextRuntime = await this.openDetachedRuntime(
								nextSessionPath,
								operation.operationId,
								request.clientInstanceId,
							);
							const lease = this.leases.move(sessionPath, nextSessionPath, request.leaseId);
							this.activeOperationBySession.set(nextSessionPath, operation.operationId);
							this.snapshotRevisions.delete(sessionPath);
							await this.sendSessionSnapshots(nextRuntime);
							await this.broadcast({
								type: "sessions_changed",
								cwd: nextRuntime.getSnapshot("available").cwd,
							});
							return jsonValue({
								cancelled: false,
								lease,
								snapshot: this.runtimeSnapshot(nextRuntime, "owned"),
							});
						}
						if (nextSessionPath !== sessionPath) {
							this.leases.move(sessionPath, nextSessionPath, request.leaseId);
							this.snapshotRevisions.delete(sessionPath);
							await this.broadcast({ type: "session_removed", sessionPath });
						}
						this.attachRuntime(runtime);
						await this.ensureSessionHandoffServer(runtime);
						await this.sendSessionSnapshots(runtime);
						return jsonValue({
							cancelled: false,
							lease: this.leases.get(nextSessionPath, request.clientInstanceId),
							snapshot: this.runtimeSnapshot(runtime, "owned"),
						});
					},
				});
			}
			case "delete_session": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { cwd, sessionPath },
					run: async () => {
						await this.deleteSessionPath(sessionPath);
						return { deleted: true };
					},
				});
			}
			case "delete_sessions": {
				const items = request.items.map((item) => ({
					cwd: canonicalProjectCwd(item.cwd),
					sessionPath: canonicalSessionPath(item.sessionPath),
				}));
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: "host:sessions",
					payload: { items },
					run: async () => {
						const deletedPaths: string[] = [];
						const failures: Array<{
							sessionPath: string;
							code: string;
							message: string;
							retryable?: boolean;
						}> = [];
						for (const item of items) {
							try {
								await this.deleteSessionPath(item.sessionPath);
								deletedPaths.push(item.sessionPath);
							} catch (error) {
								const value = protocolError(error);
								failures.push({
									sessionPath: item.sessionPath,
									code: value.code,
									message: value.message,
									...(value.retryable === undefined ? {} : { retryable: value.retryable }),
								});
							}
						}
						return { deletedPaths, failures };
					},
				});
			}
			case "list_skills":
				this.journal.assertWritable();
				return jsonValue(
					await this.adapter.listSkills(
						request.cwd,
						this.createUiRequestHandler(`skills:${connection.id}`, undefined, connection.clientInstanceId),
					),
				);
			case "list_harness_imports":
				return jsonValue(this.adapter.listHarnessImports(canonicalProjectCwd(request.cwd)));
			case "list_subagent_configs": {
				const cwd = canonicalProjectCwd(request.cwd);
				const [subagents, tools] = await Promise.all([
					this.adapter.listSubagentConfigs(cwd),
					this.adapter.listSubagentTools(cwd),
				]);
				return jsonValue({ subagents, tools });
			}
			case "save_subagent_config": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: request.scope === "project" ? `project:${cwd}` : "host:subagents",
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						cwd,
						scope: request.scope,
						...(request.id ? { id: request.id } : {}),
						name: request.name,
						description: request.description,
						...(request.provider ? { provider: request.provider } : {}),
						...(request.model ? { model: request.model } : {}),
						...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
						...(request.workspaceMode ? { workspaceMode: request.workspaceMode } : {}),
						...(request.tools ? { tools: request.tools } : {}),
						...(request.excludeTools ? { excludeTools: request.excludeTools } : {}),
						...(request.skills ? { skills: request.skills } : {}),
						...(request.tags ? { tags: request.tags } : {}),
						...(request.icon ? { icon: request.icon } : {}),
						content: request.content,
						...(request.expectedHash ? { expectedHash: request.expectedHash } : {}),
					},
					run: async (operation) => {
						this.assertMutationSession(connection, request, cwd);
						const result = await this.adapter.saveSubagentConfig(
							cwd,
							{
								scope: request.scope,
								...(request.id ? { id: request.id } : {}),
								name: request.name,
								description: request.description,
								...(request.provider ? { provider: request.provider } : {}),
								...(request.model ? { model: request.model } : {}),
								...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
								...(request.workspaceMode ? { workspaceMode: request.workspaceMode } : {}),
								...(request.tools ? { tools: request.tools } : {}),
								...(request.excludeTools ? { excludeTools: request.excludeTools } : {}),
								...(request.skills ? { skills: request.skills } : {}),
								...(request.tags ? { tags: request.tags } : {}),
								...(request.icon ? { icon: request.icon } : {}),
								content: request.content,
								...(request.expectedHash ? { expectedHash: request.expectedHash } : {}),
							},
							this.createUiRequestHandler(operation.operationId, undefined, request.clientInstanceId),
						);
						// 智能体定义在每次调用时现查，不需要重载会话；重载会阻塞事件循环并中断正在运行的子智能体。
						return jsonValue(result);
					},
				});
			}
			case "delete_subagent_config": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: request.scope === "project" ? `project:${cwd}` : "host:subagents",
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						cwd,
						scope: request.scope,
						id: request.id,
						expectedHash: request.expectedHash,
					},
					run: async (operation) => {
						this.assertMutationSession(connection, request, cwd);
						const result = await this.adapter.deleteSubagentConfig(
							cwd,
							{ scope: request.scope, id: request.id, expectedHash: request.expectedHash },
							this.createUiRequestHandler(operation.operationId, undefined, request.clientInstanceId),
						);
						// 同上：删除只会影响之后的发现结果，不必重载所有会话。
						return jsonValue(result);
					},
				});
			}
			case "import_harness_resources": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: "host:harness-import",
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						cwd,
						itemIds: request.itemIds,
					},
					run: async (operation) => {
						const runtime = this.assertMutationSession(connection, request, cwd);
						const result = await this.adapter.importHarnessResources(
							cwd,
							request.itemIds,
							this.createUiRequestHandler(operation.operationId, undefined, request.clientInstanceId),
						);
						await this.reloadMutationResources(runtime);
						return jsonValue(result);
					},
				});
			}
			case "set_skill_enabled": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `project:${cwd}`,
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						cwd,
						path: request.path,
						scope: request.scope,
						enabled: request.enabled,
					},
					run: async () => {
						const runtime = this.assertMutationSession(connection, request, cwd);
						const result = await this.adapter.setSkillEnabled(
							cwd,
							request.path,
							request.scope,
							request.enabled,
							this.createUiRequestHandler(
								`skills:${request.clientRequestId}`,
								undefined,
								request.clientInstanceId,
							),
						);
						await this.reloadMutationResources(runtime, request.scope === "project" ? cwd : undefined);
						return jsonValue({ ...result, path: request.path, scope: request.scope, enabled: request.enabled });
					},
				});
			}
			case "list_project_instructions":
				return jsonValue(this.adapter.listProjectInstructions(canonicalProjectCwd(request.cwd)));
			case "save_project_instruction": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `project:${cwd}`,
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						cwd,
						fileName: request.fileName,
						content: request.content,
						...(request.expectedHash ? { expectedHash: request.expectedHash } : {}),
					},
					run: async () => {
						const runtime = this.assertMutationSession(connection, request, cwd);
						const result = await this.adapter.saveProjectInstruction(
							cwd,
							request.fileName,
							request.content,
							request.expectedHash,
						);
						await this.reloadMutationResources(runtime, cwd);
						return jsonValue(result);
					},
				});
			}
			case "list_host_instructions":
				return jsonValue(this.adapter.listHostInstructions());
			case "save_host_instruction": {
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: "host:instructions",
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						fileName: request.fileName,
						content: request.content,
						...(request.expectedHash ? { expectedHash: request.expectedHash } : {}),
					},
					run: async () => {
						const runtime = this.assertMutationSession(connection, request);
						const result = await this.adapter.saveHostInstruction(
							request.fileName,
							request.content,
							request.expectedHash,
						);
						await this.reloadMutationResources(runtime);
						return jsonValue(result);
					},
				});
			}
			case "list_directories":
				return jsonValue(this.adapter.listDirectories(request.path));
			case "list_project_files":
				return this.projectFiles.list(request.cwd, request.path);
			case "rename_project_file":
				return this.projectFiles.rename(request.cwd, request.path, request.name);
			case "delete_project_files":
				return this.projectFiles.delete(request.cwd, request.paths);
			case "archive_project_files":
				return this.projectFiles.archive(request.cwd, request.paths, request.name, connection.fileAbort.signal);
			case "read_project_file_chunk":
				return this.projectFiles.readChunk(
					request.cwd,
					request.path,
					request.offset,
					request.limit,
					request.contentVersion,
				);
			case "start_project_upload":
				return this.projectFiles.startUpload(
					connection.id,
					request.cwd,
					request.path,
					request.name,
					connection.fileAbort.signal,
				);
			case "write_project_upload":
				return this.projectFiles.writeUpload(
					connection.id,
					request.uploadId,
					request.offset,
					request.data,
					request.done,
				);
			case "cancel_project_upload":
				return this.projectFiles.cancelUpload(connection.id, request.uploadId);
			case "watch_project_files":
				return this.projectFiles.watch(
					connection.id,
					request.cwd,
					(event) => connection.send({ type: "event", event }),
					connection.fileAbort.signal,
				);
			case "unwatch_project_files":
				return this.projectFiles.unwatch(connection.id, request.cwd);
			case "get_completions": {
				const sessionPath = request.sessionPath ? canonicalSessionPath(request.sessionPath) : undefined;
				const runtime = sessionPath ? this.runtimes.get(sessionPath) : undefined;
				const attachmentQuery = attachFileCompletion(request.text, request.cursor);
				if (attachmentQuery) {
					const files = this.adapter
						.completeProjectFiles(request.cwd, attachmentQuery.query, 40)
						.map((item) => ({ ...item, value: attachCompletionValue(item.value) }));
					return jsonValue({
						prefixStart: attachmentQuery.prefixStart,
						prefixEnd: request.cursor,
						items: files,
					} satisfies CompletionResult);
				}
				const runtimeResult = runtime ? await runtime.getCompletions(request.text, request.cursor) : undefined;
				if (!runtimeResult) {
					const fallback = fallbackResourceCompletions(request.text, request.cursor, []);
					if (fallback) {
						const needsSkills = true;
						if (needsSkills) {
							const skills = await this.adapter.listSkills(
								request.cwd,
								this.createUiRequestHandler(
									`completion:${connection.id}`,
									undefined,
									connection.clientInstanceId,
								),
							);
							return jsonValue(fallbackResourceCompletions(request.text, request.cursor, skills.skills));
						}
						return jsonValue(fallback);
					}
				}
				const fileQuery = projectFileCompletion(request.text, request.cursor);
				if (!fileQuery) {
					return jsonValue(runtimeResult ?? { prefixStart: request.cursor, prefixEnd: request.cursor, items: [] });
				}
				const files = this.adapter.completeProjectFiles(request.cwd, fileQuery.query, 40);
				const runtimeItems = runtimeResult?.prefixStart === fileQuery.prefixStart ? runtimeResult.items : [];
				return jsonValue({
					prefixStart: fileQuery.prefixStart,
					prefixEnd: request.cursor,
					items: [...runtimeItems, ...files].slice(0, 50),
				} satisfies CompletionResult);
			}
			case "get_about":
				return this.adapter.getAbout();
			case "get_changelog": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				return this.adapter.getChangelog(sessionPath, request.width, runtime?.getSnapshot("available").cwd);
			}
			case "get_diagnostics": {
				const cwd = request.cwd ? canonicalProjectCwd(request.cwd) : undefined;
				const runtime = [...this.runtimes.values()].find(
					(candidate) => !cwd || canonicalProjectCwd(runtimeReadState(candidate).cwd) === cwd,
				);
				const diagnostics = await this.adapter.getDiagnostics(cwd, runtime?.getToolRecoveryDiagnostics());
				const diagnosticsObject =
					diagnostics && typeof diagnostics === "object" && !Array.isArray(diagnostics) ? diagnostics : {};
				return jsonValue({
					...(diagnosticsObject as Record<string, unknown>),
					runtimeReadConcurrency: this.getRuntimeReadConcurrency(),
				});
			}
			case "get_connection_status":
				return {
					connected: true,
					transport: "local",
					persistent: this.persistent,
					hostInstanceId: this.hostInstanceId,
					serverInstanceId: this.serverInstanceId,
					hostStartedAt: this.hostStartedAt,
					platform: process.platform,
					arch: process.arch,
					pid: process.pid,
					processMemory: {
						rssBytes: process.memoryUsage().rss,
						heapUsedBytes: process.memoryUsage().heapUsed,
						externalBytes: process.memoryUsage().external,
					},
					remoteProfilesSupported: false,
					remoteBlockedReason: "持久 SSH 后台配置、凭据引用、探测和恢复契约尚未实现。",
				};
			case "get_git_status":
				return this.adapter.getGitStatus(request.cwd, { refreshRepositories: request.refreshRepositories });
			case "get_git_diff":
				return this.adapter.getGitDiff(request.cwd, request.path, request.staged, request.repositoryPath);
			case "get_git_stats":
				return this.budget.git(
					() => this.adapter.getGitStats(request.cwd, request.repositoryPath),
					connection.fileAbort.signal,
				);
			case "get_git_branches":
				return this.adapter.getGitBranches(request.cwd, request.repositoryPath);
			case "get_git_history":
				return this.adapter.getGitHistory(request.cwd, request.offset, request.limit, request.repositoryPath);
			case "get_git_commit":
				return this.adapter.getGitCommit(request.cwd, request.revision, request.repositoryPath, request.path);
			case "mutate_git": {
				const cwd = canonicalProjectCwd(request.cwd);
				const repositoryPath = request.repositoryPath ?? "";
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `git:${cwd}:${repositoryPath}`,
					payload: { cwd, repositoryPath, mutation: request.mutation },
					run: async (_operation, signal) =>
						jsonValue(await this.adapter.mutateGit(cwd, repositoryPath, request.mutation, signal)),
				});
			}
			case "check_for_updates":
				return this.checkForUpdates();
			case "resolve_project_resource":
				return this.adapter.resolveProjectResource(request.cwd, request.target, request.line, request.column);
			case "resolve_external_resource":
				return this.adapter.resolveExternalResource(request.target, request.line, request.column);
			case "read_project_resource":
				return this.adapter.readProjectResource(request.cwd, request.path, request.offset, request.limit);
			case "read_project_resource_preview": {
				const resource = this.adapter.resolveProjectResource(request.cwd, request.target);
				if (resource.contentVersion && request.ifNoneMatch === `W/"${resource.contentVersion}"`)
					return { notModified: true, resource };
				const limit = resource.kind === "text" ? request.textLimit : request.binaryLimit;
				const chunks: Buffer[] = [];
				let offset = 0;
				let total = 0;
				while (total < limit) {
					const chunk = this.adapter.readProjectResource(
						request.cwd,
						resource.path,
						offset,
						Math.min(1024 * 1024, limit - total),
					);
					if (chunk.offset !== offset || (!chunk.done && chunk.nextOffset <= offset))
						throw Object.assign(new Error("后台返回了无效的文件分块"), { code: "invalid_content_chunk" });
					const bytes = Buffer.from(chunk.data, "base64");
					const accepted = bytes.subarray(0, limit - total);
					chunks.push(accepted);
					total += accepted.byteLength;
					offset = chunk.nextOffset;
					if (chunk.done || accepted.byteLength < bytes.byteLength) break;
				}
				if (
					this.adapter.resolveProjectResource(request.cwd, request.target).contentVersion !==
					resource.contentVersion
				)
					throw Object.assign(new Error("文件在读取期间发生变化，请重新加载"), {
						code: "project_file_conflict",
						retryable: true,
					});
				return { notModified: false, resource, data: Buffer.concat(chunks, total).toString("base64") };
			}
			case "save_project_file": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `project-file:${cwd}:${request.path}`,
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						cwd,
						path: request.path,
						content: request.content,
						expectedHash: request.expectedHash,
					},
					run: async () => {
						this.assertMutationSession(connection, request, cwd);
						return this.adapter.saveProjectFile(cwd, request.path, request.content, request.expectedHash);
					},
				});
			}
			case "read_external_resource":
				return this.adapter.readExternalResource(request.path, request.accessToken, request.offset, request.limit);
			case "read_content":
				if (request.contentRef.startsWith("native:"))
					return this.sessionReadIndex.readContent(
						canonicalSessionPath(request.sessionPath),
						request.contentRef,
						request.offset,
						request.limit,
					);
				return this.contentStore.read(
					canonicalSessionPath(request.sessionPath),
					request.contentRef,
					request.offset,
					request.limit,
				);
			case "render_rich_text": {
				const requestedPath = request.sessionPath ? canonicalSessionPath(request.sessionPath) : undefined;
				const runtime = requestedPath
					? this.runtimes.get(requestedPath)
					: [...this.runtimes.values()].find(
							(candidate) =>
								this.sessionWriteAccess(canonicalSessionPath(candidate.sessionPath), connection) === "owned",
						);
				const renderer =
					runtime?.renderRichText &&
					this.sessionWriteAccess(canonicalSessionPath(runtime.sessionPath), connection) === "owned"
						? runtime.renderRichText.bind(runtime)
						: requestedPath && this.adapter.renderRichText
							? (input: Parameters<NonNullable<RuntimeAdapter["renderRichText"]>>[1]) =>
									this.adapter.renderRichText!(requestedPath, input)
							: undefined;
				if (!renderer) {
					throw Object.assign(new Error("富文本渲染需要当前会话"), {
						code: "rich_text_session_required",
						retryable: false,
					});
				}
				return renderer({
					text: request.text,
					width: request.width,
					messageType: request.messageType,
					isStreaming: request.isStreaming,
				});
			}
			case "read_image_content":
				if (request.contentRef.startsWith("native:"))
					return this.sessionReadIndex.readImage(canonicalSessionPath(request.sessionPath), request.contentRef);
				return this.contentStore.readImage(canonicalSessionPath(request.sessionPath), request.contentRef);
			case "list_settings": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				return runtime
					? runtime.listSettingsAsync
						? await runtime.listSettingsAsync()
						: runtime.listSettings()
					: this.adapter.listSettings(sessionPath);
			}
			case "set_setting": {
				const { runtime, sessionPath } = this.assertSessionControl(
					request.sessionPath,
					request.leaseId,
					connection,
				);
				const settings = runtime.listSettingsAsync ? await runtime.listSettingsAsync() : runtime.listSettings();
				const setting = settings.find((candidate) => candidate.id === request.id);
				const scope =
					setting?.scope === "global"
						? "host:settings"
						: `project:${canonicalProjectCwd(runtimeReadState(runtime).cwd)}`;
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope,
					payload: { sessionPath, id: request.id, value: request.value },
					run: async () => {
						const result = await runtime.setSetting(request.id, request.value);
						if (request.id === "runtime-read-concurrency") await this.runtimeSettings.reload();
						return result;
					},
				});
			}
			case "get_project_trust":
				return this.adapter.getProjectTrust(canonicalProjectCwd(request.cwd));
			case "set_project_trust": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = canonicalSessionPath(request.sessionPath);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `project:${cwd}`,
					lockSessionPath: sessionPath,
					payload: {
						sessionPath,
						cwd,
						trusted: request.trusted,
						...(request.inheritCollaboration !== undefined
							? { inheritCollaboration: request.inheritCollaboration }
							: {}),
					},
					run: async () => {
						const { runtime } = this.assertExtensionSession(connection, request);
						const projectCwd =
							readSessionHeader(sessionPath)?.collaborationWorkspace?.projectCwd ??
							runtimeReadState(runtime).cwd;
						if (canonicalProjectCwd(projectCwd) !== cwd) {
							throw Object.assign(new Error("项目信任目录与当前会话不一致"), {
								code: "project_trust_session_mismatch",
								retryable: false,
							});
						}
						const previousDecision = this.adapter.getProjectTrustDecision(cwd);
						const previousInheritance =
							this.adapter.getProjectTrust(cwd).collaborationInheritance?.enabled ?? false;
						const result = await this.adapter.setProjectTrust(cwd, request.trusted, request.inheritCollaboration);
						const reloadProjectRuntimes = async () => {
							for (const runtime of this.runtimes.values()) {
								const sourceCwd =
									readSessionHeader(runtime.sessionPath)?.collaborationWorkspace?.projectCwd ??
									runtimeReadState(runtime).cwd;
								if (canonicalProjectCwd(sourceCwd) === cwd) await runtime.reloadResources();
							}
						};
						try {
							await reloadProjectRuntimes();
						} catch (error) {
							await this.adapter.setProjectTrust(cwd, previousDecision, previousInheritance);
							await reloadProjectRuntimes();
							throw error;
						}
						return result;
					},
				});
			}
			case "list_packages":
				return this.adapter.listPackages(canonicalProjectCwd(request.cwd));
			case "install_package":
			case "remove_package": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: request.scope === "user" ? "host:packages" : `project:${cwd}`,
					lockSessionPath: sessionPath,
					payload: { ...(sessionPath ? { sessionPath } : {}), cwd, source: request.source, scope: request.scope },
					run: async () => {
						const runtime = this.assertMutationSession(connection, request, cwd);
						const result = await (request.command === "install_package"
							? this.adapter.installPackage(cwd, request.source, request.scope)
							: this.adapter.removePackage(cwd, request.source, request.scope));
						await this.reloadMutationResources(runtime, request.scope === "project" ? cwd : undefined);
						return jsonValue({
							...result,
							source: request.source,
							scope: request.scope,
							packages: this.adapter.listPackages(cwd),
						});
					},
				});
			}
			case "update_packages": {
				const cwd = canonicalProjectCwd(request.cwd);
				const sessionPath = this.mutationSessionPath(request);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `project:${cwd}`,
					lockSessionPath: sessionPath,
					payload: {
						...(sessionPath ? { sessionPath } : {}),
						cwd,
						...(request.source ? { source: request.source } : {}),
					},
					run: async () => {
						const runtime = this.assertMutationSession(connection, request, cwd);
						const result = await this.adapter.updatePackages(cwd, request.source);
						await this.reloadMutationResources(runtime);
						return jsonValue({
							...result,
							...(request.source ? { source: request.source } : {}),
							packages: this.adapter.listPackages(cwd),
						});
					},
				});
			}
			case "get_session_tree": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				return runtime
					? runtime.getSessionTreeAsync
						? await runtime.getSessionTreeAsync()
						: runtime.getSessionTree()
					: this.adapter.getSessionTree(sessionPath);
			}
			case "get_session_info": {
				const { runtime } = this.assertSessionControl(request.sessionPath, request.leaseId, connection, {
					allowActiveOperation: true,
				});
				return runtime.getSessionInfoAsync ? await runtime.getSessionInfoAsync() : runtime.getSessionInfo();
			}
			case "list_fork_messages": {
				const { runtime } = this.assertSessionControl(request.sessionPath, request.leaseId, connection);
				return runtime.listForkMessagesAsync ? await runtime.listForkMessagesAsync() : runtime.listForkMessages();
			}
			case "set_entry_label": {
				const { runtime, sessionPath } = this.assertSessionControl(
					request.sessionPath,
					request.leaseId,
					connection,
				);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { entryId: request.entryId, ...(request.label ? { label: request.label } : {}) },
					run: async () => {
						await runtime.setEntryLabel(request.entryId, request.label);
						return { changed: true };
					},
				});
			}
			case "navigate_session_tree": {
				const { runtime, sessionPath } = this.assertSessionControl(
					request.sessionPath,
					request.leaseId,
					connection,
				);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { entryId: request.entryId, summarize: request.summarize === true },
					run: () => runtime.navigateSessionTree(request.entryId, request.summarize === true),
				});
			}
			case "list_subagents": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				return runtime && this.sessionWriteAccess(sessionPath, connection) === "owned"
					? runtime.listSubagentsAsync
						? await runtime.listSubagentsAsync()
						: runtime.listSubagents()
					: this.adapter.listSubagents(sessionPath);
			}
			case "read_subagent": {
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				return runtime && this.sessionWriteAccess(sessionPath, connection) === "owned"
					? runtime.readSubagentAsync
						? await runtime.readSubagentAsync(request.agentId)
						: runtime.readSubagent(request.agentId)
					: this.adapter.readSubagent(sessionPath, request.agentId);
			}
			case "abort_subagent": {
				const { runtime, sessionPath } = this.assertSessionControl(
					request.sessionPath,
					request.leaseId,
					connection,
				);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { agentId: request.agentId },
					run: async () => {
						await runtime.abortSubagent(request.agentId);
						return { changed: true, message: "已请求停止 Subagent" };
					},
				});
			}
			case "continue_subagent": {
				const { runtime, sessionPath } = this.assertSessionControl(
					request.sessionPath,
					request.leaseId,
					connection,
				);
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: `session:${sessionPath}`,
					payload: { agentId: request.agentId, text: request.text },
					run: async () => {
						await runtime.continueSubagent(request.agentId, request.text);
						return { changed: true, message: "已继续 Subagent" };
					},
				});
			}
			case "read_clipboard_text":
				return this.adapter.readClipboardText();
			case "read_clipboard_image":
				return this.adapter.readClipboardImage();
			case "read_project_image":
				return this.adapter.readProjectImage(canonicalProjectCwd(request.cwd), request.path);
			case "write_clipboard_text":
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: "host:clipboard",
					payload: { text: request.text },
					run: () => this.adapter.writeClipboardText(request.text),
				});
			case "copy_last_assistant_message": {
				this.assertClient(request.clientInstanceId, connection);
				this.journal.assertWritable();
				const sessionPath = canonicalSessionPath(request.sessionPath);
				const runtime = this.runtimes.get(sessionPath);
				if (!runtime) throw Object.assign(new Error("尚未获取会话运行时"), { code: "session_not_acquired" });
				return this.executeJournaledWrite(connection, {
					command: request.command,
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					scope: "host:clipboard",
					payload: { sessionPath },
					run: async () => {
						const text = runtime.getLastAssistantTextAsync
							? await runtime.getLastAssistantTextAsync()
							: runtime.getLastAssistantText();
						if (!text) return { capability: true, copied: false };
						const result = await this.adapter.writeClipboardText(text);
						return { capability: result.capability, copied: result.capability };
					},
				});
			}
			default:
				throw new Error("Unsupported workspace command");
		}
	}

	private latestOperation(sessionPath: string): OperationSnapshot | undefined {
		return this.journal
			.list(sessionPath)
			.filter(isSessionResultOperation)
			.reduce<OperationSnapshot | undefined>(
				(latest, operation) => (!latest || operation.updatedAt > latest.updatedAt ? operation : latest),
				undefined,
			);
	}

	private async observedSessionActivity(
		sessionPath: string,
		connection?: ClientConnection,
	): Promise<SessionActivity | undefined> {
		const runtime = this.runtimes.get(sessionPath);
		if (runtime) {
			try {
				return (
					runtime.getReadState?.() ??
					runtime.getSnapshot(connection ? this.writeAccess(sessionPath, connection) : "available")
				).activity;
			} catch {
				return undefined;
			}
		}
		if (!this.adapter.inspectSessionActivity || !this.adapter.isSessionWriterLocked(sessionPath)) return undefined;
		try {
			return await this.adapter.inspectSessionActivity(sessionPath);
		} catch {
			return undefined;
		}
	}

	private async resolveSessionActivity(
		sessionPath: string,
		fallback: SessionActivity,
		latestOperation: OperationSnapshot | undefined,
		connection?: ClientConnection,
	): Promise<SessionActivity> {
		const operationActivity = latestOperation ? sessionActivityFromOperation(latestOperation.status) : undefined;
		if (operationActivity && isActiveSessionActivity(operationActivity)) return operationActivity;

		const observedActivity = await this.observedSessionActivity(sessionPath, connection);
		if (observedActivity && isActiveSessionActivity(observedActivity)) return observedActivity;
		return operationActivity ?? observedActivity ?? fallback;
	}

	private enqueueSessionObservation<T>(cwd: string, run: () => Promise<T>): Promise<T> {
		const previous = this.sessionObservationQueues.get(cwd) ?? Promise.resolve();
		const execution = previous.catch(() => {}).then(run);
		const tail = execution.then(
			() => undefined,
			() => undefined,
		);
		this.sessionObservationQueues.set(cwd, tail);
		void tail.then(() => {
			if (this.sessionObservationQueues.get(cwd) === tail) this.sessionObservationQueues.delete(cwd);
		});
		return execution;
	}

	private async listSessionSummaries(
		cwd: string,
		connection: ClientConnection,
		metadataOnly = false,
	): Promise<SessionSummary[]> {
		const summaries = await this.listObservedSessionSummaries(cwd, metadataOnly);
		return summaries.map((session) => ({
			...session,
			writeAccess: this.sessionWriteAccess(session.path, connection),
		}));
	}

	private async listObservedSessionSummaries(cwd: string, metadataOnly: boolean): Promise<ObservedSessionSummary[]> {
		const key = `${metadataOnly ? "metadata" : "summary"}:${cwd}`;
		let request = this.sessionSummaryRequests.get(key);
		if (!request) {
			request = this.enqueueSessionObservation(cwd, () => this.listSessionSummariesUnqueued(cwd, metadataOnly));
			this.sessionSummaryRequests.set(key, request);
			void request.then(
				() => {
					if (this.sessionSummaryRequests.get(key) === request) this.sessionSummaryRequests.delete(key);
				},
				() => {
					if (this.sessionSummaryRequests.get(key) === request) this.sessionSummaryRequests.delete(key);
				},
			);
		}
		return request;
	}

	private async listProjectSessionSnapshot(cwd: string): Promise<ProjectSessionSnapshot> {
		const cached = this.projectSessionSnapshots.get(cwd);
		if (cached && cached.expiresAt > Date.now()) return cached;
		if (cached) this.projectSessionSnapshots.delete(cwd);

		let request = this.projectSessionRequests.get(cwd);
		if (!request) {
			const startedAt = performance.now();
			const sessionsRequest = this.listObservedSessionSummaries(cwd, true);
			const roomsRequest = this.roomCoordinator.api().listAll({ cwd });
			request = Promise.all([
				sessionsRequest.then((sessions) => ({
					value: sessions,
					elapsedMs: Math.round(performance.now() - startedAt),
				})),
				roomsRequest.then((rooms) => ({
					value: rooms,
					elapsedMs: Math.round(performance.now() - startedAt),
				})),
			]).then(([sessionResult, roomResult]) => {
				const snapshot = {
					sessions: sessionResult.value,
					rooms: roomResult.value,
					expiresAt: Date.now() + PROJECT_SESSION_CACHE_TTL_MS,
				};
				logRuntimeConnection("project_session_snapshot", {
					cwd,
					sessionMs: sessionResult.elapsedMs,
					roomMs: roomResult.elapsedMs,
					totalMs: Math.round(performance.now() - startedAt),
					sessionCount: snapshot.sessions.length,
					roomCount: snapshot.rooms.length,
				});
				if (this.observedAt.has(cwd)) this.projectSessionSnapshots.set(cwd, snapshot);
				return snapshot;
			});
			this.projectSessionRequests.set(cwd, request);
			void request
				.finally(() => {
					if (this.projectSessionRequests.get(cwd) === request) this.projectSessionRequests.delete(cwd);
				})
				.catch(() => {});
		}
		return request;
	}

	private async listSessionSummariesUnqueued(cwd: string, metadataOnly: boolean): Promise<ObservedSessionSummary[]> {
		const sessions = await measureRuntimePhaseAsync("sessions.scan", { cwd, metadataOnly }, () =>
			this.adapter.listSessions(cwd, { metadataOnly }),
		);
		if (!this.reconciledWorkspaceProjects.has(cwd)) {
			this.reconciledWorkspaceProjects.add(cwd);
			const acceptedIds = sessions
				.filter((session) => session.workspace?.status === "accepted")
				.map((session) => session.id);
			if (acceptedIds.length)
				void this.sessionWorkspaces(cwd, "cleanup", acceptedIds).catch((error: unknown) => {
					console.error("协作工作区回收未完成", error);
				});
		}
		const summaries = await Promise.all(
			sessions.map(async (session) => {
				const sessionPath = canonicalSessionPath(session.path);
				const latestOperation = this.latestOperation(sessionPath);
				return {
					path: sessionPath,
					id: session.id,
					cwd: session.cwd,
					...(session.name ? { name: session.name } : {}),
					...(session.parentId ? { parentId: session.parentId } : {}),
					...(session.relation ? { relation: session.relation } : {}),
					...(session.profileId ? { profileId: session.profileId } : {}),
					...(session.profileName ? { profileName: session.profileName } : {}),
					...(session.profileIcon ? { profileIcon: session.profileIcon } : {}),
					...(session.workspace
						? {
								workspace: {
									...session.workspace,
									retainedReason:
										this.workspaceBusyReason(session) ??
										session.workspace.retainedReason ??
										(session.workspace.status === "failed"
											? "任务未成功，保留成果用于重试"
											: session.workspace.status === "active" || session.workspace.status === "delivered"
												? "成果尚未接收"
												: undefined),
								},
							}
						: {}),
					createdAt: session.createdAt,
					updatedAt: session.updatedAt,
					messageCount: session.messageCount,
					firstMessage: session.firstMessage,
					activity: await this.resolveSessionActivity(sessionPath, session.activity, latestOperation),
					...(latestOperation ? { operationUpdatedAt: latestOperation.updatedAt } : {}),
				};
			}),
		);
		const listedPaths = new Set(summaries.map((session) => session.path));
		for (const runtime of this.runtimes.values()) {
			const sessionPath = canonicalSessionPath(runtime.sessionPath);
			if (listedPaths.has(sessionPath)) continue;
			const snapshot = runtimeReadState(runtime);
			if (canonicalProjectCwd(snapshot.cwd) !== cwd) continue;
			const latestOperation = this.latestOperation(sessionPath);
			summaries.push({
				path: sessionPath,
				id: snapshot.id,
				cwd: snapshot.cwd,
				...(snapshot.name ? { name: snapshot.name } : {}),
				createdAt: snapshot.createdAt,
				updatedAt: snapshot.updatedAt,
				messageCount: 0,
				firstMessage: "未命名会话",
				activity: await this.resolveSessionActivity(sessionPath, snapshot.activity, latestOperation),
				...(latestOperation ? { operationUpdatedAt: latestOperation.updatedAt } : {}),
			});
		}
		summaries.sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
		if (this.observedAt.has(cwd) && this.clients.size && !this.disposed) {
			this.rememberSessionFacts(cwd, summaries);
			this.watchSessionDirectory(cwd);
		}
		return summaries;
	}

	private projectTranscriptItems(
		sessionPath: string,
		items: readonly TranscriptItem[],
		agentSteps: readonly AgentStep[] = [],
		contextCalls: readonly TranscriptItem[] = [],
		pendingFileCalls?: Map<string, TranscriptToolCallProjection>,
		contentCompacted = false,
	): TranscriptItem[] {
		const compactItems = items.map((item) =>
			this.contentStore.compactTranscriptItem(sessionPath, item, contentCompacted),
		);
		return projectTranscriptBatch(compactItems, agentSteps, contextCalls, pendingFileCalls).map((item) =>
			this.contentStore.compactAssistantTranscriptItem(sessionPath, item, !contentCompacted),
		);
	}

	private sessionTranscriptFact(
		sessionPath: string,
		sessionId: string,
	): Pick<SessionFileFact, "transcriptGeneration" | "transcriptRevision"> | undefined {
		try {
			const stat = statSync(sessionPath);
			return {
				transcriptGeneration: `${sessionId}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`,
				transcriptRevision: stat.size,
			};
		} catch {
			return undefined;
		}
	}

	private async deleteSessionPath(sessionPath: string): Promise<void> {
		if (this.sessionsBeingDeleted.has(sessionPath)) {
			throw Object.assign(new Error("会话正在删除"), {
				code: "session_delete_in_progress",
				retryable: true,
			});
		}
		this.sessionsBeingDeleted.add(sessionPath);
		try {
			if (this.journal.list(sessionPath).some((operation) => ACTIVE_OPERATION_STATUSES.has(operation.status))) {
				throw Object.assign(new Error("会话存在正在执行的任务"), {
					code: "session_operation_active",
					retryable: true,
				});
			}
			this.releaseAcceptedReservation(sessionPath);
			this.leases.releaseSession(sessionPath);
			if (this.runtimes.has(sessionPath)) await this.disposeRuntime(sessionPath);
			if (this.runtimes.has(sessionPath) || this.leases.has(sessionPath)) {
				throw Object.assign(new Error("会话当前仍被占用"), {
					code: "session_attached",
					retryable: true,
				});
			}
			if (!existsSync(sessionPath)) throw Object.assign(new Error("未找到会话"), { code: "not_found" });
			let workspace: SessionWorkspaceSnapshot | undefined;
			try {
				workspace = readSessionHeader(sessionPath)?.collaborationWorkspace;
			} catch {
				workspace = undefined;
			}
			if (workspace) await this.collaborationWorkspaces.release(workspace);
			await this.adapter.deleteSession(sessionPath);
			await this.broadcast({ type: "session_removed", sessionPath });
		} finally {
			this.sessionsBeingDeleted.delete(sessionPath);
		}
	}

	private releaseSessionDirectory(cwd: string): void {
		this.sessionWatchers.get(cwd)?.close();
		this.sessionWatchers.delete(cwd);
		this.dirtyProjects.delete(cwd);
		this.repeatPolls.delete(cwd);
		this.observedAt.delete(cwd);
		this.watchedSessionFacts.delete(cwd);
		this.projectSessionSnapshots.delete(cwd);
		if (!this.watchedSessionFacts.size) {
			if (this.sessionFallbackTimer) clearTimeout(this.sessionFallbackTimer);
			if (this.sessionRefreshTimer) clearTimeout(this.sessionRefreshTimer);
			this.sessionFallbackTimer = undefined;
			this.sessionRefreshTimer = undefined;
		}
	}

	private watchSessionDirectory(cwd: string): void {
		if (this.sessionWatchers.has(cwd)) return;
		if (!this.adapter.getSessionDirectory) {
			this.scheduleSessionFallback();
			return;
		}
		try {
			const watcher = watch(this.adapter.getSessionDirectory(cwd), { persistent: false }, () => {
				if (this.sessionWatchers.get(cwd) !== watcher) return;
				this.dirtyProjects.add(cwd);
				if (this.sessionRefreshTimer) return;
				this.sessionRefreshTimer = setTimeout(() => {
					this.sessionRefreshTimer = undefined;
					const projects = [...this.dirtyProjects];
					this.dirtyProjects.clear();
					void this.pollSessionFiles(projects).catch(() => {});
				}, SESSION_FILE_WATCH_DEBOUNCE_MS);
				this.sessionRefreshTimer.unref?.();
			});
			watcher.on("error", () => {
				watcher.close();
				if (this.sessionWatchers.get(cwd) === watcher) this.sessionWatchers.delete(cwd);
			});
			this.sessionWatchers.set(cwd, watcher);
		} catch {
			// 平台不支持目录监听时，退避扫描仍能保持外部会话同步。
		}
		this.scheduleSessionFallback();
	}

	private scheduleSessionFallback(): void {
		if (this.disposed || !this.watchedSessionFacts.size || this.sessionFallbackTimer) return;
		this.sessionFallbackTimer = setTimeout(() => {
			this.sessionFallbackTimer = undefined;
			void this.pollSessionFiles()
				.catch(() => {})
				.finally(() => {
					this.sessionFallbackDelay = Math.min(SESSION_FILE_FALLBACK_MAX_MS, this.sessionFallbackDelay * 2);
					this.scheduleSessionFallback();
				});
		}, this.sessionFallbackDelay);
		this.sessionFallbackTimer.unref?.();
	}

	private rememberSessionFacts(
		cwd: string,
		sessions: readonly Pick<SessionSummary, "id" | "path" | "updatedAt" | "messageCount" | "name">[],
	): void {
		this.watchedSessionFacts.set(
			cwd,
			new Map(
				sessions.map((session) => {
					const transcript = this.sessionTranscriptFact(session.path, session.id);
					return [
						session.path,
						{
							updatedAt: session.updatedAt,
							messageCount: session.messageCount,
							...(session.name ? { name: session.name } : {}),
							writerLocked: this.adapter.isSessionWriterLocked(session.path),
							...(transcript ?? {}),
						},
					] as const;
				}),
			),
		);
	}

	private async pollSessionFiles(changed?: readonly string[]): Promise<void> {
		if (this.disposed || !this.clients.size) return;
		const idleBefore = Date.now() - 5 * 60_000;
		for (const cwd of changed ?? [...this.watchedSessionFacts.keys()]) {
			if (!this.watchedSessionFacts.has(cwd)) continue;
			if (this.pendingPolls.has(cwd)) {
				if (changed) this.repeatPolls.add(cwd);
				continue;
			}
			if (
				!changed &&
				(this.observedAt.get(cwd) ?? 0) < idleBefore &&
				![...this.clients.values()].some((client) => client.activeSessionCwd === cwd)
			) {
				const facts = this.watchedSessionFacts.get(cwd)!;
				if (![...this.runtimes.keys()].some((path) => facts.has(path)) && !this.sessionObservationQueues.has(cwd)) {
					this.releaseSessionDirectory(cwd);
					continue;
				}
			}
			this.pendingPolls.add(cwd);
			try {
				await this.enqueueSessionObservation(cwd, () => this.pollSessionFilesForCwd(cwd));
			} finally {
				this.pendingPolls.delete(cwd);
				if (this.repeatPolls.delete(cwd)) void this.pollSessionFiles([cwd]).catch(() => {});
			}
		}
	}

	private async pollSessionFilesForCwd(cwd: string): Promise<void> {
		const previous = this.watchedSessionFacts.get(cwd);
		if (!previous) return;
		if (!(await this.budget.allowBackground())) {
			this.scheduleSessionFallback();
			return;
		}
		this.projectSessionSnapshots.delete(cwd);
		let sessions: Awaited<ReturnType<RuntimeAdapter["listSessions"]>>;
		try {
			sessions = await this.adapter.listSessions(cwd, { metadataOnly: true });
		} catch {
			return;
		}
		const next = new Map<string, SessionFileFact>();
		const transcriptChanges: string[] = [];
		let sessionListChanged = false;
		const addedSessionIds: string[] = [];
		for (const session of sessions) {
			const sessionPath = canonicalSessionPath(session.path);
			const fact: SessionFileFact = {
				updatedAt: session.updatedAt,
				messageCount: session.messageCount,
				...(session.name ? { name: session.name } : {}),
				writerLocked: this.adapter.isSessionWriterLocked(sessionPath),
			};
			const runtime = this.runtimes.get(sessionPath);
			const observedTranscript = runtime ? undefined : this.sessionTranscriptFact(sessionPath, session.id);
			if (observedTranscript) Object.assign(fact, observedTranscript);
			next.set(sessionPath, fact);
			const old = previous.get(sessionPath);
			if (!old) {
				if (!fact.messageCount && !fact.name && !fact.writerLocked && addedSessionIds.length < 64)
					addedSessionIds.push(session.id);
				else sessionListChanged = true;
				continue;
			}
			const fileChanged =
				old.updatedAt !== fact.updatedAt || old.messageCount !== fact.messageCount || old.name !== fact.name;
			const transcriptChanged =
				observedTranscript !== undefined &&
				(old.transcriptGeneration !== observedTranscript.transcriptGeneration ||
					old.transcriptRevision !== observedTranscript.transcriptRevision);
			const runtimeSnapshot = runtime ? runtimeReadState(runtime) : undefined;
			const known = runtime ? this.runtimeTranscriptFacts.get(sessionPath) : undefined;
			const runtimeTranscriptChanged =
				runtimeSnapshot !== undefined &&
				(!known ||
					known.generation !== runtimeSnapshot.transcriptGeneration ||
					known.revision !== runtimeSnapshot.transcriptRevision);
			const runtimeDisconnected = runtime?.isConnected?.() === false;
			if (
				runtime &&
				(runtimeDisconnected || (fact.writerLocked && (old.writerLocked !== fact.writerLocked || fileChanged)))
			) {
				// 每个会话独立恢复，握手等待不占住整个目录轮询。
				void this.ensureRuntime(
					sessionPath,
					this.createUiRequestHandler(
						() => this.activeOperationBySession.get(sessionPath) ?? `control:${sessionPath}`,
						sessionPath,
					),
					{ deferExtensionLifecycle: this.isRoomOnlyRuntimeDemand(sessionPath, runtime) },
				).catch(() => {
					if (runtime && this.runtimes.get(sessionPath) === runtime) void this.sendSessionSnapshots(runtime);
				});
			}
			if (old.writerLocked !== fact.writerLocked) sessionListChanged = true;
			if (fileChanged || transcriptChanged || runtimeTranscriptChanged) {
				if (
					old.name !== fact.name ||
					(old.messageCount === 0) !== (fact.messageCount === 0) ||
					(fact.writerLocked && old.updatedAt !== fact.updatedAt && !runtime)
				)
					sessionListChanged = true;
				if (!runtime) transcriptChanges.push(sessionPath);
				else if (runtimeSnapshot && runtimeTranscriptChanged) {
					transcriptChanges.push(sessionPath);
					this.runtimeTranscriptFacts.set(sessionPath, {
						generation: runtimeSnapshot.transcriptGeneration,
						revision: runtimeSnapshot.transcriptRevision,
					});
				}
			}
		}
		for (const runtime of this.runtimes.values()) {
			const sessionPath = canonicalSessionPath(runtime.sessionPath);
			if (next.has(sessionPath)) continue;
			const snapshot = runtimeReadState(runtime);
			if (canonicalProjectCwd(snapshot.cwd) !== cwd) continue;
			const fact: SessionFileFact = {
				updatedAt: snapshot.updatedAt,
				messageCount: 0,
				...(snapshot.name ? { name: snapshot.name } : {}),
				writerLocked: this.adapter.isSessionWriterLocked(sessionPath),
			};
			next.set(sessionPath, fact);
			const old = previous.get(sessionPath);
			if (!old) {
				sessionListChanged = true;
				continue;
			}
			if (old.updatedAt !== fact.updatedAt || old.name !== fact.name) {
				if (old.name !== fact.name) sessionListChanged = true;
			}
			if (old.writerLocked !== fact.writerLocked) sessionListChanged = true;
		}
		if (next.size !== previous.size + addedSessionIds.length) sessionListChanged = true;
		for (const sessionPath of previous.keys()) {
			if (next.has(sessionPath)) continue;
			sessionListChanged = true;
			await this.broadcast({ type: "session_removed", sessionPath });
		}
		if (this.watchedSessionFacts.get(cwd) !== previous) return;
		this.watchedSessionFacts.set(cwd, next);
		for (const sessionPath of transcriptChanges) {
			await this.broadcast({ type: "transcript_changed", sessionPath });
		}
		if (sessionListChanged) await this.broadcast({ type: "sessions_changed", cwd });
		else if (addedSessionIds.length) await this.broadcast({ type: "sessions_changed", cwd, addedSessionIds });
	}

	private async executeJournaledWrite(
		connection: ClientConnection,
		input: {
			command: string;
			clientInstanceId: string;
			clientRequestId: string;
			scope: string;
			lockSessionPath?: string;
			payload: JsonValue;
			run: (operation: OperationSnapshot, signal: AbortSignal) => Promise<JsonValue>;
		},
	): Promise<JsonValue> {
		this.assertClient(input.clientInstanceId, connection);
		this.journal.assertWritable();
		const payloadHash = hashOperationPayload({ command: input.command, scope: input.scope, payload: input.payload });
		const existing = this.journal.find(input.clientInstanceId, input.clientRequestId, payloadHash);
		if (existing) {
			const pending = this.journalWritePromises.get(existing.operationId);
			if (pending) return pending;
			if (existing.status === "completed" && existing.result !== undefined) return existing.result;
			throw Object.assign(new Error(existing.error ?? "此前写入未完成"), {
				code: "operation_failed",
				retryable: false,
			});
		}
		if (input.lockSessionPath && this.activeOperationBySession.has(input.lockSessionPath)) {
			throw Object.assign(new Error("会话存在正在执行的任务"), {
				code: "session_operation_active",
				retryable: true,
			});
		}
		const entry = {
			clientInstanceId: input.clientInstanceId,
			clientRequestId: input.clientRequestId,
			sessionPath: input.scope,
			type: input.command,
			payloadHash,
		};
		if (input.command === "create_session") {
			const operation = this.journal.reserveCreation(entry);
			const execution = this.enqueueWriteScope(input.scope, async () => {
				await measureRuntimePhaseAsync("session.create.accept", {}, () => this.journal.startCreation(operation));
				void this.broadcast({ type: "operation_updated", operation: this.journal.get(operation.operationId)! });
				let result: JsonValue;
				try {
					result = await input.run(operation, new AbortController().signal);
				} catch (error) {
					const failed = await this.journal.finishCreation(operation.operationId, {
						status: "failed",
						error: error instanceof Error ? error.message : String(error),
					});
					void this.broadcast({ type: "operation_updated", operation: failed });
					throw error;
				}
				const completed = await measureRuntimePhaseAsync("session.create.commit", {}, () =>
					this.journal.finishCreation(operation.operationId, { status: "completed", result }),
				);
				void this.broadcast({ type: "operation_updated", operation: completed });
				return result;
			});
			this.journalWritePromises.set(operation.operationId, execution);
			void execution.finally(() => this.journalWritePromises.delete(operation.operationId)).catch(() => {});
			return execution;
		}
		const accepted = this.journal.accept(entry);
		if (input.lockSessionPath) {
			this.activeOperationBySession.set(input.lockSessionPath, accepted.operation.operationId);
		}
		const controller = new AbortController();
		this.operationAbortControllers.set(accepted.operation.operationId, controller);
		const execution = this.enqueueWriteScope(input.scope, async () => {
			try {
				this.updateOperation(accepted.operation.operationId, "running");
				const result = await input.run(accepted.operation, controller.signal);
				this.updateOperation(accepted.operation.operationId, "completed", { result });
				return result;
			} catch (error) {
				if (controller.signal.aborted) {
					throw Object.assign(new Error("任务已取消"), {
						code: "operation_aborted",
						retryable: false,
					});
				}
				this.updateOperation(accepted.operation.operationId, "failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			} finally {
				if (input.lockSessionPath) {
					for (const [sessionPath, operationId] of this.activeOperationBySession) {
						if (operationId === accepted.operation.operationId) this.activeOperationBySession.delete(sessionPath);
					}
				}
				this.operationAbortControllers.delete(accepted.operation.operationId);
			}
		});
		this.journalWritePromises.set(accepted.operation.operationId, execution);
		void execution.finally(() => this.journalWritePromises.delete(accepted.operation.operationId)).catch(() => {});
		return execution;
	}

	private enqueueWriteScope<T>(scope: string, run: () => Promise<T>): Promise<T> {
		const previous = this.writeScopeQueues.get(scope) ?? Promise.resolve();
		const execution = previous.catch(() => {}).then(run);
		const tail = execution.then(
			() => undefined,
			() => undefined,
		);
		this.writeScopeQueues.set(scope, tail);
		void tail.then(() => {
			if (this.writeScopeQueues.get(scope) === tail) this.writeScopeQueues.delete(scope);
		});
		return execution;
	}

	private runQueueOperation(
		runtime: RuntimeSession,
		operation: OperationSnapshot,
		run: (runtime: RuntimeSession) => Promise<JsonValue>,
	): Promise<OperationSnapshot> {
		const execution = (async () => {
			try {
				this.updateOperation(operation.operationId, "running");
				const result = await run(runtime);
				if (this.isSessionStopping(operation.sessionPath))
					return this.journal.get(operation.operationId) ?? operation;
				return this.updateOperation(operation.operationId, "completed", { result });
			} catch (error) {
				const current = this.journal.get(operation.operationId);
				if (current && TERMINAL_OPERATION_STATUSES.has(current.status)) return current;
				if (this.isSessionStopping(operation.sessionPath)) return current ?? operation;
				return this.updateOperation(operation.operationId, "failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
		const tracked = execution.then(
			() => undefined,
			() => undefined,
		);
		this.operationRunPromises.set(operation.operationId, tracked);
		return execution.finally(() => {
			if (this.operationRunPromises.get(operation.operationId) === tracked) {
				this.operationRunPromises.delete(operation.operationId);
			}
		});
	}

	private async acceptQueueOperation(
		connection: ClientConnection,
		request: Extract<
			Extract<ClientMessage, { type: "request" }>["request"],
			{ command: "steer" | "follow_up" | "queue_action" | "clear_queue" }
		>,
		payload: JsonValue,
		run: (runtime: RuntimeSession) => Promise<JsonValue>,
	): Promise<JsonValue> {
		this.assertClient(request.clientInstanceId, connection);
		this.journal.assertWritable();
		const sessionPath = canonicalSessionPath(request.sessionPath);
		this.leases.assert(sessionPath, request.leaseId, request.clientInstanceId);
		const runtime = this.runtimes.get(sessionPath);
		if (!runtime) throw Object.assign(new Error("尚未获取会话运行时"), { code: "session_not_acquired" });
		const payloadHash = hashOperationPayload({ command: request.command, sessionPath, payload });
		if ((request.command === "steer" || request.command === "follow_up") && this.isSessionStopping(sessionPath)) {
			throw Object.assign(new Error("会话正在停止"), { code: "session_operation_active", retryable: true });
		}
		const existing = this.journal.find(request.clientInstanceId, request.clientRequestId, payloadHash);
		if (existing) return { operation: existing, duplicate: true };
		if (request.command !== "clear_queue" && request.command !== "queue_action" && !this.isRuntimeActive(runtime)) {
			throw Object.assign(new Error("会话当前不接受引导或后续消息"), {
				code: "session_not_active",
				retryable: false,
			});
		}
		const accepted = this.journal.accept({
			clientInstanceId: request.clientInstanceId,
			clientRequestId: request.clientRequestId,
			sessionPath,
			type: request.command,
			payloadHash,
		});
		const acceptedOperation =
			request.command === "steer" || request.command === "follow_up"
				? this.updateOperation(accepted.operation.operationId, "accepted", {
						progress: operationMessageProgress(request.text, request.images?.length ?? 0),
					})
				: accepted.operation;
		const operation = await this.runQueueOperation(runtime, acceptedOperation, run);
		return { operation, duplicate: false };
	}

	private isRuntimeActive(runtime: RuntimeSession): boolean {
		const snapshot = runtimeReadState(runtime);
		return (
			snapshot.activity === "running" ||
			snapshot.activity === "waiting_for_input" ||
			["turn", "compaction", "retry", "waiting_for_input"].includes(snapshot.phase) ||
			snapshot.queuedSteerCount > 0 ||
			snapshot.queuedFollowUpCount > 0
		);
	}

	private releaseAcceptedReservation(sessionPath: string): boolean {
		const operationId = this.activeOperationBySession.get(sessionPath);
		if (!operationId || this.scheduledOperations.has(operationId)) return false;
		if (this.journal.get(operationId)?.status !== "accepted") return false;
		this.activeOperationBySession.delete(sessionPath);
		return true;
	}

	private async acceptOperation(
		connection: ClientConnection,
		request: Extract<
			Extract<ClientMessage, { type: "request" }>["request"],
			{ command: "prompt" | "compact" | "share_session" | "run_bash" }
		>,
		payload: JsonValue,
		run: (runtime: RuntimeSession, operation: OperationSnapshot, signal: AbortSignal) => Promise<JsonValue>,
		afterResponse: (action: () => void) => void,
	): Promise<JsonValue> {
		this.assertClient(request.clientInstanceId, connection);
		this.journal.assertWritable();
		const sessionPath = canonicalSessionPath(request.sessionPath);
		this.leases.assert(sessionPath, request.leaseId, request.clientInstanceId);
		if (this.isSessionStopping(sessionPath)) {
			throw Object.assign(new Error("会话正在停止"), { code: "session_operation_active", retryable: true });
		}
		const payloadHash = hashOperationPayload({
			command: request.command,
			sessionPath,
			payload,
		});
		const existing = this.journal.find(request.clientInstanceId, request.clientRequestId, payloadHash);
		if (existing) {
			if (existing.status === "accepted") {
				const runtime = this.runtimes.get(sessionPath);
				if (!runtime) throw Object.assign(new Error("尚未获取会话运行时"), { code: "session_not_acquired" });
				afterResponse(() => this.scheduleOperation(runtime, existing, run));
			}
			return { operation: existing, duplicate: true };
		}
		const activeOperationId = this.activeOperationBySession.get(sessionPath);
		if (activeOperationId) {
			const activeOperation = this.journal.get(activeOperationId);
			if (request.command === "prompt" && ["prompt", "compact"].includes(activeOperation?.type ?? "")) {
				const runtime = this.runtimes.get(sessionPath);
				if (!runtime) throw Object.assign(new Error("尚未获取会话运行时"), { code: "session_not_acquired" });
				const accepted = this.journal.accept({
					clientInstanceId: request.clientInstanceId,
					clientRequestId: request.clientRequestId,
					sessionPath,
					type: "follow_up",
					payloadHash,
				});
				const acceptedOperation = this.updateOperation(accepted.operation.operationId, "accepted", {
					progress: operationMessageProgress(request.text, request.images?.length ?? 0),
				});
				const operation = await this.runQueueOperation(runtime, acceptedOperation, async (candidate) => {
					await candidate.prompt(request.text, request.images, request.clientRequestId);
					return {};
				});
				return { operation, duplicate: false };
			}
			throw Object.assign(new Error("会话已有正在执行的任务"), {
				code: "session_operation_active",
				retryable: true,
			});
		}
		const runtime = this.runtimes.get(sessionPath);
		if (!runtime) throw Object.assign(new Error("尚未获取会话运行时"), { code: "session_not_acquired" });
		const accepted = this.journal.accept({
			clientInstanceId: request.clientInstanceId,
			clientRequestId: request.clientRequestId,
			sessionPath,
			type: request.command,
			payloadHash,
		});
		const acceptedOperation =
			request.command === "prompt"
				? this.updateOperation(accepted.operation.operationId, "accepted", {
						progress: operationMessageProgress(request.text, request.images?.length ?? 0),
					})
				: accepted.operation;
		this.activeOperationBySession.set(sessionPath, acceptedOperation.operationId);
		afterResponse(() => this.scheduleOperation(runtime, acceptedOperation, run));
		return { operation: acceptedOperation, duplicate: false };
	}

	private isSessionStopping(sessionPath: string): boolean {
		return (this.sessionStopCounts.get(sessionPath) ?? 0) > 0;
	}

	private beginSessionStop(sessionPath: string): () => void {
		this.sessionStopCounts.set(sessionPath, (this.sessionStopCounts.get(sessionPath) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const count = this.sessionStopCounts.get(sessionPath) ?? 0;
			if (count <= 1) this.sessionStopCounts.delete(sessionPath);
			else this.sessionStopCounts.set(sessionPath, count - 1);
		};
	}

	private abortRuntime(sessionPath: string, runtime: RuntimeSession): Promise<void> {
		const existing = this.runtimeAbortPromises.get(sessionPath);
		if (existing) return existing;
		let aborting!: Promise<void>;
		aborting = Promise.resolve()
			.then(() => runtime.abort())
			.finally(() => {
				if (this.runtimeAbortPromises.get(sessionPath) === aborting) this.runtimeAbortPromises.delete(sessionPath);
			});
		this.runtimeAbortPromises.set(sessionPath, aborting);
		return aborting;
	}

	private abortOperation(operation: OperationSnapshot): Promise<OperationSnapshot> {
		const stopping = this.sessionStopPromises.get(operation.sessionPath);
		if (stopping) return stopping.then(() => this.journal.get(operation.operationId) ?? operation);
		const existing = this.operationAbortPromises.get(operation.operationId);
		if (existing) return existing;
		const current = this.journal.get(operation.operationId) ?? operation;
		if (TERMINAL_OPERATION_STATUSES.has(current.status)) return Promise.resolve(current);
		if (this.activeOperationBySession.get(operation.sessionPath) !== operation.operationId) {
			return Promise.reject(
				Object.assign(new Error("任务当前未在执行"), { code: "operation_not_active", retryable: false }),
			);
		}

		const release = this.beginSessionStop(operation.sessionPath);
		const operationIds = this.journal
			.list(operation.sessionPath)
			.filter((candidate) => ACTIVE_OPERATION_STATUSES.has(candidate.status))
			.map((candidate) => candidate.operationId);
		for (const operationId of operationIds) {
			this.cancelPendingUi(operationId);
			this.operationAbortControllers.get(operationId)?.abort();
		}
		const runtime = this.runtimes.get(operation.sessionPath);
		const abort =
			operation.type === "share_session" || !runtime
				? Promise.resolve()
				: this.abortRuntime(operation.sessionPath, runtime);
		const executions = operationIds
			.map((operationId) => this.operationRunPromises.get(operationId))
			.filter((execution): execution is Promise<void> => execution !== undefined);
		let cancellation!: Promise<OperationSnapshot>;
		cancellation = Promise.resolve()
			.then(async () => {
				const [abortResult] = await Promise.allSettled([abort]);
				await Promise.allSettled(executions);
				for (const operationId of operationIds) {
					const latest = this.journal.get(operationId);
					if (latest && ACTIVE_OPERATION_STATUSES.has(latest.status)) this.updateOperation(operationId, "aborted");
					if (this.activeOperationBySession.get(operation.sessionPath) === operationId) {
						this.activeOperationBySession.delete(operation.sessionPath);
					}
				}
				if (abortResult.status === "rejected") throw abortResult.reason;
				return this.journal.get(operation.operationId) ?? operation;
			})
			.finally(() => {
				if (this.operationAbortPromises.get(operation.operationId) === cancellation) {
					this.operationAbortPromises.delete(operation.operationId);
				}
				release();
				void this.disposeRuntimeIfUnused(operation.sessionPath).catch(() => {});
			});
		this.operationAbortPromises.set(operation.operationId, cancellation);
		return cancellation;
	}

	private stopSession(runtime: RuntimeSession): Promise<{ stopped: boolean }> {
		const sessionPath = canonicalSessionPath(runtime.sessionPath);
		const existing = this.sessionStopPromises.get(sessionPath);
		if (existing) return existing;
		const operationIds = this.journal
			.list(sessionPath)
			.filter((operation) => ACTIVE_OPERATION_STATUSES.has(operation.status))
			.map((operation) => operation.operationId);
		const task = this.coordinatorTasks.get(sessionPath);
		if (!this.isRuntimeActive(runtime) && !task && operationIds.length === 0) {
			return Promise.resolve({ stopped: false });
		}

		const release = this.beginSessionStop(sessionPath);
		let stopping!: Promise<{ stopped: boolean }>;
		stopping = Promise.resolve()
			.then(async () => {
				for (const operationId of operationIds) {
					this.cancelPendingUi(operationId);
					this.operationAbortControllers.get(operationId)?.abort();
				}
				this.cancelPendingUi(`session-coordinator:${sessionPath}`);
				const clearQueue = Promise.resolve().then(() => runtime.clearQueue());
				const abort = this.abortRuntime(sessionPath, runtime);
				const [clearResult, abortResult] = await Promise.allSettled([clearQueue, abort]);
				const executions = operationIds
					.map((operationId) => this.operationRunPromises.get(operationId))
					.filter((execution): execution is Promise<void> => execution !== undefined);
				await Promise.allSettled(executions);
				await task?.catch(() => {});
				for (const operationId of operationIds) {
					const latest = this.journal.get(operationId);
					if (latest && ACTIVE_OPERATION_STATUSES.has(latest.status)) this.updateOperation(operationId, "aborted");
					if (this.activeOperationBySession.get(sessionPath) === operationId) {
						this.activeOperationBySession.delete(sessionPath);
					}
				}
				await this.sendSessionSnapshots(runtime);
				if (clearResult.status === "rejected") throw clearResult.reason;
				if (abortResult.status === "rejected") throw abortResult.reason;
				return { stopped: true };
			})
			.finally(() => {
				if (this.sessionStopPromises.get(sessionPath) === stopping) this.sessionStopPromises.delete(sessionPath);
				release();
				void this.disposeRuntimeIfUnused(sessionPath).catch(() => {});
			});
		this.sessionStopPromises.set(sessionPath, stopping);
		return stopping;
	}

	private scheduleOperation(
		runtime: RuntimeSession,
		operation: OperationSnapshot,
		run: (runtime: RuntimeSession, operation: OperationSnapshot, signal: AbortSignal) => Promise<JsonValue>,
	): void {
		const current = this.journal.get(operation.operationId);
		if (
			operation.status !== "accepted" ||
			current?.status !== "accepted" ||
			this.isSessionStopping(operation.sessionPath) ||
			this.scheduledOperations.has(operation.operationId)
		) {
			return;
		}
		this.scheduledOperations.add(operation.operationId);
		const controller = new AbortController();
		this.operationAbortControllers.set(operation.operationId, controller);
		const execution = this.runOperation(runtime, current, run, controller.signal);
		this.operationRunPromises.set(operation.operationId, execution);
		void execution
			.catch(() => {})
			.finally(() => {
				if (this.operationRunPromises.get(operation.operationId) === execution) {
					this.operationRunPromises.delete(operation.operationId);
				}
				this.operationAbortControllers.delete(operation.operationId);
				this.scheduledOperations.delete(operation.operationId);
			});
	}

	private async runOperation(
		runtime: RuntimeSession,
		operation: OperationSnapshot,
		run: (runtime: RuntimeSession, operation: OperationSnapshot, signal: AbortSignal) => Promise<JsonValue>,
		signal: AbortSignal,
	): Promise<void> {
		try {
			this.updateOperation(operation.operationId, "running");
			const result = await run(runtime, operation, signal);
			const current = this.journal.get(operation.operationId);
			if (!signal.aborted && current && !TERMINAL_OPERATION_STATUSES.has(current.status)) {
				this.updateOperation(operation.operationId, "completed", { result });
			}
		} catch (error) {
			const current = this.journal.get(operation.operationId);
			if (!signal.aborted && current && !TERMINAL_OPERATION_STATUSES.has(current.status)) {
				this.updateOperation(operation.operationId, "failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		} finally {
			if (this.activeOperationBySession.get(operation.sessionPath) === operation.operationId) {
				this.activeOperationBySession.delete(operation.sessionPath);
			}
			this.cancelPendingUi(operation.operationId);
			await this.disposeRuntimeIfUnused(operation.sessionPath);
		}
	}

	private updateOperation(
		operationId: string,
		status: OperationSnapshot["status"],
		options?: { progress?: JsonValue; result?: JsonValue; error?: string },
	): OperationSnapshot {
		const current = this.journal.get(operationId);
		if (current && TERMINAL_OPERATION_STATUSES.has(current.status)) return current;
		const operation = this.journal.update(operationId, status, options);
		void this.broadcast({ type: "operation_updated", operation });
		return operation;
	}

	private attachRuntime(runtime: RuntimeSession): void {
		const sessionPath = canonicalSessionPath(runtime.sessionPath);
		const existing = this.runtimes.get(sessionPath);
		if (existing === runtime) return;
		if (existing) throw new Error(`Session runtime is already attached: ${sessionPath}`);
		this.runtimes.set(sessionPath, runtime);
		this.rememberRuntimeTranscriptFact(runtime);
		const snapshot = runtime.getSnapshot?.("available");
		let transcriptGeneration = snapshot?.transcriptGeneration;
		const pendingFileCalls = new Map<string, TranscriptToolCallProjection>();
		for (const activity of snapshot?.toolActivities ?? []) {
			if (activity.name !== "read" && !isDiffTool(activity.name)) continue;
			pendingFileCalls.set(activity.toolCallId, {
				name: activity.name,
				summary: activity.summary,
				...(activity.stepId ? { stepId: activity.stepId } : {}),
				...(activity.diff ? { diff: activity.diff } : {}),
			});
		}
		this.runtimeUnsubscribers.set(
			sessionPath,
			runtime.onEvent((event) => {
				// Lease age measures client activity, not the time since the last tool finished.
				this.idleSince.delete(runtime);
				if (
					event.type === "state_changed" ||
					event.type === "entry_committed" ||
					event.type === "turn_settled" ||
					event.type === "disconnected"
				)
					this.notifyCoordinatorSessionChanged(sessionPath);
				if (event.type === "disconnected") {
					this.startDisconnectedRuntimeRecovery(sessionPath, runtime);
					return;
				}
				if (event.type === "state_changed") {
					this.scheduleSessionSnapshots(runtime);
					void this.disposeRuntimeIfUnused(sessionPath);
				} else if (event.type === "entry_committed") {
					this.flushSessionProgress(sessionPath);
					const payload = event.payload as {
						items: never[];
						transcriptGeneration: string;
						fromRevision: number;
						transcriptRevision: number;
						agentSteps?: AgentStep[];
						contextCalls?: TranscriptItem[];
						blockMappings?: Array<{ blockId: string; entryId: string; contentIndex: number }>;
					};
					if (transcriptGeneration !== payload.transcriptGeneration) {
						pendingFileCalls.clear();
						transcriptGeneration = payload.transcriptGeneration;
					}
					const items = this.projectTranscriptItems(
						sessionPath,
						payload.items,
						payload.agentSteps,
						payload.contextCalls,
						pendingFileCalls,
					);
					const blockMappings = (payload.blockMappings ?? []).flatMap((mapping) => {
						const item = items.find(
							(candidate) =>
								candidate.entryId === mapping.entryId &&
								(candidate.view?.type === "assistant" || candidate.view?.type === "thinking") &&
								candidate.view.contentIndices?.includes(mapping.contentIndex),
						);
						return item
							? [{ blockId: mapping.blockId, entryId: mapping.entryId, viewIndex: item.viewIndex ?? 0 }]
							: [];
					});
					this.rememberRuntimeTranscriptFact(runtime, payload.transcriptRevision);
					void this.broadcast({
						type: "transcript_committed",
						sessionPath,
						transcriptGeneration: payload.transcriptGeneration,
						fromRevision: payload.fromRevision,
						toRevision: payload.transcriptRevision,
						agentSteps: payload.agentSteps,
						...(blockMappings.length ? { blockMappings } : {}),
						items,
					});
				} else if (event.type === "turn_settled") {
					this.flushSessionProgress(sessionPath);
					const payload = event.payload as {
						turnId: string;
						outcome: "completed" | "failed" | "aborted";
						text: string;
						sessionId: string;
						cwd: string;
						sessionName?: string;
					};
					void this.broadcast({ type: "turn_settled", sessionPath, ...payload });
				} else if (event.type === "subagent_updated") {
					this.flushSessionProgress(sessionPath);
					const payload = event.payload as { snapshot: SubagentSnapshot; progress?: SessionProgress[] };
					void this.broadcast({
						type: "subagent_updated",
						sessionPath,
						snapshot: payload.snapshot,
						...(payload.progress?.length ? { progress: payload.progress } : {}),
					});
				} else {
					this.enqueueSessionProgress(sessionPath, projectSessionProgress(event.payload));
				}
			}),
		);
	}

	private rememberRuntimeTranscriptFact(runtime: RuntimeSession, revision?: number): void {
		const snapshot = runtime.getSnapshot?.("available");
		if (!snapshot) return;
		this.runtimeTranscriptFacts.set(canonicalSessionPath(runtime.sessionPath), {
			generation: snapshot.transcriptGeneration,
			revision: revision ?? snapshot.transcriptRevision,
		});
	}

	private clearPendingSessionProgress(sessionPath: string): void {
		const timer = this.progressTimers.get(sessionPath);
		if (timer) {
			clearTimeout(timer);
			this.progressTimers.delete(sessionPath);
		}
		this.pendingProgress.delete(sessionPath);
	}

	private flushSessionProgress(sessionPath: string): void {
		const timer = this.progressTimers.get(sessionPath);
		if (timer) {
			clearTimeout(timer);
			this.progressTimers.delete(sessionPath);
		}
		const pending = this.pendingProgress.get(sessionPath);
		if (!pending || pending.entries.length === 0) return;
		this.pendingProgress.delete(sessionPath);
		for (const entry of pending.entries) {
			void this.broadcast({ type: "session_progress", sessionPath, progress: entry.progress });
		}
	}

	private enqueueSessionProgress(sessionPath: string, progress: SessionProgress): void {
		if (shouldSendProgressImmediately(progress)) {
			this.flushSessionProgress(sessionPath);
			void this.broadcast({ type: "session_progress", sessionPath, progress });
			return;
		}
		let pending = this.pendingProgress.get(sessionPath);
		if (!pending) {
			pending = { entries: [], textBytes: 0 };
			this.pendingProgress.set(sessionPath, pending);
		}
		const key = sessionProgressKey(progress);
		const previous = pending.entries.at(-1);
		if (key && previous?.key === key) previous.progress = mergeSessionProgress(previous.progress, progress);
		else pending.entries.push({ key, progress });
		// Count only the incoming delta instead of serializing all accumulated text on every token.
		if (progress.type === "assistant_delta" || progress.type === "thinking_delta")
			pending.textBytes += Buffer.byteLength(progress.text);
		if (pending.entries.length >= MAX_PENDING_PROGRESS || pending.textBytes >= 16 * 1024) {
			this.flushSessionProgress(sessionPath);
			return;
		}
		if (this.progressTimers.has(sessionPath)) return;
		const timer = setTimeout(() => {
			this.progressTimers.delete(sessionPath);
			this.flushSessionProgress(sessionPath);
		}, PROGRESS_BATCH_MS);
		timer.unref?.();
		this.progressTimers.set(sessionPath, timer);
	}

	private scheduleSessionSnapshots(runtime: RuntimeSession): void {
		const sessionPath = canonicalSessionPath(runtime.sessionPath);
		if (this.snapshotTimers.has(sessionPath)) return;
		const timer = setTimeout(() => {
			this.snapshotTimers.delete(sessionPath);
			if (this.runtimes.get(sessionPath) !== runtime) return;
			void this.sendSessionSnapshots(runtime).catch(() => {});
		}, 50);
		timer.unref?.();
		this.snapshotTimers.set(sessionPath, timer);
	}

	private detachRuntimeProjection(sessionPath: string): void {
		const timer = this.snapshotTimers.get(sessionPath);
		if (timer) {
			clearTimeout(timer);
			this.snapshotTimers.delete(sessionPath);
		}
		this.clearPendingSessionProgress(sessionPath);
		this.runtimeUnsubscribers.get(sessionPath)?.();
		this.runtimeUnsubscribers.delete(sessionPath);
		this.runtimeTranscriptFacts.delete(sessionPath);
		this.runtimes.delete(sessionPath);
	}

	private runtimeSnapshot(
		runtime: RuntimeSession,
		writeAccess: SessionStateSnapshot["writeAccess"],
		attached = true,
		revision?: number,
		baseSnapshot?: SessionStateSnapshot,
	): SessionStateSnapshot {
		const sessionPath = canonicalSessionPath(runtime.sessionPath);
		const snapshot =
			baseSnapshot ??
			measureRuntimePhase("session.snapshot", { sessionPath }, () => runtime.getSnapshot(writeAccess));
		const projectedRevision = revision ?? Math.max(snapshot.revision, this.snapshotRevisions.get(sessionPath) ?? 0);
		this.snapshotRevisions.set(sessionPath, projectedRevision);
		return {
			...snapshot,
			...(snapshot.toolActivities
				? {
						toolActivities: snapshot.toolActivities.filter((activity) =>
							["preparing", "queued", "running"].includes(activity.state),
						),
					}
				: {}),
			path: sessionPath,
			attached: attached && runtime.isConnected?.() !== false,
			writeAccess: runtime.isConnected?.() === false ? "available" : writeAccess,
			revision: projectedRevision,
		};
	}

	private async sendSessionSnapshots(runtime: RuntimeSession, attached = true): Promise<void> {
		const sessionPath = canonicalSessionPath(runtime.sessionPath);
		const timer = this.snapshotTimers.get(sessionPath);
		if (timer) {
			clearTimeout(timer);
			this.snapshotTimers.delete(sessionPath);
		}
		this.rememberRuntimeTranscriptFact(runtime);
		const baseSnapshot = measureRuntimePhase("session.snapshot", { sessionPath }, () =>
			runtime.getSnapshot("available"),
		);
		const runtimeRevision = baseSnapshot.revision;
		const revision = Math.max(runtimeRevision, (this.snapshotRevisions.get(sessionPath) ?? -1) + 1);
		this.snapshotRevisions.set(sessionPath, revision);
		await Promise.allSettled(
			[...this.clients.values()]
				.filter((client) => client.clientInstanceId)
				.map((client) =>
					client.send({
						type: "event",
						event: {
							type: "session_snapshot",
							snapshot: this.runtimeSnapshot(
								runtime,
								this.writeAccess(sessionPath, client),
								attached,
								revision,
								baseSnapshot,
							),
						},
					}),
				),
		);
	}

	private async activateRuntimeExtensions(runtime: RuntimeSession): Promise<void> {
		if (!runtime.activateExtensionLifecycle) return;
		if (this.isRuntimeActive(runtime)) {
			// 智能体协作任务仍在运行时，扩展生命周期会等待 idle；获取会话不应等待这个 Turn。
			void runtime.activateExtensionLifecycle().catch((error: unknown) => {
				logRuntimeConnection("extension_lifecycle_failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
			return;
		}
		await runtime.activateExtensionLifecycle();
	}

	private async ensureRuntime(
		sessionPath: string,
		onUiRequest: UiRequestHandler,
		options: { deferExtensionLifecycle?: boolean; workspaceTransition?: boolean } = {},
	): Promise<RuntimeSession> {
		if (!options.workspaceTransition) await this.workspaceTransitions.get(sessionPath);
		await this.runtimeDisposals.get(sessionPath);
		if (this.disposed) throw new Error("Web Runtime 已关闭");
		if (this.sessionsInHandoff.has(sessionPath)) {
			throw Object.assign(new Error("会话正在交给 TUI，请稍后重试"), {
				code: "session_handoff_in_progress",
				retryable: true,
			});
		}
		const pending = this.runtimeOpenings.get(sessionPath);
		if (pending) {
			const runtime = await pending;
			if (!options.deferExtensionLifecycle) await this.activateRuntimeExtensions(runtime);
			return runtime;
		}
		const opening = Promise.resolve().then(async () => {
			const current = this.runtimes.get(sessionPath);
			if (
				current &&
				current.isConnected?.() !== false &&
				(current.isConnected !== undefined || !this.adapter.isSessionWriterLocked(sessionPath))
			) {
				await this.ensureSessionHandoffServer(current);
				return current;
			}
			const header = existsSync(sessionPath) ? readSessionHeader(sessionPath) : undefined;
			const workspace = header?.collaborationWorkspace;
			if (workspace?.status === "released" && workspace.mode !== "direct" && workspace.mode !== "shared") {
				if (!this.adapter.relocateSession) throw new Error("Runtime 不支持工作区恢复");
				const restored = await this.collaborationWorkspaces.create(
					workspace.projectCwd,
					workspace.mode,
					randomUUID(),
				);
				try {
					await this.adapter.relocateSession(sessionPath, restored);
				} catch (error) {
					await this.collaborationWorkspaces.release(restored);
					throw error;
				}
			}
			const replacement = await this.budget.open(() =>
				measureRuntimePhaseAsync("session.open", { sessionPath }, () =>
					sessionHostMode() === "worker"
						? this.openHostedSession(sessionPath, onUiRequest, options.deferExtensionLifecycle)
						: this.adapter.openSession(sessionPath, onUiRequest, {
								deferExtensionLifecycle: options.deferExtensionLifecycle === true,
							}),
				),
			);
			if (
				this.disposed ||
				canonicalSessionPath(replacement.sessionPath) !== sessionPath ||
				replacement.isConnected?.() === false ||
				this.runtimes.get(sessionPath) !== current
			) {
				if (replacement !== current) await replacement.dispose();
				throw new Error("会话运行时恢复失败或会话身份已变化");
			}
			if (replacement === current) return replacement;
			if (current) {
				this.flushSessionProgress(sessionPath);
				await this.disposeSessionHandoffServer(sessionPath, current);
				this.detachRuntimeProjection(sessionPath);
			}
			// 替换 Map 和事件订阅之间不让出执行权。
			this.attachRuntime(replacement);
			await this.ensureSessionHandoffServer(replacement);
			if (current) await current.dispose();
			await this.sendSessionSnapshots(replacement);
			if (current) await this.broadcast({ type: "transcript_changed", sessionPath });
			return replacement;
		});
		this.runtimeOpenings.set(sessionPath, opening);
		try {
			const runtime = await opening;
			if (!options.deferExtensionLifecycle) await this.activateRuntimeExtensions(runtime);
			return runtime;
		} finally {
			if (this.runtimeOpenings.get(sessionPath) === opening) this.runtimeOpenings.delete(sessionPath);
		}
	}

	private isDetachedCompanion(runtime: RuntimeSession, capability: "session_fork" | "session_import"): boolean {
		return runtime.getCapabilities?.().includes(capability) === true;
	}

	private async openDetachedRuntime(
		sessionPath: string,
		operationId: string,
		clientInstanceId: string,
	): Promise<RuntimeSession> {
		return this.ensureRuntime(sessionPath, this.createUiRequestHandler(operationId, sessionPath, clientInstanceId));
	}

	private async ensureSessionHandoffServer(runtime: RuntimeSession): Promise<void> {
		if (runtime.ownsSessionWriter?.() !== true) return;
		const sessionPath = canonicalSessionPath(runtime.sessionPath);
		const existing = this.sessionHandoffHosts.get(sessionPath);
		if (existing?.runtime === runtime) {
			await existing.ready.catch(() => {});
			return;
		}
		if (existing) await this.disposeSessionHandoffServer(sessionPath);
		const server = new WebSessionHandoffServer(
			this.agentDir,
			sessionPath,
			() => this.handoffRuntimeToTui(sessionPath, runtime),
			() => {
				if (this.sessionHandoffHosts.get(sessionPath)?.server === server)
					this.sessionHandoffHosts.delete(sessionPath);
			},
		);
		const ready = Promise.resolve()
			.then(() => server.start())
			.catch(async (error) => {
				if (this.sessionHandoffHosts.get(sessionPath)?.server === server)
					this.sessionHandoffHosts.delete(sessionPath);
				await server.dispose().catch(() => {});
				throw error;
			});
		this.sessionHandoffHosts.set(sessionPath, { runtime, server, ready });
		await ready.catch(() => {});
	}

	private async disposeSessionHandoffServer(sessionPath: string, runtime?: RuntimeSession): Promise<void> {
		const host = this.sessionHandoffHosts.get(sessionPath);
		if (!host || (runtime && host.runtime !== runtime)) return;
		this.sessionHandoffHosts.delete(sessionPath);
		await host.server.dispose();
	}

	private async handoffRuntimeToTui(sessionPath: string, runtime: RuntimeSession): Promise<void> {
		if (this.disposed || this.runtimes.get(sessionPath) !== runtime || runtime.ownsSessionWriter?.() !== true) {
			throw Object.assign(new Error("Web Runtime 已不再持有该会话"), {
				code: "session_not_acquired",
				retryable: true,
			});
		}
		if (this.activeOperationBySession.has(sessionPath)) {
			throw Object.assign(new Error("会话存在正在执行的任务"), {
				code: "session_operation_active",
				retryable: true,
			});
		}
		const snapshot = runtime.getSnapshot("owned");
		if (
			snapshot.activity !== "idle" ||
			snapshot.phase !== "idle" ||
			snapshot.queuedSteerCount > 0 ||
			snapshot.queuedFollowUpCount > 0
		) {
			throw Object.assign(new Error("会话存在正在执行的任务"), {
				code: "session_operation_active",
				retryable: true,
			});
		}
		this.sessionsInHandoff.add(sessionPath);
		try {
			await runtime.dispose();
			if (this.runtimes.get(sessionPath) === runtime) this.detachRuntimeProjection(sessionPath);
			this.startSessionHandoffRecovery(sessionPath);
		} catch (error) {
			this.sessionsInHandoff.delete(sessionPath);
			throw error;
		}
	}

	private startSessionHandoffRecovery(sessionPath: string): void {
		const recovery = this.recoverSessionAfterHandoff(sessionPath).finally(() => {
			if (this.sessionHandoffRecoveries.get(sessionPath) === recovery)
				this.sessionHandoffRecoveries.delete(sessionPath);
			this.sessionsInHandoff.delete(sessionPath);
		});
		this.sessionHandoffRecoveries.set(sessionPath, recovery);
		void recovery.catch(() => {});
	}

	private async openHostedSession(
		sessionPath: string,
		onUiRequest: UiRequestHandler,
		deferExtensionLifecycle?: boolean,
	): Promise<RuntimeSession> {
		// 先回收同会话的旧宿主：超时遗留的线程会继续持有会话写锁。
		const previous = this.sessionHosts.get(sessionPath);
		if (previous) {
			this.sessionHosts.delete(sessionPath);
			await previous.dispose().catch(() => {});
		}
		// 上一个宿主可能刚刚被释放，写锁还没落地：撞锁时做有界重试，而不是把请求打回去。
		for (let attempt = 0; attempt < HOSTED_SESSION_OPEN_ATTEMPTS; attempt++) {
			const host = createSessionHost(
				{ sessionPath, agentDir: this.agentDir, deferExtensionLifecycle },
				onUiRequest,
				this.createSessionCoordinator(),
			);
			this.sessionHosts.set(sessionPath, host);
			try {
				await host.ready;
			} catch (error) {
				this.sessionHosts.delete(sessionPath);
				await host.dispose().catch(() => {});
				const code = (error as { code?: string }).code;
				if (code === "session_coordination_unavailable" && attempt + 1 < HOSTED_SESSION_OPEN_ATTEMPTS) {
					await new Promise((resolve) => setTimeout(resolve, HOSTED_SESSION_OPEN_RETRY_MS));
					continue;
				}
				throw error;
			}
			const session = createHostedSession(host);
			const dispose = session.dispose.bind(session);
			session.dispose = async () => {
				if (this.sessionHosts.get(sessionPath) === host) this.sessionHosts.delete(sessionPath);
				await dispose();
			};
			return session;
		}
		throw new Error("会话宿主启动失败");
	}

	private async recoverSessionAfterHandoff(sessionPath: string): Promise<void> {
		const startedAt = Date.now();
		const deadline = startedAt + SESSION_HANDOFF_RECONNECT_TIMEOUT_MS;
		let observedTuiWriter = false;
		while (!this.disposed && this.leases.has(sessionPath) && !this.runtimes.has(sessionPath)) {
			const writerLocked = this.adapter.isSessionWriterLocked(sessionPath);
			if (writerLocked) observedTuiWriter = true;
			if (writerLocked || observedTuiWriter || Date.now() - startedAt >= SESSION_HANDOFF_LOCAL_FALLBACK_MS) {
				try {
					const uiRequestHandler = this.createUiRequestHandler(
						() => this.activeOperationBySession.get(sessionPath) ?? `control:${sessionPath}`,
						sessionPath,
					);
					const replacement = await this.budget.open(() =>
						// 其他进程已持有写锁时，只需连接协作通道，无需再加载整个 Agent。
						sessionHostMode() === "worker" && !writerLocked
							? this.openHostedSession(sessionPath, uiRequestHandler)
							: this.adapter.openSession(sessionPath, uiRequestHandler),
					);
					if (this.disposed || !this.leases.has(sessionPath) || this.runtimes.has(sessionPath)) {
						await replacement.dispose();
						return;
					}
					this.attachRuntime(replacement);
					await this.ensureSessionHandoffServer(replacement);
					await this.sendSessionSnapshots(replacement);
					await this.broadcast({ type: "transcript_changed", sessionPath });
					return;
				} catch {
					// TUI 已取得写锁但 Companion 尚未启动时继续等待。
				}
			}
			if (Date.now() >= deadline) return;
			await new Promise((resolve) => setTimeout(resolve, SESSION_HANDOFF_RECONNECT_INTERVAL_MS));
		}
	}

	private startDisconnectedRuntimeRecovery(sessionPath: string, runtime: RuntimeSession): void {
		if (
			this.disposed ||
			this.runtimes.get(sessionPath) !== runtime ||
			this.sessionHandoffRecoveries.has(sessionPath)
		) {
			return;
		}
		const recovery = this.recoverDisconnectedRuntime(sessionPath, runtime).finally(() => {
			if (this.sessionHandoffRecoveries.get(sessionPath) === recovery)
				this.sessionHandoffRecoveries.delete(sessionPath);
		});
		this.sessionHandoffRecoveries.set(sessionPath, recovery);
		void recovery.catch(() => {});
	}

	private async recoverDisconnectedRuntime(sessionPath: string, runtime: RuntimeSession): Promise<void> {
		while (!this.disposed && this.runtimes.get(sessionPath) === runtime) {
			if (!this.runtimeHasDemand(sessionPath, runtime)) {
				await this.disposeRuntimeIfUnused(sessionPath);
				return;
			}
			try {
				await this.ensureRuntime(
					sessionPath,
					this.createUiRequestHandler(
						() => this.activeOperationBySession.get(sessionPath) ?? `control:${sessionPath}`,
						sessionPath,
					),
					{ deferExtensionLifecycle: this.isRoomOnlyRuntimeDemand(sessionPath, runtime) },
				);
				return;
			} catch {
				await new Promise((resolve) => setTimeout(resolve, SESSION_HANDOFF_RECONNECT_INTERVAL_MS));
			}
		}
	}

	private isRoomOnlyRuntimeDemand(sessionPath: string, runtime: RuntimeSession | undefined): boolean {
		return (
			this.roomDeliveryDemand.has(sessionPath) &&
			!this.coordinatorDemand.has(sessionPath) &&
			!this.leases.has(sessionPath) &&
			!this.activeOperationBySession.has(sessionPath) &&
			runtime?.hasExternalClients?.() !== true
		);
	}

	private runtimeHasDemand(sessionPath: string, runtime: RuntimeSession | undefined): boolean {
		return (
			this.isSessionStopping(sessionPath) ||
			this.coordinatorDemand.has(sessionPath) ||
			this.roomDeliveryDemand.has(sessionPath) ||
			this.leases.has(sessionPath) ||
			this.activeOperationBySession.has(sessionPath) ||
			runtime?.hasExternalClients?.() === true ||
			(runtime !== undefined && runtime.isConnected?.() !== false && this.isRuntimeActive(runtime))
		);
	}

	private retryPendingWorkspaceReleases(cwd?: string): void {
		if (this.disposed) return;
		for (const [path, pending] of this.pendingWorkspaceReleases) {
			if (cwd && canonicalProjectCwd(cwd) !== canonicalProjectCwd(pending.cwd)) continue;
			if (!existsSync(path)) {
				this.pendingWorkspaceReleases.delete(path);
				continue;
			}
			if (this.workspaceTransitions.has(path)) continue;
			void this.transitionWorkspace(path, async () => {
				const current = await this.findCoordinatorSession(pending.cwd, pending.sessionId);
				await this.releaseCoordinatorWorkspace(current.base);
			}).catch((error: unknown) => console.error("协作工作区回收未完成", error));
		}
	}

	// Shed one local browser Agent per sweep. Keep the control lease so the next operation
	// joins ensureRuntime's existing opening barrier instead of racing a second writer.
	private async reclaimIdleRuntime(): Promise<void> {
		const pressured = await this.budget.maintain();
		if (this.disposed || this.executingRequests || this.pendingUi.size || this.runtimeDisposals.size) return;
		const now = Date.now();
		let oldest: { lease: ControlLease; since: number } | undefined;
		let idle = 0;
		for (const [path, runtime] of this.runtimes) {
			const lease = this.leases.get(path);
			if (!lease || !this.canSuspendBrowserSession(lease, runtime)) {
				this.idleSince.delete(runtime);
				continue;
			}
			idle++;
			const since = Math.max(this.idleSince.get(runtime) ?? now, lease.updatedAt);
			this.idleSince.set(runtime, since);
			if (!oldest || since < oldest.since) oldest = { lease, since };
		}
		if (!oldest || (!pressured && idle <= 2) || now - oldest.since < (pressured ? 30_000 : 120_000)) return;
		this.deferredLeases.add(oldest.lease);
		await this.disposeRuntime(oldest.lease.sessionPath, { kind: "suspend", ...oldest });
	}

	private canSuspendBrowserSession(lease: ControlLease, runtime: RuntimeSession): boolean {
		const path = lease.sessionPath;
		return (
			this.browserLeases.has(lease) &&
			this.leases.count(path) === 1 &&
			!this.activeOperationBySession.has(path) &&
			!this.isSessionStopping(path) &&
			!this.runtimeOpenings.has(path) &&
			!this.sessionsInHandoff.has(path) &&
			!this.sessionsBeingDeleted.has(path) &&
			!this.workspaceTransitions.has(path) &&
			!this.roomDeliveryDemand.has(path) &&
			!this.coordinatorDemand.has(path) &&
			!this.coordinatorTasks.has(path) &&
			!this.writeScopeQueues.has(`session:${path}`) &&
			runtime.canSuspend?.() === true &&
			!this.isRuntimeActive(runtime)
		);
	}

	private async disposeRuntimeIfUnused(sessionPath: string): Promise<void> {
		if (this.disposed) return;
		const runtime = this.runtimes.get(sessionPath);
		if (!runtime || this.runtimeHasDemand(sessionPath, runtime)) {
			this.retryPendingWorkspaceReleases();
			return;
		}
		const workspace = existsSync(sessionPath) ? readSessionHeader(sessionPath)?.collaborationWorkspace : undefined;
		await this.disposeRuntime(sessionPath, { kind: "unused" });
		if (workspace?.status === "accepted") {
			await this.transitionWorkspace(sessionPath, async () => {
				const sessions = await this.adapter.listSessions(workspace.projectCwd);
				const base = sessions.find((session) => canonicalSessionPath(session.path) === sessionPath);
				if (base) await this.releaseCoordinatorWorkspace(base);
			});
		}
		this.retryPendingWorkspaceReleases();
	}

	private async disposeRuntime(
		sessionPath: string,
		policy: { kind: "unused" } | { kind: "suspend"; lease: ControlLease; since: number } | { kind: "force" } = {
			kind: "force",
		},
	): Promise<void> {
		const pending = this.runtimeDisposals.get(sessionPath);
		if (pending) return pending;
		const opening = this.runtimeOpenings.get(sessionPath);
		const disposal = Promise.resolve().then(() =>
			measureRuntimePhaseAsync("session.dispose", { sessionPath }, async () => {
				await opening?.catch(() => {});
				const runtime = this.runtimes.get(sessionPath);
				if (policy.kind === "unused" && this.runtimeHasDemand(sessionPath, runtime)) return;
				if (
					policy.kind === "suspend" &&
					(!runtime ||
						this.executingRequests ||
						this.pendingUi.size ||
						this.leases.get(sessionPath) !== policy.lease ||
						policy.lease.updatedAt > policy.since ||
						this.idleSince.get(runtime) !== policy.since ||
						!this.canSuspendBrowserSession(policy.lease, runtime))
				) {
					if (runtime) this.deferredLeases.delete(policy.lease);
					return;
				}
				await measureRuntimePhaseAsync("session.dispose.handoff", { sessionPath }, () =>
					this.disposeSessionHandoffServer(sessionPath, runtime),
				);
				this.detachRuntimeProjection(sessionPath);
				if (runtime)
					await measureRuntimePhaseAsync("session.dispose.runtime", { sessionPath }, () => runtime.dispose());
			}),
		);
		this.runtimeDisposals.set(sessionPath, disposal);
		try {
			await disposal;
		} finally {
			if (this.runtimeDisposals.get(sessionPath) === disposal) this.runtimeDisposals.delete(sessionPath);
		}
	}

	private mutationSessionPath(request: { sessionPath?: string; leaseId?: string }): string | undefined {
		if (request.sessionPath === undefined && request.leaseId === undefined) return undefined;
		if (!request.sessionPath || !request.leaseId) {
			throw Object.assign(new Error("会话路径和租约必须同时提供"), {
				code: "session_control_incomplete",
				retryable: false,
			});
		}
		return canonicalSessionPath(request.sessionPath);
	}

	private assertMutationSession(
		connection: ClientConnection,
		request: { sessionPath?: string; leaseId?: string; clientInstanceId: string },
		cwd?: string,
	): RuntimeSession | undefined {
		if (!request.sessionPath || !request.leaseId) return undefined;
		const { runtime } = this.assertExtensionSession(connection, {
			sessionPath: request.sessionPath,
			leaseId: request.leaseId,
			clientInstanceId: request.clientInstanceId,
		});
		if (cwd && canonicalProjectCwd(runtimeReadState(runtime).cwd) !== cwd) {
			throw Object.assign(new Error("资源目录与当前会话不一致"), {
				code: "resource_session_mismatch",
				retryable: false,
			});
		}
		return runtime;
	}

	private async reloadMutationResources(runtime: RuntimeSession | undefined, cwd?: string): Promise<void> {
		for (const candidate of this.runtimes.values()) {
			if ((!cwd || canonicalProjectCwd(runtimeReadState(candidate).cwd) === cwd) && candidate !== runtime) {
				await candidate.reloadResources();
			}
		}
		if (runtime) await runtime.reloadResources();
	}

	private assertExtensionSession(
		connection: ClientConnection,
		request: { sessionPath: string; leaseId: string; clientInstanceId: string },
	): { runtime: RuntimeSession; sessionPath: string } {
		this.assertClient(request.clientInstanceId, connection);
		this.journal.assertWritable();
		const sessionPath = canonicalSessionPath(request.sessionPath);
		this.leases.assert(sessionPath, request.leaseId, connection.clientInstanceId);
		if (this.sessionsInHandoff.has(sessionPath)) {
			throw Object.assign(new Error("会话正在交给 TUI，请稍后重试"), {
				code: "session_handoff_in_progress",
				retryable: true,
			});
		}
		const runtime = this.runtimes.get(sessionPath);
		if (!runtime) throw Object.assign(new Error("尚未获取会话运行时"), { code: "session_not_acquired" });
		return { runtime, sessionPath };
	}

	private assertSessionControl(
		sessionPathInput: string,
		leaseId: string,
		connection: ClientConnection,
		options: { allowActiveOperation?: boolean } = {},
	): { runtime: RuntimeSession; sessionPath: string } {
		this.journal.assertWritable();
		const sessionPath = canonicalSessionPath(sessionPathInput);
		this.leases.assert(sessionPath, leaseId, connection.clientInstanceId);
		if (this.sessionsInHandoff.has(sessionPath)) {
			throw Object.assign(new Error("会话正在交给 TUI，请稍后重试"), {
				code: "session_handoff_in_progress",
				retryable: true,
			});
		}
		if (this.activeOperationBySession.has(sessionPath) && options.allowActiveOperation !== true) {
			throw Object.assign(new Error("会话存在正在执行的任务"), {
				code: "session_operation_active",
				retryable: true,
			});
		}
		const runtime = this.runtimes.get(sessionPath);
		if (!runtime) {
			throw Object.assign(new Error("尚未获取会话运行时"), { code: "session_not_acquired" });
		}
		return { runtime, sessionPath };
	}

	private sessionWriteAccess(sessionPath: string, connection: ClientConnection): SessionStateSnapshot["writeAccess"] {
		const lease = this.leases.get(sessionPath, connection.clientInstanceId);
		if (lease) return "owned";
		if (this.runtimes.has(sessionPath) || this.leases.has(sessionPath)) return "controlled_elsewhere";
		return "available";
	}

	private writeAccess(sessionPath: string, connection: ClientConnection): SessionStateSnapshot["writeAccess"] {
		return this.sessionWriteAccess(sessionPath, connection);
	}

	private assertClient(clientInstanceId: string, connection: ClientConnection): void {
		if (connection.clientInstanceId !== clientInstanceId) {
			throw Object.assign(new Error("客户端实例标识与当前连接不一致"), {
				code: "client_instance_mismatch",
			});
		}
	}

	private createUiRequestHandler(
		operationId: string | (() => string),
		sessionPath?: string | (() => string | undefined),
		clientInstanceId?: string,
		options: { suppressInfoNotifications?: boolean } = {},
	): UiRequestHandler {
		return async (request) => {
			const resolvedOperationId = typeof operationId === "function" ? operationId() : operationId;
			const resolvedSessionPath = typeof sessionPath === "function" ? sessionPath() : sessionPath;
			const event: Extract<ServerEvent, { type: "ui_request" }> = {
				type: "ui_request",
				id: request.id,
				operationId: resolvedOperationId,
				kind: request.kind,
				title: request.title,
				payload: request.payload,
				timeoutMs: request.timeoutMs,
			};
			if (request.kind === "notify") {
				const payload = request.payload;
				if (
					options.suppressInfoNotifications &&
					typeof payload === "object" &&
					payload !== null &&
					!Array.isArray(payload) &&
					payload.type === "info"
				) {
					return {};
				}
				await this.sendUiEvent(event, clientInstanceId);
				return {};
			}

			const response = new Promise<{ value?: JsonValue; confirmed?: boolean; cancelled?: boolean }>((resolve) => {
				const pending: PendingUiRequest = {
					operationId: resolvedOperationId,
					clientInstanceId,
					event,
					resolve,
				};
				const cancel = () => {
					if (!this.pendingUi.delete(request.id)) return;
					if (pending.timer) clearTimeout(pending.timer);
					pending.cleanup?.();
					this.restoreOperationAfterUi(resolvedOperationId);
					resolve({ cancelled: true });
				};
				if (request.signal) {
					pending.cleanup = () => request.signal?.removeEventListener("abort", cancel);
					if (request.signal.aborted) queueMicrotask(cancel);
					else request.signal.addEventListener("abort", cancel, { once: true });
				}
				if (request.timeoutMs) pending.timer = setTimeout(cancel, request.timeoutMs);
				this.pendingUi.set(request.id, pending);
			});
			const operation = this.journal.get(resolvedOperationId);
			if (operation && (!resolvedSessionPath || operation.sessionPath === resolvedSessionPath)) {
				this.updateOperation(resolvedOperationId, "waiting_for_input");
			}
			await this.sendUiEvent(event, clientInstanceId);
			return response;
		};
	}

	private async sendUiEvent(
		event: Extract<ServerEvent, { type: "ui_request" }>,
		clientInstanceId?: string,
	): Promise<void> {
		const clients = [...this.clients.values()].filter(
			(client) => !clientInstanceId || client.clientInstanceId === clientInstanceId,
		);
		await Promise.allSettled(clients.map((client) => client.send({ type: "event", event })));
	}

	private restoreOperationAfterUi(operationId: string): void {
		const operation = this.journal.get(operationId);
		if (operation?.status === "waiting_for_input") this.updateOperation(operationId, "running");
	}

	private cancelPendingUi(operationId: string): void {
		for (const [requestId, pending] of this.pendingUi) {
			if (pending.operationId !== operationId) continue;
			this.pendingUi.delete(requestId);
			if (pending.timer) clearTimeout(pending.timer);
			pending.cleanup?.();
			pending.resolve({ cancelled: true });
		}
	}

	private async broadcast(event: ServerEvent): Promise<void> {
		await Promise.allSettled([...this.clients.values()].map((client) => client.send({ type: "event", event })));
	}
}
