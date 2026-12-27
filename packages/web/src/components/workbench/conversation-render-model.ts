import { type AgentStep, INTERACTIVE_UI_TOOL_NAMES } from "@lystar/code-web-protocol";
import { toCodemodeToolViewModel } from "../../adapters/codemode-tool-view-model.ts";
import { toLiveToolViewModel } from "../../adapters/live-tool-view-model.ts";
import { toSessionItemViewModel } from "../../adapters/session-view-model";
import { formatElapsedDuration } from "./conversation-format";
import { runtimeNow } from "../../state/runtime-clock.ts";
import type { LiveCompactionState } from "../../state/compaction-state";
import { agentStepsFromIndex, mergeAgentStepIndex } from "../../state/session-timeline";
import { shouldJoinToolBatch, skillNameFromTool } from "../../state/tool-batching";
import type { LiveTurnItem, WorkbenchState } from "../../state/use-workbench";
import type { PromptAttachmentPreview } from "../../types";
import type { ToolBatchTool } from "../ai-elements/tool-batch";

export type MessageRenderItem = {
	kind: "message";
	key: string;
	entryId?: string;
	live: boolean;
	role: "user" | "assistant" | "system";
	text: string;
	fullText?: string;
	contentRef?: string;
	truncated?: boolean;
	timestamp?: string;
	sentAt?: number;
	durationLabel?: string;
	statusLabel?: string;
	queueId?: string;
	attachments: PromptAttachmentPreview[];
	sources: string[];
	copyVisible: boolean;
	editable: boolean;
	editing?: boolean;
};
export type ThinkingRenderItem = {
	kind: "thinking";
	key: string;
	entryId?: string;
	live: boolean;
	streaming: boolean;
	text: string;
	contentRef?: string;
};
export type TranscriptItemRenderItem = { kind: "item"; key: string; item: WorkbenchState["transcript"][number] };
type TranscriptBatchRenderItem = {
	kind: "tool-batch";
	key: string;
	entryId?: string;
	tools: ToolBatchTool[];
	stepId?: string;
};
type ActivityBoundaryRenderItem = { kind: "activity-boundary"; key: string };
type AgentStepAnchorRenderItem = { kind: "agent-step-anchor"; key: string; step: AgentStep };
export type ResultBoundaryRenderItem = { kind: "result-boundary"; key: string };
export type TranscriptToolStackRenderItem = {
	kind: "tool-stack";
	key: string;
	live: boolean;
	collapseForResult: boolean;
	stepId?: string;
	batches: TranscriptBatchRenderItem[];
};
export type CompactionRenderItem = {
	kind: "compaction";
	key: string;
	entryId?: string;
	timestamp?: string;
	live: boolean;
	state?: LiveCompactionState;
	text?: string;
	tokensBefore?: number;
};
export type HookActivityGroupRenderItem = {
	kind: "hook-group";
	key: string;
	items: TranscriptItemRenderItem[];
};
export type ExtensionEntryGroupRenderItem = {
	kind: "extension-group";
	key: string;
	items: TranscriptItemRenderItem[];
};
export type AgentStepChildRenderItem =
	| MessageRenderItem
	| ThinkingRenderItem
	| TranscriptToolStackRenderItem
	| CompactionRenderItem
	| TranscriptItemRenderItem
	| ExtensionEntryGroupRenderItem;
export type AgentStepRenderItem = {
	kind: "agent-step";
	key: string;
	live: boolean;
	/** 将服务端步骤时间按运行端校时对齐到浏览器时钟。 */
	clientClockOffsetMs?: number;
	step: AgentStep;
	items: AgentStepChildRenderItem[];
};
export type ConversationContentRenderItem =
	| MessageRenderItem
	| ThinkingRenderItem
	| TranscriptItemRenderItem
	| TranscriptToolStackRenderItem
	| AgentStepRenderItem
	| CompactionRenderItem
	| ExtensionEntryGroupRenderItem
	| HookActivityGroupRenderItem;
type WorkProcessRenderItem = {
	durationLabel?: string;
	kind: "work-process";
	key: string;
	items: ConversationContentRenderItem[];
};
type LiveElapsedRenderItem = { kind: "live-elapsed"; key: string; startedAt: number };
export type ConversationRenderItem =
	| ConversationContentRenderItem
	| WorkProcessRenderItem
	| ResultBoundaryRenderItem
	| LiveElapsedRenderItem;
type RawRenderItem =
	| MessageRenderItem
	| ThinkingRenderItem
	| TranscriptItemRenderItem
	| TranscriptBatchRenderItem
	| ActivityBoundaryRenderItem
	| AgentStepAnchorRenderItem
	| CompactionRenderItem;

export type ToolIndex = {
	callIds: ReadonlySet<string>;
	results: ReadonlyMap<string, ToolBatchTool>;
	statuses: ReadonlyMap<string, "success" | "error">;
};

type PersistedToolBatchKind = "read" | "skill" | "generated-image" | "image" | "search" | "action";

function persistedToolBatchKind(batch: TranscriptBatchRenderItem): PersistedToolBatchKind {
	if (batch.tools.length > 0 && batch.tools.every((tool) => Boolean(skillNameFromTool(tool)))) return "skill";
	if (batch.tools.length > 0 && batch.tools.every((tool) => tool.name === "web_search")) return "search";
	if (batch.tools.length > 0 && batch.tools.every((tool) => tool.name === "image_gen")) return "generated-image";
	if (batch.tools.length > 0 && batch.tools.every((tool) => tool.name === "read" && Boolean(tool.images?.length))) return "image";
	if (batch.tools.length > 0 && batch.tools.every((tool) => tool.name === "read")) return "read";
	return "action";
}

type GroupedPersistedRenderItem = ConversationContentRenderItem | AgentStepAnchorRenderItem;

function groupPersistedToolBatches(rendered: Array<RawRenderItem>): GroupedPersistedRenderItem[] {
	const grouped: GroupedPersistedRenderItem[] = [];
	let previousToolStack: TranscriptToolStackRenderItem | undefined;
	let previousToolBatchKind: PersistedToolBatchKind | undefined;
	for (const entry of rendered) {
		if (entry.kind === "activity-boundary") {
			previousToolStack = undefined;
			previousToolBatchKind = undefined;
			continue;
		}
		if (entry.kind === "tool-batch") {
			const toolBatchKind = persistedToolBatchKind(entry);
			// 渲染按服务端顺序从旧到新遍历：同组批次依次 push，组 key 取该组在全量历史里的首批次。
			// 历史补页的阅读位置由内部工具记录的稳定 key 保持；渲染管线另行复用已有组 key。
			if (
				previousToolStack &&
				previousToolStack.stepId === entry.stepId &&
				previousToolBatchKind === toolBatchKind &&
				toolBatchKind !== "skill"
			) {
				previousToolStack.batches.push(entry);
			} else {
				previousToolStack = {
					kind: "tool-stack",
					key: `tool-stack:${entry.key}`,
					live: false,
					collapseForResult: false,
					stepId: entry.stepId,
					batches: [entry],
				};
				grouped.push(previousToolStack);
			}
			previousToolBatchKind = toolBatchKind;
			continue;
		}
		grouped.push(entry);
		previousToolStack = undefined;
		previousToolBatchKind = undefined;
	}
	return grouped;
}

function groupAgentSteps(
	items: GroupedPersistedRenderItem[],
	steps: ReadonlyMap<string, AgentStep>,
): ConversationContentRenderItem[] {
	const grouped: ConversationContentRenderItem[] = [];
	const renderedSteps = new Map<string, AgentStepRenderItem>();
	const stepIdByToolCallId = new Map<string, string>();
	const stepIdByMessageEntryId = new Map<string, string>();
	for (const step of steps.values()) {
		for (const toolCallId of step.toolCallIds) stepIdByToolCallId.set(toolCallId, step.id);
		for (const messageEntryId of step.messageEntryIds ?? []) stepIdByMessageEntryId.set(messageEntryId, step.id);
	}
	const ensureStep = (stepId: string, fallback?: AgentStep): AgentStepRenderItem | undefined => {
		const step = steps.get(stepId) ?? fallback;
		if (!step) return undefined;
		const existing = renderedSteps.get(stepId);
		if (existing) {
			existing.step = step;
			return existing;
		}
		const entry: AgentStepRenderItem = {
			kind: "agent-step",
			key: `agent-step:${stepId}`,
			live: false,
			step,
			items: [],
		};
		renderedSteps.set(stepId, entry);
		grouped.push(entry);
		return entry;
	};
	for (const item of items) {
		if (item.kind === "agent-step-anchor") {
			ensureStep(item.step.id, item.step);
			continue;
		}
		if (item.kind === "item" && item.item.view?.type === "extension_entry" && !item.item.view.input) {
			let stepId = stepIdByMessageEntryId.get(item.item.entryId);
			// 未写入归属的历史扩展记录，只在时间戳落入唯一已知步骤时恢复；不跨步骤猜测。
			if (!stepId) {
				const time = Date.parse(item.item.timestamp);
				const activeSteps = [...steps.values()].filter(
					(step) => step.startedAt <= time && time < (step.endedAt ?? Number.POSITIVE_INFINITY),
				);
				if (activeSteps.length === 1) stepId = activeSteps[0]?.id;
			}
			const target = (stepId ? ensureStep(stepId)?.items : undefined) ?? grouped;
			// 成功的 Hook 标记不显示，因此不把它作为相邻扩展记录的分组边界。
			let previousIndex = target.length - 1;
			while (previousIndex >= 0) {
				const candidate = target[previousIndex];
				if (candidate?.kind !== "item" || candidate.item.view?.type !== "extension_activity" ||
					(candidate.item.view.status !== "completed" && candidate.item.view.status !== "running")) break;
				previousIndex--;
			}
			const previous = target[previousIndex];
			if (previous?.kind === "extension-group") previous.items.push(item);
			else if (previous?.kind === "item" && previous.item.view?.type === "extension_entry" && !previous.item.view.input) {
				target[previousIndex] = { kind: "extension-group", key: `extension-group:${previous.key}`, items: [previous, item] };
			} else target.push(item);
			continue;
		}
		if ((item.kind === "message" || item.kind === "thinking" || item.kind === "compaction") && item.entryId) {
			let stepId = stepIdByMessageEntryId.get(item.entryId);
			if (!stepId && item.kind === "compaction" && item.timestamp) {
				const time = Date.parse(item.timestamp);
				const activeSteps = [...steps.values()].filter(
					(step) => step.endedAt !== undefined && step.startedAt <= time && time < step.endedAt,
				);
				if (activeSteps.length === 1) stepId = activeSteps[0]?.id;
			}
			if (stepId) {
				const step = ensureStep(stepId);
				if (step && !step.items.some((candidate) => candidate.key === item.key)) {
					step.items.push(item);
					continue;
				}
			}
		}
		if (item.kind === "tool-stack") {
			const inferredStepIds = new Set(
				item.batches.flatMap((batch) =>
					batch.tools.flatMap((tool) => {
						const stepId = stepIdByToolCallId.get(tool.id);
						return stepId ? [stepId] : [];
					}),
				),
			);
			const inferredMessageStepIds = new Set(
				item.batches.flatMap((batch) => {
					const stepId = batch.entryId ? stepIdByMessageEntryId.get(batch.entryId) : undefined;
					return stepId ? [stepId] : [];
				}),
			);
			const inferredStepId = inferredStepIds.size === 1 ? inferredStepIds.values().next().value : undefined;
			const inferredMessageStepId =
				inferredMessageStepIds.size === 1 ? inferredMessageStepIds.values().next().value : undefined;
			const stepId = item.stepId ?? inferredStepId ?? inferredMessageStepId;
			if (stepId) {
				const step = ensureStep(stepId);
				const stepItem = item.stepId ? item : { ...item, stepId };
				if (step && !step.items.some((candidate) => candidate.key === item.key)) step.items.push(stepItem);
				else if (!step) grouped.push(item);
				continue;
			}
		}
		grouped.push(item);
	}
	return grouped;
}

export function buildPersistedRenderItems(
	items: WorkbenchState["transcript"],
	toolIndex: ToolIndex,
	pendingUserPrompts: WorkbenchState["pendingUserPrompts"] = [],
	promptSendTimes: WorkbenchState["promptSendTimes"] = {},
	agentSteps: WorkbenchState["agentSteps"] = {},
	liveSteps: WorkbenchState["liveSteps"] = {},
	liveTools: WorkbenchState["liveTools"] = {},
): ConversationContentRenderItem[] {
	const rendered: Array<RawRenderItem> = [];
	let batchTools: ToolBatchTool[] = [];
	let batchKey = "";
	let batchEntryId: string | undefined;
	let batchStepId: string | undefined;
	const transcriptSteps = items.flatMap((item) => item.view?.type === "agent_step" ? [item.view.step] : []);
	const stepIndex = mergeAgentStepIndex(
		mergeAgentStepIndex(agentSteps, transcriptSteps),
		Object.values(liveSteps),
	);
	const latestSteps = new Map<string, { entryId: string; step: AgentStep }>(
		agentStepsFromIndex(stepIndex).map((step) => [step.id, { entryId: `agent-step-index:${step.id}`, step }]),
	);
	const stepIdByEntryId = new Map<string, string>();
	const stepIdByToolCallId = new Map<string, string>();
	for (const [stepId, value] of latestSteps) {
		for (const entryId of value.step.messageEntryIds ?? []) stepIdByEntryId.set(entryId, stepId);
		for (const toolCallId of value.step.toolCallIds) stepIdByToolCallId.set(toolCallId, stepId);
	}
	const renderedStepIds = new Set<string>();
	const appendPersistedStepAnchor = (stepId: string | undefined, key: string) => {
		if (!stepId || renderedStepIds.has(stepId)) return;
		const latest = latestSteps.get(stepId);
		if (!latest) return;
		flushBatch();
		renderedStepIds.add(stepId);
		rendered.push({ kind: "agent-step-anchor", key: `agent-step-index-anchor:${key}:${stepId}`, step: latest.step });
	};

	const pendingAtIndex = new Map<number, WorkbenchState["pendingUserPrompts"]>();
	for (const prompt of pendingUserPrompts) {
		let insertIndex = prompt.afterEntryId ? items.length : 0;
		if (prompt.afterEntryId) {
			for (let index = items.length - 1; index >= 0; index--) {
				if (items[index]?.entryId === prompt.afterEntryId) {
					insertIndex = index + 1;
					break;
				}
			}
		}
		const prompts = pendingAtIndex.get(insertIndex) ?? [];
		prompts.push(prompt);
		pendingAtIndex.set(insertIndex, prompts);
	}

	const flushBatch = () => {
		if (batchTools.length > 0) {
			rendered.push({ kind: "tool-batch", key: batchKey, entryId: batchEntryId, tools: batchTools, stepId: batchStepId });
			batchTools = [];
			batchKey = "";
			batchEntryId = undefined;
			batchStepId = undefined;
		}
	};
	const appendPendingPrompts = (index: number) => {
		const prompts = pendingAtIndex.get(index);
		if (!prompts?.length) return;
		flushBatch();
		for (const prompt of prompts) {
			rendered.push({
				kind: "message",
				key: prompt.id,
				live: false,
				role: "user",
				text: prompt.text,
				sentAt: prompt.sentAt,
				attachments: prompt.attachments,
				sources: [],
				copyVisible: false,
				editable: false,
			});
		}
	};

	for (let index = 0; index <= items.length; index++) {
		appendPendingPrompts(index);
		if (index === items.length) break;
		const item = items[index]!;
		if (item.view?.type === "agent_step") {
			const latest = latestSteps.get(item.view.step.id);
			if (latest) latest.entryId = item.entryId;
			appendPersistedStepAnchor(item.view.step.id, item.renderId);
			continue;
		}
		appendPersistedStepAnchor(item.entryId ? stepIdByEntryId.get(item.entryId) : undefined, item.renderId);
		if (item.view?.type === "extension_entry" && item.view.customType === "codemode-store" && !item.view.notification && !item.view.input) continue;
		const viewModel = toSessionItemViewModel(item, toolIndex.statuses);
		if (viewModel.kind === "reasoning") {
			flushBatch();
			rendered.push({
				kind: "thinking", key: item.renderId, entryId: item.entryId, live: false, streaming: false,
				text: viewModel.text,
				...(item.view?.type === "thinking" && item.view.contentRef ? { contentRef: item.view.contentRef } : {}),
			});
			continue;
		}
		if (viewModel.kind === "message") {
			flushBatch();
			if (viewModel.role === "assistant" && !viewModel.text.trim() && !viewModel.attachments.length) continue;
			rendered.push({
				kind: "message",
				key: item.renderId,
				entryId: item.entryId,
				live: false,
				role: viewModel.role,
				text: viewModel.text,
				...(viewModel.fullText ? { fullText: viewModel.fullText, truncated: true } : {}),
				...(viewModel.contentRef ? { contentRef: viewModel.contentRef, truncated: true } : {}),
				timestamp: viewModel.timestamp,
				sentAt: promptSendTimes[item.entryId],
				attachments: viewModel.attachments,
				sources: viewModel.sources,
				copyVisible: false,
				editable: false,
			});
			continue;
		}
		if (viewModel.kind === "tools" && item.view?.type === "web_search") {
			flushBatch();
			const searchTool = viewModel.tools[0];
			if (searchTool) {
				const stepId = stepIdByToolCallId.get(searchTool.id) ?? liveTools[searchTool.id]?.stepId;
				appendPersistedStepAnchor(stepId, item.renderId);
				rendered.push({
					kind: "tool-batch",
					key: `web-search:${item.renderId}:${searchTool.id}`,
					entryId: item.entryId,
					tools: [searchTool],
					stepId,
				});
			}
			continue;
		}
		if (viewModel.kind === "tools" && item.view?.type === "tool_call") {
			for (const tool of viewModel.tools) {
				const stepId =
					item.view.calls.find((call) => call.id === tool.id)?.stepId ??
					stepIdByToolCallId.get(tool.id) ??
					liveTools[tool.id]?.stepId ??
					stepIdByEntryId.get(item.entryId);
				appendPersistedStepAnchor(stepId, item.renderId);
				const result = toolIndex.results.get(tool.id);
				const resolvedTool = result
					? { ...tool, ...result, summary: tool.name === "image_gen" ? result.summary || tool.summary : tool.summary || result.summary }
					: tool;
				const previous = batchTools.at(-1);
				if (
					!previous ||
					batchEntryId !== item.entryId ||
					batchStepId !== stepId ||
					!shouldJoinToolBatch(previous, resolvedTool)
				) {
					flushBatch();
					batchEntryId = item.entryId;
					batchStepId = stepId;
					batchKey = `tool-batch:${item.renderId}:${resolvedTool.id}`;
				}
				batchTools.push(resolvedTool);
			}
			continue;
		}
		if (viewModel.kind === "tools" && item.view?.type === "tool_result") {
			if (toolIndex.callIds.has(item.view.callId)) continue;
			flushBatch();
			const resultTool = viewModel.tools[0];
			if (resultTool) {
				const liveTool = liveTools[resultTool.id];
				const summary =
					(resultTool.name === "read" || resultTool.name === "edit" || resultTool.name === "write") &&
					resultTool.summary === resultTool.name &&
					liveTool?.summary !== resultTool.name
						? liveTool?.summary
						: undefined;
				const stepId = item.view.stepId ?? stepIdByToolCallId.get(resultTool.id) ?? liveTool?.stepId;
				appendPersistedStepAnchor(stepId, item.renderId);
				rendered.push({
					kind: "tool-batch",
					key: `tool-result:${item.renderId}:${resultTool.id}`,
					entryId: item.entryId,
					tools: [summary ? { ...resultTool, summary } : resultTool],
					stepId,
				});
			}
			continue;
		}
		flushBatch();
		if (viewModel.kind === "summary" && (viewModel.variant === "compaction" || viewModel.title === "上下文压缩")) {
			rendered.push({
				kind: "compaction",
				key: item.renderId,
				entryId: item.entryId,
				timestamp: item.timestamp,
				live: false,
				text: viewModel.text,
				tokensBefore: viewModel.tokensBefore,
			});
		} else {
			rendered.push({ kind: "item", key: item.renderId, item });
		}
	}
	flushBatch();
	return groupAgentSteps(
		groupPersistedToolBatches(rendered),
		new Map([...latestSteps].map(([stepId, value]) => [stepId, value.step])),
	);
}

function updateLiveCompactionRenderItem(
	items: Array<ConversationContentRenderItem | AgentStepChildRenderItem>,
	key: string,
	state: LiveCompactionState,
): boolean {
	for (const entry of items) {
		if (entry.kind === "compaction" && entry.key === key) {
			entry.live = true;
			entry.state = state;
			return true;
		}
		if (entry.kind === "agent-step" && updateLiveCompactionRenderItem(entry.items, key, state)) return true;
	}
	return false;
}

function collectRenderedToolIds(items: readonly ConversationRenderItem[]): Set<string> {
	const ids = new Set<string>();
	const collectContent = (entry: ConversationContentRenderItem): void => {
		if (entry.kind === "tool-stack") {
			for (const batch of entry.batches) for (const tool of batch.tools) {
				ids.add(tool.id);
				for (const call of tool.codemode?.calls ?? []) ids.add(call.id);
			}
		} else if (entry.kind === "agent-step") {
			for (const item of entry.items) collectContent(item);
		}
	};
	for (const entry of items) {
		if (entry.kind === "work-process") {
			for (const item of entry.items) collectContent(item);
		} else if (entry.kind !== "live-elapsed" && entry.kind !== "result-boundary") {
			collectContent(entry);
		}
	}
	return ids;
}

export function appendLiveRenderItems(
	rendered: ConversationContentRenderItem[],
	liveItems: readonly LiveTurnItem[],
	liveTools: WorkbenchState["liveTools"],
	committedToolCallIds: ReadonlySet<string>,
	liveCompaction: LiveCompactionState | undefined,
	liveTurnId: number,
	liveSteps: WorkbenchState["liveSteps"] = {},
	thinkingActive = true,
): ConversationContentRenderItem[] {
	// 渲染计算不修改输入：复制顶层数组与可能被追加的步骤对象，调用方传入的历史对象保持不变。
	const next = rendered.map((entry) => {
		if (entry.kind === "compaction") return { ...entry };
		if (entry.kind === "agent-step") return { ...entry, items: entry.items.map((item) => item.kind === "compaction" ? { ...item } : item) };
		return entry;
	});
	const renderedToolCallIds = collectRenderedToolIds(next);
	const nestedCodemodeCallIds = new Set(Object.values(liveTools).flatMap((tool) =>
		tool.name === "codemode" ? (tool.codemode?.calls ?? []).map((call) => call.id) : [],
	));
	const steps = mergeAgentStepIndex(
		Object.fromEntries(next.flatMap((entry) => entry.kind === "agent-step" ? [[entry.step.id, entry.step]] : [])),
		Object.values(liveSteps),
	);
	const stepIdByToolCallId = new Map<string, string>();
	for (const step of Object.values(steps)) {
		for (const toolCallId of step.toolCallIds) stepIdByToolCallId.set(toolCallId, step.id);
	}
	const hasRenderItemKey = (key: string) =>
		next.some((entry) => entry.key === key || (entry.kind === "agent-step" && entry.items.some((item) => item.key === key)));
	const appendStepItem = (stepId: string, item: AgentStepChildRenderItem): boolean => {
		const key = `agent-step:${stepId}`;
		const existing = next.find((entry): entry is AgentStepRenderItem => entry.kind === "agent-step" && entry.key === key);
		const step = steps[stepId];
		if (!step) return false;
		// 结束的步骤只从已提交位置渲染；在这里新建一份，就是切换会话后残留在尾部的步骤卡片。
		if (!existing && step.status !== "running") return false;
		if (existing) {
			existing.live = true;
			if (!existing.items.some((candidate) => candidate.key === item.key)) existing.items.push(item);
		} else {
			next.push({ kind: "agent-step", key, live: true, step, items: [item] });
		}
		return true;
	};
	let latestContent: LiveTurnItem | undefined;
	for (let index = liveItems.length - 1; index >= 0; index--) {
		if (liveItems[index]?.kind === "user") continue;
		latestContent = liveItems[index];
		break;
	}
	for (const item of liveItems) {
		if (item.kind === "user") {
			if (hasRenderItemKey(item.id)) continue;
			const message: MessageRenderItem = {
				kind: "message",
				key: item.id,
				live: false,
				role: "user",
				text: item.displayText,
				sentAt: item.sentAt,
				statusLabel: item.status === "queued" ? "已发出 · 等待当前步骤结束" : "已发出 · Agent 正在处理",
				queueId: item.status === "queued" ? item.queueId : undefined,
				attachments: item.attachments,
				sources: [],
				copyVisible: false,
				editable: false,
			};
			if (!item.stepId || !appendStepItem(item.stepId, message)) next.push(message);
			continue;
		}
		if (item.kind === "thinking") {
			if (hasRenderItemKey(item.id)) continue;
			const thinking: ThinkingRenderItem = {
				kind: "thinking", key: item.id, live: true, text: item.parts.join(""),
				streaming: thinkingActive && item.turnId === liveTurnId && item === latestContent,
			};
			if (!item.stepId || !appendStepItem(item.stepId, thinking)) next.push(thinking);
			continue;
		}
		if (item.kind === "compaction") {
			if (item.turnId !== liveTurnId || !liveCompaction) continue;
			const compaction: CompactionRenderItem = { kind: "compaction", key: item.id, live: true, state: liveCompaction };
			if (updateLiveCompactionRenderItem(next, item.id, liveCompaction)) continue;
			if (item.stepId && appendStepItem(item.stepId, compaction)) continue;
			next.push(compaction);
			continue;
		}
		if (item.kind === "text") {
			const text = item.parts.join("");
			if (!text.trim() || hasRenderItemKey(item.id)) continue;
			const message: MessageRenderItem = {
				kind: "message",
				key: item.id,
				live: true,
				role: "assistant",
				text,
				attachments: [],
				sources: [],
				copyVisible: false,
				editable: false,
			};
			if (!item.stepId || !appendStepItem(item.stepId, message)) next.push(message);
			continue;
		}
		if (item.kind !== "tools") continue;
		const tools = item.toolIds.flatMap((toolId) => {
			const tool = liveTools[toolId];
			if (!tool || committedToolCallIds.has(toolId) || renderedToolCallIds.has(toolId) || nestedCodemodeCallIds.has(toolId)) return [];
			return [toLiveToolViewModel(tool)];
		});
		if (!tools.length) continue;
		const batchKey = `tool-batch:${item.id}:${tools[0]?.id ?? item.batchId}`;
		if (next.some((entry) => entry.key === `tool-stack:${batchKey}`)) continue;
		const candidateStepIds = new Set(
			tools.flatMap((tool) => {
				const stepId = tool.stepId ?? stepIdByToolCallId.get(tool.id);
				return stepId ? [stepId] : [];
			}),
		);
		const explicitStepId = candidateStepIds.size === 1 ? candidateStepIds.values().next().value : undefined;
		const stepId = explicitStepId;
		const toolsWithStep = stepId
			? tools.map((tool) => (tool.stepId ? tool : { ...tool, stepId }))
			: tools;
		const stack: TranscriptToolStackRenderItem = {
			kind: "tool-stack",
			key: `tool-stack:${batchKey}`,
			live: true,
			collapseForResult: false,
			stepId,
			batches: [{ kind: "tool-batch", key: batchKey, tools: toolsWithStep, stepId }],
		};
		if (!stepId || !appendStepItem(stepId, stack)) next.push(stack);
		for (const tool of toolsWithStep) renderedToolCallIds.add(tool.id);
	}
	for (const incoming of Object.values(liveSteps)) {
		const step = steps[incoming.id]!;
		const key = `agent-step:${step.id}`;
		const existing = next.find((entry): entry is AgentStepRenderItem => entry.kind === "agent-step" && entry.key === key);
		if (existing) {
			existing.live = true;
			existing.step = step;
			continue;
		}
		// 只有进行中的步骤允许出现在已提交游标之后；结束的步骤等它的落盘位置。
		if (step.status !== "running") continue;
		next.push({ kind: "agent-step", key, live: true, step, items: [] });
	}
	return next;
}

function messageStartedAt(message: MessageRenderItem): number | undefined {
	if (message.sentAt !== undefined) return message.sentAt;
	if (!message.timestamp) return undefined;
	const parsed = Date.parse(message.timestamp);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** 已完成回合只使用服务端落盘的起止时间，切换会话后沿用同一口径。 */
function completedTurnDurationLabel(
	userMessage: MessageRenderItem | undefined,
	finalMessage: MessageRenderItem,
): string | undefined {
	const start = userMessage?.timestamp ? Date.parse(userMessage.timestamp) : Number.NaN;
	const end = finalMessage.timestamp ? Date.parse(finalMessage.timestamp) : Number.NaN;
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
	return formatElapsedDuration(end - start);
}

function markCompletedTurnResult(
	turn: ConversationContentRenderItem[],
	completed: boolean,
	runtimeClock?: WorkbenchState["runtimeClock"],
	settledOutcome?: "completed" | "failed" | "aborted",
): ConversationRenderItem[] {
	const hooks = turn.filter(
		(entry): entry is TranscriptItemRenderItem =>
			entry.kind === "item" && entry.item.view?.type === "extension_activity",
	);
	const errors = hooks.filter(
		(entry) => entry.item.view?.type === "extension_activity" &&
			(entry.item.view.status === "failed" || entry.item.view.status === "interrupted"),
	);
	const content = hooks.length
		? turn.filter((entry) => entry.kind !== "item" || entry.item.view?.type !== "extension_activity")
		: turn;
	const firstEntry = content[0];
	const userMessage =
		firstEntry?.kind === "message" && firstEntry.role === "user" ? firstEntry : undefined;
	const hookGroup: HookActivityGroupRenderItem | undefined = errors.length
		? { kind: "hook-group", key: `hook-group:${userMessage?.key ?? errors[0]!.key}`, items: errors }
		: undefined;
	if (!completed) {
		if (!userMessage) return hookGroup ? [...content, hookGroup] : content;
		const serverStartedAt = userMessage.timestamp ? Date.parse(userMessage.timestamp) : Number.NaN;
		const clientClockOffsetMs = runtimeClock ? Date.now() - runtimeNow(runtimeClock) : 0;
		const startedAt = Number.isFinite(serverStartedAt) && runtimeClock
			? serverStartedAt + clientClockOffsetMs : messageStartedAt(userMessage);
		if (startedAt === undefined) return hookGroup ? [...content, hookGroup] : content;
		return [
			userMessage,
			{ kind: "live-elapsed", key: `live-elapsed:${userMessage.key}`, startedAt },
			...content.slice(1).map((entry) => entry.kind === "agent-step" && entry.step.status === "running"
				? { ...entry, clientClockOffsetMs }
				: entry),
			...(hookGroup ? [hookGroup] : []),
		];
	}
	// 已确认失败或取消的回合不再按“末条文本”折叠：保留实际终态，避免把中断位置误判为正常结果。
	if (settledOutcome === "failed" || settledOutcome === "aborted") return hookGroup ? [...content, hookGroup] : content;
	let finalMessageIndex = -1;
	for (let index = content.length - 1; index >= 0; index--) {
		const entry = content[index];
		if (entry?.kind === "message" && entry.role === "assistant" && entry.text) {
			finalMessageIndex = index;
			break;
		}
	}
	if (finalMessageIndex < 0) return hookGroup ? [...content, hookGroup] : content;
	const finalMessage = content[finalMessageIndex];
	if (!finalMessage || finalMessage.kind !== "message") return content;
	const durationLabel = completedTurnDurationLabel(userMessage, finalMessage);
	const completedTurn = durationLabel
		? content.map((entry, index) => (index === finalMessageIndex ? { ...entry, durationLabel } : entry))
		: content;
	const processStartIndex = userMessage ? 1 : 0;
	if (finalMessageIndex <= processStartIndex && !hookGroup) return completedTurn;
	const interactiveResults: TranscriptToolStackRenderItem[] = [];
	const keepProcess = (entry: ConversationContentRenderItem): ConversationContentRenderItem[] => {
		if (entry.kind === "tool-stack") {
			const interactiveBatches = entry.batches.flatMap((batch) => {
				const tools = batch.tools.filter((tool) => INTERACTIVE_UI_TOOL_NAMES.has(tool.name));
				return tools.length ? [{ ...batch, tools }] : [];
			});
			if (!interactiveBatches.length) return [entry];
			const remaining = entry.batches.flatMap((batch) => {
				const tools = batch.tools.filter((tool) => !INTERACTIVE_UI_TOOL_NAMES.has(tool.name));
				return tools.length ? [{ ...batch, tools }] : [];
			});
			interactiveResults.push({
				...entry,
				key: remaining.length ? entry.key + ":interactive" : entry.key,
				batches: interactiveBatches,
				collapseForResult: false,
			});
			return remaining.length ? [{ ...entry, batches: remaining }] : [];
		}
		if (entry.kind === "agent-step") {
			const items = entry.items.flatMap((item) => keepProcess(item) as AgentStepChildRenderItem[]);
			return [{ ...entry, items }];
		}
		return [entry];
	};
	const processItems = completedTurn.slice(processStartIndex, finalMessageIndex).flatMap(keepProcess);
	if (completedTurn.slice(finalMessageIndex + 1).some((entry) => entry.kind === "tool-stack"))
		return hookGroup ? [...completedTurn, hookGroup] : completedTurn;
	const completedFinalMessage = completedTurn[finalMessageIndex];
	if (!completedFinalMessage || completedFinalMessage.kind !== "message") return completedTurn;

	const completedItems: ConversationRenderItem[] = [];
	if (userMessage) completedItems.push(userMessage);
	if (processItems.length) {
		completedItems.push({
			kind: "work-process",
			durationLabel,
			key: `work-process:${completedFinalMessage.key}:0`,
			items: processItems.map((entry) =>
				entry.kind === "tool-stack" ? { ...entry, collapseForResult: true } : entry,
			),
		});
	}
	if (hookGroup) completedItems.push(hookGroup);
	if (processItems.length) completedItems.push({ kind: "result-boundary", key: `result-boundary:${completedFinalMessage.key}` });
	completedItems.push(...interactiveResults, completedFinalMessage, ...completedTurn.slice(finalMessageIndex + 1));
	return completedItems;
}

function markCompletedTurnResults(
	rendered: ConversationContentRenderItem[],
	responseActive: boolean,
	runtimeClock?: WorkbenchState["runtimeClock"],
	settledOutcome?: "completed" | "failed" | "aborted",
): ConversationRenderItem[] {
	const next: ConversationRenderItem[] = [];
	let turn: ConversationContentRenderItem[] = [];
	for (const entry of rendered) {
		if (entry.kind === "message" && entry.role === "user") {
			if (turn.length) next.push(...markCompletedTurnResult(turn, true, runtimeClock));
			turn = [entry];
		} else {
			turn.push(entry);
		}
	}
	if (turn.length) next.push(...markCompletedTurnResult(turn, !responseActive, runtimeClock, settledOutcome));
	return next;
}

export function preserveConversationToolStackKeys(
	items: ConversationRenderItem[],
	previous: readonly ConversationRenderItem[],
): ConversationRenderItem[] {
	const keysByTool = new Map<string, string>();
	const collect = (entries: readonly ConversationRenderItem[]) => {
		for (const entry of entries) {
			if (entry.kind === "tool-stack") {
				for (const batch of entry.batches) for (const tool of batch.tools) keysByTool.set(tool.id, entry.key);
			} else if (entry.kind === "agent-step" || entry.kind === "work-process") collect(entry.items);
		}
	};
	collect(previous);
	const used = new Set<string>();
	const stack = (entry: TranscriptToolStackRenderItem): TranscriptToolStackRenderItem => {
		for (const batch of entry.batches) for (const tool of batch.tools) {
			const key = keysByTool.get(tool.id);
			if (!key || used.has(key)) continue;
			used.add(key);
			return key === entry.key ? entry : { ...entry, key };
		}
		used.add(entry.key);
		return entry;
	};
	const content = (entry: ConversationContentRenderItem): ConversationContentRenderItem => {
		if (entry.kind === "tool-stack") return stack(entry);
		if (entry.kind === "agent-step") return { ...entry, items: entry.items.map((child) => child.kind === "tool-stack" ? stack(child) : child) };
		return entry;
	};
	return items.map((entry) => entry.kind === "work-process" ? { ...entry, items: entry.items.map(content) } :
		entry.kind === "live-elapsed" || entry.kind === "result-boundary" ? entry : content(entry));
}

// 同一调用可能出现在直播、首次执行和后续等待的快照中。保留首次位置，使用最后一次的结果。
function visibleToolCalls(items: ConversationContentRenderItem[]): ConversationContentRenderItem[] {
	let hasWrapper = false;
	const nested = new Map<string, ToolBatchTool>();
	for (const item of items) {
		for (const entry of item.kind === "agent-step" ? item.items : [item]) {
			if (entry.kind !== "tool-stack") continue;
			for (const batch of entry.batches) for (const tool of batch.tools) {
				if (tool.name !== "codemode" && tool.name !== "codemode_wait" && tool.name !== "codemode-store") continue;
				hasWrapper = true;
				for (const call of tool.codemode?.calls ?? []) nested.set(call.id, toCodemodeToolViewModel(call));
			}
		}
	}
	if (!hasWrapper) return items;
	const emitted = new Set<string>();
	const expand = (tool: ToolBatchTool): ToolBatchTool[] => {
		if (tool.name === "codemode-store") return [];
		if (tool.name !== "codemode" && tool.name !== "codemode_wait") return nested.has(tool.id) ? [] : [tool];
		const tools: ToolBatchTool[] = [];
		for (const call of tool.codemode?.calls ?? []) {
			if (call.name === "codemode-store" || emitted.has(call.id)) continue;
			emitted.add(call.id);
			tools.push(nested.get(call.id)!);
		}
		if (tool.images?.length || (tool.state === "output-error" && !tools.some((child) => child.state === "output-error"))) {
			tools.push({ ...tool, name: "处理结果", summary: "", codemode: undefined });
		}
		return tools;
	};
	const stack = (entry: TranscriptToolStackRenderItem): TranscriptToolStackRenderItem[] => {
		const batches = entry.batches.flatMap((batch) => {
			const tools = batch.tools.flatMap(expand);
			return tools.length ? [{ ...batch, tools }] : [];
		});
		return batches.length ? [{ ...entry, batches }] : [];
	};
	return items.flatMap<ConversationContentRenderItem>((item) => {
		if (item.kind === "tool-stack") return stack(item);
		if (item.kind !== "agent-step") return [item];
		return [{ ...item, items: item.items.flatMap<AgentStepChildRenderItem>((child) => child.kind === "tool-stack" ? stack(child) : [child]) }];
	});
}

export function buildConversationRenderItems(
	persistedItems: ConversationContentRenderItem[],
	liveItems: readonly LiveTurnItem[],
	liveTools: WorkbenchState["liveTools"],
	committedToolCallIds: ReadonlySet<string>,
	liveCompaction: LiveCompactionState | undefined,
	liveTurnId: number,
	responseActive: boolean,
	canEditPrompts = false,
	liveSteps: WorkbenchState["liveSteps"] = {},
	runtimeClock?: WorkbenchState["runtimeClock"],
	editingEntryId?: string,
	settledOutcome?: "completed" | "failed" | "aborted",
	thinkingActive = responseActive,
): ConversationRenderItem[] {
	const withLive = appendLiveRenderItems(
		persistedItems,
		liveItems,
		liveTools,
		committedToolCallIds,
		liveCompaction,
		liveTurnId,
		liveSteps,
		thinkingActive,
	);
	for (let index = 0; index < withLive.length; index++) {
		const entry = withLive[index];
		if (entry?.kind !== "message" || entry.role !== "user") continue;
		const editable = canEditPrompts && Boolean(entry.entryId);
		const editing = editable && entry.entryId === editingEntryId;
		if (entry.editable !== editable || entry.editing !== editing) withLive[index] = { ...entry, editable, editing };
	}
	if (!responseActive) {
		for (let index = withLive.length - 1; index >= 0; index--) {
			const entry = withLive[index];
			if (entry?.kind !== "message" || entry.role !== "assistant" || !entry.text) continue;
			withLive[index] = { ...entry, copyVisible: true };
			break;
		}
	}
	return markCompletedTurnResults(visibleToolCalls(withLive), responseActive, runtimeClock, settledOutcome);
}
