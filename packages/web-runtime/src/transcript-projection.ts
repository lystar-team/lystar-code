import { type ToolActivitySnapshot, toolInputSummary } from "@earendil-works/pi-coding-agent/core";
import type {
	AgentStep,
	JsonValue,
	ToolActivity,
	ToolDiff,
	TranscriptCodemodeDetails,
	TranscriptFile,
	TranscriptItem,
	TranscriptSubagentRef,
	TranscriptViewItem,
	TranscriptWebSearchSource,
} from "@lystar/code-web-protocol";
import { AGENT_STEP_CUSTOM_TYPE, AGENT_STEP_TOOL_NAMES } from "./agent-steps.ts";
import {
	EXTENSION_ACTIVITY_CUSTOM_TYPE,
	EXTENSION_NOTIFICATION_CUSTOM_TYPE,
	type ExtensionActivityRecord,
	parseExtensionActivityRecord,
} from "./extension-activity.ts";
import { isDiffTool, toolProgressDiff, toolRecord } from "./tool-progress.ts";
import { joinTranscriptText, type TranscriptTextPart, transcriptTextPart } from "./transcript-content-reference.ts";

const INTERNAL_FILE_REFERENCE_PATTERN = /<file\b[^>]*>[\s\S]*?<\/file>/gu;
const FILE_ATTRIBUTE_PATTERN = /\bname="([^"]*)"/u;
const FILENAME_ATTRIBUTE_PATTERN = /\bfilename="([^"]*)"/u;
const MIME_TYPE_ATTRIBUTE_PATTERN = /\bmimeType="([^"]*)"/u;
const INTERNAL_PROMPT_BLOCK_PATTERNS = [
	/<file\b[^>]*>[\s\S]*?<\/file>/gu,
	/<skill\b[^>]*\blocation="[^"]+"[^>]*>[\s\S]*?<\/skill>/gu,
	/<skill_references\b[^>]*>[\s\S]*?<\/skill_references>/gu,
] as const;

const FILE_MIME_TYPES: Record<string, string> = {
	".avif": "image/avif",
	".bmp": "image/bmp",
	".csv": "text/csv",
	".css": "text/css",
	".doc": "application/msword",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".html": "text/html",
	".js": "text/javascript",
	".json": "application/json",
	".md": "text/markdown",
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".ppt": "application/vnd.ms-powerpoint",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".svg": "image/svg+xml",
	".ts": "text/typescript",
	".txt": "text/plain",
	".webp": "image/webp",
	".xls": "application/vnd.ms-excel",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".yaml": "text/yaml",
	".yml": "text/yaml",
	".zip": "application/zip",
};

const HIDDEN_SESSION_ENTRY_TYPES = new Set([
	"session",
	"thinking_level_change",
	"model_change",
	"label",
	"session_info",
]);

export function stripInternalPromptContent(value: string): string {
	let projected = value;
	for (const pattern of INTERNAL_PROMPT_BLOCK_PATTERNS) projected = projected.replace(pattern, "");
	return projected
		.replace(/[ \t]+\n/gu, "\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
}

const TEXT_LIMIT = 16 * 1024;
const TOOL_CALL_LIMIT = 32;

type JsonRecord = Record<string, JsonValue>;

export interface TranscriptToolCallProjection {
	name: string;
	summary: string;
	stepId?: string;
	href?: string;
	diff?: ToolDiff;
	imageGeneration?: {
		prompt?: string;
		requestedModel?: string;
		profile?: string;
	};
}

export type TranscriptToolCallIndex = ReadonlyMap<string, TranscriptToolCallProjection>;

function record(value: JsonValue | undefined): JsonRecord | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function subagentReferences(details: JsonValue | undefined): TranscriptSubagentRef[] {
	const source = record(details);
	if (!Array.isArray(source?.results)) return [];
	const states = new Set<TranscriptSubagentRef["state"]>([
		"queued",
		"running",
		"waiting",
		"succeeded",
		"failed",
		"cancelled",
	]);
	return source.results.flatMap((value) => {
		const result = record(value);
		const runId = typeof result?.runId === "string" ? result.runId : undefined;
		const agentId = typeof result?.agentId === "string" ? result.agentId : undefined;
		const agent = typeof result?.agent === "string" ? result.agent : undefined;
		const task = typeof result?.task === "string" ? result.task : undefined;
		if (!runId || !agentId || !agent || !task) return [];
		const stateValue = result?.state;
		const state =
			typeof stateValue === "string" && states.has(stateValue as TranscriptSubagentRef["state"])
				? (stateValue as TranscriptSubagentRef["state"])
				: undefined;
		return [{ runId, agentId, agent, task, ...(state ? { state } : {}) }];
	});
}

export function projectedCodemodeDetails(
	value: unknown,
	nestedCalls?: JsonValue,
	toolCalls?: TranscriptToolCallIndex,
): TranscriptCodemodeDetails | undefined {
	let source = toolRecord(value);
	if (!source && typeof value === "string") {
		try {
			source = toolRecord(JSON.parse(value));
		} catch {
			// Older transcript entries may store structured details as JSON text.
		}
	}
	if (!source || !Array.isArray(source.calls)) return undefined;
	const nestedById = new Map<string, JsonRecord>();
	const savedCalls = record(nestedCalls)?.calls;
	if (Array.isArray(savedCalls)) {
		for (const value of savedCalls) {
			const saved = record(value);
			if (typeof saved?.id === "string") nestedById.set(saved.id, saved);
		}
	}
	const states = new Set(["running", "ok", "error", "cancelled"]);
	const calls = source.calls.slice(0, 128).flatMap((candidate) => {
		const call = toolRecord(candidate);
		if (
			!call ||
			typeof call.id !== "string" ||
			typeof call.name !== "string" ||
			typeof call.args !== "string" ||
			typeof call.status !== "string" ||
			!states.has(call.status)
		)
			return [];
		const status = call.status as TranscriptCodemodeDetails["calls"][number]["status"];
		let args = nestedById.get(call.id)?.arguments;
		if (args === undefined) {
			try {
				args = JSON.parse(call.args) as JsonValue;
			} catch {
				// 截断参数仍保留原文；文件名只来自实际调用记录。
			}
		}
		const summary =
			typeof call.summary === "string"
				? call.summary
				: args !== undefined
					? toolCallSummary(call.name, args)
					: call.args;
		const diff = call.diff
			? toolProgressDiff("apply_patch", undefined, { details: call.diff })
			: status === "running" || status === "ok"
				? toolProgressDiff(call.name, args)
				: undefined;
		return [
			{
				id: bounded(call.id),
				name: bounded(call.name),
				args: bounded(call.args),
				summary: bounded(summary),
				...(diff ? { diff } : {}),
				...(typeof call.progress === "string" ? { progress: bounded(call.progress) } : {}),
				...(typeof call.result === "string" ? { result: bounded(call.result) } : {}),
				status,
				...(typeof call.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs >= 0
					? { durationMs: call.durationMs }
					: {}),
				...(typeof call.error === "string" ? { error: bounded(call.error) } : {}),
				...(typeof call.cost === "number" && Number.isFinite(call.cost) && call.cost >= 0
					? { cost: call.cost }
					: {}),
			},
		];
	});
	const fullOutputPath = typeof source.fullOutputPath === "string" ? bounded(source.fullOutputPath) : undefined;
	const executionId = typeof source.executionId === "string" ? bounded(source.executionId) : undefined;
	const parentToolCallId = typeof source.parentToolCallId === "string" ? bounded(source.parentToolCallId) : undefined;
	const status =
		source.status === "running" || source.status === "completed" || source.status === "failed"
			? source.status
			: undefined;
	let script: string | undefined;
	const parent = parentToolCallId ? toolCalls?.get(parentToolCallId) : undefined;
	if (parent?.name === "codemode") {
		try {
			const input = toolRecord(JSON.parse(parent.summary));
			if (typeof input?.code === "string") script = input.code;
		} catch {
			// 参数预览可能被截断；不把不完整 JSON 显示为原脚本。
		}
	}
	if (calls.length === 0 && !fullOutputPath && !executionId && !parentToolCallId && !status) return undefined;
	return {
		calls,
		...(fullOutputPath ? { fullOutputPath } : {}),
		...(executionId ? { executionId } : {}),
		...(parentToolCallId ? { parentToolCallId } : {}),
		...(status ? { status } : {}),
		...(script !== undefined ? { source: script } : {}),
	};
}

export function projectedToolActivity(source: ToolActivitySnapshot): ToolActivity {
	const { details, ...activity } = source;
	const codemode =
		activity.name === "codemode" || activity.name === "codemode_wait" ? projectedCodemodeDetails(details) : undefined;
	return { ...activity, ...(codemode ? { codemode } : {}) };
}

function projectedAgentStep(payload: JsonRecord | undefined): AgentStep | undefined {
	if (payload?.type !== "custom" || payload.customType !== AGENT_STEP_CUSTOM_TYPE) return undefined;
	const data = record(payload.data);
	const step = record(data?.step);
	if (
		data?.version !== 1 ||
		typeof step?.id !== "string" ||
		typeof step.title !== "string" ||
		(step.status !== "running" &&
			step.status !== "completed" &&
			step.status !== "failed" &&
			step.status !== "interrupted") ||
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
		status: step.status,
		toolCallIds: step.toolCallIds as string[],
		messageEntryIds: (step.messageEntryIds as string[] | undefined) ?? [],
		startedAt: step.startedAt,
		...(typeof step.endedAt === "number" ? { endedAt: step.endedAt } : {}),
		...(typeof step.summary === "string" ? { summary: step.summary } : {}),
	};
}

function bounded(value: string): string {
	return value.length <= TEXT_LIMIT ? value : `${value.slice(0, TEXT_LIMIT - 1)}…`;
}

function text(value: JsonValue | undefined): string {
	if (typeof value === "string") return bounded(value);
	if (Array.isArray(value)) {
		return bounded(
			value
				.map((part) => {
					const item = record(part);
					if (!item) return typeof part === "string" ? part : "";
					if (item.type === "image") return typeof item.alt === "string" ? item.alt : "";
					if (typeof item.text === "string") return item.text;
					const referencedText = record(item.text);
					if (referencedText?.type === "content_ref" && typeof referencedText.previewHead === "string")
						return referencedText.previewHead;
					if (item.type === "content_ref")
						return typeof item.previewHead === "string" ? item.previewHead : "内容引用";
					return JSON.stringify(item);
				})
				.filter((part) => part.length > 0)
				.join(" "),
		);
	}
	if (value === undefined || value === null) return "";
	const item = record(value);
	if (item?.type === "content_ref")
		return typeof item.previewHead === "string" ? bounded(item.previewHead) : "内容引用";
	return bounded(JSON.stringify(value));
}

function promptText(value: JsonValue | undefined): string {
	if (!Array.isArray(value)) return text(value);
	return bounded(
		value
			.map((part) => {
				const item = record(part);
				if (!item) return typeof part === "string" ? part : "";
				if (item.type === "image") return "";
				if (typeof item.text === "string") return item.text;
				if (item.type === "content_ref")
					return typeof item.previewHead === "string" ? item.previewHead : "内容引用";
				return JSON.stringify(item);
			})
			.filter((part) => part.length > 0)
			.join(" "),
	);
}

function contentRef(value: JsonValue | undefined): string | undefined {
	if (Array.isArray(value)) {
		for (const part of value) {
			const reference = contentRef(part);
			if (reference) return reference;
		}
		return undefined;
	}
	const item = record(value);
	if (!item) return undefined;
	if (item.type === "content_ref" && typeof item.contentRef === "string") return item.contentRef;
	for (const nested of Object.values(item)) {
		const reference = contentRef(nested);
		if (reference) return reference;
	}
	return undefined;
}

function imageMetadata(value: JsonValue | undefined): Array<{
	contentRef: string;
	mimeType: string;
	byteLength: number;
	alt?: string;
}> {
	if (!Array.isArray(value)) return [];
	const images: Array<{ contentRef: string; mimeType: string; byteLength: number; alt?: string }> = [];
	for (const part of value) {
		const item = record(part);
		if (item?.type !== "image") continue;
		const reference = record(item.data);
		if (reference?.type !== "content_ref" || typeof reference.contentRef !== "string") continue;
		const mimeType =
			typeof item.mimeType === "string"
				? item.mimeType
				: typeof reference.mimeType === "string"
					? reference.mimeType
					: undefined;
		const byteLength = reference.byteLength;
		if (!mimeType || typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 0) continue;
		images.push({
			contentRef: reference.contentRef,
			mimeType,
			byteLength,
			...(typeof item.alt === "string" ? { alt: item.alt } : {}),
		});
	}
	return images;
}

function decodeXmlAttribute(value: string): string {
	return value
		.replace(/&quot;/gu, '"')
		.replace(/&apos;/gu, "'")
		.replace(/&lt;/gu, "<")
		.replace(/&gt;/gu, ">");
}

function fileMetadata(value: JsonValue | undefined): TranscriptFile[] {
	const source = text(value);
	const files: TranscriptFile[] = [];
	const seen = new Set<string>();
	for (const match of source.matchAll(INTERNAL_FILE_REFERENCE_PATTERN)) {
		const tag = match[0];
		const rawPath = tag.match(FILE_ATTRIBUTE_PATTERN)?.[1];
		if (!rawPath) continue;
		const path = decodeXmlAttribute(rawPath).trim();
		const rawFilename = tag.match(FILENAME_ATTRIBUTE_PATTERN)?.[1];
		const filename = decodeXmlAttribute(rawFilename ?? "").trim() || path.split(/[\\/]/u).at(-1)?.trim() || "附件";
		const rawMimeType = tag.match(MIME_TYPE_ATTRIBUTE_PATTERN)?.[1];
		const mimeType =
			decodeXmlAttribute(rawMimeType ?? "").trim() ||
			FILE_MIME_TYPES[filename.includes(".") ? `.${filename.split(".").at(-1)!.toLowerCase()}` : ""] ||
			"application/octet-stream";
		if (mimeType.startsWith("image/")) continue;
		const key = `${filename}\0${mimeType}`;
		if (seen.has(key)) continue;
		seen.add(key);
		files.push({ filename, mimeType });
		if (files.length >= 32) break;
	}
	return files;
}

export function promptDisplayText(value: string): string {
	const visible = stripInternalPromptContent(value);
	if (visible) return visible;
	const files = fileMetadata(value);
	return files.length > 0 ? `附件：${files.map((file) => file.filename).join("、")}` : "";
}

function diffValue(value: JsonValue | undefined): { diff?: string; truncated?: boolean } {
	if (typeof value === "string") {
		const diff = bounded(value);
		return { diff, ...(diff.length < value.length ? { truncated: true } : {}) };
	}
	const reference = record(value);
	if (reference?.type === "content_ref" && typeof reference.previewHead === "string") {
		return { diff: bounded(reference.previewHead), truncated: true };
	}
	return {};
}

function number(value: JsonValue | undefined): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function toolDiff(name: string, details: JsonValue | undefined) {
	const source = record(details);
	if (!source || (name !== "edit" && name !== "write" && name !== "apply_patch")) return undefined;
	if (name === "apply_patch") {
		if (!Array.isArray(source.files)) return undefined;
		const files = source.files.flatMap((value) => {
			const file = record(value);
			if (!file) return [];
			const path = typeof file.path === "string" ? file.path : undefined;
			const additions = number(file.additions);
			const deletions = number(file.deletions);
			const operation = typeof file.operation === "string" ? file.operation : undefined;
			const result = diffValue(file.diff);
			if (!path && additions === undefined && deletions === undefined && !operation && !result.diff) {
				return [];
			}
			return [
				{
					...(path ? { path } : {}),
					...(operation ? { operation } : {}),
					...(additions === undefined ? {} : { additions }),
					...(deletions === undefined ? {} : { deletions }),
					...(result.diff === undefined ? {} : { diff: result.diff }),
					...(result.truncated ? { truncated: true } : {}),
				},
			];
		});
		return files.length > 0 ? { files } : undefined;
	}
	const path = typeof source.path === "string" ? source.path : undefined;
	const additions = number(source.additions);
	const deletions = number(source.deletions);
	const operation = typeof source.operation === "string" ? source.operation : undefined;
	const result = diffValue(source.diff);
	if (!path && additions === undefined && deletions === undefined && !operation && !result.diff) return undefined;
	return {
		files: [
			{
				...(path ? { path } : {}),
				...(operation ? { operation } : {}),
				...(additions === undefined ? {} : { additions }),
				...(deletions === undefined ? {} : { deletions }),
				...(result.diff === undefined ? {} : { diff: result.diff }),
				...(result.truncated ? { truncated: true } : {}),
			},
		],
	};
}

function mergeToolDiff(previous: ToolDiff | undefined, next: ToolDiff | undefined): ToolDiff | undefined {
	if (!next) return previous;
	if (!previous) return next;
	return {
		files: next.files.map((file, index) => {
			const previousFile = file.path
				? previous.files.find((candidate) => candidate.path === file.path)
				: previous.files[index];
			return {
				...(previousFile ?? {}),
				...file,
				...(file.path === undefined && previousFile?.path ? { path: previousFile.path } : {}),
			};
		}),
	};
}

function toolCallSummary(name: string, argumentsValue: JsonValue | undefined): string {
	if (name === "codemode") return toolInputSummary(name, argumentsValue);
	const argumentsRecord = record(argumentsValue);
	if (name === "bash" && typeof argumentsRecord?.command === "string") return argumentsRecord.command;
	if (name === "read" || name === "edit" || name === "write" || name === "apply_patch") {
		for (const key of ["path", "file_path", "filename"]) {
			if (typeof argumentsRecord?.[key] !== "string") continue;
			const path = argumentsRecord[key];
			if (name !== "read") return path === name ? JSON.stringify({ path }) : path;
			const offset = argumentsRecord.offset;
			const limit = argumentsRecord.limit;
			return typeof offset === "number" || typeof limit === "number"
				? JSON.stringify({
						path,
						...(typeof offset === "number" ? { offset } : {}),
						...(typeof limit === "number" ? { limit } : {}),
					})
				: path === name
					? JSON.stringify({ path })
					: path;
		}
	}
	return text(argumentsValue);
}

function imageGenerationCallMetadata(
	name: string,
	argumentsValue: JsonValue | undefined,
): TranscriptToolCallProjection["imageGeneration"] {
	if (name !== "image_gen") return undefined;
	const argumentsRecord = record(argumentsValue);
	if (!argumentsRecord) return undefined;
	const prompt = typeof argumentsRecord.prompt === "string" ? bounded(argumentsRecord.prompt) : undefined;
	const requestedModel = typeof argumentsRecord.model === "string" ? bounded(argumentsRecord.model) : undefined;
	const profile = typeof argumentsRecord.profile === "string" ? bounded(argumentsRecord.profile) : undefined;
	if (!prompt && !requestedModel && !profile) return undefined;
	return {
		...(prompt ? { prompt } : {}),
		...(requestedModel ? { requestedModel } : {}),
		...(profile ? { profile } : {}),
	};
}

function generatedImageSummary(
	name: string,
	call: TranscriptToolCallProjection | undefined,
	details: JsonValue | undefined,
): string {
	if (name !== "image_gen") return call?.summary ?? name;
	const result = record(details);
	const model = typeof result?.model === "string" ? bounded(result.model) : undefined;
	const savedPath = typeof result?.savedPath === "string" ? result.savedPath : undefined;
	const filename = savedPath?.replaceAll("\\", "/").split("/").filter(Boolean).at(-1);
	const metadata = {
		...(call?.imageGeneration?.prompt ? { prompt: call.imageGeneration.prompt } : {}),
		...(model ? { model } : {}),
		...(call?.imageGeneration?.requestedModel ? { requestedModel: call.imageGeneration.requestedModel } : {}),
		...(call?.imageGeneration?.profile ? { profile: call.imageGeneration.profile } : {}),
		...(filename ? { filename: bounded(filename) } : {}),
	};
	return Object.keys(metadata).length > 0 ? bounded(JSON.stringify(metadata)) : (call?.summary ?? name);
}

function toolCallProjection(part: JsonRecord, stepId?: string): TranscriptToolCallProjection | undefined {
	if (part.type !== "toolCall" || typeof part.id !== "string") return undefined;
	const name = typeof part.name === "string" ? part.name : "Tool";
	if (AGENT_STEP_TOOL_NAMES.has(name)) return undefined;
	const argumentsValue = record(part.arguments);
	const href =
		typeof argumentsValue?.url === "string"
			? argumentsValue.url
			: typeof argumentsValue?.path === "string"
				? `file://${argumentsValue.path}`
				: typeof argumentsValue?.file_path === "string"
					? `file://${argumentsValue.file_path}`
					: undefined;
	const diff = toolProgressDiff(name, part.arguments);
	const imageGeneration = imageGenerationCallMetadata(name, part.arguments);
	return {
		name,
		summary: toolCallSummary(name, part.arguments),
		...(stepId ? { stepId } : {}),
		...(href ? { href } : {}),
		...(diff ? { diff } : {}),
		...(imageGeneration ? { imageGeneration } : {}),
	};
}

function toolCallView(part: JsonRecord, stepByToolCall: ReadonlyMap<string, string>): TranscriptViewItem | undefined {
	const projection = toolCallProjection(part, typeof part.id === "string" ? stepByToolCall.get(part.id) : undefined);
	if (!projection || typeof part.id !== "string") return undefined;
	return {
		type: "tool_call",
		calls: [
			{
				id: part.id,
				name: projection.name,
				...(projection.stepId ? { stepId: projection.stepId } : {}),
				summary: projection.summary,
				...(projection.href ? { href: projection.href } : {}),
			},
		],
	};
}

type TranscriptImageMetadata = ReturnType<typeof imageMetadata>;

function webSearchSource(value: string, title?: string): TranscriptWebSearchSource | undefined {
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return { url: url.toString(), title: bounded(title?.trim() || url.hostname) };
	} catch {
		return undefined;
	}
}

function webSearchCitations(content: JsonValue | undefined): TranscriptWebSearchSource[] {
	if (!Array.isArray(content)) return [];
	const sources = new Map<string, TranscriptWebSearchSource>();
	for (const part of content) {
		const item = record(part);
		if (!item || !Array.isArray(item.annotations)) continue;
		for (const annotation of item.annotations) {
			const candidate = record(annotation);
			if (candidate?.type !== "url_citation" || typeof candidate.url !== "string") continue;
			const source = webSearchSource(
				candidate.url,
				typeof candidate.title === "string" ? candidate.title : undefined,
			);
			if (source && !sources.has(source.url)) sources.set(source.url, source);
		}
	}
	return [...sources.values()];
}

function webSearchView(
	part: JsonRecord,
	citations: readonly TranscriptWebSearchSource[],
): Extract<TranscriptViewItem, { type: "web_search" }> | undefined {
	if (part.type !== "webSearchCall" || typeof part.id !== "string") return undefined;
	const status = part.status;
	if (status !== "in_progress" && status !== "searching" && status !== "completed" && status !== "failed")
		return undefined;

	const action = record(part.action);
	const citationTitles = new Map(citations.map((citation) => [citation.url, citation.title]));
	const sourceValues = action?.type === "search" && Array.isArray(action.sources) ? action.sources : [];
	const sourceUrls = sourceValues.flatMap((value) => {
		const source = record(value);
		return typeof source?.url === "string" ? [source.url] : [];
	});
	if (action?.type === "open_page" || action?.type === "find_in_page") {
		if (typeof action.url === "string") sourceUrls.push(action.url);
	}
	const sources = new Map<string, TranscriptWebSearchSource>();
	for (const url of sourceUrls) {
		const source = webSearchSource(url, citationTitles.get(url));
		if (source && !sources.has(source.url)) sources.set(source.url, source);
	}
	if (sources.size === 0) {
		for (const citation of citations) sources.set(citation.url, citation);
	}
	const query =
		action?.type === "search"
			? typeof action.query === "string"
				? action.query
				: Array.isArray(action.queries)
					? action.queries.find((value): value is string => typeof value === "string" && value.trim().length > 0)
					: undefined
			: undefined;
	return {
		type: "web_search",
		id: part.id,
		status,
		...(query ? { query: bounded(query) } : {}),
		...(action?.type === "search" || action?.type === "open_page" || action?.type === "find_in_page"
			? {
					webSearch: {
						status,
						action: action.type,
						...(query ? { query: bounded(query) } : {}),
						...(typeof action.url === "string" && action.url ? { url: action.url } : {}),
						...(typeof action.pattern === "string" && action.pattern ? { pattern: bounded(action.pattern) } : {}),
						sources: [...sources.values()].slice(0, 32),
					},
				}
			: {}),
		sources: [...sources.values()].slice(0, 32),
	};
}

function assistantViews(
	content: JsonValue | undefined,
	images: TranscriptImageMetadata,
	stepByToolCall: ReadonlyMap<string, string>,
): TranscriptViewItem[] {
	if (!Array.isArray(content)) {
		const referenced = typeof content === "object" ? transcriptTextPart(content) : undefined;
		return [
			{
				type: "assistant",
				...(referenced ? joinTranscriptText([referenced], "\n") : { text: text(content) }),
				...(images.length > 0 ? { images } : {}),
			},
		];
	}

	const views: TranscriptViewItem[] = [];
	const citations = webSearchCitations(content);
	let thinkingParts: TranscriptTextPart[] = [];
	let thinkingIndices: number[] = [];
	let textParts: TranscriptTextPart[] = [];
	let textIndices: number[] = [];
	let toolCalls: JsonRecord[] = [];
	let projectedToolCallCount = 0;

	const flushThinking = () => {
		if (thinkingParts.length > 0) {
			views.push({
				type: "thinking",
				...joinTranscriptText(thinkingParts, "\n\n"),
				contentIndices: thinkingIndices,
			});
			thinkingParts = [];
			thinkingIndices = [];
		}
	};
	const flushText = () => {
		if (textParts.length > 0) {
			views.push({ type: "assistant", ...joinTranscriptText(textParts, "\n"), contentIndices: textIndices });
			textParts = [];
			textIndices = [];
		}
	};
	const flushToolCalls = () => {
		if (toolCalls.length > 0) {
			const remaining = TOOL_CALL_LIMIT - projectedToolCallCount;
			const calls = toolCalls.slice(0, Math.max(0, remaining)).flatMap((part) => {
				const view = toolCallView(part, stepByToolCall);
				return view?.type === "tool_call" ? view.calls : [];
			});
			if (calls.length > 0) {
				views.push({ type: "tool_call", calls });
				projectedToolCallCount += calls.length;
			}
			toolCalls = [];
		}
	};

	for (const [contentIndex, part] of content.entries()) {
		const item = record(part);
		if (!item) continue;
		const thinkingPart = transcriptTextPart(item.thinking);
		const textPart = transcriptTextPart(item.text);
		if (item.type === "thinking" && thinkingPart !== undefined) {
			flushText();
			flushToolCalls();
			if (typeof thinkingPart !== "string" || thinkingPart.trim()) {
				thinkingParts.push(thinkingPart);
				thinkingIndices.push(contentIndex);
			}
			continue;
		}
		if (item.type === "text" && textPart !== undefined) {
			flushThinking();
			flushToolCalls();
			if (typeof textPart !== "string" || textPart.trim()) {
				textParts.push(textPart);
				textIndices.push(contentIndex);
			}
			continue;
		}
		if (item.type === "toolCall" && typeof item.id === "string") {
			if (typeof item.name === "string" && AGENT_STEP_TOOL_NAMES.has(item.name)) continue;
			flushThinking();
			flushText();
			toolCalls.push(item);
			continue;
		}
		if (item.type === "webSearchCall" && typeof item.id === "string") {
			flushThinking();
			flushText();
			flushToolCalls();
			const view = webSearchView(item, citations);
			if (view) views.push(view);
			continue;
		}
		if (item.type === "image") continue;
		flushThinking();
		flushText();
		flushToolCalls();
		views.push({ type: "assistant", text: text(item) });
	}
	flushThinking();
	flushText();
	flushToolCalls();

	const assistantIndex = views.findIndex((view) => view.type === "assistant");
	if (images.length > 0 && assistantIndex >= 0) {
		const view = views[assistantIndex];
		if (view?.type === "assistant") views[assistantIndex] = { ...view, images };
	} else if (images.length > 0) {
		views.push({ type: "assistant", text: "", images });
	}
	return views.length > 0 ? views : [{ type: "assistant", text: "", ...(images.length > 0 ? { images } : {}) }];
}

export function projectedAgentStepFromItem(item: TranscriptItem): AgentStep | undefined {
	return projectedAgentStep(record(item.payload));
}

function transcriptReferenceIds(item: TranscriptItem): {
	entryIds: Set<string>;
	toolCallIds: Set<string>;
	stepIds: Set<string>;
} {
	const entryIds = new Set([item.entryId]);
	const toolCallIds = new Set<string>();
	const stepIds = new Set<string>();
	const projectedStep = projectedAgentStepFromItem(item);
	if (projectedStep) stepIds.add(projectedStep.id);
	const payload = record(item.payload);
	const entryMessage = record(payload?.message);
	if (typeof entryMessage?.toolCallId === "string") toolCallIds.add(entryMessage.toolCallId);
	if (Array.isArray(entryMessage?.content)) {
		for (const part of entryMessage.content) {
			const candidate = record(part);
			if (typeof candidate?.id === "string") toolCallIds.add(candidate.id);
		}
	}
	return { entryIds, toolCallIds, stepIds };
}

export function relevantAgentSteps(
	items: readonly TranscriptItem[],
	steps: readonly AgentStep[] | undefined,
): AgentStep[] {
	if (!steps?.length || !items.length) return [];
	const entryIds = new Set<string>();
	const toolCallIds = new Set<string>();
	const stepIds = new Set<string>();
	for (const item of items) {
		const references = transcriptReferenceIds(item);
		for (const id of references.entryIds) entryIds.add(id);
		for (const id of references.toolCallIds) toolCallIds.add(id);
		for (const id of references.stepIds) stepIds.add(id);
	}
	return steps.filter(
		(step) =>
			stepIds.has(step.id) ||
			(step.messageEntryIds ?? []).some((id) => entryIds.has(id)) ||
			step.toolCallIds.some((id) => toolCallIds.has(id)),
	);
}

function message(item: TranscriptItem): JsonRecord | undefined {
	return record(record(item.payload)?.message);
}

function projectTranscriptViews(
	item: TranscriptItem,
	toolCalls: TranscriptToolCallIndex = new Map(),
	stepByToolCall: ReadonlyMap<string, string> = new Map(),
	latestStepEntryIds?: ReadonlySet<string>,
): TranscriptViewItem[] {
	const payload = record(item.payload);
	if (
		HIDDEN_SESSION_ENTRY_TYPES.has(item.kind) ||
		(typeof payload?.type === "string" && HIDDEN_SESSION_ENTRY_TYPES.has(payload.type))
	) {
		return [];
	}
	if (item.kind === "custom_message" || payload?.type === "custom_message") {
		const content = payload?.content;
		const images = imageMetadata(content);
		const files = fileMetadata(content);
		if (payload?.display !== true) {
			if (typeof payload?.customType !== "string" || !payload.customType) return [];
			const inputText =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content
								.flatMap((part) => {
									const block = record(part);
									return typeof block?.text === "string" ? [block.text] : [];
								})
								.join("\n")
						: promptText(content);
			return [
				{
					type: "extension_entry",
					customType: bounded(payload.customType),
					input: {
						text: inputText,
						...(images.length > 0 ? { images } : {}),
						...(files.length > 0 ? { files } : {}),
					},
				},
			];
		}
		return [
			{
				type: "custom_message",
				text: promptText(content),
				...(images.length > 0 ? { images } : {}),
				...(files.length > 0 ? { files } : {}),
			},
		];
	}
	const entryMessage = message(item);
	const role = entryMessage?.role;
	if (role === "system") return [];
	const content = entryMessage?.content ?? payload?.text;
	const images = imageMetadata(content);
	const files = fileMetadata(content);
	if (role === "user") {
		return [
			{
				type: "user",
				text: stripInternalPromptContent(promptText(content)),
				...(images.length > 0 ? { images } : {}),
				...(files.length > 0 ? { files } : {}),
			},
		];
	}
	if (role === "thinking") return [{ type: "thinking", text: text(content) }];
	if (role === "bashExecution" && entryMessage) {
		const lines = [`$ ${typeof entryMessage.command === "string" ? entryMessage.command : ""}`];
		if (typeof entryMessage.output === "string" && entryMessage.output) lines.push(entryMessage.output);
		if (entryMessage.cancelled === true) lines.push("已取消");
		else if (typeof entryMessage.exitCode === "number" && entryMessage.exitCode !== 0)
			lines.push(`退出码 ${entryMessage.exitCode}`);
		if (entryMessage.truncated === true) lines.push("输出已截断");
		return [{ type: "bash", text: bounded(lines.join("\n")) }];
	}
	if (role === "toolResult" && entryMessage) {
		if (typeof entryMessage.toolName === "string" && AGENT_STEP_TOOL_NAMES.has(entryMessage.toolName)) return [];
		const isError = entryMessage?.isError === true;
		const callId = typeof entryMessage.toolCallId === "string" ? entryMessage.toolCallId : item.entryId;
		const call = toolCalls.get(callId);
		const name = call?.name ?? (typeof entryMessage.toolName === "string" ? entryMessage.toolName : "Tool");
		const detail = text(content);
		const resultDiff = toolDiff(
			typeof entryMessage.toolName === "string" ? entryMessage.toolName : name,
			entryMessage.details,
		);
		const diff = isError ? resultDiff : mergeToolDiff(call?.diff, resultDiff);
		const summary =
			(name === "edit" || name === "write") && (!call?.summary || call.summary === name) && diff?.files[0]?.path
				? toolCallSummary(name, { path: diff.files[0].path })
				: generatedImageSummary(name, call, entryMessage.details);
		const subagents = name === "subagent" ? subagentReferences(entryMessage.details) : [];
		const codemode =
			name === "codemode" || name === "codemode_wait"
				? projectedCodemodeDetails(entryMessage.details, entryMessage.nestedCalls, toolCalls)
				: undefined;
		return [
			{
				type: "tool_result",
				callId,
				name,
				...(stepByToolCall.get(callId) ? { stepId: stepByToolCall.get(callId) } : {}),
				status: isError ? "error" : "success",
				summary,
				...(detail ? { detail } : {}),
				...(contentRef(content) ? { contentRef: contentRef(content) } : {}),
				...(diff ? { diff } : {}),
				...(images.length > 0 ? { images } : {}),
				...(subagents.length > 0 ? { subagents } : {}),
				...(codemode ? { codemode } : {}),
			},
		];
	}
	if (role === "assistant" && entryMessage) {
		const views = assistantViews(content, images, stepByToolCall);
		const stopReason = entryMessage.stopReason;
		if (stopReason !== "error" && stopReason !== "aborted") return views;
		const errorMessage = typeof entryMessage.errorMessage === "string" ? entryMessage.errorMessage.trim() : "";
		const failureText =
			stopReason === "aborted"
				? errorMessage
					? `请求已取消：${bounded(errorMessage)}`
					: "请求已取消"
				: errorMessage
					? `请求失败：${bounded(errorMessage)}`
					: "模型响应失败";
		const visibleViews = views.filter((view) => {
			if (view.type !== "assistant") return true;
			return Boolean(view.text.trim() || view.images?.length);
		});
		return [...visibleViews, { type: "system", text: failureText }];
	}
	if (item.kind === "compaction") {
		const source = record(payload);
		const summary = typeof source?.summary === "string" ? bounded(source.summary) : "";
		const tokensBefore = number(source?.tokensBefore);
		return [
			{
				type: "summary",
				variant: "compaction",
				title: "上下文压缩",
				text: summary,
				...(tokensBefore === undefined ? {} : { tokensBefore }),
			},
		];
	}
	if (item.kind === "branch_summary") {
		const source = record(payload);
		return [
			{
				type: "summary",
				variant: "branch_summary",
				title: "分支摘要",
				text: typeof source?.summary === "string" ? bounded(source.summary) : text(payload),
			},
		];
	}
	if (item.kind === "custom" || payload?.type === "custom") {
		const step = projectedAgentStep(payload);
		if (step) {
			return !latestStepEntryIds || latestStepEntryIds.has(item.entryId) ? [{ type: "agent_step", step }] : [];
		}
		const customType = typeof payload?.customType === "string" ? payload.customType : "";
		if (!customType) return [];
		if (customType === "context_window") return [];
		if (customType === "fast_mode") {
			const enabled = record(payload?.data)?.enabled;
			return typeof enabled === "boolean"
				? [{ type: "system", text: enabled ? "已切换至快速模式" : "已切换至普通模式" }]
				: [];
		}
		if (customType === "bash") return [{ type: "bash", text: text(payload) }];
		if (customType === EXTENSION_ACTIVITY_CUSTOM_TYPE) {
			const activity = parseExtensionActivityRecord(payload?.data);
			if (activity) return [extensionActivityView(activity, [])];
		}
		if (customType === EXTENSION_NOTIFICATION_CUSTOM_TYPE) {
			const notification = record(payload?.data);
			if (
				typeof notification?.message !== "string" ||
				(notification.type !== "info" && notification.type !== "warning" && notification.type !== "error")
			)
				return [];
			return [
				{
					type: "extension_entry",
					customType,
					notification: { message: bounded(notification.message), type: notification.type },
				},
			];
		}
		const data = payload?.data;
		const details = data === undefined ? undefined : bounded(JSON.stringify(data, null, 2));
		return [{ type: "extension_entry", customType: bounded(customType), ...(details ? { details } : {}) }];
	}
	return [{ type: "system", text: text(payload) }];
}

function extensionActivityRecordFromItem(item: TranscriptItem): ExtensionActivityRecord | undefined {
	if (item.kind !== "custom") return undefined;
	const payload = record(item.payload);
	if (payload?.type !== "custom" || payload.customType !== EXTENSION_ACTIVITY_CUSTOM_TYPE) return undefined;
	return parseExtensionActivityRecord(payload.data);
}

function extensionActivityView(
	activity: ExtensionActivityRecord,
	relatedEntries: readonly TranscriptItem[],
): TranscriptViewItem {
	const details = relatedEntries.flatMap((item) => {
		const payload = record(item.payload);
		if (payload?.type !== "custom" || typeof payload.customType !== "string") return [];
		return [
			{ customType: bounded(payload.customType), ...(payload.data === undefined ? {} : { data: payload.data }) },
		];
	});
	const detailsText =
		details.length > 0
			? bounded(JSON.stringify(details, null, 2))
			: activity.phase === "end" && activity.details
				? bounded(activity.details)
				: undefined;
	return {
		type: "extension_activity",
		activityId: activity.activityId,
		extensionPath: bounded(activity.extensionPath),
		hook: bounded(activity.hook),
		status: activity.phase === "start" ? "running" : activity.status,
		...(activity.phase === "end" ? { durationMs: activity.durationMs } : {}),
		...(activity.phase === "end" && activity.error ? { error: bounded(activity.error) } : {}),
		...(detailsText ? { details: detailsText } : {}),
	};
}

function extensionActivityBatchProjection(items: readonly TranscriptItem[]): {
	views: Map<string, TranscriptViewItem>;
	hiddenEntryIds: Set<string>;
} {
	const groups = new Map<
		string,
		{ anchor: TranscriptItem; activity: ExtensionActivityRecord; relatedEntries: TranscriptItem[] }
	>();
	const hiddenEntryIds = new Set<string>();
	const activeActivityIds: string[] = [];

	for (const item of items) {
		const activity = extensionActivityRecordFromItem(item);
		if (activity) {
			let group = groups.get(activity.activityId);
			if (activity.phase === "start") {
				group = { anchor: item, activity, relatedEntries: [] };
				groups.set(activity.activityId, group);
				activeActivityIds.push(activity.activityId);
			} else {
				if (group) {
					group.activity = activity;
					if (group.anchor.entryId !== item.entryId) hiddenEntryIds.add(item.entryId);
				} else {
					group = { anchor: item, activity, relatedEntries: [] };
					groups.set(activity.activityId, group);
				}
				for (let index = activeActivityIds.length - 1; index >= 0; index--) {
					if (activeActivityIds[index] === activity.activityId) activeActivityIds.splice(index, 1);
				}
			}
			continue;
		}

		const activeActivityId = activeActivityIds.at(-1);
		const group = activeActivityId ? groups.get(activeActivityId) : undefined;
		const payload = record(item.payload);
		if (
			group &&
			item.kind === "custom" &&
			payload?.customType !== AGENT_STEP_CUSTOM_TYPE &&
			payload?.customType !== EXTENSION_NOTIFICATION_CUSTOM_TYPE
		) {
			group.relatedEntries.push(item);
		}
	}

	const views = new Map<string, TranscriptViewItem>();
	const entriesById = new Map(items.map((item) => [item.entryId, item]));
	for (const group of groups.values()) {
		let relatedEntries: TranscriptItem[];
		if (group.activity.phase === "end") {
			relatedEntries = group.activity.relatedEntryIds.flatMap((entryId) => {
				const item = entriesById.get(entryId);
				return item?.kind === "custom" ? [item] : [];
			});
		} else {
			relatedEntries = group.relatedEntries;
		}
		for (const item of relatedEntries) hiddenEntryIds.add(item.entryId);
		views.set(group.anchor.entryId, extensionActivityView(group.activity, relatedEntries));
	}
	return { views, hiddenEntryIds };
}

export function projectTranscriptItems(
	item: TranscriptItem,
	toolCalls: TranscriptToolCallIndex = new Map(),
): TranscriptItem[] {
	const views = projectTranscriptViews(item, toolCalls);
	return views.map((view, viewIndex) => ({
		...item,
		...(views.length > 1 ? { viewIndex } : {}),
		view,
	}));
}

export function projectTranscriptBatch(
	items: readonly TranscriptItem[],
	knownAgentSteps: readonly AgentStep[] = [],
	contextCalls: readonly TranscriptItem[] = [],
	pendingFileCalls?: Map<string, TranscriptToolCallProjection>,
): TranscriptItem[] {
	const stepByToolCall = new Map<string, string>();
	const latestStepEntryIdsByStep = new Map<string, string>();
	for (const item of items) {
		const step = projectedAgentStepFromItem(item);
		if (!step) continue;
		latestStepEntryIdsByStep.set(step.id, item.entryId);
		for (const toolCallId of step.toolCallIds) stepByToolCall.set(toolCallId, step.id);
	}
	for (const step of knownAgentSteps) {
		for (const toolCallId of step.toolCallIds) stepByToolCall.set(toolCallId, step.id);
	}
	const toolCalls = new Map<string, TranscriptToolCallProjection>(pendingFileCalls);
	for (const item of [...contextCalls, ...items]) {
		const payload = record(item.payload);
		const entryMessage = record(payload?.message);
		if (entryMessage?.role !== "assistant" || !Array.isArray(entryMessage.content)) continue;
		for (const part of entryMessage.content) {
			const candidate = record(part);
			const projection =
				candidate && typeof candidate.id === "string"
					? toolCallProjection(candidate, stepByToolCall.get(candidate.id))
					: undefined;
			if (candidate && typeof candidate.id === "string" && projection) toolCalls.set(candidate.id, projection);
		}
	}
	// 实时提交按批次到达；仅保留尚未返回结果的文件调用预览。
	if (pendingFileCalls) {
		for (const [id, call] of toolCalls) {
			if (call.name === "read" || isDiffTool(call.name)) pendingFileCalls.set(id, call);
		}
	}
	const latestStepEntryIds = new Set(latestStepEntryIdsByStep.values());
	const extensionActivities = extensionActivityBatchProjection(items);
	const projectedItems = items.flatMap((item) => {
		const activityView = extensionActivities.views.get(item.entryId);
		if (activityView) return [{ ...item, view: activityView }];
		if (extensionActivities.hiddenEntryIds.has(item.entryId)) return [];
		const views = projectTranscriptViews(item, toolCalls, stepByToolCall, latestStepEntryIds);
		return views.map((view, viewIndex) => ({
			...item,
			...(views.length > 1 ? { viewIndex } : {}),
			view,
		}));
	});
	for (const item of projectedItems) {
		if (item.view?.type === "tool_result") pendingFileCalls?.delete(item.view.callId);
	}
	return projectedItems;
}

export function projectTranscriptItem(item: TranscriptItem): TranscriptViewItem {
	return projectTranscriptViews(item)[0] ?? { type: "system", text: "" };
}
