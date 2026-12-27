/**
 * Runs one codemode script in the sandbox. Split from tool.ts and loaded through
 * execute.lazy.ts so the sandbox runtime only loads when a script runs.
 */

import { randomUUID } from "node:crypto";
import type { AgentTool, AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	AnyModel,
	ClassifierContext,
	ImageContent,
	ImagesContext,
	ImagesOptions,
	ModelType,
	ModelTypeMap,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai";
import {
	type CodemodeOutputItem,
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeTool,
	findToolNamed,
	loadQuickJSWasm,
	parseCodemodeSource,
	pendingNamespaceOf,
	renderToolSample,
} from "@earendil-works/pi-codemode";
import {
	DISCOVERY_GLOBALS,
	type DiscoveryCatalog,
	type DiscoveryNamespace,
	discover,
	namedNamespaces,
} from "@earendil-works/pi-codemode/discovery";
import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from "../../config.ts";
import type { ExtensionToolContext, PendingNamespace, ToolNamespace } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { createCollaborationTools } from "../../core/session-tool.ts";
import { toolInputSummary, toolOutputSummary, toolProgressDiff } from "../../core/tool-activity.ts";
import { formatSize, sliceHead, sliceTail } from "../../core/tools/truncate.ts";
import { combineUsage } from "../../core/usage-totals.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import {
	CODEMODE_DOCS_PATH,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeModelRuntime,
	type CodemodeNestedCall,
	type CodemodeStoreEntryData,
	type CodemodeToolDetails,
	type CodemodeToolInput,
	type CodemodeToolOptions,
	getCodemodeCallableTools,
	toCodemodeDeclaration,
} from "./tool.ts";

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
const COLLABORATION_TOOL_NAMES = new Set(createCollaborationTools(() => undefined).map((tool) => tool.name));
const COLLABORATION_IDENTITY_FIELDS = new Set([
	"id",
	"sessionId",
	"senderSessionId",
	"assigneeSessionId",
	"profileId",
	"roomId",
	"taskId",
	"name",
	"profileName",
	"nickname",
	"memberName",
	"activity",
	"status",
	"state",
	"outcome",
	"mode",
	"reason",
]);

function collaborationPreview(value: unknown): string {
	let parsed = value;
	if (typeof value === "string") {
		try {
			parsed = JSON.parse(value);
		} catch {
			return truncateText(value, 4096);
		}
	}
	let remaining = 4096;
	// 保留完整 JSON 结构，避免截断序列化文本后无法识别成员和消息字段。
	return (
		JSON.stringify(parsed, (key, entry: unknown) => {
			if (Array.isArray(entry)) return entry.slice(0, 32);
			if (typeof entry !== "string" || COLLABORATION_IDENTITY_FIELDS.has(key)) return entry;
			const preview = truncateText(entry, Math.max(3, Math.min(1024, remaining)));
			remaining = Math.max(0, remaining - preview.length);
			return preview;
		}) ?? ""
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `models.classify()` and `models.generateImages()` calls one script may have in flight; `Promise.all` over many items queues the rest. */
const MAX_CONCURRENT_MODEL_CALLS = 4;
/**
 * Heap limit for the QuickJS VM. The worker shares pi's process, so without a limit a runaway
 * script can grow to wasm32's 4 GiB and take the session down. Overruns throw
 * `InternalError: out of memory` inside the script.
 */
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
// Shared across calls and sessions. Allow one replacement while a cancelled worker is still exiting.
const DEFAULT_MAX_CODEMODE_WORKERS = 2;

/** `PI_CODEMODE_MAX_WORKERS` if it is a positive integer. Read per call so SDK hosts can set it at runtime. */
function maxCodemodeWorkers(): number {
	const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CODEMODE_WORKERS;
}
/**
 * How long a script waits for a free worker before failing. Bounds the wait when every worker is
 * held by a script that waits on another script, for example an in-process subagent that uses codemode.
 */
const CODEMODE_WORKER_WAIT_MS = 60_000;
let activeCodemodeWorkers = 0;
/** Scripts waiting for a worker, in arrival order. */
const codemodeWorkerWaiters: (() => void)[] = [];

/**
 * Reserve one worker slot, waiting in arrival order while all are taken. Resolves with why it could
 * not reserve one: the signal aborted, or `timeoutMs` passed.
 */
function reserveCodemodeWorker(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<"reserved" | "aborted" | "timeout"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise((resolve) => {
		const settle = (outcome: "reserved" | "aborted" | "timeout") => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			const index = codemodeWorkerWaiters.indexOf(grant);
			if (index >= 0) codemodeWorkerWaiters.splice(index, 1);
			resolve(outcome);
		};
		const grant = () => settle("reserved");
		const onAbort = () => settle("aborted");
		const timer = setTimeout(() => settle("timeout"), timeoutMs);
		codemodeWorkerWaiters.push(grant);
		signal?.addEventListener("abort", onAbort, { once: true });
		admitCodemodeWorkers();
	});
}

/** Give free slots to waiting scripts in arrival order. */
function admitCodemodeWorkers(): void {
	while (codemodeWorkerWaiters.length > 0 && activeCodemodeWorkers < maxCodemodeWorkers()) {
		activeCodemodeWorkers++;
		codemodeWorkerWaiters.shift()?.();
	}
}

function releaseCodemodeWorker(): void {
	activeCodemodeWorkers--;
	admitCodemodeWorkers();
}
const MODEL_TYPES: ReadonlySet<string> = new Set<ModelType>(["chat", "image", "classifier"]);

function truncateText(text: string, maxChars: number): string {
	return text.length > maxChars ? `${sliceHead(text, maxChars - 3)}...` : text;
}

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	try {
		return truncateText(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
	} catch {
		return "";
	}
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function toModelType(value: unknown): ModelType {
	if (typeof value === "string" && MODEL_TYPES.has(value)) return value as ModelType;
	throw new Error(`Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`);
}

function toProvider(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error("provider must be a string");
	return value;
}

/** Catalog entry for scripts. `headers` is dropped because models.json headers can carry credentials. */
function toModelInfo(model: AnyModel): Record<string, unknown> {
	const info: Record<string, unknown> = { ...model };
	delete info.headers;
	return info;
}

/** `an image`, `a classifier`. */
function withArticle(word: string): string {
	return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

/** A JSON value from a script, read field by field: values that are not objects have no fields. */
type ScriptValue = { readonly [key: string]: unknown } | null | undefined;

/** A script value in an error message: `undefined`, `a string`, `an array`, or its keys (`{ prompt }`). */
function describeValue(value: unknown): string {
	if (value === undefined || value === null) return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
	if (typeof value === "object") {
		const keys = Object.keys(value);
		if (keys.length === 0) return "{}";
		return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
	}
	return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

const CLASSIFIER_CONTEXT_SHAPE =
	'{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';

/** Check a script's classifier context, so mistakes fail with the expected shape instead of a provider error. */
function checkClassifierContext(context: unknown): ClassifierContext {
	const fail = (problem: string) =>
		new Error(
			`models.classify() ${problem}. Expected context: ${CLASSIFIER_CONTEXT_SHAPE}. See "Classify" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { state, images, questions } = context as Record<string, unknown>;
	if (typeof state !== "object" || state === null || Array.isArray(state)) {
		throw fail(`context.state must be an object, got ${describeValue(state)}`);
	}
	if (images !== undefined) {
		if (!Array.isArray(images)) throw fail(`context.images must be an array, got ${describeValue(images)}`);
		images.forEach((image: ScriptValue, index) => {
			if (image?.type !== "image" || typeof image.data !== "string" || typeof image.mimeType !== "string") {
				throw fail(`context.images[${index}] must be an image block, got ${describeValue(image)}`);
			}
		});
	}
	if (
		typeof questions !== "object" ||
		questions === null ||
		Array.isArray(questions) ||
		Object.keys(questions).length === 0
	) {
		throw fail(`context.questions must map question IDs to questions, got ${describeValue(questions)}`);
	}
	const isStrings = (values: unknown[]) => values.length > 0 && values.every((value) => typeof value === "string");
	for (const [id, question] of Object.entries(questions)) {
		const at = `context.questions.${id}`;
		if (typeof question !== "object" || question === null || Array.isArray(question)) {
			throw fail(`${at} must be a question object, got ${describeValue(question)}`);
		}
		const { type, instructions, criteria } = question as Record<string, unknown>;
		if (typeof instructions !== "string") throw fail(`${at}.instructions must be a string`);
		if (type === "choice") {
			if (
				typeof criteria !== "object" ||
				criteria === null ||
				Array.isArray(criteria) ||
				!isStrings(Object.values(criteria))
			) {
				throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
			}
		} else if (type === "score") {
			if (!Array.isArray(criteria) || !isStrings(criteria)) {
				throw fail(`${at} is a "score" question, so criteria must list the levels as strings, lowest first`);
			}
		} else if (type === "bool") {
			const labels = criteria as ScriptValue;
			if (typeof labels?.true !== "string" || typeof labels.false !== "string") {
				throw fail(`${at} is a "bool" question, so criteria must be { true: string, false: string }`);
			}
		} else {
			throw fail(`${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(type)}`);
		}
	}
	return context as unknown as ClassifierContext;
}

/** Check a script's image context, so mistakes such as `{ prompt }` fail with the expected shape. */
function checkImagesContext(context: unknown): ImagesContext {
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { input } = context as Record<string, unknown>;
	if (!Array.isArray(input) || input.length === 0) {
		throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
	}
	input.forEach((block: ScriptValue, index) => {
		if (block?.type === "text" && typeof block.text === "string") return;
		if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") return;
		throw fail(`context.input[${index}] must be a text or image block, got ${describeValue(block)}`);
	});
	return context as unknown as ImagesContext;
}

type CodemodeImagesOptions = Pick<ImagesOptions, "aspectRatio" | "size">;

const IMAGES_OPTION_KEYS = new Set(["aspectRatio", "size"]);

/** Validate optional generation options from a script; unknown keys throw, so typos and request fields such as `apiKey` never pass silently. */
function checkImagesOptions(options: unknown): CodemodeImagesOptions | undefined {
	if (options === undefined || options === null) return undefined;
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected options: { aspectRatio?, size? }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof options !== "object" || Array.isArray(options)) {
		throw fail(`expects an options object as its third argument, got ${describeValue(options)}`);
	}
	const record = options as Record<string, unknown>;
	const unknownKey = Object.keys(record).find((key) => !IMAGES_OPTION_KEYS.has(key));
	if (unknownKey !== undefined) throw fail(`does not accept options.${unknownKey}`);
	const checked: CodemodeImagesOptions = {};
	if (record.aspectRatio !== undefined) {
		if (typeof record.aspectRatio !== "string" || record.aspectRatio.trim().length === 0) {
			throw fail(`options.aspectRatio must be a non-empty string, got ${describeValue(record.aspectRatio)}`);
		}
		checked.aspectRatio = record.aspectRatio.trim();
	}
	if (record.size !== undefined) {
		if (typeof record.size !== "string" || record.size.trim().length === 0) {
			throw fail(`options.size must be a non-empty string, got ${describeValue(record.size)}`);
		}
		checked.size = record.size.trim();
	}
	return Object.keys(checked).length > 0 ? checked : undefined;
}

/** The fields of `ClassifierResult` and `AssistantImages` that a nested call row reports. */
interface ModelCallResult {
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	usage?: Usage;
}

/** Runs at most `limit` calls at once, in call order. */
function createLimiter(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async (run) => {
		if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
		active++;
		try {
			return await run();
		} finally {
			active--;
			waiting.shift()?.();
		}
	};
}

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	if (typeof data !== "object" || data === null) return false;
	const { set, delete: deleted } = data as Partial<CodemodeStoreEntryData>;
	return (
		typeof set === "object" &&
		set !== null &&
		Array.isArray(deleted) &&
		deleted.every((key: unknown) => typeof key === "string")
	);
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(branch: readonly SessionEntry[]): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isStoreEntryData(entry.data)) {
			continue;
		}
		for (const key of entry.data.delete) store.delete(key);
		for (const [key, value] of Object.entries(entry.data.set)) store.set(key, value);
	}
	return Object.fromEntries(store);
}

/** Default token budget for script output. */
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
/** Characters per token when estimating. */
const CHARS_PER_TOKEN = 4;

/** Like the script's `text()`: strings as is, other values as compact JSON. */
function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

/**
 * Lay out the script's output so the model can tell items apart: providers join adjacent text
 * blocks with a newline or with nothing. With more than one text item (`text()` or the returned
 * value), each starts with a `==> text N/M <==` line. `console.*` lines follow all other output in
 * one `<console_output>` block.
 */
function formatOutput(output: readonly CodemodeOutputItem[]): (TextContent | ImageContent)[] {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: (TextContent | ImageContent)[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image") {
			items.push(item);
		} else if (item.console) {
			consoleLines.push(item.text);
		} else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/**
 * Join adjacent text items into one, each part starting on its own line. The separator check looks
 * at the last non-empty part, not the joined text: reading the end of a growing concatenation makes
 * V8 copy it on every item, which is quadratic (#10678).
 */
function joinAdjacentText(items: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const joined: (TextContent | ImageContent)[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function formatCallSummary(calls: readonly CodemodeNestedCall[]): string {
	if (calls.length === 0) return "No tool calls were made.";
	return `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ")}`;
}

function formatError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly CodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	return `${head}\n\n${formatCallSummary(calls)}`;
}

/** Write the full text output to a temp file, like bash does for truncated output. */
async function spillOutput(text: string): Promise<{ path: string } | { error: string }> {
	try {
		return { path: await writeOutputFile("pi-codemode", ".txt", text) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** File extensions of the image types `image()` accepts. Must list every type the sandbox's `image()` detects. */
const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

/**
 * Save each image to a temp file and put a text item with its path before it. The model sees the
 * image but has no other way to reach its bytes: scripts cannot write files, and `write` only takes
 * text. Images shown more than once are saved once.
 */
async function saveImages(items: (TextContent | ImageContent)[]): Promise<(TextContent | ImageContent)[]> {
	const labels = new Map<string, Promise<string>>();
	const label = async ({ data, mimeType }: ImageContent): Promise<string> => {
		const bytes = Buffer.from(data, "base64");
		const kind = `${mimeType}, ${formatSize(bytes.length)}`;
		const extension = IMAGE_EXTENSIONS[mimeType];
		if (!extension) throw new Error(`No file extension for image type ${mimeType}`);
		// A failed write (disk full, unwritable temp dir) must not discard the result of a script whose
		// tool calls already ran, so it becomes part of the label.
		try {
			const path = await writeOutputFile("pi-codemode", extension, bytes);
			return `[Image saved to ${path} (${kind})]`;
		} catch (error) {
			return `[Image (${kind}) could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
		}
	};
	const result = await Promise.all(
		items.map(async (item): Promise<(TextContent | ImageContent)[]> => {
			if (item.type !== "image") return [item];
			let pending = labels.get(item.data);
			if (!pending) {
				pending = label(item);
				labels.set(item.data, pending);
			}
			return [{ type: "text", text: await pending }, item];
		}),
	);
	return result.flat();
}

/**
 * Apply the token budget: when the combined text exceeds it, the text items become one
 * item that keeps the start and end of the text, and images follow it. The full text is written to
 * a temp file.
 */
async function truncateOutput(
	items: (TextContent | ImageContent)[],
	maxTokens: number,
): Promise<{ items: (TextContent | ImageContent)[]; fullOutputPath?: string }> {
	const texts = items.filter((item): item is TextContent => item.type === "text").map((item) => item.text);
	const combined = texts.join("\n");
	const budget = maxTokens * CHARS_PER_TOKEN;
	if (texts.length === 0 || combined.length <= budget) return { items };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const removed = combined.length - headChars - tailChars;
	const head = sliceHead(combined, headChars);
	const tail = sliceTail(combined, tailChars);
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${combined.split("\n").length}\n\n${head}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${tail}`;
	const spilled = await spillOutput(combined);
	text +=
		"path" in spilled
			? `\n\n[Full output: ${spilled.path} (read with offset/limit)]`
			: `\n\n[Could not save the full output: ${spilled.error}]`;
	return {
		items: [{ type: "text", text }, ...items.filter((item) => item.type === "image")],
		...("path" in spilled ? { fullOutputPath: spilled.path } : {}),
	};
}

/**
 * The value a script receives for a nested call: a tool that declares
 * `outputSchema` resolves to its `structuredContent`, also for error results that carry one (such
 * as MCP results with `isError`); any other tool resolves to its text content. Other failures
 * reject with the tool's error text.
 */
function toScriptValue(tool: AgentTool<any>, outcome: AgentToolCallOutcome): unknown {
	const { result } = outcome;
	if (tool.outputSchema && result.structuredContent !== undefined) return result.structuredContent;
	const text = textOf(result);
	if (outcome.isError) throw new Error(text || `Tool "${tool.name}" failed`);
	return text;
}

/**
 * Run one script. Without a session context (a plain Agent or a direct call) scripts cannot call
 * tools, `store()` starts empty, and writes are dropped.
 */
export async function executeCodemode(
	toolCallId: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions = {},
): Promise<AgentToolResult<CodemodeToolDetails>> {
	const startedAt = performance.now();
	const { code, options: sourceOptions } = parseCodemodeSource(input.code);
	const calls: CodemodeNestedCall[] = [];
	let nestedToolCallCount = 0;
	let terminate = false;
	// Usage of the script's `models.*` calls. Nested tool calls report theirs through the session.
	let modelUsage: Usage | undefined;
	// Images returned by `models.generateImages()`, to notice a script that never shows them.
	let generatedImages = 0;
	const addGeneratedImages = (count: number) => {
		generatedImages += count;
	};
	const addModelUsage = (usage: Usage) => {
		modelUsage = modelUsage ? combineUsage(modelUsage, usage) : usage;
	};

	let shouldPublishProgress = true;
	const snapshot = (): CodemodeToolDetails => ({ calls: calls.map((call) => ({ ...call })) });
	const publish = () => {
		if (shouldPublishProgress) onUpdate?.({ content: [], details: snapshot() });
	};
	publish();

	const callable = ctx ? getCodemodeCallableTools(ctx.tools) : [];
	// ALL_TOOLS entries carry the declaration.
	const guidelines = options.getToolGuidelines?.();
	const samples = new Map(
		callable.map((tool) => [tool.name, renderToolSample(toCodemodeDeclaration(tool, guidelines?.get(tool.name)))]),
	);
	const rows: NestedRows = {
		start: (name, args) => {
			if (name === "session_wait" && sourceOptions.timeoutMs !== undefined)
				throw new Error(
					"session_wait 的等待时长由系统管理。请移除脚本的 timeout_ms，或直接调用 session_wait；子任务仍在执行。",
				);
			const collaboration = COLLABORATION_TOOL_NAMES.has(name);
			const record: CodemodeNestedCall = {
				id: `${toolCallId}/${++nestedToolCallCount}`,
				name: name,
				args: collaboration ? collaborationPreview(args) : previewArgs(args),
				summary: collaboration ? collaborationPreview(args) : toolInputSummary(name, args),
				diff: toolProgressDiff(name, args),
				status: "running",
			};
			calls.push(record);
			publish();
			return { record, startedAt: performance.now() };
		},
		run: async ({ record, startedAt: rowStartedAt }, tool, args, callSignal) => {
			// Only tools from ctx.tools are callable, so ctx is set here.
			if (!ctx) throw new Error("Tool calls need a session");
			record.name = tool.name;
			const collaboration = COLLABORATION_TOOL_NAMES.has(tool.name);
			const outcome = await ctx.executeTool(tool.name, args, {
				signal: callSignal,
				onUpdate: (partial: AgentToolResult<unknown>) => {
					record.progress = collaboration
						? collaborationPreview(textOf(partial))
						: toolOutputSummary(partial, tool.name);
					record.diff = toolProgressDiff(tool.name, args, partial) ?? record.diff;
					publish();
				},
			});
			record.id = outcome.toolCall.id;
			terminate ||= outcome.result.terminate === true;
			if (tool.name === "edit" && isRecord(outcome.result.details)) {
				const metadata = outcome.result.details;
				const keys = [
					"code",
					"path",
					"status",
					"plan",
					"snapshot",
					"sourceRevision",
					"resultRevision",
					"writeState",
					"applied",
					"alreadyApplied",
					"attempt",
					"recoveryAllowed",
					"validationMs",
					"writeMs",
					"durationMs",
				];
				record.diagnostics = Object.fromEntries(
					keys.flatMap((key) => {
						const value = metadata[key];
						return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
							? [[key, value]]
							: [];
					}),
				);
				if (Array.isArray(metadata.issues)) {
					record.diagnostics.issueCount = metadata.issues.length;
					record.diagnostics.issues = metadata.issues
						.slice(0, 20)
						.filter(isRecord)
						.map((issue) => ({
							code: issue.code,
							editIndex: issue.editIndex,
							startLine: issue.startLine,
							endLine: issue.endLine,
							message: typeof issue.message === "string" ? truncateText(issue.message, 500) : undefined,
						}));
				}
			}
			record.result = collaboration
				? collaborationPreview(textOf(outcome.result))
				: toolOutputSummary(outcome.result, tool.name);
			record.diff = outcome.isError ? undefined : toolProgressDiff(tool.name, args, outcome.result);
			record.durationMs = performance.now() - rowStartedAt;
			if (outcome.isError) {
				record.status = callSignal.aborted ? "cancelled" : "error";
				record.error = truncateText(textOf(outcome.result) || `Tool "${tool.name}" failed`, ERROR_PREVIEW_CHARS);
			} else {
				record.status = "ok";
			}
			publish();
			return toScriptValue(tool, outcome);
		},
		fail: ({ record, startedAt: rowStartedAt }, error, callSignal) => {
			record.durationMs = performance.now() - rowStartedAt;
			record.status = callSignal.aborted ? "cancelled" : "error";
			record.error = truncateText(error instanceof Error ? error.message : String(error), ERROR_PREVIEW_CHARS);
			publish();
		},
	};
	const sandboxTools: CodemodeTool[] = callable.map((tool) => ({
		name: tool.name,
		description: samples.get(tool.name),
		execute: (args, { signal: callSignal }) => rows.run(rows.start(tool.name, args), tool, args, callSignal),
	}));
	const pending = createPendingCalls(ctx, options, rows);

	const executionRegistry = options.executionRegistry;
	const steeringSignal = executionRegistry ? ctx?.steeringSignal : undefined;
	const deadline = sourceOptions.timeoutMs ?? Number.POSITIVE_INFINITY;
	const waitStartedAt = performance.now();
	const admission = await reserveCodemodeWorker(signal, Math.min(deadline, CODEMODE_WORKER_WAIT_MS));
	const waitedMs = performance.now() - waitStartedAt;
	if (admission !== "reserved") {
		const waited = ((performance.now() - startedAt) / 1000).toFixed(1);
		const reason = signal?.reason;
		const error =
			admission === "aborted"
				? `Script aborted: ${reason instanceof Error ? reason.message : "Execution aborted"}`
				: deadline <= CODEMODE_WORKER_WAIT_MS
					? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
					: `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxCodemodeWorkers()} workers, shared by every session in this process, are held by other scripts. Retry after they finish.`;
		return {
			content: [
				{ type: "text", text: `Script failed\nWall time ${waited} seconds\nOutput:\n` },
				{ type: "text", text: `Script error:\n${error}\n\nThe script did not start.` },
			],
			details: snapshot(),
			isError: true,
		};
	}

	// The reservation moves to the worker when it starts. A late launch sees it released and cannot start.
	let reserved = true;
	let sandbox: CodemodeSandbox | undefined;
	let store: Record<string, unknown>;
	try {
		sandbox = new CodemodeSandbox({
			tools: sandboxTools,
			globals: [
				...createDiscoveryGlobals(callable, pending, options),
				...(options.models && ctx
					? createModelGlobals(
							ctx.modelRegistry,
							toolCallId,
							ctx.sessionManager.getSessionId(),
							calls,
							publish,
							addModelUsage,
							addGeneratedImages,
						)
					: []),
			],
			timeoutMs: Math.max(1, Math.round(deadline - waitedMs)),
			memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			wasm: loadQuickJSWasm(getQuickJSWasmPath()),
			workerUrl: getCodemodeWorkerSpecifier(),
			acquireWorker: () => {
				if (!reserved) throw new Error("The script already settled");
				reserved = false;
				return releaseCodemodeWorker;
			},
		});
		store = ctx ? readCodemodeStore(ctx.sessionManager.getBranch()) : {};
	} catch (error) {
		await sandbox?.close();
		if (reserved) {
			reserved = false;
			releaseCodemodeWorker();
		}
		throw error;
	}

	const activeSandbox = sandbox;
	if (!activeSandbox) throw new Error("Codemode sandbox was not created");
	const execution = activeSandbox.start(code, { signal, steeringSignal, store });

	const completeExecution = async (result: CodemodeResult): Promise<AgentToolResult<CodemodeToolDetails>> => {
		await activeSandbox.close();
		if (reserved) {
			reserved = false;
			releaseCodemodeWorker();
		}
		// Calls still marked running were cut off by the script ending, a timeout, or an abort.
		for (const call of calls) {
			if (call.status === "running") call.status = "cancelled";
		}

		const scriptOutput = [...result.output];
		if (result.ok && !signal?.aborted) {
			const { set, delete: deleted } = result.storeWrites;
			if (Object.keys(set).length > 0 || deleted.length > 0) {
				options.appendEntry?.(CODEMODE_STORE_ENTRY_TYPE, { set, delete: deleted });
			}
			// pi extension: a returned value is appended like text().
			if (result.value !== undefined) scriptOutput.push({ type: "text", text: valueText(result.value) });
		}
		const items = formatOutput(scriptOutput);
		if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result, calls)}` });
		if (generatedImages > 0 && !items.some((item) => item.type === "image")) {
			items.push({
				type: "text",
				text: `Note: models.generateImages() returned ${generatedImages} image${generatedImages === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block).`,
			});
		}

		const truncated = await truncateOutput(
			joinAdjacentText(items),
			sourceOptions.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
		);
		// After truncation, which joins the text items and moves images after them, so each path stays
		// next to its image and is never cut.
		const output = joinAdjacentText(await saveImages(truncated.items));
		const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
		const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds\nOutput:\n`;
		const details = snapshot();
		if (truncated.fullOutputPath) details.fullOutputPath = truncated.fullOutputPath;
		return {
			content: [{ type: "text", text: header }, ...output],
			details,
			...(modelUsage ? { usage: modelUsage } : {}),
			...(terminate ? { terminate: true } : {}),
			...(result.ok ? {} : { isError: true }),
		};
	};

	const outcome = await Promise.race([
		execution.result.then((result) => ({ type: "completed" as const, result })),
		execution.yielded.then(async (yielded) => {
			if (yielded) return { type: "yielded" as const };
			return { type: "completed" as const, result: await execution.result };
		}),
	]);
	if (outcome.type === "yielded") {
		shouldPublishProgress = false;
		if (!ctx || !executionRegistry) {
			return completeExecution(await execution.abort("No execution registry is configured"));
		}

		const executionId = randomUUID();
		const finalResult = execution.result.then(completeExecution);
		return executionRegistry.register(
			ctx.sessionManager.getSessionId(),
			executionId,
			toolCallId,
			finalResult,
			async (reason) => {
				await execution.abort(reason);
			},
			snapshot,
		);
	}
	return completeExecution(outcome.result);
}

/** A row of the script's calls and when it started showing as running. */
interface NestedRow {
	record: CodemodeNestedCall;
	startedAt: number;
}

/** The rows of the script's nested calls: one starts running, then runs its tool or fails before the tool ran. */
interface NestedRows {
	start(name: string, args: unknown): NestedRow;
	run(row: NestedRow, tool: AgentTool<any>, args: unknown, signal: AbortSignal): Promise<unknown>;
	fail(row: NestedRow, error: unknown, signal: AbortSignal): void;
}

/** How long a call, or a lookup, waits for a pending namespace's tools. */
const PENDING_WAIT_MS = 60_000;

/** Tools a missing tool's error lists of its namespace. */
const MISSING_TOOL_LIST = 10;

/** The namespaces pending when a script starts, and what it knows of them while it runs. */
interface ScriptPending {
	/** Their names: the script calls their tools by name (`CodemodeExecuteOptions.pendingNamespaces`). */
	names: string[];
	/** Runs a call to one of their tools (`CodemodeExecuteOptions.executePending`). */
	execute(name: string, args: unknown, context: { signal: AbortSignal }): Promise<unknown>;
	/** Waits until each of the namespaces `names` names stopped being pending, a minute at most. */
	waitFor(names: readonly string[], signal: AbortSignal): Promise<void>;
	/** Those still pending. */
	stillPending(): ToolNamespace[];
	/** Tools registered since the script started under one of them. */
	arrived(): AgentTool<any>[];
	/** How many of them stopped being pending so far: a catalog built before a change is stale. */
	settled(): number;
}

/**
 * The namespaces pending when the script starts (`CodemodeToolOptions.getPendingNamespaces`). A call to one of their
 * tools that the script started without shows as a running row while it waits for the namespace, a minute at most,
 * then runs the tool the name names among the namespace's ({@link findToolNamed}: `tools.Docs.Search` calls
 * `docs__Search`, which runs `docs__search`), or fails saying whether the namespace failed, is still connecting, or has
 * no such tool.
 */
function createPendingCalls(
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions,
	rows: NestedRows,
): ScriptPending {
	const pending = ctx ? (options.getPendingNamespaces?.() ?? []) : [];
	const names = pending.map(({ namespace }) => namespace.name);
	/** How each one stopped being pending: its tools came, or why they will not. */
	const outcomes = new Map<PendingNamespace, { ok: true } | { ok: false; reason: string }>();
	for (const entry of pending) {
		entry.ready.then(
			() => outcomes.set(entry, { ok: true }),
			(error: unknown) =>
				outcomes.set(entry, { ok: false, reason: error instanceof Error ? error.message : String(error) }),
		);
	}
	const named = (wanted: readonly string[]) => pending.filter(({ namespace }) => wanted.includes(namespace.name));
	const toolsUnder = (namespace: string) =>
		ctx ? getCodemodeCallableTools(ctx.tools).filter((tool) => tool.name.startsWith(`${namespace}__`)) : [];
	const unavailable = (name: string, entry: PendingNamespace): string => {
		const namespace = entry.namespace.name;
		const outcome = outcomes.get(entry);
		const why =
			outcome === undefined
				? `${namespace} is still connecting after a minute`
				: !outcome.ok
					? `${namespace} failed to connect: ${outcome.reason}`
					: undefined;
		if (why !== undefined) return `Tool "${name}" is not available: ${why}`;
		const tools = toolsUnder(namespace).map((tool) => tool.name);
		if (tools.length === 0) return `Tool "${name}" is not available: ${namespace} has no tools`;
		const listed = tools.slice(0, MISSING_TOOL_LIST).join(", ") + (tools.length > MISSING_TOOL_LIST ? ", ..." : "");
		return `Tool "${name}" is not available: ${namespace} has no such tool. Its tools: ${listed}`;
	};
	return {
		names,
		waitFor: (wanted, signal) => waitForPending(named(wanted), signal),
		stillPending: () => pending.filter((entry) => !outcomes.has(entry)).map(({ namespace }) => namespace),
		arrived: () => names.flatMap(toolsUnder),
		settled: () => outcomes.size,
		execute: async (name, args, { signal }) => {
			// The sandbox calls only under one of `names`, by the namespace's name and the rest as the script wrote it.
			const entry = named([pendingNamespaceOf(name, names)!])[0]!;
			const row = rows.start(name, args);
			let tool: AgentTool<any> | undefined;
			try {
				await waitForPending([entry], signal);
				tool = findToolNamed(toolsUnder(entry.namespace.name), name);
				if (!tool) throw new Error(unavailable(name, entry));
			} catch (error) {
				rows.fail(row, error, signal);
				throw error;
			}
			return rows.run(row, tool, args, signal);
		},
	};
}

/** Waits until each of `entries` stopped being pending, `PENDING_WAIT_MS` at most. Rejects when `signal` aborts. */
async function waitForPending(entries: readonly PendingNamespace[], signal: AbortSignal): Promise<void> {
	if (entries.length === 0) return;
	let timer: NodeJS.Timeout | undefined;
	const capped = Promise.race([
		Promise.allSettled(entries.map((entry) => entry.ready)),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, PENDING_WAIT_MS);
		}),
	]);
	try {
		await raceWithAbortSignal(capped, signal);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * `api()`, `searchTools()`, `describeTool()`, and `describeNamespace()`: lookup and ranked search over the script's
 * nested tools and their namespaces, also the tools that arrived under a pending namespace. A lookup that names a
 * pending namespace (`namedNamespaces`) waits for it first, a minute at most; a search across namespaces answers from
 * what is there and lists the namespaces still connecting. The catalog is built on the first call and again after a
 * pending namespace settled, so scripts that look nothing up do not pay for it.
 */
function createDiscoveryGlobals(
	tools: readonly AgentTool<any>[],
	pending: ScriptPending,
	options: CodemodeToolOptions,
): CodemodeTool[] {
	let catalog: { built: DiscoveryCatalog; settled: number } | undefined;
	const buildCatalog = (): DiscoveryCatalog => {
		const guidelines = options.getToolGuidelines?.();
		const namespaces = new Map<string, DiscoveryNamespace>();
		const known = new Set(tools.map((tool) => tool.name));
		const catalogTools = [...tools, ...pending.arrived().filter((tool) => !known.has(tool.name))].map((tool) => {
			const namespace = options.getToolNamespace?.(tool.name);
			if (namespace && !namespaces.has(namespace.name)) namespaces.set(namespace.name, namespace);
			return { ...toCodemodeDeclaration(tool, guidelines?.get(tool.name)), namespace: namespace?.name };
		});
		for (const namespace of pending.stillPending()) {
			namespaces.set(namespace.name, { ...(namespaces.get(namespace.name) ?? namespace), pending: true });
		}
		return { tools: catalogTools, namespaces: [...namespaces.values()] };
	};
	const current = (): DiscoveryCatalog => {
		if (catalog?.settled !== pending.settled()) catalog = { built: buildCatalog(), settled: pending.settled() };
		return catalog.built;
	};
	return DISCOVERY_GLOBALS.map((name) => ({
		name,
		spread: true,
		execute: async (args, { signal }) => {
			const named = namedNamespaces(current(), name, args as unknown[]).flatMap((namespace) =>
				namespace.pending === true ? [namespace.name] : [],
			);
			await pending.waitFor(named, signal);
			return discover(current(), name, args as unknown[]);
		},
	}));
}

/**
 * `models.*` for scripts: the model registry methods documented in docs/codemode.md.
 * Classifier and image calls appear as nested call rows so the renderer shows them, and their usage
 * goes to `addUsage`. Rows show only the model, never prompts or image data.
 */
function createModelGlobals(
	models: CodemodeModelRuntime,
	toolCallId: string,
	sessionId: string | undefined,
	calls: CodemodeNestedCall[],
	publish: () => void,
	addUsage: (usage: Usage) => void,
	addGeneratedImages: (count: number) => void,
): CodemodeTool[] {
	const limit = createLimiter(MAX_CONCURRENT_MODEL_CALLS);
	let callCount = 0;

	/**
	 * Resolve the script's model by provider and id only, check the context, then run the call as a
	 * nested call row. A script-supplied baseUrl or headers must never receive the credentials.
	 */
	const runModelCall = async <TType extends "classifier" | "image", TContext, TResult extends ModelCallResult>(
		name: string,
		type: TType,
		[model, context]: unknown[],
		checkContext: (context: unknown) => TContext,
		run: (resolved: ModelTypeMap[TType], context: TContext) => Promise<TResult>,
	): Promise<TResult> => {
		const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
		const given = model as ScriptValue;
		if (typeof given?.provider !== "string" || typeof given.id !== "string") {
			// undefined arrives as null: spread arguments cross the sandbox as a JSON array.
			const undefinedHint =
				model === undefined || model === null
					? " models.getModelOfType() returns undefined for an unknown provider or id."
					: "";
			throw new Error(
				`${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
			);
		}
		const provider = given.provider;
		const id = given.id;
		const ref = `${provider}/${id}`;
		const resolved = models.getModelOfType(type, provider, id);
		if (!resolved) {
			const actualType = [...MODEL_TYPES].find(
				(other) => other !== type && models.getModelOfType(other as ModelType, provider, id) !== undefined,
			);
			throw new Error(
				actualType
					? `"${ref}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
					: `Unknown ${type} model "${ref}". ${listHint}`,
			);
		}
		const checked = checkContext(context);

		const record: CodemodeNestedCall = {
			id: `${toolCallId}/${name}/${++callCount}`,
			name,
			args: `${resolved.provider}/${resolved.id}`,
			status: "running",
		};
		calls.push(record);
		publish();
		const startedAt = performance.now();
		const result = await limit(() => run(resolved, checked));
		record.durationMs = performance.now() - startedAt;
		record.status = result.stopReason === "stop" ? "ok" : result.stopReason === "aborted" ? "cancelled" : "error";
		if (result.errorMessage) record.error = truncateText(result.errorMessage, ERROR_PREVIEW_CHARS);
		if (result.usage) {
			record.cost = result.usage.cost.total;
			addUsage(result.usage);
		}
		publish();
		return result;
	};
	const implementations: Record<string, CodemodeTool["execute"]> = {
		"models.getModelsOfType": (args) => {
			const [type, provider] = args as unknown[];
			return models.getModelsOfType(toModelType(type), toProvider(provider)).map(toModelInfo);
		},
		"models.getAvailableOfType": async (args, { signal }) => {
			const [type, provider] = args as unknown[];
			const available = await models.getAvailableOfType(toModelType(type), toProvider(provider), { signal });
			return available.map(toModelInfo);
		},
		"models.getModelOfType": (args) => {
			const [type, provider, id] = args as unknown[];
			if (typeof provider !== "string" || typeof id !== "string") {
				throw new Error(
					`models.getModelOfType(type, provider, id) expects three strings, got (${(args as unknown[]).map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
				);
			}
			const model = models.getModelOfType(toModelType(type), provider, id);
			return model === undefined ? undefined : toModelInfo(model);
		},
		"models.classify": (args, { signal }) =>
			runModelCall("models.classify", "classifier", args as unknown[], checkClassifierContext, (resolved, context) =>
				models.classify(resolved, context, { signal, ...(sessionId ? { sessionId } : {}) }),
			),
		"models.generateImages": (args, { signal }) => {
			const [, , rawOptions] = args as unknown[];
			return runModelCall(
				"models.generateImages",
				"image",
				args as unknown[],
				(context) => ({ context: checkImagesContext(context), options: checkImagesOptions(rawOptions) }),
				async (resolved, { context, options }) => {
					const result = await models.generateImages(resolved, context, {
						...options,
						signal,
						...(sessionId ? { sessionId } : {}),
					});
					addGeneratedImages(result.output.filter((block) => block.type === "image").length);
					return result;
				},
			);
		},
	};
	return Object.entries(implementations).map(([name, execute]) => ({ name, spread: true, execute }));
}
