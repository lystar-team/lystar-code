import type {
	AgentStep,
	GitBranches,
	GitCommit,
	GitDiff,
	GitHistory,
	GitMutation,
	GitStatus,
	ToolActivityState,
	ToolDiff,
	TranscriptCodemodeDetails,
	WebSearchProgress,
} from "@lystar/code-web-protocol";
import type {
	DirectoryListing,
	FileResponse,
	HarnessImportResultResponse,
	HarnessImportsResponse,
	ProjectGroup,
	ProjectInstruction,
	ProjectSkillsResponse,
	ProjectTreeResponse,
	ProductBranding,
	PromptAttachmentPreview,
	QueuedUserPrompt,
	SecuritySettingsResponse,
	SubagentConfig,
	SubagentSnapshot,
	UiRequestEvent,
	WebOperation,
	WebProject,
	WebSessionSnapshot,
	WebThinkingLevel,
} from "../types.ts";
import type { PendingUserPrompt } from "./chat-lifecycle.ts";
import type { LiveCompactionState } from "./compaction-state.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import type { WorkbenchTranscriptItem } from "./transcript-state.ts";

export type InspectorMode = "runs" | "files" | "tree" | "git" | "subagent";
export type ComposerMode = "prompt" | "steer" | "follow-up";
export type ThemeMode = "system" | "light" | "dark";
export type SettingsTab =
	| "appearance"
	| "system"
	| "instructions"
	| "skills"
	| "models"
	| "subagents"
	| "imports"
	| "diagnostics"
	| "security"
	| "about";

export interface LiveTool {
	id: string;
	name: string;
	batchId: string;
	summary: string;
	state: ToolActivityState;
	result?: string;
	codemode?: TranscriptCodemodeDetails;
	status: "running" | "success" | "error";
	stepId?: string;
	inputPreview?: boolean;
	webSearch?: WebSearchProgress;
	diff?: ToolDiff;
}

export type LiveTurnItem =
	| { id: string; kind: "text"; parts: readonly string[]; turnId: number; stepId?: string; blockId?: string }
	| { id: string; kind: "thinking"; parts: readonly string[]; turnId: number; stepId?: string; blockId?: string }
	| { id: string; kind: "tools"; turnId: number; batchId: string; toolIds: string[] }
	| { id: string; kind: "compaction"; turnId: number; stepId?: string }
	| {
			id: string;
			kind: "user";
			turnId: number;
			queueId: string;
			text: string;
			displayText: string;
			attachments: PromptAttachmentPreview[];
			afterEntryId?: string;
			stepId?: string;
			sentAt?: number;
			status: "queued" | "processing";
	  };


export interface GitFileDiffStats {
	additions: number;
	deletions: number;
}

export interface WorkbenchToast {
	id: number;
	message: string;
	type: "success" | "info" | "warning" | "error";
}

export type ShowToast = (message: string, type?: WorkbenchToast["type"]) => void;

export interface WorkbenchState {
	loading: boolean;
	networkOnline: boolean;
	connected: boolean;
	reconnecting: boolean;
	connectionError: string;
	authRequired: boolean;
	workspaceRevision?: number;
	projects: WebProject[];
	projectGroups: ProjectGroup[];
	currentProjectId?: string;
	sessionId?: string;
	newSessionDraft?: {
		key: string;
		retryRequestId?: string;
		projectId: string;
		profileId?: string;
		sessionId?: string;
		startedAt: number;
		ready: Promise<string | undefined>;
		current: () => WorkbenchState;
		failed?: boolean;
	};
	session?: WebSessionSnapshot;
	sessionError?: string;
	transcript: WorkbenchTranscriptItem[];
	/** 当前会话 Transcript 已知的最新步骤索引；工具归属只来自这份索引或实时 stepId。 */
	agentSteps: Record<string, AgentStep>;
	transcriptPageLoaded: boolean;
	transcriptLoading: boolean;
	transcriptError?: string;
	transcriptGeneration?: string;
	transcriptRevision?: number;
	transcriptLeafId?: string | null;
	displayedResultRevision?: number;
	previousCursor?: string;
	previousCursorLeafId?: string | null;
	toolActivityEpoch?: string;
	toolActivityRevision?: number;
	hasMorePrevious: boolean;
	loadingEarlier: boolean;
	lease?: { leaseId: string; leaseGeneration: number; createdAt: number; updatedAt: number };
	readOnly: boolean;
	sessionReady: boolean;
	sessionSyncStartedAt?: number;
	runtimeClock?: RuntimeClock;
	pendingSessionControls?: Record<string, number>;
	pendingUserPrompts: PendingUserPrompt[];
	/** 已落盘用户消息 entryId → 客户端按下发送的时刻，用于消息确认前的实时计时。 */
	promptSendTimes: Record<string, number>;
	queuedUserPrompts: QueuedUserPrompt[];
	currentOperation?: WebOperation;
	operations: WebOperation[];
	liveTools: Record<string, LiveTool>;
	liveSteps: Record<string, AgentStep>;
	liveTurnItems: LiveTurnItem[];
	liveTurnId: number;
	liveTurnStartRevision?: number;
	liveTurnActive?: boolean;
	lastOutputSpeed?: { outputTokens: number; elapsedMs: number; estimated?: boolean; streaming?: boolean };
	liveCompaction?: LiveCompactionState;
	/** Runtime 确认的回合终态：turnId → completed/failed/aborted，用于折叠已结束回合。 */
	settledTurns: Record<string, "completed" | "failed" | "aborted">;
	/** 已发起停止、等待 Runtime 确认的会话。 */
	stoppingSessionIds: Record<string, true>;
	promptScrollRequest?: number;
	unreadSessionIds: Record<string, true>;
	statusText: string;
	pendingUiRequests: UiRequestEvent[];
	inspectorOpen: boolean;
	inspectorMode: InspectorMode;
	gitStatus?: GitStatus;
	gitBranches?: GitBranches;
	gitHistory?: GitHistory;
	gitCommit?: GitCommit;
	gitFileStats: Record<string, GitFileDiffStats>;
	gitDiff?: GitDiff;
	gitLoading: boolean;
	gitBranchesLoading: boolean;
	gitHistoryLoading: boolean;
	gitCommitLoading: boolean;
	gitDiffLoading: boolean;
	gitOperation?: GitMutation["type"];
	fileTree?: ProjectTreeResponse;
	fileTreeRootPath?: string;
	fileTreeCache: Record<string, ProjectTreeResponse>;
	fileTreeLoading: boolean;
	filePath?: string;
	fileContent?: FileResponse;
	fileError?: string;
	fileLoading: boolean;
	sessionTree: Array<{
		id: string;
		parentId: string | null;
		kind: string;
		label?: string;
		timestamp: string;
		preview: string;
		isLeaf: boolean;
		depth: number;
	}>;
	sessionTreeLoading: boolean;
	directoryListing?: DirectoryListing;
	directoryLoading: boolean;
	settingsOpen: boolean;
	settingsTab: SettingsTab;
	branding: ProductBranding;
	brandingSaving: boolean;
	brandingError?: string;
	securitySettings?: SecuritySettingsResponse;
	securitySettingsLoading: boolean;
	securitySettingsSaving: boolean;
	securitySettingsError?: string;
	skills: ProjectSkillsResponse["skills"];
	skillDiagnostics: unknown;
	skillsLoading: boolean;
	skillsError?: string;
	skillUpdatingPath?: string;
	hostInstructions: ProjectInstruction[];
	hostInstructionsLoading: boolean;
	hostInstructionsError?: string;
	hostInstructionSaving: boolean;
	harnessImports?: HarnessImportsResponse;
	harnessImportsLoading: boolean;
	harnessImportsError?: string;
	harnessImporting: boolean;
	harnessImportResult?: HarnessImportResultResponse;
	subagentConfigs: SubagentConfig[];
	subagentTools: Array<{ name: string; description: string }>;
	subagentConfigsLoading: boolean;
	subagentConfigsSaving: boolean;
	subagentConfigsError?: string;
	modelOptions: Array<{
		provider: string;
		id: string;
		name: string;
		reasoning: boolean;
		fastModeSupported?: boolean;
		contextWindows?: number[];
		contextWindow: number;
		supportedThinkingLevels: string[];
	}>;
	modelOptionProviders: Array<{
		id: string;
		name: string;
		builtIn: boolean;
	}>;
	modelCatalogRevision: number;
	models: Array<{
		provider: string;
		id: string;
		name: string;
		api: string;
		baseUrl?: string;
		reasoning: boolean;
		fastModeSupported?: boolean;
		nativeSteering?: "auto" | "off" | "on";
		nativeSteeringOverride?: "auto" | "off" | "on" | "inherit";
		nativeSteeringUnavailable?: boolean;
		input: ("text" | "image")[];
		contextWindows?: number[];
		contextWindow: number;
		maxTokens: number;
		thinkingLevelMap?: Partial<
			Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra", string | null>
		>;
		capabilitiesPending?: boolean;
		hasOverrides?: boolean;
		supportedThinkingLevels: string[];
		authenticated: boolean;
		authMethods: string[];
		authSource?: string;
	}>;
	providers: Array<{
		id: string;
		name: string;
		api?: string;
		baseUrl?: string;
		nativeSteering?: "auto" | "off" | "on";
		nativeSteeringUnavailable?: boolean;
		authenticated: boolean;
		authMethods: string[];
		authSource?: string;
		modelCount: number;
		builtIn: boolean;
		custom: boolean;
		hasCustomConfig: boolean;
		disabledModels: string[];
		catalogProvider?: string;
	}>;
	imageModelProfiles?: Partial<Record<"fast" | "standard" | "precision", string[]>>;
	imageModelProviders?: Record<string, string>;
	hiddenModelProviders: string[];
	modelSettingsLoading: boolean;
	modelSettingsError?: string;
	sessionNameSettings?: { model?: string; thinkingLevel: WebThinkingLevel };
	sessionNameSettingsLoading: boolean;
	sessionNameSettingsSaving: boolean;
	sessionNameSettingsError?: string;
	toolRecoverySettings?: { model?: string; thinkingLevel: WebThinkingLevel };
	toolRecoverySettingsLoading: boolean;
	toolRecoverySettingsSaving: boolean;
	toolRecoverySettingsError?: string;
	about?: Record<string, unknown>;
	diagnostics?: Record<string, unknown>;
	projectTrust?: { cwd: string; trusted: boolean | null; reason: string; resourceRisk: boolean };
	toast?: WorkbenchToast;
	theme: ThemeMode;
	composerMode: ComposerMode;
	subagents: SubagentSnapshot[];
	subagentsLoading: boolean;
	subagentsError?: string;
	selectedSubagentId?: string;
	subagentViews: Record<string, SubagentConversationState>;
}

export interface SubagentConversationState {
	snapshot: SubagentSnapshot;
	transcript: WorkbenchTranscriptItem[];
	agentSteps: Record<string, AgentStep>;
	transcriptPageLoaded: boolean;
	transcriptLoading: boolean;
	transcriptError?: string;
	transcriptGeneration?: string;
	transcriptRevision?: number;
	transcriptLeafId?: string | null;
	previousCursor?: string;
	hasMorePrevious: boolean;
	loadingEarlier: boolean;
	toolActivityEpoch?: string;
	toolActivityRevision?: number;
	liveTools: Record<string, LiveTool>;
	liveSteps: Record<string, AgentStep>;
	liveTurnItems: LiveTurnItem[];
	liveTurnId: number;
	liveTurnStartRevision?: number;
	liveTurnActive?: boolean;
	liveCompaction?: LiveCompactionState;
	statusText: string;
}
