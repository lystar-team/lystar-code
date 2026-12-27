import Type, { type Static } from "typebox";
import { Compile } from "typebox/compile";
import { Check } from "typebox/value";

import {
	MAX_GIT_HISTORY_PAGE_SIZE,
	MAX_PROJECT_FILE_CHUNK_BYTES,
	MAX_TRANSCRIPT_PAGE_SIZE,
	MAX_TRANSCRIPT_SEARCH_LIMIT,
} from "./limits.ts";

export const RUNTIME_PROTOCOL_VERSION = 15 as const;
export {
	MAX_GIT_HISTORY_PAGE_SIZE,
	MAX_PROJECT_FILE_CHUNK_BYTES,
	MAX_TRANSCRIPT_PAGE_SIZE,
	MAX_TRANSCRIPT_SEARCH_LIMIT,
};

const Id = Type.String({ minLength: 1, maxLength: 4096 });
const WorkspaceText = Type.String({ maxLength: 1024 * 1024 });
const StrictObject = <const T extends Parameters<typeof Type.Object>[0]>(properties: T) =>
	Type.Object(properties, { additionalProperties: false });
const TimestampSchema = Type.Integer({ minimum: 0 });
const RoomCapabilityLeaseSchema = StrictObject({
	allowedTools: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 32 }),
	readRoots: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 32 })),
	writeRoots: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 32 })),
	shell: Type.Optional(Type.Union([Type.Literal("disabled"), Type.Literal("sandboxed")])),
});
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
const JsonValueRecursiveSchema = Type.Cyclic(
	{
		JsonValue: Type.Union([
			Type.Null(),
			Type.Boolean(),
			Type.Number(),
			Type.String(),
			Type.Array(Type.Ref("JsonValue")),
			Type.Record(Type.String(), Type.Ref("JsonValue")),
		]),
	},
	"JsonValue",
);
export const JsonValueSchema = Type.Unsafe<JsonValue>(JsonValueRecursiveSchema);

const DiagnosticToolCodeCountSchema = StrictObject({
	tool: Type.String({ minLength: 1 }),
	code: Type.String({ minLength: 1 }),
	count: Type.Integer({ minimum: 0 }),
});
const DiagnosticToolActionCountSchema = StrictObject({
	tool: Type.String({ minLength: 1 }),
	action: Type.String({ minLength: 1 }),
	count: Type.Integer({ minimum: 0 }),
});
const DiagnosticLessonCountSchema = StrictObject({ lesson: Id, count: Type.Integer({ minimum: 0 }) });
const DiagnosticToolCountSchema = StrictObject({
	tool: Type.String({ minLength: 1 }),
	count: Type.Integer({ minimum: 0 }),
});

export const ToolRecoveryDiagnosticsSchema = StrictObject({
	sessionActive: Type.Boolean(),
	mode: Type.Optional(Type.Union([Type.Literal("observe"), Type.Literal("assist")])),
	activeCircuits: Type.Integer({ minimum: 0 }),
	metrics: StrictObject({
		toolFailureTotal: Type.Optional(Type.Array(DiagnosticToolCodeCountSchema)),
		toolRecoveryAttemptTotal: Type.Optional(Type.Array(DiagnosticToolActionCountSchema)),
		toolRecoverySuccessTotal: Type.Optional(Type.Array(DiagnosticToolActionCountSchema)),
		toolRepeatBlockedTotal: Type.Optional(Type.Array(DiagnosticToolCodeCountSchema)),
		toolUnsafeRetryBlockedTotal: Type.Optional(Type.Array(DiagnosticToolCountSchema)),
		lessonMatchTotal: Type.Optional(Type.Array(DiagnosticLessonCountSchema)),
		lessonRecoverySuccessTotal: Type.Optional(Type.Array(DiagnosticLessonCountSchema)),
		lessonSuspendedTotal: Type.Optional(Type.Array(DiagnosticLessonCountSchema)),
		duration: Type.Optional(
			StrictObject({
				count: Type.Integer({ minimum: 0 }),
				totalMs: Type.Number({ minimum: 0 }),
				maxMs: Type.Number({ minimum: 0 }),
			}),
		),
	}),
});
export type ToolRecoveryDiagnostics = Static<typeof ToolRecoveryDiagnosticsSchema>;

export const DiagnosticsSchema = StrictObject({
	checks: Type.Optional(
		Type.Array(
			StrictObject({
				id: Type.String({ minLength: 1 }),
				status: Type.String({ minLength: 1 }),
				message: Type.String(),
			}),
		),
	),
	product: Type.Optional(
		StrictObject({ name: Type.String({ minLength: 1 }), version: Type.String({ minLength: 1 }) }),
	),
	frontend: Type.Optional(
		StrictObject({
			implementation: Type.String({ minLength: 1 }),
			modes: Type.Array(Type.String({ minLength: 1 })),
		}),
	),
	nodeVersion: Type.Optional(Type.String({ minLength: 1 })),
	runtimeProtocolVersion: Type.Optional(Type.Integer({ minimum: 0 })),
	cwd: Type.Optional(Type.String({ minLength: 1 })),
	agentDir: Type.Optional(Type.String({ minLength: 1 })),
	platform: Type.Optional(Type.String({ minLength: 1 })),
	arch: Type.Optional(Type.String({ minLength: 1 })),
	runtimeReadConcurrency: Type.Optional(
		StrictObject({
			configured: Type.Integer({ minimum: 0, maximum: 16 }),
			suggested: Type.Integer({ minimum: 2, maximum: 16 }),
			effective: Type.Integer({ minimum: 2, maximum: 16 }),
			source: Type.Union([Type.Literal("auto"), Type.Literal("manual")]),
			cpuCores: Type.Integer({ minimum: 1 }),
			totalMemoryBytes: Type.Integer({ minimum: 0 }),
		}),
	),
	recovery: Type.Optional(ToolRecoveryDiagnosticsSchema),
	lessons: Type.Optional(
		StrictObject({
			available: Type.Boolean(),
			counts: StrictObject({
				candidate: Type.Integer({ minimum: 0 }),
				verified: Type.Integer({ minimum: 0 }),
				active: Type.Integer({ minimum: 0 }),
				disabled: Type.Integer({ minimum: 0 }),
				expired: Type.Integer({ minimum: 0 }),
			}),
			error: Type.Optional(StrictObject({ code: Type.String({ minLength: 1 }) })),
		}),
	),
	recentConnectionErrors: Type.Optional(
		StrictObject({ available: Type.Boolean(), reason: Type.Optional(Type.String({ minLength: 1 })) }),
	),
	terminalRepairHistory: Type.Optional(
		StrictObject({ available: Type.Boolean(), reason: Type.Optional(Type.String({ minLength: 1 })) }),
	),
});
export type Diagnostics = Static<typeof DiagnosticsSchema>;

export function isDiagnostics(value: unknown): value is Diagnostics {
	return Check(DiagnosticsSchema, value);
}

export const CapabilitySchema = Type.Union([
	Type.Literal("session-paging"),
	Type.Literal("session-control"),
	Type.Literal("operation-journal"),
	Type.Literal("project-trust-ui"),
	Type.Literal("models"),
	Type.Literal("models-auth"),
	Type.Literal("skills"),
	Type.Literal("git-inspector"),
	Type.Literal("content-ref"),
	Type.Literal("remote-detach"),
	Type.Literal("about"),
	Type.Literal("diagnostics"),
	Type.Literal("connections"),
	Type.Literal("updates"),
	Type.Literal("session-observation"),
	Type.Literal("project-instructions"),
	Type.Literal("host-instructions"),
	Type.Literal("harness-import"),
	Type.Literal("completion"),
	Type.Literal("project-resources"),
	Type.Literal("directory-browser"),
	Type.Literal("external-resources"),
	Type.Literal("workspace-api"),
]);
export type Capability = Static<typeof CapabilitySchema>;

export const ThinkingLevelSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
	Type.Literal("ultra"),
]);
export type ThinkingLevel = Static<typeof ThinkingLevelSchema>;

export const ModelRefSchema = StrictObject({
	provider: Id,
	id: Id,
	contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type ModelRef = Static<typeof ModelRefSchema>;

export const AuthTypeSchema = Type.Union([Type.Literal("api_key"), Type.Literal("oauth")]);
export type AuthType = Static<typeof AuthTypeSchema>;

export const ModelInputSchema = Type.Union([Type.Literal("text"), Type.Literal("image")]);
const ModelThinkingLevelMapSchema = StrictObject({
	off: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
	minimal: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
	low: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
	medium: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
	high: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
	xhigh: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
	max: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
	ultra: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()])),
});
const ModelCostSchema = StrictObject({
	input: Type.Number({ minimum: 0 }),
	output: Type.Number({ minimum: 0 }),
	cacheRead: Type.Number({ minimum: 0 }),
	cacheWrite: Type.Number({ minimum: 0 }),
});
export const NativeSteeringModeSchema = Type.Union([Type.Literal("auto"), Type.Literal("off"), Type.Literal("on")]);
const NativeSteeringSettingSchema = Type.Union([NativeSteeringModeSchema, Type.Literal("inherit")]);
export const ModelSummarySchema = StrictObject({
	provider: Id,
	id: Id,
	name: Type.String({ minLength: 1, maxLength: 4096 }),
	api: Type.String({ minLength: 1, maxLength: 4096 }),
	baseUrl: Type.Optional(Type.String({ maxLength: 16 * 1024 })),
	reasoning: Type.Boolean(),
	fastModeSupported: Type.Optional(Type.Boolean()),
	nativeSteering: Type.Optional(NativeSteeringModeSchema),
	nativeSteeringOverride: Type.Optional(NativeSteeringSettingSchema),
	nativeSteeringUnavailable: Type.Optional(Type.Boolean()),
	input: Type.Array(ModelInputSchema, { minItems: 1, maxItems: 8 }),
	contextWindows: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { uniqueItems: true })),
	contextWindow: Type.Integer({ minimum: 1 }),
	maxTokens: Type.Integer({ minimum: 1 }),
	cost: ModelCostSchema,
	thinkingLevelMap: Type.Optional(ModelThinkingLevelMapSchema),
	capabilitiesPending: Type.Optional(Type.Boolean()),
	hasOverrides: Type.Optional(Type.Boolean()),
	supportedThinkingLevels: Type.Array(ThinkingLevelSchema, { maxItems: 8 }),
	authenticated: Type.Boolean(),
	authMethods: Type.Array(AuthTypeSchema, { maxItems: 2 }),
	authSource: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
});
export type ModelSummary = Static<typeof ModelSummarySchema>;

const ImageOrder = Type.Optional(Type.Array(Id, { minItems: 1, uniqueItems: true }));
const ImageProfiles = Type.Optional(StrictObject({ fast: ImageOrder, standard: ImageOrder, precision: ImageOrder }));
export const ImageModelSettingsSchema = StrictObject({
	profiles: ImageProfiles,
	providers: Type.Record(Id, Id),
});
export type ImageModelSettings = Static<typeof ImageModelSettingsSchema>;

export const ModelProviderSummarySchema = StrictObject({
	id: Id,
	name: Type.String({ minLength: 1, maxLength: 4096 }),
	api: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	baseUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 16 * 1024 })),
	nativeSteering: Type.Optional(NativeSteeringModeSchema),
	nativeSteeringUnavailable: Type.Optional(Type.Boolean()),
	authenticated: Type.Boolean(),
	authMethods: Type.Array(AuthTypeSchema, { maxItems: 2 }),
	authSource: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	modelCount: Type.Integer({ minimum: 0 }),
	builtIn: Type.Boolean(),
	custom: Type.Boolean(),
	hasCustomConfig: Type.Boolean(),
	disabledModels: Type.Array(Id, { maxItems: 10_000 }),
	catalogProvider: Type.Optional(Id),
});
export type ModelProviderSummary = Static<typeof ModelProviderSummarySchema>;

export const ModelOptionSchema = StrictObject({
	provider: Id,
	id: Id,
	name: Type.String({ minLength: 1, maxLength: 4096 }),
	reasoning: Type.Boolean(),
	fastModeSupported: Type.Optional(Type.Boolean()),
	contextWindows: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { uniqueItems: true })),
	contextWindow: Type.Integer({ minimum: 1 }),
	supportedThinkingLevels: Type.Array(ThinkingLevelSchema, { maxItems: 8 }),
});
export type ModelOption = Static<typeof ModelOptionSchema>;

export const ModelOptionProviderSchema = StrictObject({
	id: Id,
	name: Type.String({ minLength: 1, maxLength: 4096 }),
	builtIn: Type.Boolean(),
});
export type ModelOptionProvider = Static<typeof ModelOptionProviderSchema>;

export const ModelOptionsSchema = StrictObject({
	models: Type.Array(ModelOptionSchema, { maxItems: 10_000 }),
	providers: Type.Array(ModelOptionProviderSchema, { maxItems: 1_000 }),
});
export type ModelOptions = Static<typeof ModelOptionsSchema>;

export const SessionPhaseSchema = Type.Union([
	Type.Literal("idle"),
	Type.Literal("turn"),
	Type.Literal("compaction"),
	Type.Literal("branch_summary"),
	Type.Literal("retry"),
	Type.Literal("waiting_for_input"),
	Type.Literal("interrupted"),
]);
export type SessionPhase = Static<typeof SessionPhaseSchema>;

export const SessionActivitySchema = Type.Union([
	Type.Literal("idle"),
	Type.Literal("running"),
	Type.Literal("waiting_for_input"),
	Type.Literal("completed"),
	Type.Literal("failed"),
	Type.Literal("aborted"),
	Type.Literal("interrupted"),
]);
export type SessionActivity = Static<typeof SessionActivitySchema>;

export const SessionUsageTokensSchema = StrictObject({
	input: Type.Integer({ minimum: 0 }),
	output: Type.Integer({ minimum: 0 }),
	cacheRead: Type.Integer({ minimum: 0 }),
	cacheWrite: Type.Integer({ minimum: 0 }),
	total: Type.Integer({ minimum: 0 }),
});
export const SessionUsageSchema = StrictObject({
	tokens: SessionUsageTokensSchema,
	outputSpeed: Type.Optional(
		StrictObject({
			outputTokens: Type.Integer({ minimum: 0 }),
			elapsedMs: Type.Integer({ minimum: 1 }),
			streaming: Type.Optional(Type.Boolean()),
		}),
	),
	estimatedInput: Type.Optional(Type.Boolean()),
	estimatedOutput: Type.Boolean(),
});
export type SessionUsage = Static<typeof SessionUsageSchema>;

export const UsageProgressSchema = StrictObject({
	sessionUsage: Type.Optional(SessionUsageSchema),
	outputSpeed: Type.Optional(
		Type.Union([
			StrictObject({
				outputTokens: Type.Integer({ minimum: 0 }),
				elapsedMs: Type.Integer({ minimum: 1 }),
				estimated: Type.Boolean(),
				streaming: Type.Boolean(),
			}),
			Type.Null(),
		]),
	),
	inputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
	outputTokens: Type.Optional(Type.Integer({ minimum: 0 })),
	cacheReadTokens: Type.Optional(Type.Integer({ minimum: 0 })),
	cacheWriteTokens: Type.Optional(Type.Integer({ minimum: 0 })),
	elapsedMs: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type UsageProgress = Static<typeof UsageProgressSchema>;

const ProgressTextSchema = Type.String({ maxLength: 16 * 1024 });
export const WebSearchProgressSchema = StrictObject({
	status: Type.Union([
		Type.Literal("in_progress"),
		Type.Literal("searching"),
		Type.Literal("completed"),
		Type.Literal("failed"),
	]),
	action: Type.Union([Type.Literal("search"), Type.Literal("open_page"), Type.Literal("find_in_page")]),
	query: Type.Optional(ProgressTextSchema),
	pattern: Type.Optional(ProgressTextSchema),
	url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	sources: Type.Array(
		StrictObject({
			url: Type.String({ minLength: 1, maxLength: 4096 }),
			title: Type.Optional(ProgressTextSchema),
		}),
		{ maxItems: 32 },
	),
});
export type WebSearchProgress = Static<typeof WebSearchProgressSchema>;
export type WebSearchProgressSource = WebSearchProgress["sources"][number];
const ToolDiffFileSchema = StrictObject({
	path: Type.Optional(Type.String({ minLength: 1, maxLength: 16 * 1024 })),
	operation: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	additions: Type.Optional(Type.Integer({ minimum: 0 })),
	deletions: Type.Optional(Type.Integer({ minimum: 0 })),
	diff: Type.Optional(ProgressTextSchema),
	truncated: Type.Optional(Type.Boolean()),
});
export type ToolDiffFile = Static<typeof ToolDiffFileSchema>;
const ToolDiffSchema = StrictObject({ files: Type.Array(ToolDiffFileSchema, { minItems: 1, maxItems: 128 }) });
export type ToolDiff = Static<typeof ToolDiffSchema>;
export const ToolActivityStateSchema = Type.Union([
	Type.Literal("preparing"),
	Type.Literal("queued"),
	Type.Literal("running"),
	Type.Literal("success"),
	Type.Literal("error"),
	Type.Literal("cancelled"),
	Type.Literal("interrupted"),
]);
export type ToolActivityState = Static<typeof ToolActivityStateSchema>;
export const AgentStepStatusSchema = Type.Union([
	Type.Literal("running"),
	Type.Literal("completed"),
	Type.Literal("failed"),
	Type.Literal("interrupted"),
]);
export type AgentStepStatus = Static<typeof AgentStepStatusSchema>;
export const AgentStepSchema = StrictObject({
	id: Id,
	title: Type.String({ minLength: 1, maxLength: 512 }),
	status: AgentStepStatusSchema,
	toolCallIds: Type.Array(Id, { maxItems: 256 }),
	messageEntryIds: Type.Optional(Type.Array(Id, { maxItems: 256 })),
	startedAt: TimestampSchema,
	endedAt: Type.Optional(TimestampSchema),
	summary: Type.Optional(Type.String({ maxLength: 4096 })),
});
export type AgentStep = Static<typeof AgentStepSchema>;
const TranscriptCodemodeCallStatusSchema = Type.Union([
	Type.Literal("running"),
	Type.Literal("ok"),
	Type.Literal("error"),
	Type.Literal("cancelled"),
]);
const TranscriptCodemodeCallSchema = StrictObject({
	id: Id,
	name: Type.String({ minLength: 1, maxLength: 256 }),
	args: ProgressTextSchema,
	summary: Type.Optional(ProgressTextSchema),
	diff: Type.Optional(ToolDiffSchema),
	progress: Type.Optional(ProgressTextSchema),
	result: Type.Optional(ProgressTextSchema),
	status: TranscriptCodemodeCallStatusSchema,
	durationMs: Type.Optional(Type.Number({ minimum: 0 })),
	error: Type.Optional(ProgressTextSchema),
	cost: Type.Optional(Type.Number({ minimum: 0 })),
});
export type TranscriptCodemodeCall = Static<typeof TranscriptCodemodeCallSchema>;
const TranscriptCodemodeDetailsSchema = StrictObject({
	calls: Type.Array(TranscriptCodemodeCallSchema, { maxItems: 128 }),
	fullOutputPath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	executionId: Type.Optional(Id),
	parentToolCallId: Type.Optional(Id),
	status: Type.Optional(Type.Union([Type.Literal("running"), Type.Literal("completed"), Type.Literal("failed")])),
	/** 等待结果按 parentToolCallId 关联的原始脚本；仅在调用上下文可用时提供。 */
	source: Type.Optional(WorkspaceText),
});
export type TranscriptCodemodeDetails = Static<typeof TranscriptCodemodeDetailsSchema>;

export const ToolActivitySchema = StrictObject({
	activityEpoch: Id,
	revision: Type.Integer({ minimum: 0 }),
	toolCallId: Id,
	name: Type.String({ minLength: 1, maxLength: 256 }),
	stepId: Type.Optional(Id),
	state: ToolActivityStateSchema,
	summary: ProgressTextSchema,
	inputPreview: Type.Optional(Type.Boolean()),
	codemode: Type.Optional(TranscriptCodemodeDetailsSchema),
	diff: Type.Optional(ToolDiffSchema),
	progress: Type.Optional(ProgressTextSchema),
	output: Type.Optional(ProgressTextSchema),
	error: Type.Optional(ProgressTextSchema),
	startedAt: Type.Optional(TimestampSchema),
	updatedAt: TimestampSchema,
	completedAt: Type.Optional(TimestampSchema),
});
export type ToolActivity = Static<typeof ToolActivitySchema>;
const QueueMessageSchema = StrictObject({
	id: Id,
	text: Type.String({ maxLength: 64 * 1024 }),
});
export type QueueMessage = Static<typeof QueueMessageSchema>;

export const SessionExecutionStatusSchema = StrictObject({
	phase: Type.Union([
		Type.Literal("preparing"),
		Type.Literal("waiting_model"),
		Type.Literal("thinking"),
		Type.Literal("responding"),
		Type.Literal("tool"),
		Type.Literal("compaction"),
		Type.Literal("retry"),
		Type.Literal("waiting_input"),
		Type.Literal("finishing"),
		Type.Literal("idle"),
	]),
	startedAt: Type.Optional(Type.Integer({ minimum: 0 })),
	phaseStartedAt: Type.Integer({ minimum: 0 }),
	lastProgressAt: Type.Integer({ minimum: 0 }),
	lastModelEventAt: Type.Optional(Type.Integer({ minimum: 0 })),
	toolName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	retryAttempt: Type.Optional(Type.Integer({ minimum: 1 })),
	retryMaxAttempts: Type.Optional(Type.Integer({ minimum: 1 })),
	retryAt: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type SessionExecutionStatus = Static<typeof SessionExecutionStatusSchema>;

export const SessionProgressSchema = Type.Union([
	StrictObject({ type: Type.Literal("execution"), execution: SessionExecutionStatusSchema }),
	StrictObject({
		type: Type.Literal("user_message"),
		text: ProgressTextSchema,
		queueId: Type.Optional(Id),
	}),
	StrictObject({
		type: Type.Literal("assistant_delta"),
		text: ProgressTextSchema,
		blockId: Type.Optional(Id),
		stepId: Type.Optional(Id),
	}),
	StrictObject({
		type: Type.Literal("thinking_delta"),
		text: ProgressTextSchema,
		blockId: Type.Optional(Id),
		stepId: Type.Optional(Id),
	}),
	StrictObject({ type: Type.Literal("agent_step"), step: AgentStepSchema }),
	StrictObject({ type: Type.Literal("tool_state"), activity: ToolActivitySchema }),
	StrictObject({
		type: Type.Literal("tool_start"),
		toolCallId: Id,
		name: Type.String({ minLength: 1, maxLength: 256 }),
		stepId: Type.Optional(Id),
		summary: Type.Optional(ProgressTextSchema),
		webSearch: Type.Optional(WebSearchProgressSchema),
		diff: Type.Optional(ToolDiffSchema),
	}),
	StrictObject({
		type: Type.Literal("tool_update"),
		toolCallId: Id,
		name: Type.String({ minLength: 1, maxLength: 256 }),
		stepId: Type.Optional(Id),
		summary: ProgressTextSchema,
		webSearch: Type.Optional(WebSearchProgressSchema),
		diff: Type.Optional(ToolDiffSchema),
	}),
	StrictObject({
		type: Type.Literal("tool_end"),
		toolCallId: Id,
		name: Type.String({ minLength: 1, maxLength: 256 }),
		stepId: Type.Optional(Id),
		status: Type.Union([Type.Literal("success"), Type.Literal("error")]),
		summary: ProgressTextSchema,
		webSearch: Type.Optional(WebSearchProgressSchema),
		diff: Type.Optional(ToolDiffSchema),
	}),
	StrictObject({
		type: Type.Literal("queue_update"),
		steeringCount: Type.Integer({ minimum: 0 }),
		followUpCount: Type.Integer({ minimum: 0 }),
	}),
	StrictObject({ type: Type.Literal("phase"), phase: SessionPhaseSchema }),
	StrictObject({
		type: Type.Literal("compaction"),
		status: Type.Union([
			Type.Literal("running"),
			Type.Literal("completed"),
			Type.Literal("cancelled"),
			Type.Literal("failed"),
			Type.Literal("waiting_retry"),
		]),
		reason: Type.Union([Type.Literal("manual"), Type.Literal("threshold"), Type.Literal("overflow")]),
		error: Type.Optional(Type.String({ maxLength: 1024 })),
	}),
	StrictObject({
		type: Type.Literal("retry"),
		status: Type.Union([
			Type.Literal("waiting"),
			Type.Literal("running"),
			Type.Literal("completed"),
			Type.Literal("failed"),
		]),
		kind: Type.Union([
			Type.Literal("model"),
			Type.Literal("summarization"),
			Type.Literal("compaction"),
			Type.Literal("branch_summary"),
		]),
		attempt: Type.Optional(Type.Integer({ minimum: 1 })),
		maxAttempts: Type.Optional(Type.Integer({ minimum: 1 })),
		delayMs: Type.Optional(Type.Integer({ minimum: 0 })),
		error: Type.Optional(Type.String({ maxLength: 1024 })),
	}),
	StrictObject({
		type: Type.Literal("bash"),
		command: ProgressTextSchema,
		output: ProgressTextSchema,
		truncated: Type.Optional(Type.Boolean()),
	}),
	StrictObject({
		type: Type.Literal("status"),
		status: Type.String({ minLength: 1, maxLength: 1024 }),
		truncated: Type.Optional(Type.Boolean()),
	}),
	StrictObject({ type: Type.Literal("usage"), usage: UsageProgressSchema }),
]);
export type SessionProgress = Static<typeof SessionProgressSchema>;

export function isSessionProgress(value: unknown): value is SessionProgress {
	return Check(SessionProgressSchema, value);
}

export const WriteAccessSchema = Type.Union([
	Type.Literal("available"),
	Type.Literal("owned"),
	Type.Literal("controlled_elsewhere"),
	Type.Literal("locked_externally"),
]);

export const SessionStateSnapshotSchema = StrictObject({
	id: Id,
	path: Type.String({ minLength: 1 }),
	name: Type.Optional(Type.String()),
	cwd: Type.String(),
	createdAt: Type.Integer({ minimum: 0 }),
	updatedAt: Type.Integer({ minimum: 0 }),
	phase: SessionPhaseSchema,
	activity: SessionActivitySchema,
	execution: Type.Optional(SessionExecutionStatusSchema),
	observedAt: Type.Optional(Type.Integer({ minimum: 0 })),
	model: Type.Optional(ModelRefSchema),
	thinkingLevel: ThinkingLevelSchema,
	fastMode: Type.Optional(Type.Boolean()),
	attached: Type.Boolean(),
	writeAccess: WriteAccessSchema,
	revision: Type.Integer({ minimum: 0 }),
	leafId: Type.Union([Id, Type.Null()]),
	queuedSteerCount: Type.Integer({ minimum: 0 }),
	queuedFollowUpCount: Type.Integer({ minimum: 0 }),
	queuedSteerMessages: Type.Optional(Type.Array(QueueMessageSchema, { maxItems: 128 })),
	queuedFollowUpMessages: Type.Optional(Type.Array(QueueMessageSchema, { maxItems: 128 })),
	contextTokens: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
	contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
	transcriptGeneration: Id,
	transcriptRevision: Type.Integer({ minimum: 0 }),
	toolActivityEpoch: Type.Optional(Id),
	toolActivityRevision: Type.Optional(Type.Integer({ minimum: 0 })),
	toolActivities: Type.Optional(Type.Array(ToolActivitySchema, { maxItems: 128 })),
	activeStep: Type.Optional(AgentStepSchema),
	usage: Type.Optional(SessionUsageSchema),
});
export type SessionStateSnapshot = Static<typeof SessionStateSnapshotSchema>;

export const SessionWorkspaceModeSchema = Type.Union([
	Type.Literal("direct"),
	Type.Literal("shared"),
	Type.Literal("worktree"),
	Type.Literal("patch"),
]);

const SessionWorkspaceSchema = StrictObject({
	id: Id,
	mode: SessionWorkspaceModeSchema,
	projectCwd: Type.String({ minLength: 1 }),
	cwd: Type.String({ minLength: 1 }),
	status: Type.Union([
		Type.Literal("active"),
		Type.Literal("delivered"),
		Type.Literal("accepted"),
		Type.Literal("failed"),
		Type.Literal("released"),
	]),
	repositoryRoot: Type.Optional(Type.String({ minLength: 1 })),
	baseCommit: Type.Optional(Type.String({ minLength: 1 })),
	branch: Type.Optional(Type.String({ minLength: 1 })),
	worktreePath: Type.Optional(Type.String({ minLength: 1 })),
	baselinePath: Type.Optional(Type.String({ minLength: 1 })),
	patchPath: Type.Optional(Type.String({ minLength: 1 })),
	baselineTree: Type.Optional(Type.String({ minLength: 1 })),
	sizeBytes: Type.Optional(Type.Integer({ minimum: 0 })),
	retainedReason: Type.Optional(Type.String()),
	trustSource: Type.Optional(Type.String()),
});
export type SessionWorkspace = Static<typeof SessionWorkspaceSchema>;

export const SessionCollaborationResultSchema = StrictObject({
	taskId: Id,
	outcome: Type.Union([
		Type.Literal("completed"),
		Type.Literal("failed"),
		Type.Literal("aborted"),
		Type.Literal("interrupted"),
	]),
	resultText: Type.Optional(Type.String()),
	resultMessageId: Type.Optional(Id),
	error: Type.Optional(Type.String()),
	completedAt: Type.String(),
	workspace: Type.Optional(SessionWorkspaceSchema),
	changedFiles: Type.Optional(Type.Array(Type.String())),
	deliveryCommit: Type.Optional(Type.String()),
	patchPath: Type.Optional(Type.String()),
});
export type SessionCollaborationResult = Static<typeof SessionCollaborationResultSchema>;
export const SessionWorkspacesResultSchema = StrictObject({
	workspaces: Type.Array(
		StrictObject({
			sessionId: Id,
			sessionPath: Type.String(),
			workspace: SessionWorkspaceSchema,
			canRelease: Type.Boolean(),
			reason: Type.Optional(Type.String()),
			result: Type.Optional(SessionCollaborationResultSchema),
		}),
	),
	released: Type.Optional(Type.Array(Id)),
});
export type SessionWorkspacesResult = Static<typeof SessionWorkspacesResultSchema>;
export const SessionSummarySchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	id: Id,
	cwd: Type.String({ minLength: 1 }),
	name: Type.Optional(Type.String()),
	parentId: Type.Optional(Id),
	relation: Type.Optional(Type.Union([Type.Literal("collaboration"), Type.Literal("fork")])),
	profileId: Type.Optional(Id),
	profileName: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	profileIcon: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	workspace: Type.Optional(SessionWorkspaceSchema),
	createdAt: Type.Integer({ minimum: 0 }),
	updatedAt: Type.Integer({ minimum: 0 }),
	messageCount: Type.Integer({ minimum: 0 }),
	firstMessage: Type.String(),
	activity: SessionActivitySchema,
	writeAccess: WriteAccessSchema,
	operationUpdatedAt: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type SessionSummary = Static<typeof SessionSummarySchema>;

const TranscriptViewTextSchema = Type.String({ maxLength: 16 * 1024 });
const TranscriptImageSchema = StrictObject({
	contentRef: Id,
	mimeType: Type.String({ minLength: 1, maxLength: 256 }),
	byteLength: Type.Integer({ minimum: 0 }),
	alt: Type.Optional(Type.String({ maxLength: 4096 })),
});
export type TranscriptImage = Static<typeof TranscriptImageSchema>;
const TranscriptFileSchema = StrictObject({
	filename: Type.String({ minLength: 1, maxLength: 4096 }),
	mimeType: Type.String({ minLength: 1, maxLength: 256 }),
});
export type TranscriptFile = Static<typeof TranscriptFileSchema>;
const TranscriptToolCallSchema = StrictObject({
	id: Id,
	name: Type.String({ minLength: 1, maxLength: 256 }),
	stepId: Type.Optional(Id),
	summary: TranscriptViewTextSchema,
	href: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
});
const TranscriptWebSearchSourceSchema = StrictObject({
	url: Type.String({ minLength: 1, maxLength: 4096 }),
	title: Type.Optional(TranscriptViewTextSchema),
});
export type TranscriptWebSearchSource = Static<typeof TranscriptWebSearchSourceSchema>;
const TranscriptWebSearchStatusSchema = Type.Union([
	Type.Literal("in_progress"),
	Type.Literal("searching"),
	Type.Literal("completed"),
	Type.Literal("failed"),
]);
const TranscriptWebSearchSchema = StrictObject({
	type: Type.Literal("web_search"),
	id: Id,
	status: TranscriptWebSearchStatusSchema,
	query: Type.Optional(TranscriptViewTextSchema),
	webSearch: Type.Optional(WebSearchProgressSchema),
	sources: Type.Array(TranscriptWebSearchSourceSchema, { maxItems: 32 }),
});
const TranscriptSubagentRefSchema = StrictObject({
	runId: Id,
	agentId: Id,
	agent: Type.String({ minLength: 1, maxLength: 4096 }),
	task: TranscriptViewTextSchema,
	state: Type.Optional(
		Type.Union([
			Type.Literal("queued"),
			Type.Literal("running"),
			Type.Literal("waiting"),
			Type.Literal("succeeded"),
			Type.Literal("failed"),
			Type.Literal("cancelled"),
		]),
	),
});
export type TranscriptSubagentRef = Static<typeof TranscriptSubagentRefSchema>;

const ExtensionNotificationSchema = StrictObject({
	message: TranscriptViewTextSchema,
	type: Type.Union([Type.Literal("info"), Type.Literal("warning"), Type.Literal("error")]),
});
export type ExtensionNotification = Static<typeof ExtensionNotificationSchema>;

const ExtensionInputSchema = StrictObject({
	text: TranscriptViewTextSchema,
	contentRef: Type.Optional(Id),
	images: Type.Optional(Type.Array(TranscriptImageSchema, { maxItems: 32 })),
	files: Type.Optional(Type.Array(TranscriptFileSchema, { maxItems: 32 })),
});
export type ExtensionInput = Static<typeof ExtensionInputSchema>;

// Web Runtime 投影是 Web client 的 transcript 输入；payload 用于协议内部完整回放。
export const TranscriptViewItemSchema = Type.Union([
	StrictObject({
		type: Type.Literal("user"),
		text: TranscriptViewTextSchema,
		images: Type.Optional(Type.Array(TranscriptImageSchema, { maxItems: 32 })),
		files: Type.Optional(Type.Array(TranscriptFileSchema, { maxItems: 32 })),
	}),
	StrictObject({
		type: Type.Literal("assistant"),
		text: TranscriptViewTextSchema,
		contentRef: Type.Optional(Id),
		contentIndices: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }))),
		images: Type.Optional(Type.Array(TranscriptImageSchema, { maxItems: 32 })),
		files: Type.Optional(Type.Array(TranscriptFileSchema, { maxItems: 32 })),
	}),
	StrictObject({
		type: Type.Literal("thinking"),
		text: TranscriptViewTextSchema,
		contentRef: Type.Optional(Id),
		contentIndices: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }))),
	}),
	TranscriptWebSearchSchema,
	StrictObject({ type: Type.Literal("agent_step"), step: AgentStepSchema }),
	StrictObject({ type: Type.Literal("tool_call"), calls: Type.Array(TranscriptToolCallSchema, { maxItems: 32 }) }),
	StrictObject({
		type: Type.Literal("tool_result"),
		callId: Id,
		name: Type.String({ minLength: 1, maxLength: 256 }),
		stepId: Type.Optional(Id),
		status: Type.Union([Type.Literal("success"), Type.Literal("error")]),
		summary: TranscriptViewTextSchema,
		detail: Type.Optional(TranscriptViewTextSchema),
		contentRef: Type.Optional(Id),
		diff: Type.Optional(ToolDiffSchema),
		images: Type.Optional(Type.Array(TranscriptImageSchema, { maxItems: 32 })),
		subagents: Type.Optional(Type.Array(TranscriptSubagentRefSchema, { maxItems: 32 })),
		codemode: Type.Optional(TranscriptCodemodeDetailsSchema),
	}),
	StrictObject({ type: Type.Literal("bash"), text: TranscriptViewTextSchema }),
	StrictObject({
		type: Type.Literal("custom_message"),
		text: TranscriptViewTextSchema,
		images: Type.Optional(Type.Array(TranscriptImageSchema, { maxItems: 32 })),
		files: Type.Optional(Type.Array(TranscriptFileSchema, { maxItems: 32 })),
	}),
	StrictObject({
		type: Type.Literal("extension_entry"),
		customType: Type.String({ minLength: 1, maxLength: 16_384 }),
		details: Type.Optional(TranscriptViewTextSchema),
		notification: Type.Optional(ExtensionNotificationSchema),
		input: Type.Optional(ExtensionInputSchema),
	}),
	StrictObject({
		type: Type.Literal("extension_activity"),
		activityId: Id,
		extensionPath: TranscriptViewTextSchema,
		hook: TranscriptViewTextSchema,
		status: Type.Union([
			Type.Literal("running"),
			Type.Literal("completed"),
			Type.Literal("failed"),
			Type.Literal("interrupted"),
		]),
		durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
		error: Type.Optional(TranscriptViewTextSchema),
		details: Type.Optional(TranscriptViewTextSchema),
	}),
	StrictObject({ type: Type.Literal("custom"), text: TranscriptViewTextSchema }),
	StrictObject({
		type: Type.Literal("summary"),
		variant: Type.Optional(Type.Union([Type.Literal("compaction"), Type.Literal("branch_summary")])),
		title: TranscriptViewTextSchema,
		text: TranscriptViewTextSchema,
		tokensBefore: Type.Optional(Type.Integer({ minimum: 0 })),
	}),
	StrictObject({ type: Type.Literal("system"), text: TranscriptViewTextSchema }),
]);
export type TranscriptViewItem = Static<typeof TranscriptViewItemSchema>;

export const TranscriptRequestContextSchema = StrictObject({
	generation: Type.Optional(Id),
	revision: Type.Optional(Type.Integer({ minimum: 0 })),
	cursor: Type.Optional(Id),
});
export type TranscriptRequestContext = Static<typeof TranscriptRequestContextSchema>;

const TranscriptBlockMappingSchema = StrictObject({
	blockId: Id,
	entryId: Id,
	viewIndex: Type.Integer({ minimum: 0 }),
});
export type TranscriptBlockMapping = Static<typeof TranscriptBlockMappingSchema>;

export const TranscriptItemSchema = StrictObject({
	entryId: Id,
	parentId: Type.Union([Id, Type.Null()]),
	timestamp: Type.String(),
	kind: Type.String({ minLength: 1 }),
	payload: JsonValueSchema,
	view: Type.Optional(TranscriptViewItemSchema),
	/** 文本与思考片段在条目内的顺序位置；同一条目拆成多个视图时用于保留交错顺序。 */
	viewIndex: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type TranscriptItem = Static<typeof TranscriptItemSchema>;

export const ContentReferenceSchema = StrictObject({
	type: Type.Literal("content_ref"),
	contentRef: Id,
	previewHead: Type.String(),
	previewTail: Type.String(),
	byteLength: Type.Integer({ minimum: 0 }),
	lineCount: Type.Integer({ minimum: 0 }),
	mimeType: Type.String({ minLength: 1 }),
});
export type ContentReference = Static<typeof ContentReferenceSchema>;

export const ContentChunkSchema = StrictObject({
	contentRef: Id,
	offset: Type.Integer({ minimum: 0 }),
	nextOffset: Type.Integer({ minimum: 0 }),
	byteLength: Type.Integer({ minimum: 0 }),
	data: Type.String(),
	encoding: Type.Literal("base64"),
	done: Type.Boolean(),
});
export type ContentChunk = Static<typeof ContentChunkSchema>;

export const TranscriptPageSchema = StrictObject({
	items: Type.Array(TranscriptItemSchema),
	previousCursor: Type.Optional(Id),
	hasMorePrevious: Type.Boolean(),
	leafId: Type.Union([Id, Type.Null()]),
	transcriptGeneration: Id,
	transcriptRevision: Type.Integer({ minimum: 0 }),
	complete: Type.Boolean(),
	/** 当前页中工具或消息涉及的最新步骤快照；归属不由客户端按时间推断。 */
	agentSteps: Type.Optional(Type.Array(AgentStepSchema, { maxItems: 512 })),
	requestContext: Type.Optional(TranscriptRequestContextSchema),
});
export type TranscriptPage = Static<typeof TranscriptPageSchema>;

export const TranscriptSearchMatchSchema = StrictObject({
	start: Type.Integer({ minimum: 0 }),
	end: Type.Integer({ minimum: 0 }),
});
export type TranscriptSearchMatch = Static<typeof TranscriptSearchMatchSchema>;

export const TranscriptSearchHitSchema = StrictObject({
	entryId: Id,
	kind: Type.String({ minLength: 1 }),
	timestamp: Type.String(),
	snippet: Type.String(),
	matches: Type.Array(TranscriptSearchMatchSchema),
});
export type TranscriptSearchHit = Static<typeof TranscriptSearchHitSchema>;

export const TranscriptSearchResultSchema = StrictObject({
	generation: Id,
	transcriptRevision: Type.Integer({ minimum: 0 }),
	complete: Type.Boolean(),
	hits: Type.Array(TranscriptSearchHitSchema),
	nextCursor: Type.Optional(Id),
});
export type TranscriptSearchResult = Static<typeof TranscriptSearchResultSchema>;

export const OperationStatusSchema = Type.Union([
	Type.Literal("accepted"),
	Type.Literal("running"),
	Type.Literal("waiting_for_input"),
	Type.Literal("completed"),
	Type.Literal("failed"),
	Type.Literal("aborted"),
	Type.Literal("interrupted"),
]);
export type OperationStatus = Static<typeof OperationStatusSchema>;

export const OperationSnapshotSchema = StrictObject({
	operationId: Id,
	clientInstanceId: Id,
	clientRequestId: Id,
	sessionPath: Type.String({ minLength: 1 }),
	type: Type.String({ minLength: 1 }),
	status: OperationStatusSchema,
	acceptedAt: Type.Integer({ minimum: 0 }),
	updatedAt: Type.Integer({ minimum: 0 }),
	payloadHash: Id,
	progress: Type.Optional(JsonValueSchema),
	result: Type.Optional(JsonValueSchema),
	error: Type.Optional(Type.String()),
});
export type OperationSnapshot = Static<typeof OperationSnapshotSchema>;
const validateOperationSnapshot = Compile(OperationSnapshotSchema);

export function isOperationSnapshot(value: unknown): value is OperationSnapshot {
	return validateOperationSnapshot.Check(value);
}

export const SkillScopeSchema = Type.Union([Type.Literal("user"), Type.Literal("project"), Type.Literal("temporary")]);
export const SkillSummarySchema = StrictObject({
	name: Type.String({ minLength: 1, maxLength: 4096 }),
	description: Type.String({ maxLength: 16 * 1024 }),
	path: Type.String({ minLength: 1, maxLength: 4096 }),
	baseDir: Type.String({ minLength: 1, maxLength: 4096 }),
	source: Type.String({ minLength: 1, maxLength: 4096 }),
	scope: SkillScopeSchema,
	origin: Type.Union([Type.Literal("package"), Type.Literal("top-level")]),
	enabled: Type.Boolean(),
	disableModelInvocation: Type.Boolean(),
	eligible: Type.Boolean(),
});
export type SkillSummary = Static<typeof SkillSummarySchema>;

export const GitFileStatusSchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	originalPath: Type.Optional(Type.String({ minLength: 1 })),
	indexStatus: Type.String({ minLength: 1, maxLength: 1 }),
	worktreeStatus: Type.String({ minLength: 1, maxLength: 1 }),
	staged: Type.Boolean(),
	unstaged: Type.Boolean(),
	untracked: Type.Boolean(),
	conflicted: Type.Boolean(),
});
export type GitFileStatus = Static<typeof GitFileStatusSchema>;

export const GitRepositoryStatusSchema = StrictObject({
	root: Type.String({ minLength: 1 }),
	path: Type.String(),
	kind: Type.Union([Type.Literal("root"), Type.Literal("nested")]),
	branch: Type.Optional(Type.String({ minLength: 1 })),
	upstream: Type.Optional(Type.String({ minLength: 1 })),
	detached: Type.Optional(Type.Boolean()),
	merging: Type.Optional(Type.Boolean()),
	ahead: Type.Integer({ minimum: 0 }),
	behind: Type.Integer({ minimum: 0 }),
	files: Type.Array(GitFileStatusSchema),
});
export type GitRepositoryStatus = Static<typeof GitRepositoryStatusSchema>;

export const GitStatusSchema = StrictObject({
	root: Type.String({ minLength: 1 }),
	branch: Type.Optional(Type.String({ minLength: 1 })),
	upstream: Type.Optional(Type.String({ minLength: 1 })),
	detached: Type.Optional(Type.Boolean()),
	merging: Type.Optional(Type.Boolean()),
	ahead: Type.Integer({ minimum: 0 }),
	behind: Type.Integer({ minimum: 0 }),
	files: Type.Array(GitFileStatusSchema),
	repositories: Type.Optional(Type.Array(GitRepositoryStatusSchema)),
});
export type GitStatus = Static<typeof GitStatusSchema>;

export const GitDiffSchema = StrictObject({
	path: Type.Optional(Type.String({ minLength: 1 })),
	repositoryPath: Type.Optional(Type.String()),
	staged: Type.Boolean(),
	revision: Type.Optional(Id),
	diff: Type.String(),
	additions: Type.Integer({ minimum: 0 }),
	deletions: Type.Integer({ minimum: 0 }),
	original: Type.Optional(Type.String({ maxLength: 2 * 1024 * 1024 })),
	modified: Type.Optional(Type.String({ maxLength: 2 * 1024 * 1024 })),
	contentTruncated: Type.Optional(Type.Boolean()),
});
export type GitDiff = Static<typeof GitDiffSchema>;

export const GitFileStatsSchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	originalPath: Type.Optional(Type.String({ minLength: 1 })),
	staged: Type.Boolean(),
	additions: Type.Integer({ minimum: 0 }),
	deletions: Type.Integer({ minimum: 0 }),
	binary: Type.Boolean(),
});
export type GitFileStats = Static<typeof GitFileStatsSchema>;

export const GitStatsSchema = StrictObject({
	repositoryPath: Type.String(),
	files: Type.Array(GitFileStatsSchema),
});
export type GitStats = Static<typeof GitStatsSchema>;

export const GitBranchSchema = StrictObject({
	name: Type.String({ minLength: 1, maxLength: 4096 }),
	current: Type.Boolean(),
	remote: Type.Boolean(),
	upstream: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	ahead: Type.Integer({ minimum: 0 }),
	behind: Type.Integer({ minimum: 0 }),
	commit: Id,
});
export type GitBranch = Static<typeof GitBranchSchema>;

export const GitBranchesSchema = StrictObject({
	repositoryPath: Type.String(),
	current: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	detached: Type.Boolean(),
	merging: Type.Boolean(),
	remotes: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 1000 }),
	branches: Type.Array(GitBranchSchema, { maxItems: 10_000 }),
});
export type GitBranches = Static<typeof GitBranchesSchema>;

const GitCommitSummaryProperties = {
	hash: Id,
	shortHash: Id,
	subject: Type.String({ maxLength: 64 * 1024 }),
	authorName: Type.String({ maxLength: 4096 }),
	authorEmail: Type.String({ maxLength: 4096 }),
	authoredAt: Type.String({ minLength: 1, maxLength: 4096 }),
	parents: Type.Array(Id, { maxItems: 64 }),
};
export const GitCommitSummarySchema = StrictObject(GitCommitSummaryProperties);
export type GitCommitSummary = Static<typeof GitCommitSummarySchema>;

export const GitHistorySchema = StrictObject({
	repositoryPath: Type.String(),
	offset: Type.Integer({ minimum: 0 }),
	commits: Type.Array(GitCommitSummarySchema, { maxItems: MAX_GIT_HISTORY_PAGE_SIZE }),
	nextOffset: Type.Optional(Type.Integer({ minimum: 1 })),
	hasMore: Type.Boolean(),
});
export type GitHistory = Static<typeof GitHistorySchema>;

export const GitCommitFileSchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	originalPath: Type.Optional(Type.String({ minLength: 1 })),
	additions: Type.Integer({ minimum: 0 }),
	deletions: Type.Integer({ minimum: 0 }),
	binary: Type.Boolean(),
});
export type GitCommitFile = Static<typeof GitCommitFileSchema>;

export const GitCommitSchema = StrictObject({
	repositoryPath: Type.String(),
	...GitCommitSummaryProperties,
	body: Type.String({ maxLength: 1024 * 1024 }),
	committerName: Type.String({ maxLength: 4096 }),
	committerEmail: Type.String({ maxLength: 4096 }),
	committedAt: Type.String({ minLength: 1, maxLength: 4096 }),
	files: Type.Array(GitCommitFileSchema, { maxItems: 100_000 }),
	diff: Type.Optional(GitDiffSchema),
});
export type GitCommit = Static<typeof GitCommitSchema>;

const GitMutationPathsSchema = Type.Array(Type.String({ minLength: 1, maxLength: 16 * 1024 }), {
	minItems: 1,
	maxItems: 10_000,
});
export const GitMutationSchema = Type.Union([
	StrictObject({ type: Type.Literal("stage"), paths: GitMutationPathsSchema }),
	StrictObject({ type: Type.Literal("unstage"), paths: GitMutationPathsSchema }),
	StrictObject({ type: Type.Literal("discard"), paths: GitMutationPathsSchema }),
	StrictObject({ type: Type.Literal("commit"), message: Type.String({ minLength: 1, maxLength: 64 * 1024 }) }),
	StrictObject({ type: Type.Literal("fetch") }),
	StrictObject({ type: Type.Literal("pull") }),
	StrictObject({ type: Type.Literal("push") }),
	StrictObject({ type: Type.Literal("create_branch"), name: Type.String({ minLength: 1, maxLength: 4096 }) }),
	StrictObject({ type: Type.Literal("switch_branch"), name: Type.String({ minLength: 1, maxLength: 4096 }) }),
	StrictObject({ type: Type.Literal("delete_branch"), name: Type.String({ minLength: 1, maxLength: 4096 }) }),
	StrictObject({ type: Type.Literal("merge"), source: Type.String({ minLength: 1, maxLength: 4096 }) }),
	StrictObject({ type: Type.Literal("abort_merge") }),
]);
export type GitMutation = Static<typeof GitMutationSchema>;

export function isGitMutation(value: unknown): value is GitMutation {
	return Check(GitMutationSchema, value);
}

export const GitMutationActionSchema = Type.Union([
	Type.Literal("stage"),
	Type.Literal("unstage"),
	Type.Literal("discard"),
	Type.Literal("commit"),
	Type.Literal("fetch"),
	Type.Literal("pull"),
	Type.Literal("push"),
	Type.Literal("create_branch"),
	Type.Literal("switch_branch"),
	Type.Literal("delete_branch"),
	Type.Literal("merge"),
	Type.Literal("abort_merge"),
]);
export type GitMutationAction = Static<typeof GitMutationActionSchema>;

export const GitMutationResultSchema = StrictObject({
	repositoryPath: Type.String(),
	action: GitMutationActionSchema,
	message: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
	status: GitStatusSchema,
});
export type GitMutationResult = Static<typeof GitMutationResultSchema>;

export const ProjectInstructionSchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	fileName: Type.String({ minLength: 1 }),
	exists: Type.Boolean(),
	active: Type.Boolean(),
	editable: Type.Boolean(),
	content: Type.Optional(Type.String()),
	contentHash: Type.Optional(Id),
});
export type ProjectInstruction = Static<typeof ProjectInstructionSchema>;

export const SubagentConfigScopeSchema = Type.Union([Type.Literal("user"), Type.Literal("project")]);
export type SubagentConfigScope = Static<typeof SubagentConfigScopeSchema>;
export const SubagentConfigSchema = StrictObject({
	id: Type.String({ minLength: 1, maxLength: 128 }),
	name: Type.String({ minLength: 1, maxLength: 128 }),
	description: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
	scope: SubagentConfigScopeSchema,
	fileName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
	icon: Type.Optional(Id),
	provider: Type.Optional(Id),
	model: Type.Optional(Id),
	thinkingLevel: Type.Optional(ThinkingLevelSchema),
	workspaceMode: Type.Optional(SessionWorkspaceModeSchema),
	tools: Type.Optional(Type.Array(Id, { maxItems: 128 })),
	excludeTools: Type.Optional(Type.Array(Id, { maxItems: 128 })),
	skills: Type.Optional(Type.Array(Id, { maxItems: 128 })),
	tags: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 12 })),
	content: Type.String({ maxLength: 4 * 1024 * 1024 }),
	editable: Type.Boolean(),
	contentHash: Type.Optional(Id),
});
export type SubagentConfig = Static<typeof SubagentConfigSchema>;

export const HarnessIdSchema = Type.Union([
	Type.Literal("codex"),
	Type.Literal("opencode"),
	Type.Literal("claude-code"),
]);
export type HarnessId = Static<typeof HarnessIdSchema>;
export const HarnessImportScopeSchema = Type.Union([Type.Literal("user"), Type.Literal("project")]);
export type HarnessImportScope = Static<typeof HarnessImportScopeSchema>;
export const HarnessResourceTypeSchema = Type.Union([
	Type.Literal("skill"),
	Type.Literal("prompt"),
	Type.Literal("instruction"),
	Type.Literal("agent"),
	Type.Literal("reference"),
]);
export type HarnessResourceType = Static<typeof HarnessResourceTypeSchema>;
export const HarnessImportSourceSchema = StrictObject({
	id: Id,
	harness: HarnessIdSchema,
	label: Type.String({ minLength: 1, maxLength: 128 }),
	scope: HarnessImportScopeSchema,
	detected: Type.Boolean(),
	resourceCount: Type.Integer({ minimum: 0 }),
	resourceTypes: StrictObject({
		skills: Type.Integer({ minimum: 0 }),
		agents: Type.Integer({ minimum: 0 }),
		prompts: Type.Integer({ minimum: 0 }),
		instructions: Type.Integer({ minimum: 0 }),
		references: Type.Integer({ minimum: 0 }),
	}),
});
export type HarnessImportSource = Static<typeof HarnessImportSourceSchema>;
export const HarnessImportItemSchema = StrictObject({
	id: Id,
	harness: HarnessIdSchema,
	harnessLabel: Type.String({ minLength: 1, maxLength: 128 }),
	sourceScope: HarnessImportScopeSchema,
	resourceType: HarnessResourceTypeSchema,
	name: Type.String({ minLength: 1, maxLength: 4096 }),
	sourceRelativePath: Type.String({ minLength: 1, maxLength: 4096 }),
	targetRelativePath: Type.String({ minLength: 1, maxLength: 4096 }),
	description: Type.Optional(Type.String({ maxLength: 16 * 1024 })),
	referencedItemIds: Type.Optional(Type.Array(Id, { maxItems: 512 })),
	warnings: Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 32 }),
});
export type HarnessImportItem = Static<typeof HarnessImportItemSchema>;
export const HarnessImportPreviewSchema = StrictObject({
	sources: Type.Array(HarnessImportSourceSchema, { maxItems: 32 }),
	items: Type.Array(HarnessImportItemSchema, { maxItems: 10_000 }),
});
export type HarnessImportPreview = Static<typeof HarnessImportPreviewSchema>;
export const HarnessImportResultItemSchema = StrictObject({
	id: Id,
	status: Type.Union([Type.Literal("imported"), Type.Literal("skipped"), Type.Literal("failed")]),
	message: Type.Optional(Type.String({ maxLength: 4096 })),
});
export type HarnessImportResultItem = Static<typeof HarnessImportResultItemSchema>;
export const HarnessImportResultSchema = StrictObject({
	imported: Type.Integer({ minimum: 0 }),
	skipped: Type.Integer({ minimum: 0 }),
	failed: Type.Integer({ minimum: 0 }),
	items: Type.Array(HarnessImportResultItemSchema, { maxItems: 10_000 }),
	backupPath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
});
export type HarnessImportResult = Static<typeof HarnessImportResultSchema>;

export const HostDirectoryEntrySchema = StrictObject({
	name: Type.String({ minLength: 1 }),
	path: Type.String({ minLength: 1 }),
	hidden: Type.Boolean(),
});
export type HostDirectoryEntry = Static<typeof HostDirectoryEntrySchema>;

export const HostDirectoryListingSchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	home: Type.String({ minLength: 1 }),
	parent: Type.Optional(Type.String({ minLength: 1 })),
	drives: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	entries: Type.Array(HostDirectoryEntrySchema),
});
export type HostDirectoryListing = Static<typeof HostDirectoryListingSchema>;

export const ProjectDirectoryListingSchema = StrictObject({
	path: Type.String(),
	parent: Type.Optional(Type.String()),
	home: Type.Literal(""),
	entries: Type.Array(
		StrictObject({
			name: Type.String({ minLength: 1 }),
			path: Type.String(),
			hidden: Type.Boolean(),
			kind: Type.Union([Type.Literal("file"), Type.Literal("directory")]),
		}),
	),
});
export type ProjectDirectoryListing = Static<typeof ProjectDirectoryListingSchema>;

export const ProjectFileChunkSchema = StrictObject({
	...ContentChunkSchema.properties,
	name: Type.String({ minLength: 1 }),
	contentVersion: Id,
});
export type ProjectFileChunk = Static<typeof ProjectFileChunkSchema>;

export const ProjectUploadSchema = StrictObject({
	uploadId: Id,
	path: Type.String({ minLength: 1 }),
	byteLength: Type.Integer({ minimum: 0 }),
});
export type ProjectUpload = Static<typeof ProjectUploadSchema>;

export const CompletionItemSchema = StrictObject({
	value: Type.String({ minLength: 1 }),
	label: Type.String({ minLength: 1 }),
	description: Type.Optional(Type.String()),
	kind: Type.Union([
		Type.Literal("file"),
		Type.Literal("directory"),
		Type.Literal("skill"),
		Type.Literal("agent"),
		Type.Literal("prompt"),
		Type.Literal("extension"),
		Type.Literal("command"),
	]),
});
export type CompletionItem = Static<typeof CompletionItemSchema>;

export const CompletionResultSchema = StrictObject({
	prefixStart: Type.Integer({ minimum: 0 }),
	prefixEnd: Type.Integer({ minimum: 0 }),
	items: Type.Array(CompletionItemSchema),
});
export type CompletionResult = Static<typeof CompletionResultSchema>;

export const ProjectResourceSchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	displayPath: Type.String({ minLength: 1 }),
	kind: Type.Union([Type.Literal("text"), Type.Literal("image"), Type.Literal("binary")]),
	mimeType: Type.String({ minLength: 1 }),
	byteLength: Type.Integer({ minimum: 0 }),
	contentVersion: Type.Optional(Id),
	line: Type.Optional(Type.Integer({ minimum: 1 })),
	column: Type.Optional(Type.Integer({ minimum: 1 })),
	accessToken: Type.Optional(Id),
});
export type ProjectResource = Static<typeof ProjectResourceSchema>;

export const ProjectResourcePreviewSchema = Type.Union([
	StrictObject({ notModified: Type.Literal(true), resource: ProjectResourceSchema }),
	StrictObject({ notModified: Type.Literal(false), resource: ProjectResourceSchema, data: Type.String() }),
]);
export type ProjectResourcePreview = Static<typeof ProjectResourcePreviewSchema>;

export const ProjectFileSaveResultSchema = StrictObject({
	path: Type.String({ minLength: 1 }),
	mimeType: Type.String({ minLength: 1 }),
	byteLength: Type.Integer({ minimum: 0 }),
	contentHash: Id,
	contentVersion: Id,
});
export type ProjectFileSaveResult = Static<typeof ProjectFileSaveResultSchema>;

export const SettingKindSchema = Type.Union([
	Type.Literal("boolean"),
	Type.Literal("enum"),
	Type.Literal("integer"),
	Type.Literal("string"),
]);
export const SettingValueSchema = Type.Union([Type.Boolean(), Type.Integer(), Type.String()]);
export const SettingSummarySchema = StrictObject({
	id: Id,
	label: Type.String({ minLength: 1, maxLength: 4096 }),
	description: Type.Optional(Type.String({ maxLength: 16 * 1024 })),
	kind: SettingKindSchema,
	value: SettingValueSchema,
	displayValue: Type.String({ minLength: 1, maxLength: 4096 }),
	options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 1000 })),
	optionLabels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 1000 })),
	minimum: Type.Optional(Type.Integer()),
	maximum: Type.Optional(Type.Integer()),
	scope: Type.Union([Type.Literal("global"), Type.Literal("project")]),
	readOnly: Type.Boolean(),
	restartRequired: Type.Boolean(),
});
export type SettingSummary = Static<typeof SettingSummarySchema>;

export const ProjectTrustCollaborationInheritanceSchema = StrictObject({
	enabled: Type.Boolean(),
	inherited: Type.Boolean(),
	sourceCwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	reason: Type.Optional(Type.String({ minLength: 1, maxLength: 16 * 1024 })),
});
export const ProjectTrustSchema = StrictObject({
	cwd: Type.String({ minLength: 1, maxLength: 4096 }),
	trusted: Type.Union([Type.Boolean(), Type.Null()]),
	reason: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
	resourceRisk: Type.Boolean(),
	collaborationInheritance: Type.Optional(ProjectTrustCollaborationInheritanceSchema),
});
export type ProjectTrust = Static<typeof ProjectTrustSchema>;

export const PackageScopeSchema = Type.Union([Type.Literal("user"), Type.Literal("project")]);
export const PackageSummarySchema = StrictObject({
	source: Type.String({ minLength: 1, maxLength: 4096 }),
	scope: PackageScopeSchema,
	filtered: Type.Boolean(),
	installedPath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
});
export type PackageSummary = Static<typeof PackageSummarySchema>;

export const SessionTreeNodeSchema = StrictObject({
	id: Id,
	parentId: Type.Union([Id, Type.Null()]),
	kind: Type.String({ minLength: 1, maxLength: 256 }),
	label: Type.Optional(Type.String({ maxLength: 16 * 1024 })),
	timestamp: Type.String({ minLength: 1, maxLength: 4096 }),
	preview: Type.String({ maxLength: 4096 }),
	isLeaf: Type.Boolean(),
	depth: Type.Integer({ minimum: 0 }),
});
export type SessionTreeNode = Static<typeof SessionTreeNodeSchema>;

export const SubagentSnapshotSchema = StrictObject({
	runId: Id,
	agentId: Id,
	agent: Type.String({ minLength: 1, maxLength: 4096 }),
	agentSource: Type.Union([
		Type.Literal("builtin"),
		Type.Literal("user"),
		Type.Literal("project"),
		Type.Literal("unknown"),
	]),
	task: WorkspaceText,
	state: Type.Union([
		Type.Literal("queued"),
		Type.Literal("running"),
		Type.Literal("waiting"),
		Type.Literal("succeeded"),
		Type.Literal("failed"),
		Type.Literal("cancelled"),
	]),
	currentAction: Type.Optional(Type.String({ maxLength: 16 * 1024 })),
	startedAt: Type.Integer({ minimum: 0 }),
	updatedAt: Type.Integer({ minimum: 0 }),
	elapsedMs: Type.Integer({ minimum: 0 }),
	controllable: Type.Boolean(),
	session: Type.Optional(
		StrictObject({
			version: Type.Literal(1),
			sessionId: Id,
			sessionFile: Type.String({ minLength: 1, maxLength: 4096 }),
			parentSessionFile: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
			cwd: Type.String({ minLength: 1, maxLength: 4096 }),
			createdAt: Type.Integer({ minimum: 0 }),
		}),
	),
});
export type SubagentSnapshot = Static<typeof SubagentSnapshotSchema>;

export const AboutResultSchema = StrictObject({
	productName: Type.String({ minLength: 1 }),
	productVersion: Type.String({ minLength: 1 }),
	piVersion: Type.String({ minLength: 1 }),
	hostVersion: Type.String({ minLength: 1 }),
	protocolVersion: Type.Integer({ minimum: 0 }),
	releaseRepository: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
	agentDir: Type.String({ minLength: 1 }),
	sessionsDir: Type.String({ minLength: 1 }),
	configDirName: Type.String({ minLength: 1 }),
});

export const ListSkillsResultSchema = StrictObject({
	skills: Type.Array(SkillSummarySchema, { maxItems: 10_000 }),
	diagnostics: JsonValueSchema,
});
export const ListHarnessImportsResultSchema = HarnessImportPreviewSchema;
export const ImportHarnessResourcesResultSchema = HarnessImportResultSchema;
export const SetSkillEnabledResultSchema = StrictObject({
	skills: Type.Array(SkillSummarySchema, { maxItems: 10_000 }),
	diagnostics: JsonValueSchema,
	path: Type.String({ minLength: 1, maxLength: 4096 }),
	scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
	enabled: Type.Boolean(),
});
export const ListProjectInstructionsResultSchema = Type.Array(ProjectInstructionSchema, { maxItems: 32 });
export const SaveProjectInstructionResultSchema = ListProjectInstructionsResultSchema;
export const ListHostInstructionsResultSchema = Type.Array(ProjectInstructionSchema, { maxItems: 32 });
export const SaveHostInstructionResultSchema = ListHostInstructionsResultSchema;
export const ListSubagentConfigsResultSchema = StrictObject({
	subagents: Type.Array(SubagentConfigSchema, { maxItems: 1_000 }),
	tools: Type.Array(StrictObject({ name: Id, description: Type.String() }), { maxItems: 512 }),
});
export const SaveSubagentConfigResultSchema = Type.Array(SubagentConfigSchema, { maxItems: 1_000 });
export const DeleteSubagentConfigResultSchema = SaveSubagentConfigResultSchema;
export const UpdateStatusSchema = StrictObject({
	currentVersion: Type.String({ minLength: 1, maxLength: 4096 }),
	checkedAt: Type.Integer({ minimum: 0 }),
	repository: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]),
	installEnabled: Type.Boolean(),
	installBlockedReason: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
	status: Type.Union([
		Type.Literal("available"),
		Type.Literal("current"),
		Type.Literal("unavailable"),
		Type.Literal("offline"),
	]),
	latestVersion: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]),
	packageName: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()])),
	note: Type.Optional(Type.Union([Type.String({ maxLength: 16 * 1024 }), Type.Null()])),
	url: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()])),
});
export const GetGitStatusResultSchema = GitStatusSchema;
export const GetGitDiffResultSchema = GitDiffSchema;
export const GetGitStatsResultSchema = GitStatsSchema;
export const GetGitBranchesResultSchema = GitBranchesSchema;
export const GetGitHistoryResultSchema = GitHistorySchema;
export const GetGitCommitResultSchema = GitCommitSchema;
export const MutateGitResultSchema = GitMutationResultSchema;
export const SaveProjectFileResultSchema = ProjectFileSaveResultSchema;
export const CheckForUpdatesResultSchema = UpdateStatusSchema;
export const GetCompletionsResultSchema = CompletionResultSchema;
export const ListSettingsResultSchema = Type.Array(SettingSummarySchema, { maxItems: 1000 });
export const SetSettingResultSchema = StrictObject({ setting: SettingSummarySchema, requiresRestart: Type.Boolean() });
export const ListModelsResultSchema = Type.Array(ModelSummarySchema, { maxItems: 10_000 });
export const ListModelProvidersResultSchema = Type.Array(ModelProviderSummarySchema, { maxItems: 1_000 });
export const ListModelOptionsResultSchema = ModelOptionsSchema;
export const ImageModelSettingsResultSchema = StrictObject({
	imageModelProviders: Type.Optional(ImageModelSettingsSchema),
});
export const TestModelProviderResultSchema = StrictObject({
	ok: Type.Boolean(),
	modelCount: Type.Integer({ minimum: 0 }),
	models: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 20 }),
	url: Type.Optional(Type.String({ minLength: 1, maxLength: 16 * 1024 })),
	error: Type.Optional(Type.String({ maxLength: 16 * 1024 })),
});
export type TestModelProviderResult = Static<typeof TestModelProviderResultSchema>;
export const DeleteSessionsResultSchema = StrictObject({
	deletedPaths: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 10_000 }),
	failures: Type.Array(
		StrictObject({
			sessionPath: Type.String({ minLength: 1, maxLength: 4096 }),
			code: Type.String({ minLength: 1, maxLength: 4096 }),
			message: Type.String({ maxLength: 16 * 1024 }),
			retryable: Type.Optional(Type.Boolean()),
		}),
		{ maxItems: 10_000 },
	),
});
export const SetSessionModelResultSchema = SessionStateSnapshotSchema;
export const SetSessionThinkingResultSchema = SessionStateSnapshotSchema;
export const SetSessionFastModeResultSchema = SessionStateSnapshotSchema;
export const CycleSessionModelResultSchema = StrictObject({
	snapshot: SessionStateSnapshotSchema,
	changed: Type.Boolean(),
	isScoped: Type.Boolean(),
});
export const CycleSessionThinkingResultSchema = StrictObject({
	snapshot: SessionStateSnapshotSchema,
	changed: Type.Boolean(),
	supported: Type.Boolean(),
});
export const ReloadResourcesResultSchema = SessionStateSnapshotSchema;
const SessionInfoCountSchema = Type.Integer({ minimum: 0 });
export const SessionInfoResultSchema = StrictObject({
	name: Type.Union([Type.String({ maxLength: 16 * 1024 }), Type.Null()]),
	sessionFile: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]),
	sessionId: Id,
	messages: StrictObject({
		total: SessionInfoCountSchema,
		user: SessionInfoCountSchema,
		agent: SessionInfoCountSchema,
		toolCalls: SessionInfoCountSchema,
		toolResults: SessionInfoCountSchema,
	}),
	tokens: SessionUsageTokensSchema,
	cost: Type.Number({ minimum: 0 }),
	usageBreakdown: Type.Array(
		StrictObject({
			key: Type.String({ minLength: 1, maxLength: 4096 }),
			cost: Type.Number({ minimum: 0 }),
			tokens: SessionInfoCountSchema,
		}),
		{ maxItems: 10_000 },
	),
	cacheWaste: StrictObject({
		missedTokens: SessionInfoCountSchema,
		missedCost: Type.Number({ minimum: 0 }),
		missCount: SessionInfoCountSchema,
	}),
});
export type SessionInfoResult = Static<typeof SessionInfoResultSchema>;
export const ForkMessageSchema = StrictObject({
	entryId: Id,
	text: WorkspaceText,
});
export const ListForkMessagesResultSchema = Type.Array(ForkMessageSchema, { maxItems: 10_000 });
export const ForkSessionResultSchema = StrictObject({
	lease: StrictObject({
		leaseId: Id,
		leaseGeneration: Type.Integer({ minimum: 1 }),
		sessionPath: Type.String({ minLength: 1 }),
		clientInstanceId: Id,
		createdAt: Type.Integer({ minimum: 0 }),
		updatedAt: Type.Integer({ minimum: 0 }),
	}),
	snapshot: SessionStateSnapshotSchema,
	selectedText: Type.Optional(WorkspaceText),
});
export const LoginModelProviderResultSchema = ListModelsResultSchema;
export const LogoutModelProviderResultSchema = ListModelsResultSchema;
export const GetProjectTrustResultSchema = ProjectTrustSchema;
export const SetProjectTrustResultSchema = ProjectTrustSchema;
export const ListPackagesResultSchema = Type.Array(PackageSummarySchema, { maxItems: 1000 });
export const PackageMutationResultSchema = StrictObject({
	changed: Type.Boolean(),
	message: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
	source: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	scope: Type.Optional(PackageScopeSchema),
	packages: Type.Array(PackageSummarySchema, { maxItems: 1000 }),
});
export const SessionTreeResultSchema = Type.Array(SessionTreeNodeSchema, { maxItems: 10_000 });
export const SetEntryLabelResultSchema = StrictObject({ changed: Type.Boolean() });
export const NavigateSessionTreeResultSchema = StrictObject({
	editorText: Type.Optional(WorkspaceText),
	cancelled: Type.Boolean(),
	newLeafId: Type.Optional(Id),
});
export const ListSubagentsResultSchema = Type.Array(SubagentSnapshotSchema, { maxItems: 1000 });
export const ReadSubagentResultSchema = StrictObject({
	transcript: Type.Optional(SubagentSnapshotSchema),
	live: Type.Optional(SubagentSnapshotSchema),
});
export const SubagentMutationResultSchema = StrictObject({
	changed: Type.Boolean(),
	message: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
});
export const ClipboardReadResultSchema = StrictObject({
	capability: Type.Boolean(),
	text: Type.Optional(WorkspaceText),
});
export const ClipboardWriteResultSchema = StrictObject({ capability: Type.Boolean(), changed: Type.Boolean() });
export const CopyLastAssistantMessageResultSchema = StrictObject({
	capability: Type.Boolean(),
	copied: Type.Boolean(),
});
export const ExportSessionResultSchema = StrictObject({
	path: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
});

export const RichTextMessageTypeSchema = Type.Union([
	Type.Literal("user"),
	Type.Literal("assistant"),
	Type.Literal("custom"),
	Type.Literal("summary"),
]);
export type RichTextMessageType = Static<typeof RichTextMessageTypeSchema>;

export const RenderRichTextResultSchema = StrictObject({
	lines: Type.Array(Type.String({ maxLength: 1024 * 1024 }), { maxItems: 5000 }),
	contentHash: Id,
});
export type RenderRichTextResult = Static<typeof RenderRichTextResultSchema>;

export const CHANGELOG_MAX_LINES = 20_000;
export const ChangelogResultSchema = StrictObject({
	lines: Type.Array(Type.String({ maxLength: 1024 * 1024 }), { maxItems: CHANGELOG_MAX_LINES }),
	contentHash: Id,
});
export type ChangelogResult = Static<typeof ChangelogResultSchema>;

export const ReadImageContentResultSchema = StrictObject({
	contentRef: Id,
	mimeType: Type.String({ minLength: 1, maxLength: 256 }),
	byteLength: Type.Integer({ minimum: 0, maximum: 4 * 1024 * 1024 }),
	data: Type.String({ maxLength: 6 * 1024 * 1024 }),
});
export type ReadImageContentResult = Static<typeof ReadImageContentResultSchema>;

export const ReadProjectImageResultSchema = StrictObject({
	mimeType: Type.Union([
		Type.Literal("image/png"),
		Type.Literal("image/jpeg"),
		Type.Literal("image/webp"),
		Type.Literal("image/gif"),
	]),
	base64: Type.String({ maxLength: 6 * 1024 * 1024 }),
	byteLength: Type.Integer({ minimum: 0, maximum: 4 * 1024 * 1024 }),
	contentHash: Id,
});
export type ReadProjectImageResult = Static<typeof ReadProjectImageResultSchema>;

export const ClipboardImageReadResultSchema = StrictObject({
	capability: Type.Boolean(),
	available: Type.Boolean(),
	mimeType: Type.Optional(
		Type.Union([
			Type.Literal("image/png"),
			Type.Literal("image/jpeg"),
			Type.Literal("image/webp"),
			Type.Literal("image/gif"),
		]),
	),
	data: Type.Optional(Type.String({ maxLength: 6 * 1024 * 1024 })),
	byteLength: Type.Optional(Type.Integer({ minimum: 0, maximum: 4 * 1024 * 1024 })),
	contentHash: Type.Optional(Id),
});
export type ClipboardImageReadResult = Static<typeof ClipboardImageReadResultSchema>;

export const WorkspaceCommandResultSchemas = {
	session_workspaces: SessionWorkspacesResultSchema,
	session_accept_result: SessionCollaborationResultSchema,
	list_skills: ListSkillsResultSchema,
	list_harness_imports: ListHarnessImportsResultSchema,
	import_harness_resources: ImportHarnessResourcesResultSchema,
	set_skill_enabled: SetSkillEnabledResultSchema,
	list_project_instructions: ListProjectInstructionsResultSchema,
	save_project_instruction: SaveProjectInstructionResultSchema,
	list_host_instructions: ListHostInstructionsResultSchema,
	save_host_instruction: SaveHostInstructionResultSchema,
	list_subagent_configs: ListSubagentConfigsResultSchema,
	save_subagent_config: SaveSubagentConfigResultSchema,
	delete_subagent_config: DeleteSubagentConfigResultSchema,
	get_git_status: GetGitStatusResultSchema,
	get_git_diff: GetGitDiffResultSchema,
	get_git_stats: GetGitStatsResultSchema,
	get_git_branches: GetGitBranchesResultSchema,
	get_git_history: GetGitHistoryResultSchema,
	get_git_commit: GetGitCommitResultSchema,
	mutate_git: MutateGitResultSchema,
	save_project_file: SaveProjectFileResultSchema,
	list_project_files: ProjectDirectoryListingSchema,
	read_project_resource_preview: ProjectResourcePreviewSchema,
	rename_project_file: StrictObject({ path: Type.String({ minLength: 1 }) }),
	delete_project_files: StrictObject({ paths: Type.Array(Type.String({ minLength: 1 })) }),
	archive_project_files: StrictObject({
		path: Type.String({ minLength: 1 }),
		entryCount: Type.Integer({ minimum: 1 }),
	}),
	read_project_file_chunk: ProjectFileChunkSchema,
	start_project_upload: ProjectUploadSchema,
	write_project_upload: ProjectUploadSchema,
	cancel_project_upload: StrictObject({ cancelled: Type.Boolean() }),
	watch_project_files: StrictObject({ watching: Type.Boolean() }),
	unwatch_project_files: StrictObject({ watching: Type.Boolean() }),
	get_completions: GetCompletionsResultSchema,
	check_for_updates: CheckForUpdatesResultSchema,
	list_settings: ListSettingsResultSchema,
	set_setting: SetSettingResultSchema,
	list_models: ListModelsResultSchema,
	list_model_providers: ListModelProvidersResultSchema,
	list_model_options: ListModelOptionsResultSchema,
	get_image_model_settings: ImageModelSettingsResultSchema,
	set_image_model_settings: ImageModelSettingsResultSchema,
	delete_sessions: DeleteSessionsResultSchema,
	test_model_provider: TestModelProviderResultSchema,
	sync_model_provider: ListModelsResultSchema,
	remove_model_provider: ListModelProvidersResultSchema,
	set_provider_model_enabled: ListModelsResultSchema,
	set_session_model: SetSessionModelResultSchema,
	set_session_thinking: SetSessionThinkingResultSchema,
	set_session_fast_mode: SetSessionFastModeResultSchema,
	cycle_session_model: CycleSessionModelResultSchema,
	cycle_session_thinking: CycleSessionThinkingResultSchema,
	reload_resources: ReloadResourcesResultSchema,
	get_session_info: SessionInfoResultSchema,
	list_fork_messages: ListForkMessagesResultSchema,
	fork_session: ForkSessionResultSchema,
	login_model_provider: LoginModelProviderResultSchema,
	logout_model_provider: LogoutModelProviderResultSchema,
	get_project_trust: GetProjectTrustResultSchema,
	set_project_trust: SetProjectTrustResultSchema,
	list_packages: ListPackagesResultSchema,
	install_package: PackageMutationResultSchema,
	remove_package: PackageMutationResultSchema,
	update_packages: PackageMutationResultSchema,
	get_session_tree: SessionTreeResultSchema,
	set_entry_label: SetEntryLabelResultSchema,
	navigate_session_tree: NavigateSessionTreeResultSchema,
	list_subagents: ListSubagentsResultSchema,
	read_subagent: ReadSubagentResultSchema,
	abort_subagent: SubagentMutationResultSchema,
	continue_subagent: SubagentMutationResultSchema,
	read_clipboard_text: ClipboardReadResultSchema,
	read_clipboard_image: ClipboardImageReadResultSchema,
	read_project_image: ReadProjectImageResultSchema,
	write_clipboard_text: ClipboardWriteResultSchema,
	copy_last_assistant_message: CopyLastAssistantMessageResultSchema,
	export_session: ExportSessionResultSchema,
	get_changelog: ChangelogResultSchema,
	render_rich_text: RenderRichTextResultSchema,
	read_image_content: ReadImageContentResultSchema,
	get_about: AboutResultSchema,
	get_diagnostics: DiagnosticsSchema,
} as const;

const workspaceResultValidators = new Map<keyof typeof WorkspaceCommandResultSchemas, ReturnType<typeof Compile>>();

export function assertWorkspaceCommandResult(
	command: keyof typeof WorkspaceCommandResultSchemas,
	value: unknown,
): void {
	let validator = workspaceResultValidators.get(command);
	if (!validator) {
		validator = Compile(WorkspaceCommandResultSchemas[command]);
		workspaceResultValidators.set(command, validator);
	}
	if (!validator.Check(value)) {
		throw Object.assign(new Error(`命令 ${command} 返回了不符合协议的结果`), { code: "invalid_command_result" });
	}
}

export const ImageInputSchema = StrictObject({
	data: Type.String(),
	mimeType: Type.String({ minLength: 1 }),
	displayOnly: Type.Optional(Type.Boolean()),
});
export type ImageInput = Static<typeof ImageInputSchema>;
export const StartupPromptSchema = StrictObject({
	text: Type.String({ maxLength: 16 * 1024 * 1024 }),
	images: Type.Optional(Type.Array(ImageInputSchema, { maxItems: 32 })),
});
export type StartupPrompt = Static<typeof StartupPromptSchema>;
export const StartupInputSchema = StrictObject({
	batchId: Id,
	prompts: Type.Array(StartupPromptSchema, { minItems: 1, maxItems: 1000 }),
});
export type StartupInput = Static<typeof StartupInputSchema>;

export const CommandSchema = Type.Union([
	StrictObject({ command: Type.Literal("get_snapshot") }),
	StrictObject({
		command: Type.Literal("list_sessions"),
		cwd: Type.String({ minLength: 1 }),
		query: Type.Optional(Type.String()),
		metadataOnly: Type.Optional(Type.Boolean()),
	}),
	StrictObject({
		command: Type.Literal("session_workspaces"),
		cwd: Type.String({ minLength: 1 }),
		action: Type.Union([Type.Literal("preview"), Type.Literal("cleanup")]),
		sessionIds: Type.Optional(Type.Array(Id)),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("session_accept_result"),
		cwd: Type.String({ minLength: 1 }),
		sessionId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("list_project_sessions"),
		cwd: Type.String({ minLength: 1 }),
	}),
	StrictObject({
		command: Type.Literal("room_create"),
		cwd: Type.String({ minLength: 1 }),
		ownerSessionId: Id,
		title: Type.Optional(Type.String({ maxLength: 256 })),
		mode: Type.Optional(Type.Union([Type.Literal("direct"), Type.Literal("group")])),
	}),
	StrictObject({
		command: Type.Literal("room_list"),
		cwd: Type.String({ minLength: 1 }),
		sessionId: Id,
	}),
	StrictObject({
		command: Type.Literal("room_project_list"),
		cwd: Type.String({ minLength: 1 }),
	}),
	StrictObject({
		command: Type.Literal("room_join"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		sessionId: Id,
		nickname: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		profileId: Type.Optional(Id),
		profileName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		profileIcon: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	}),
	StrictObject({
		command: Type.Literal("room_leave"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		sessionId: Id,
	}),
	StrictObject({
		command: Type.Literal("room_member_rename"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		sessionId: Id,
		nickname: Type.String({ minLength: 1, maxLength: 128 }),
	}),
	StrictObject({
		command: Type.Literal("room_send"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		senderSessionId: Id,
		senderType: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("user")])),
		route: Type.Union([Type.Literal("direct"), Type.Literal("broadcast"), Type.Literal("one_of_us")]),
		targetSessionIds: Type.Optional(Type.Array(Id, { maxItems: 32 })),
		kind: Type.Optional(
			Type.Union([
				Type.Literal("task"),
				Type.Literal("message"),
				Type.Literal("question"),
				Type.Literal("answer"),
				Type.Literal("status"),
				Type.Literal("result"),
				Type.Literal("system"),
			]),
		),
		body: Type.String({ minLength: 1, maxLength: 64 * 1024 }),
		attachments: Type.Optional(
			Type.Array(
				StrictObject({
					path: Type.String({ minLength: 1, maxLength: 4096 }),
					filename: Type.String({ minLength: 1, maxLength: 4096 }),
					mimeType: Type.String({ minLength: 1, maxLength: 256 }),
				}),
				{ maxItems: 32 },
			),
		),
		taskId: Type.Optional(Id),
		capabilities: Type.Optional(RoomCapabilityLeaseSchema),
		replyToMessageId: Type.Optional(Id),
		basedOnSeq: Type.Optional(Type.Integer({ minimum: 0 })),
		idempotencyKey: Type.Optional(Id),
	}),
	StrictObject({
		command: Type.Literal("room_read"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		sessionId: Id,
		afterSeq: Type.Optional(Type.Integer({ minimum: 0 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
		markRead: Type.Optional(Type.Boolean()),
	}),
	StrictObject({
		command: Type.Literal("room_task_create"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		sessionId: Id,
		title: Type.String({ minLength: 1, maxLength: 200 }),
		description: Type.Optional(Type.String({ maxLength: 8000 })),
		workspaceMode: Type.Optional(SessionWorkspaceModeSchema),
	}),
	StrictObject({
		command: Type.Literal("room_task_list"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		sessionId: Id,
	}),
	StrictObject({
		command: Type.Literal("room_task_claim"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		taskId: Id,
		sessionId: Id,
	}),
	StrictObject({
		command: Type.Literal("room_task_edit"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		taskId: Id,
		sessionId: Id,
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		description: Type.Optional(Type.String({ maxLength: 8000 })),
		assigneeSessionId: Type.Optional(Type.Union([Id, Type.Null()])),
	}),
	StrictObject({
		command: Type.Literal("room_task_comment"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		taskId: Id,
		sessionId: Id,
		body: Type.String({ minLength: 1, maxLength: 8000 }),
	}),
	StrictObject({
		command: Type.Literal("room_task_update"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		taskId: Id,
		sessionId: Id,
		status: Type.Union([Type.Literal("todo"), Type.Literal("doing"), Type.Literal("blocked"), Type.Literal("done")]),
		note: Type.Optional(Type.String({ maxLength: 8000 })),
	}),
	StrictObject({
		command: Type.Literal("read_transcript"),
		sessionPath: Type.String({ minLength: 1 }),
		cursor: Type.Optional(Id),
		limit: Type.Integer({ minimum: 1, maximum: MAX_TRANSCRIPT_PAGE_SIZE }),
		context: Type.Optional(TranscriptRequestContextSchema),
	}),
	StrictObject({
		command: Type.Literal("search_transcript"),
		sessionPath: Type.String({ minLength: 1 }),
		query: Type.String({ minLength: 1 }),
		cursor: Type.Optional(Id),
		limit: Type.Integer({ minimum: 1, maximum: MAX_TRANSCRIPT_SEARCH_LIMIT }),
	}),
	StrictObject({
		command: Type.Literal("create_session"),
		cwd: Type.String({ minLength: 1 }),
		deferActivation: Type.Optional(Type.Boolean()),
		profileId: Type.Optional(Id),
		roomAgent: Type.Optional(Type.Boolean()),
		suppressInfoNotifications: Type.Optional(Type.Boolean()),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("acquire_session"),
		sessionPath: Type.String({ minLength: 1 }),
		deferActivation: Type.Optional(Type.Boolean()),
		clientInstanceId: Id,
	}),
	StrictObject({ command: Type.Literal("inspect_session"), sessionPath: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("release_session"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
	}),
	StrictObject({
		command: Type.Literal("prompt"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		text: Type.String(),
		images: Type.Optional(Type.Array(ImageInputSchema)),
	}),
	StrictObject({
		command: Type.Literal("steer"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		text: Type.String(),
		images: Type.Optional(Type.Array(ImageInputSchema)),
		queueId: Type.Optional(Id),
	}),
	StrictObject({
		command: Type.Literal("follow_up"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		text: Type.String(),
		images: Type.Optional(Type.Array(ImageInputSchema)),
		queueId: Type.Optional(Id),
	}),
	StrictObject({
		command: Type.Literal("queue_action"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		queueId: Id,
		action: Type.Union([Type.Literal("remove"), Type.Literal("steer")]),
	}),
	StrictObject({
		command: Type.Literal("clear_queue"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("compact"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		customInstructions: Type.Optional(Type.String({ maxLength: 64 * 1024 })),
	}),
	StrictObject({
		command: Type.Literal("export_session"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		outputPath: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
	}),
	StrictObject({
		command: Type.Literal("import_session"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		inputPath: Type.String({ minLength: 1, maxLength: 4096 }),
		cwdOverride: Type.Optional(Type.String({ minLength: 1, maxLength: 16 * 1024 })),
	}),
	StrictObject({
		command: Type.Literal("share_session"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("run_bash"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		commandText: Type.String({ minLength: 1, maxLength: 64 * 1024 }),
		excludeFromContext: Type.Boolean(),
	}),
	StrictObject({ command: Type.Literal("abort_operation"), operationId: Id, leaseId: Id }),
	StrictObject({ command: Type.Literal("stop_session"), sessionId: Id }),
	StrictObject({ command: Type.Literal("get_operation"), operationId: Id }),
	StrictObject({
		command: Type.Literal("list_operations"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
	}),
	StrictObject({ command: Type.Literal("list_models") }),
	StrictObject({ command: Type.Literal("list_model_providers") }),
	StrictObject({ command: Type.Literal("get_image_model_settings") }),
	StrictObject({
		command: Type.Literal("set_image_model_settings"),
		providers: Type.Record(Id, Id),
		profiles: ImageProfiles,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("list_model_options"),
		includeProviders: Type.Optional(Type.Array(Id, { maxItems: 1_000 })),
	}),
	StrictObject({
		command: Type.Literal("add_model_provider"),
		provider: Id,
		name: Type.Optional(Type.String({ minLength: 1 })),
		baseUrl: Type.String({ minLength: 1 }),
		api: Type.String({ minLength: 1 }),
		apiKey: Type.Optional(Type.String({ minLength: 1 })),
		catalogProvider: Type.Optional(Id),
		clearCatalogProvider: Type.Optional(Type.Boolean()),
		nativeSteering: Type.Optional(NativeSteeringModeSchema),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("test_model_provider"),
		provider: Id,
		baseUrl: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
		api: Type.String({ minLength: 1, maxLength: 4096 }),
		apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 16 * 1024 })),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("sync_model_provider"),
		provider: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("remove_model_provider"),
		provider: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("set_provider_model_enabled"),
		provider: Id,
		id: Id,
		enabled: Type.Boolean(),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("add_provider_model"),
		provider: Id,
		id: Id,
		previousId: Type.Optional(Id),
		name: Type.Optional(Type.String({ minLength: 1 })),
		api: Type.Optional(Type.String({ minLength: 1 })),
		baseUrl: Type.Optional(Type.String({ minLength: 1 })),
		reasoning: Type.Boolean(),
		fastModeSupported: Type.Optional(Type.Boolean()),
		nativeSteering: Type.Optional(NativeSteeringSettingSchema),
		thinkingLevelMap: Type.Optional(ModelThinkingLevelMapSchema),
		resetOverride: Type.Optional(Type.Boolean()),
		input: Type.Array(ModelInputSchema, { minItems: 1 }),
		contextWindows: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { uniqueItems: true })),
		contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
		maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("login_model_provider"),
		provider: Id,
		authType: AuthTypeSchema,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("logout_model_provider"),
		provider: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("rename_session"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		name: Type.String(),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("set_session_model"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		model: ModelRefSchema,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("set_session_thinking"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		level: ThinkingLevelSchema,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("set_session_fast_mode"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		enabled: Type.Boolean(),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("cycle_session_model"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		direction: Type.Union([Type.Literal("forward"), Type.Literal("backward")]),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("cycle_session_thinking"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("reload_resources"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("fork_session"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		entryId: Id,
		position: Type.Optional(Type.Union([Type.Literal("before"), Type.Literal("at")])),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("delete_session"),
		cwd: Type.String({ minLength: 1 }),
		sessionPath: Type.String({ minLength: 1 }),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("delete_sessions"),
		items: Type.Array(
			StrictObject({
				cwd: Type.String({ minLength: 1 }),
				sessionPath: Type.String({ minLength: 1 }),
			}),
			{ minItems: 1, maxItems: 10_000 },
		),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("list_skills"), cwd: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("list_harness_imports"),
		cwd: Type.String({ minLength: 1 }),
	}),
	StrictObject({
		command: Type.Literal("import_harness_resources"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1 }),
		itemIds: Type.Array(Id, { maxItems: 10_000 }),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("set_skill_enabled"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1 }),
		path: Type.String({ minLength: 1 }),
		scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
		enabled: Type.Boolean(),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("list_project_instructions"), cwd: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("save_project_instruction"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1 }),
		fileName: Type.Union([Type.Literal("AGENTS.md"), Type.Literal("AGENTS.override.md")]),
		content: Type.String(),
		expectedHash: Type.Optional(Id),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("list_host_instructions") }),
	StrictObject({
		command: Type.Literal("save_host_instruction"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		fileName: Type.Union([Type.Literal("AGENTS.md"), Type.Literal("AGENTS.override.md")]),
		content: Type.String(),
		expectedHash: Type.Optional(Id),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("list_subagent_configs"), cwd: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("save_subagent_config"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1 }),
		scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
		id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		name: Type.String({ minLength: 1, maxLength: 128 }),
		description: Type.String({ minLength: 1, maxLength: 16 * 1024 }),
		icon: Type.Optional(Id),
		provider: Type.Optional(Id),
		model: Type.Optional(Id),
		thinkingLevel: Type.Optional(ThinkingLevelSchema),
		workspaceMode: Type.Optional(SessionWorkspaceModeSchema),
		tools: Type.Optional(Type.Array(Id, { maxItems: 128 })),
		excludeTools: Type.Optional(Type.Array(Id, { maxItems: 128 })),
		skills: Type.Optional(Type.Array(Id, { maxItems: 128 })),
		tags: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 12 })),
		content: Type.String({ maxLength: 4 * 1024 * 1024 }),
		expectedHash: Type.Optional(Id),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("delete_subagent_config"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1 }),
		scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
		id: Type.String({ minLength: 1, maxLength: 128 }),
		expectedHash: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("list_directories"), path: Type.Optional(Type.String({ minLength: 1 })) }),
	StrictObject({
		command: Type.Literal("get_completions"),
		cwd: Type.String({ minLength: 1 }),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		text: Type.String(),
		cursor: Type.Integer({ minimum: 0 }),
	}),
	StrictObject({ command: Type.Literal("get_about") }),
	StrictObject({
		command: Type.Literal("get_changelog"),
		sessionPath: Type.String({ minLength: 1 }),
		width: Type.Integer({ minimum: 1, maximum: 500 }),
	}),
	StrictObject({ command: Type.Literal("get_diagnostics"), cwd: Type.Optional(Type.String({ minLength: 1 })) }),
	StrictObject({ command: Type.Literal("get_connection_status") }),
	StrictObject({
		command: Type.Literal("get_git_status"),
		cwd: Type.String({ minLength: 1 }),
		refreshRepositories: Type.Optional(Type.Boolean()),
	}),
	StrictObject({
		command: Type.Literal("get_git_diff"),
		cwd: Type.String({ minLength: 1 }),
		path: Type.Optional(Type.String({ minLength: 1 })),
		repositoryPath: Type.Optional(Type.String()),
		staged: Type.Boolean(),
	}),
	StrictObject({
		command: Type.Literal("get_git_stats"),
		cwd: Type.String({ minLength: 1 }),
		repositoryPath: Type.Optional(Type.String()),
	}),
	StrictObject({
		command: Type.Literal("get_git_branches"),
		cwd: Type.String({ minLength: 1 }),
		repositoryPath: Type.Optional(Type.String()),
	}),
	StrictObject({
		command: Type.Literal("get_git_history"),
		cwd: Type.String({ minLength: 1 }),
		repositoryPath: Type.Optional(Type.String()),
		offset: Type.Integer({ minimum: 0 }),
		limit: Type.Integer({ minimum: 1, maximum: MAX_GIT_HISTORY_PAGE_SIZE }),
	}),
	StrictObject({
		command: Type.Literal("get_git_commit"),
		cwd: Type.String({ minLength: 1 }),
		repositoryPath: Type.Optional(Type.String()),
		revision: Id,
		path: Type.Optional(Type.String({ minLength: 1 })),
	}),
	StrictObject({
		command: Type.Literal("mutate_git"),
		cwd: Type.String({ minLength: 1 }),
		repositoryPath: Type.Optional(Type.String()),
		mutation: GitMutationSchema,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("check_for_updates") }),
	StrictObject({
		command: Type.Literal("resolve_project_resource"),
		cwd: Type.String({ minLength: 1 }),
		target: Type.String({ minLength: 1 }),
		line: Type.Optional(Type.Integer({ minimum: 1 })),
		column: Type.Optional(Type.Integer({ minimum: 1 })),
	}),
	StrictObject({
		command: Type.Literal("resolve_external_resource"),
		target: Type.String({ minLength: 1 }),
		line: Type.Optional(Type.Integer({ minimum: 1 })),
		column: Type.Optional(Type.Integer({ minimum: 1 })),
	}),
	StrictObject({
		command: Type.Literal("read_project_resource"),
		cwd: Type.String({ minLength: 1 }),
		path: Type.String({ minLength: 1 }),
		offset: Type.Integer({ minimum: 0 }),
		limit: Type.Integer({ minimum: 1, maximum: 1024 * 1024 }),
	}),
	StrictObject({
		command: Type.Literal("read_project_resource_preview"),
		cwd: Type.String({ minLength: 1 }),
		target: Type.String({ minLength: 1 }),
		textLimit: Type.Integer({ minimum: 1, maximum: 2 * 1024 * 1024 }),
		binaryLimit: Type.Integer({ minimum: 1, maximum: 8 * 1024 * 1024 }),
		ifNoneMatch: Type.Optional(Type.String({ minLength: 1 })),
	}),
	StrictObject({ command: Type.Literal("list_project_files"), cwd: Id, path: Type.String() }),
	StrictObject({ command: Type.Literal("rename_project_file"), cwd: Id, path: Id, name: Id }),
	StrictObject({
		command: Type.Literal("delete_project_files"),
		cwd: Id,
		paths: Type.Array(Id, { minItems: 1, maxItems: 1000 }),
	}),
	StrictObject({
		command: Type.Literal("archive_project_files"),
		cwd: Id,
		paths: Type.Array(Id, { minItems: 1, maxItems: 1000 }),
		name: Id,
	}),
	StrictObject({
		command: Type.Literal("read_project_file_chunk"),
		cwd: Id,
		path: Id,
		offset: Type.Integer({ minimum: 0 }),
		limit: Type.Integer({ minimum: 1, maximum: MAX_PROJECT_FILE_CHUNK_BYTES }),
		contentVersion: Type.Optional(Id),
	}),
	StrictObject({ command: Type.Literal("start_project_upload"), cwd: Id, path: Type.String(), name: Id }),
	StrictObject({
		command: Type.Literal("write_project_upload"),
		uploadId: Id,
		offset: Type.Integer({ minimum: 0 }),
		data: Type.String({ maxLength: Math.ceil(MAX_PROJECT_FILE_CHUNK_BYTES / 3) * 4 }),
		done: Type.Boolean(),
	}),
	StrictObject({ command: Type.Literal("cancel_project_upload"), uploadId: Id }),
	StrictObject({ command: Type.Literal("watch_project_files"), cwd: Id }),
	StrictObject({ command: Type.Literal("unwatch_project_files"), cwd: Id }),
	StrictObject({
		command: Type.Literal("save_project_file"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1 }),
		path: Type.String({ minLength: 1 }),
		content: Type.String({ maxLength: 2 * 1024 * 1024 }),
		expectedHash: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("read_external_resource"),
		path: Type.String({ minLength: 1 }),
		accessToken: Id,
		offset: Type.Integer({ minimum: 0 }),
		limit: Type.Integer({ minimum: 1, maximum: 1024 * 1024 }),
	}),
	StrictObject({
		command: Type.Literal("read_content"),
		sessionPath: Type.String({ minLength: 1 }),
		contentRef: Id,
		offset: Type.Integer({ minimum: 0 }),
		limit: Type.Integer({ minimum: 1, maximum: 1024 * 1024 }),
	}),
	StrictObject({ command: Type.Literal("list_settings"), sessionPath: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("set_setting"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
		id: Id,
		value: SettingValueSchema,
	}),
	StrictObject({ command: Type.Literal("get_project_trust"), cwd: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("set_project_trust"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		cwd: Type.String({ minLength: 1 }),
		trusted: Type.Union([Type.Boolean(), Type.Null()]),
		inheritCollaboration: Type.Optional(Type.Boolean()),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("list_packages"), cwd: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("install_package"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1, maxLength: 4096 }),
		source: Type.String({ minLength: 1, maxLength: 4096 }),
		scope: PackageScopeSchema,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("remove_package"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1, maxLength: 4096 }),
		source: Type.String({ minLength: 1, maxLength: 4096 }),
		scope: PackageScopeSchema,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("update_packages"),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
		leaseId: Type.Optional(Id),
		cwd: Type.String({ minLength: 1, maxLength: 4096 }),
		source: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("get_session_tree"), sessionPath: Type.String({ minLength: 1 }) }),
	StrictObject({
		command: Type.Literal("get_session_info"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
	}),
	StrictObject({
		command: Type.Literal("list_fork_messages"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
	}),
	StrictObject({
		command: Type.Literal("set_entry_label"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		entryId: Id,
		label: Type.Optional(Type.String({ maxLength: 1024 })),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("navigate_session_tree"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		entryId: Id,
		summarize: Type.Optional(Type.Boolean()),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({ command: Type.Literal("list_subagents"), sessionPath: Type.String({ minLength: 1 }) }),
	StrictObject({ command: Type.Literal("read_subagent"), sessionPath: Type.String({ minLength: 1 }), agentId: Id }),
	StrictObject({
		command: Type.Literal("abort_subagent"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		agentId: Id,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("continue_subagent"),
		sessionPath: Type.String({ minLength: 1 }),
		leaseId: Id,
		agentId: Id,
		text: WorkspaceText,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("render_rich_text"),
		text: Type.String({ maxLength: 256 * 1024 }),
		width: Type.Integer({ minimum: 1, maximum: 500 }),
		messageType: RichTextMessageTypeSchema,
		isStreaming: Type.Boolean(),
		sessionPath: Type.Optional(Type.String({ minLength: 1 })),
	}),
	StrictObject({
		command: Type.Literal("read_image_content"),
		sessionPath: Type.String({ minLength: 1 }),
		contentRef: Id,
	}),
	StrictObject({ command: Type.Literal("read_clipboard_text") }),
	StrictObject({ command: Type.Literal("read_clipboard_image") }),
	StrictObject({
		command: Type.Literal("read_project_image"),
		cwd: Type.String({ minLength: 1 }),
		path: Type.String({ minLength: 1 }),
	}),
	StrictObject({
		command: Type.Literal("write_clipboard_text"),
		text: WorkspaceText,
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
	StrictObject({
		command: Type.Literal("copy_last_assistant_message"),
		sessionPath: Type.String({ minLength: 1 }),
		clientInstanceId: Id,
		clientRequestId: Id,
	}),
]);
export type Command = Static<typeof CommandSchema>;

export const ClientHelloSchema = StrictObject({
	type: Type.Literal("hello"),
	version: Type.Integer({ minimum: 0 }),
	clientInstanceId: Id,
});
export const RequestEnvelopeSchema = StrictObject({ type: Type.Literal("request"), id: Id, request: CommandSchema });
export const UiResponseSchema = StrictObject({
	type: Type.Literal("ui_response"),
	id: Id,
	value: Type.Optional(JsonValueSchema),
	confirmed: Type.Optional(Type.Boolean()),
	cancelled: Type.Optional(Type.Boolean()),
});
export const CancelReadSchema = StrictObject({ type: Type.Literal("cancel_read"), id: Id });
export const ClientMessageSchema = Type.Union([
	ClientHelloSchema,
	RequestEnvelopeSchema,
	UiResponseSchema,
	CancelReadSchema,
]);
export type ClientMessage = Static<typeof ClientMessageSchema>;

export const ProtocolErrorSchema = StrictObject({
	code: Type.String({ minLength: 1 }),
	message: Type.String(),
	retryable: Type.Optional(Type.Boolean()),
	details: Type.Optional(JsonValueSchema),
});
export type ProtocolError = Static<typeof ProtocolErrorSchema>;

export const ServerHelloSchema = StrictObject({
	type: Type.Literal("hello"),
	version: Type.Literal(RUNTIME_PROTOCOL_VERSION),
	productVersion: Type.String({ minLength: 1 }),
	protocolVersion: Type.Literal(RUNTIME_PROTOCOL_VERSION),
	serverInstanceId: Id,
	hostInstanceId: Id,
	hostStartedAt: Type.Integer({ minimum: 0 }),
	capabilities: Type.Array(CapabilitySchema),
});
export const ServerHelloErrorSchema = StrictObject({ type: Type.Literal("hello_error"), error: ProtocolErrorSchema });
export const ResponseEnvelopeSchema = Type.Union([
	StrictObject({ type: Type.Literal("response"), id: Id, ok: Type.Literal(true), result: JsonValueSchema }),
	StrictObject({ type: Type.Literal("response"), id: Id, ok: Type.Literal(false), error: ProtocolErrorSchema }),
]);

export const ServerEventSchema = Type.Union([
	StrictObject({ type: Type.Literal("session_snapshot"), snapshot: SessionStateSnapshotSchema }),
	StrictObject({ type: Type.Literal("session_removed"), sessionPath: Type.String({ minLength: 1 }) }),
	StrictObject({
		type: Type.Literal("sessions_changed"),
		cwd: Type.String({ minLength: 1 }),
		addedSessionIds: Type.Optional(Type.Array(Id, { minItems: 1, maxItems: 64 })),
	}),
	StrictObject({
		type: Type.Literal("project_files_changed"),
		cwd: Id,
		paths: Type.Array(Type.String(), { maxItems: 256 }),
	}),
	StrictObject({
		type: Type.Literal("room_updated"),
		cwd: Type.String({ minLength: 1 }),
		roomId: Id,
		latestSeq: Type.Integer({ minimum: 0 }),
		messagesChanged: Type.Boolean(),
		tasksChanged: Type.Boolean(),
		membersChanged: Type.Boolean(),
	}),
	StrictObject({
		type: Type.Literal("model_catalog_changed"),
		revision: Type.Integer({ minimum: 1 }),
	}),
	StrictObject({ type: Type.Literal("transcript_changed"), sessionPath: Type.String({ minLength: 1 }) }),
	StrictObject({
		type: Type.Literal("session_progress"),
		sessionPath: Type.String({ minLength: 1 }),
		progress: SessionProgressSchema,
	}),
	StrictObject({
		type: Type.Literal("subagent_updated"),
		sessionPath: Type.String({ minLength: 1 }),
		snapshot: SubagentSnapshotSchema,
		progress: Type.Optional(Type.Array(SessionProgressSchema, { maxItems: 32 })),
	}),
	StrictObject({
		type: Type.Literal("transcript_committed"),
		sessionPath: Type.String({ minLength: 1 }),
		transcriptGeneration: Id,
		fromRevision: Type.Integer({ minimum: 0 }),
		toRevision: Type.Integer({ minimum: 0 }),
		items: Type.Array(TranscriptItemSchema),
		agentSteps: Type.Optional(Type.Array(AgentStepSchema, { maxItems: 512 })),
		/** 实时块到落盘条目的映射；前端按映射交接身份，不按正文匹配。 */
		blockMappings: Type.Optional(Type.Array(TranscriptBlockMappingSchema, { maxItems: 512 })),
	}),
	StrictObject({ type: Type.Literal("operation_updated"), operation: OperationSnapshotSchema }),
	StrictObject({
		type: Type.Literal("turn_settled"),
		sessionPath: Type.String({ minLength: 1 }),
		sessionId: Id,
		cwd: Type.String({ minLength: 1 }),
		sessionName: Type.Optional(Type.String()),
		turnId: Id,
		outcome: Type.Union([Type.Literal("completed"), Type.Literal("failed"), Type.Literal("aborted")]),
		text: Type.String(),
	}),
	StrictObject({
		type: Type.Literal("ui_request"),
		id: Id,
		operationId: Id,
		kind: Type.String({ minLength: 1 }),
		title: Type.String(),
		payload: JsonValueSchema,
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
	}),
]);
export type ServerEvent = Static<typeof ServerEventSchema>;
export const EventEnvelopeSchema = StrictObject({ type: Type.Literal("event"), event: ServerEventSchema });
export const ServerMessageSchema = Type.Union([
	ServerHelloSchema,
	ServerHelloErrorSchema,
	ResponseEnvelopeSchema,
	EventEnvelopeSchema,
]);
export type ServerMessage = Static<typeof ServerMessageSchema>;
export type ServerHello = Static<typeof ServerHelloSchema>;
