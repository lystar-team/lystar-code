import { randomUUID } from "node:crypto";
import type { SessionEntry, SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent/core";
import type { AgentStep, AgentStepStatus } from "@lystar/code-web-protocol";
import Type from "typebox";

export const AGENT_STEP_CUSTOM_TYPE = "lystar.web.agent-step";
export const STEP_START_TOOL_NAME = "step_start";
export const STEP_END_TOOL_NAME = "step_end";
export const AGENT_STEP_TOOL_NAMES = new Set([STEP_START_TOOL_NAME, STEP_END_TOOL_NAME]);
const AGENT_STEP_EVENT_LIMIT = 512;

interface PersistedAgentStep {
	version: 1;
	step: AgentStep;
	// Intermediate records carry only the new associations since this entry.
	previousStepEntryId?: string;
}

function boundedText(value: string | undefined, maximum: number): string | undefined {
	const normalized = value?.replace(/\s+/gu, " ").trim();
	if (!normalized) return undefined;
	return normalized.length <= maximum ? normalized : normalized.slice(0, maximum);
}

function agentStep(value: unknown): AgentStep | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (record.version !== 1 || !record.step || typeof record.step !== "object" || Array.isArray(record.step)) {
		return undefined;
	}
	const step = record.step as Record<string, unknown>;
	if (
		typeof step.id !== "string" ||
		typeof step.title !== "string" ||
		!(["running", "completed", "failed", "interrupted"] as const).includes(step.status as AgentStepStatus) ||
		!Array.isArray(step.toolCallIds) ||
		!step.toolCallIds.every((id) => typeof id === "string") ||
		(step.messageEntryIds !== undefined &&
			(!Array.isArray(step.messageEntryIds) || !step.messageEntryIds.every((id) => typeof id === "string"))) ||
		typeof step.startedAt !== "number"
	) {
		return undefined;
	}
	return {
		id: step.id,
		title: step.title,
		status: step.status as AgentStepStatus,
		toolCallIds: step.toolCallIds,
		messageEntryIds: (step.messageEntryIds as string[] | undefined) ?? [],
		startedAt: step.startedAt,
		...(typeof step.endedAt === "number" ? { endedAt: step.endedAt } : {}),
		...(typeof step.summary === "string" ? { summary: step.summary } : {}),
	};
}

export function agentStepFromEntry(entry: SessionEntry): AgentStep | undefined {
	return entry.type === "custom" && entry.customType === AGENT_STEP_CUSTOM_TYPE ? agentStep(entry.data) : undefined;
}

function sharePrefix(ids: string[], previous: string[]): void {
	if (Object.isFrozen(ids)) return;
	const end = Math.min(ids.length, previous.length);
	for (let i = 0; i < end && ids[i] === previous[i]; i++) ids[i] = previous[i];
}

export class AgentStepController {
	private readonly steps = new Map<string, AgentStep>();
	private readonly lastEntries = new Map<string, string>();
	private readonly toolSteps = new Map<string, string>();
	private readonly messageSteps = new Map<string, Set<string>>();
	private readonly listeners = new Set<(step: AgentStep) => void>();
	private readonly sessionManager: SessionManager;
	private activeStepId?: string;

	constructor(sessionManager: SessionManager) {
		this.sessionManager = sessionManager;
		const accumulating = new Set<string>();
		for (const entry of sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== AGENT_STEP_CUSTOM_TYPE) continue;
			const step = agentStep(entry.data);
			if (!step) continue;
			let previous = this.steps.get(step.id);
			const data = entry.data as PersistedAgentStep;
			if (data.previousStepEntryId && previous && this.lastEntries.get(step.id) === data.previousStepEntryId) {
				// The accumulator owns its arrays, never the immutable log entry's arrays.
				if (!accumulating.has(step.id)) {
					previous = {
						...previous,
						toolCallIds: previous.toolCallIds.slice(),
						messageEntryIds: previous.messageEntryIds?.slice() ?? [],
					};
					this.steps.set(step.id, previous);
					accumulating.add(step.id);
				}
				for (const id of step.toolCallIds) previous.toolCallIds.push(id);
				for (const id of step.messageEntryIds ?? []) previous.messageEntryIds?.push(id);
			} else {
				accumulating.delete(step.id);
				// Legacy snapshots repeat the entire prefix. Reuse equal strings without changing
				// historical array lengths, order, or the identity of each snapshot.
				if (previous) {
					sharePrefix(step.toolCallIds, previous.toolCallIds);
					if (step.messageEntryIds && previous.messageEntryIds)
						sharePrefix(step.messageEntryIds, previous.messageEntryIds);
				}
				this.steps.set(step.id, step);
			}
			this.lastEntries.set(step.id, entry.id);
			if (step.status === "running") this.activeStepId = step.id;
			else if (this.activeStepId === step.id) this.activeStepId = undefined;
		}
		for (const step of this.steps.values()) this.indexAssociations(step);
	}

	private indexAssociations(step: AgentStep): void {
		for (const id of step.toolCallIds) if (!this.toolSteps.has(id)) this.toolSteps.set(id, step.id);
		for (const id of step.messageEntryIds ?? []) {
			const steps = this.messageSteps.get(id) ?? new Set<string>();
			steps.add(step.id);
			this.messageSteps.set(id, steps);
		}
	}

	onChange(listener: (step: AgentStep) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	get activeStep(): AgentStep | undefined {
		return this.activeStepId ? this.steps.get(this.activeStepId) : undefined;
	}

	stepIdForTool(toolCallId: string): string | undefined {
		return this.toolSteps.get(toolCallId);
	}

	stepsForEntries(entries: readonly SessionEntry[]): AgentStep[] {
		const matches = new Set<string>();
		const toolCallIds = new Set<string>();
		for (const entry of entries) {
			const step = agentStepFromEntry(entry);
			if (step) matches.add(step.id);
			const related = this.messageSteps.get(entry.id);
			if (related) for (const id of related) matches.add(id);
			if (entry.type !== "message") continue;
			if (entry.message.role === "toolResult") toolCallIds.add(entry.message.toolCallId);
			if (entry.message.role !== "assistant") continue;
			for (const part of entry.message.content) {
				if (part.type === "toolCall") toolCallIds.add(part.id);
			}
		}
		for (const id of toolCallIds) {
			const stepId = this.toolSteps.get(id);
			if (stepId) matches.add(stepId);
		}
		return [...matches]
			.flatMap((id) => this.steps.get(id) ?? [])
			.sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id))
			.slice(-AGENT_STEP_EVENT_LIMIT);
	}

	start(title: string): AgentStep {
		this.finishActive("completed", "进入下一步骤");
		const step: AgentStep = {
			id: randomUUID(),
			title: boundedText(title, 512) ?? "继续处理任务",
			status: "running",
			toolCallIds: [],
			messageEntryIds: [],
			startedAt: Date.now(),
		};
		this.persist(step);
		return step;
	}

	associateTool(toolCallId: string): AgentStep | undefined {
		const current = this.activeStep;
		const associatedStepId = this.stepIdForTool(toolCallId);
		if (associatedStepId) return this.steps.get(associatedStepId);
		if (!current) return undefined;
		const step = { ...current, toolCallIds: [...current.toolCallIds, toolCallId] };
		this.persist(step);
		return step;
	}

	associateMessage(messageEntryId: string, stepId = this.activeStepId): AgentStep | undefined {
		const current = stepId ? this.steps.get(stepId) : undefined;
		if (!current || current.messageEntryIds?.includes(messageEntryId)) return current;
		const step = { ...current, messageEntryIds: [...(current.messageEntryIds ?? []), messageEntryId] };
		this.persist(step);
		return step;
	}

	finishActive(status: Exclude<AgentStepStatus, "running">, summary?: string): AgentStep | undefined {
		const current = this.activeStep;
		if (!current) return undefined;
		const step: AgentStep = {
			...current,
			status,
			endedAt: Date.now(),
			...(boundedText(summary, 4096) ? { summary: boundedText(summary, 4096) } : {}),
		};
		this.persist(step);
		return step;
	}

	private persist(step: AgentStep): void {
		const previous = this.steps.get(step.id);
		const previousStepEntryId = this.lastEntries.get(step.id);
		const size = step.toolCallIds.length + (step.messageEntryIds?.length ?? 0);
		const added = previous
			? {
					...step,
					toolCallIds: step.toolCallIds.slice(previous.toolCallIds.length),
					messageEntryIds: step.messageEntryIds?.slice(previous.messageEntryIds?.length ?? 0),
				}
			: step;
		// Full checkpoints bound random access to at most 127 links. Terminal snapshots stand alone.
		const delta =
			previousStepEntryId &&
			step.status === "running" &&
			size > 32 &&
			size % 128 !== 0 &&
			this.sessionManager.getEntry(previousStepEntryId);
		const data: PersistedAgentStep = delta ? { version: 1, step: added, previousStepEntryId } : { version: 1, step };
		const entryId = this.sessionManager.appendCustomEntry(AGENT_STEP_CUSTOM_TYPE, data);
		if (!previous) this.activeStepId = step.id;
		else if (this.activeStepId === step.id && step.status !== "running") this.activeStepId = undefined;
		this.lastEntries.set(step.id, entryId);
		this.steps.set(step.id, step);
		this.indexAssociations(added);
		for (const listener of this.listeners) listener(step);
	}
}

const stepStartSchema = Type.Object(
	{
		title: Type.String({ minLength: 1, maxLength: 512, description: "面向用户的简短中文步骤标题" }),
	},
	{ additionalProperties: false },
);

const stepEndSchema = Type.Object(
	{
		summary: Type.Optional(Type.String({ maxLength: 4096, description: "该步骤完成结果的简短中文摘要" })),
	},
	{ additionalProperties: false },
);

export function createAgentStepTools(controller: AgentStepController): ToolDefinition[] {
	return [
		{
			name: STEP_START_TOOL_NAME,
			label: "开始步骤",
			description:
				"开始一个新的执行步骤。处理需要多个工具调用的任务时，在调用普通工具前使用；标题应描述当前目标，不写工具名。",
			promptGuidelines: [
				"处理包含多个操作的任务时，先调用 step_start 创建简短、面向用户的中文步骤标题，再调用完成该步骤所需的普通工具。",
				"同一时间只保留一个活动步骤；切换目标前调用 step_end。完成最后一个步骤后，在最终答复前调用 step_end。",
				"不要在普通回复中解释 step_start 或 step_end，它们只用于组织执行轨迹。",
			],
			parameters: stepStartSchema,
			executionMode: "sequential",
			async execute(_toolCallId, { title }) {
				const step = controller.start(title);
				return { content: [{ type: "text", text: `已开始步骤：${step.title}` }], details: { step } };
			},
		},
		{
			name: STEP_END_TOOL_NAME,
			label: "结束步骤",
			description: "结束当前执行步骤，可记录简短结果摘要。",
			parameters: stepEndSchema,
			executionMode: "sequential",
			async execute(_toolCallId, { summary }) {
				const step = controller.finishActive("completed", summary);
				return {
					content: [{ type: "text", text: step ? `已完成步骤：${step.title}` : "当前没有活动步骤" }],
					details: step ? { step } : undefined,
				};
			},
		},
	];
}
