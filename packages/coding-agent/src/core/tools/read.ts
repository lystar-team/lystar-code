import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ToolExecutionError, type ToolRecoveryReplacementResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, ModelImageResizeOptions, TextContent } from "@earendil-works/pi-ai";
import { type Component, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { constants } from "fs";
import { access as fsAccess, open as fsOpen, readdir as fsReaddir, readFile as fsReadFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { getReadmePath } from "../../config.ts";
import { getToolSummary, type ToolSummaryOptions } from "../../modes/interactive/components/tool-summary.ts";
import { getLanguageFromPath, highlightCode, type Theme } from "../../modes/interactive/theme/theme.ts";
import { uiGlyphs } from "../../modes/interactive/ui-glyphs.ts";
import { processImage } from "../../utils/image-process.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import { formatPathRelativeToCwdOrAbsolute } from "../../utils/paths.ts";

import type { ExtensionContext, ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { registerBuiltInRecoveryError } from "../tool-recovery/registry.ts";
import { normalizeToLF } from "./edit-diff.ts";
import { findFile, readCandidates, resolveToCwd } from "./path-utils.ts";
import { getTextOutput, renderToolPath, replaceTabs, str } from "./render-utils.ts";
import { readRenderers } from "./renderers/read.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { holdFileWorkspace } from "./tool-workspace.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";

const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Integer({ minimum: 1, description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read" })),
});

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: [
		"Use read to examine files instead of cat or sed.",
		"Text reads return numbered source lines. For edit.oldText, copy the source text exactly without line-number prefixes, preserving indentation and punctuation. Line numbers are for navigation, not edit coordinates.",
	],
} as const;

export type ReadToolInput = Static<typeof readSchema>;

export interface ReadSourceDetails {
	absolutePath: string;
	revision: string;
	startLine: number;
	endLine: number;
	totalLines: number;
	outputHash: string;
}

/**
 * Result for programmatic callers such as codemode scripts: the text for text files, and an image
 * block for images that codemode's `image()` accepts. `note` is the text that goes with the image,
 * such as resize hints. Property descriptions are left out so the type stays on one line in tool
 * descriptions.
 */
const readOutputSchema = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
]);

export type ReadToolOutput = Static<typeof readOutputSchema>;

export interface ReadToolDetails {
	truncation?: TruncationResult;
	source?: ReadSourceDetails;
	/**
	 * Id of the model that was selected when the image was read, if it has no image input. Shown to the user only:
	 * the model gets pi-ai's placeholder per request, so the stored result stays right after a model switch.
	 */
	imageUnsupportedByModel?: string;
}

interface CompactReadClassification {
	kind: "docs" | "resource" | "skill";
	label: string;
}

const COMPACT_RESOURCE_FILE_NAMES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/**
	 * Check if file is readable (throw if not). Reject with an error whose `code` is `ENOENT` for a path that names
	 * nothing: only then does the tool try the path's other spellings (Unicode spaces, macOS screenshot names).
	 */
	access: (absolutePath: string) => Promise<void>;
	/** Read a bounded parent-directory listing for target-missing recovery. */
	readDir?: (absolutePath: string) => Promise<string[]>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/**
	 * Stream file contents in chunks. When present, text files are read through it and only the lines
	 * that will be shown are kept in memory; otherwise readFile loads the whole file. Stop reading when
	 * the signal aborts; the read tool also stops consuming the stream then.
	 */
	createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}

const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	createReadStream: readLocalFileChunks,
	access: (path) => fsAccess(path, constants.R_OK),
	readDir: (path) => fsReaddir(path),
	detectImageMimeType: detectSupportedImageMimeTypeFromFile,
};

/**
 * Stream a local file the way fs.readFile reads it: a regular file up to its size when opened, so text
 * appended during the read is not counted and a growing file still ends; a file reporting size 0 (such
 * as /proc files) and other file types until EOF. Abort is left to the read tool, which stops consuming
 * the stream when its signal aborts; leaving its loop closes the stream.
 */
async function* readLocalFileChunks(path: string): AsyncIterable<Uint8Array> {
	const handle = await fsOpen(path, "r");
	try {
		const stats = await handle.stat();
		const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
		// No signal for the stream: one that aborts before the stream's iterator attaches makes the stream
		// emit an 'error' no listener handles, which crashes the process (#11956).
		yield* handle.createReadStream({ end, autoClose: false });
	} finally {
		await handle.close();
	}
}

export interface ReadToolOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Fallback resize profile when the execution context has no model metadata. */
	resizeOptions?: ModelImageResizeOptions;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
}

type ReadRenderArgs = { path?: string; file_path?: string; offset?: number; limit?: number };

function formatReadLineRange(args: ReadRenderArgs | undefined, theme: Theme): string {
	if (args?.offset === undefined && args?.limit === undefined) return "";
	const startLine = args.offset ?? 1;
	const endLine = args.limit !== undefined ? startLine + args.limit - 1 : "";
	return theme.fg("warning", `${startLine}${endLine ? `–${endLine}` : "+"}`);
}

function formatReadCall(
	args: ReadRenderArgs | undefined,
	theme: Theme,
	cwd: string,
	options: { expanded: boolean; isPartial: boolean; isError: boolean },
): ToolSummaryOptions {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return {
		icon: uiGlyphs.file,
		subject: pathDisplay,
		subjectRight: formatReadLineRange(args, theme),
		isPartial: options.isPartial,
		isError: options.isError,
		labels: { running: "正在读取", success: "已读取", error: "读取失败" },
	};
}

function trimTrailingEmptyLines(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") {
		end--;
	}
	return lines.slice(0, end);
}

function sha256(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** The image block and its note, or the text for text files and images that could not be processed. */
function toReadOutput(content: (TextContent | ImageContent)[]): ReadToolOutput {
	const text = content.find((block) => block.type === "text")?.text ?? "";
	const image = content.find((block) => block.type === "image");
	return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: text } : text;
}

/** The lines a read shows, with the file's line count; line counts follow `text.split("\n")`. */
interface SelectedLines {
	totalFileLines: number;
	revision: string;
	lines: string[];
	selectedCount: number;
	numberedBytes: number;
	/** Bytes of the first selected line, for the notice when it alone exceeds the byte limit. */
	firstLineBytes: number;
}

/** Keep only the display window, but hash every original byte for edit recovery. */
async function selectLinesFromStream(
	chunks: AsyncIterable<Uint8Array> | Uint8Array[],
	startLine: number,
	limit: number | undefined,
	signal: AbortSignal | undefined,
): Promise<SelectedLines> {
	const endLine = limit === undefined ? Number.POSITIVE_INFINITY : startLine + limit;
	const decoder = new TextDecoder();
	const hash = createHash("sha256");
	let pendingCR = false;
	const storedLines: string[] = [];
	let storedBytes = 0;
	let storedPastCaps = false;
	let line = 0;
	let selectedLines = 0;
	let numberedBytes = 0;
	let firstLineBytes = 0;
	// The selected line being read: its text, while it is stored, and its size.
	let pieces: string[] | undefined = [];
	let lineBytes = 0;

	const appendToLine = (text: string, start: number, end: number) => {
		if (!pieces) {
			lineBytes += Buffer.byteLength(text.slice(start, end));
			return;
		}
		const piece = text.slice(start, end);
		// A line over the byte cap is never shown, and a first line over it is only measured: never store
		// all of a 1 GB line.
		if (lineBytes <= DEFAULT_MAX_BYTES) pieces.push(piece);
		lineBytes += Buffer.byteLength(piece, "utf-8");
	};
	const finishLine = () => {
		if (pieces) {
			if (selectedLines === 0) firstLineBytes = lineBytes;
			// Storing continues one line past the caps: truncateHead ignores a trailing empty line, so the
			// line after the cap must be there for it to decide truncation as for the full text.
			if (storedLines.length > DEFAULT_MAX_LINES || storedBytes > DEFAULT_MAX_BYTES) storedPastCaps = true;
			const text = pieces.join("");
			storedBytes += Buffer.byteLength(text, "utf-8") + (storedLines.length > 0 ? 1 : 0);
			storedLines.push(text);
		}
		numberedBytes += lineBytes + String(line + 1).length + 2 + (selectedLines > 0 ? 1 : 0);
		selectedLines++;

		pieces = storedPastCaps ? undefined : [];
		lineBytes = 0;
	};
	const select = (text: string) => {
		let position = 0;

		while (true) {
			const selected = line >= startLine && line < endLine;

			const newline = text.indexOf("\n", position);
			const end = newline === -1 ? text.length : newline;
			if (selected && end > position) appendToLine(text, position, end);
			if (newline === -1) break;
			if (selected) finishLine();
			line++;
			position = newline + 1;
		}
	};

	for await (const chunk of chunks) {
		// Leaving the loop closes the stream.
		if (signal?.aborted) throw new Error("Operation aborted");
		hash.update(chunk);
		let text = decoder.decode(chunk, { stream: true });
		if (!text) continue;
		if (pendingCR) text = `\r${text}`;
		pendingCR = text.endsWith("\r");
		select(normalizeToLF(pendingCR ? text.slice(0, -1) : text));
	}
	select(normalizeToLF((pendingCR ? "\r" : "") + decoder.decode()));
	if (line >= startLine && line < endLine) finishLine();
	return {
		totalFileLines: line + 1,
		selectedCount: selectedLines,
		numberedBytes,
		lines: storedLines,
		firstLineBytes,
		revision: hash.digest("hex"),
	};
}

function toPosixPath(filePath: string): string {
	return filePath.split(sep).join("/");
}

function getPiDocsClassification(absolutePath: string): CompactReadClassification | undefined {
	const packageRoot = dirname(getReadmePath());
	const relativePath = relative(resolvePath(packageRoot), resolvePath(absolutePath));
	if (
		relativePath === "" ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		return undefined;
	}

	const label = toPosixPath(relativePath);
	if (label === "README.md" || label.startsWith("docs/") || label.startsWith("examples/")) {
		return { kind: "docs", label };
	}
	return undefined;
}

function getCompactReadClassification(
	args: ReadRenderArgs | undefined,
	cwd: string,
): CompactReadClassification | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	if (!rawPath) return undefined;

	const absolutePath = resolveToCwd(rawPath, cwd);
	const fileName = basename(absolutePath);
	if (fileName === "SKILL.md") {
		return { kind: "skill", label: basename(dirname(absolutePath)) || fileName };
	}

	const docsClassification = getPiDocsClassification(absolutePath);
	if (docsClassification) return docsClassification;

	if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
		return { kind: "resource", label: formatPathRelativeToCwdOrAbsolute(absolutePath, cwd) };
	}

	return undefined;
}

function formatCompactReadCall(
	classification: CompactReadClassification,
	args: ReadRenderArgs | undefined,
	theme: Theme,
	options: { expanded: boolean; isPartial: boolean; isError: boolean },
): ToolSummaryOptions {
	const subject =
		classification.kind === "skill"
			? `${theme.fg("customMessageLabel", "[skill]")} ${theme.fg("customMessageText", classification.label)}`
			: `${theme.fg("accent", classification.label)}`;
	return {
		icon: uiGlyphs.file,
		subject,
		subjectRight: formatReadLineRange(args, theme),
		isPartial: options.isPartial,
		isError: options.isError,
		labels: { running: "正在读取", success: "已读取", error: "读取失败" },
	};
}

interface ReadResultRenderValue {
	text: string;
	lines: string[];
	widths: number[];
	renderedByWidth?: Map<number, string[]>;
}

class ReadResultComponent implements Component {
	private value: ReadResultRenderValue = { text: "", lines: [], widths: [] };
	private cachedWidth?: number;
	private cachedLines?: string[];

	setValue(value: ReadResultRenderValue): void {
		if (this.value.text === value.text) return;
		this.value = value;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		if (this.cachedLines && this.cachedWidth === safeWidth) return this.cachedLines;
		const valueCachedLines = this.value.renderedByWidth?.get(safeWidth);
		if (valueCachedLines) {
			this.cachedWidth = safeWidth;
			this.cachedLines = valueCachedLines;
			return valueCachedLines;
		}
		if (this.value.lines.length === 0) {
			this.cachedWidth = safeWidth;
			this.cachedLines = [];
			return this.cachedLines;
		}

		const hasStableAnsiBoundaries = this.value.lines.every((line) => {
			const ansiSequences = line.match(/\x1b\[[0-9;]*m/g);
			const lastAnsiSequence = ansiSequences?.at(-1);
			return !lastAnsiSequence || ["\x1b[0m", "\x1b[39m", "\x1b[49m"].includes(lastAnsiSequence);
		});
		const canRenderDirectly =
			hasStableAnsiBoundaries &&
			this.value.lines.every((line, index) => (this.value.widths[index] ?? visibleWidth(line)) <= safeWidth);
		const lines = canRenderDirectly
			? this.value.lines.map(
					(line, index) =>
						`${line}${" ".repeat(Math.max(0, safeWidth - (this.value.widths[index] ?? visibleWidth(line))))}`,
				)
			: wrapTextWithAnsi(this.value.text, safeWidth).map(
					(line) => `${line}${" ".repeat(Math.max(0, safeWidth - visibleWidth(line)))}`,
				);

		this.value.renderedByWidth ??= new Map<number, string[]>();
		this.value.renderedByWidth.set(safeWidth, lines);
		this.cachedWidth = safeWidth;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

type ReadResultRenderCache = {
	args: unknown;
	content: readonly unknown[];
	details: unknown;
	showImages: boolean;
	isError: boolean;
	themeSignature: string;
	values: Map<string, ReadResultRenderValue>;
};

const readResultRenderCache = new WeakMap<ReadResultComponent, ReadResultRenderCache>();

function getReadThemeSignature(theme: Theme): string {
	return [
		theme.name,
		theme.getColorMode(),
		theme.getFgAnsi("toolOutput"),
		theme.getFgAnsi("warning"),
		theme.getFgAnsi("syntaxComment"),
		theme.getFgAnsi("syntaxKeyword"),
		theme.getFgAnsi("syntaxFunction"),
		theme.getFgAnsi("syntaxVariable"),
		theme.getFgAnsi("syntaxString"),
		theme.getFgAnsi("syntaxNumber"),
		theme.getFgAnsi("syntaxType"),
		theme.getFgAnsi("syntaxOperator"),
		theme.getFgAnsi("syntaxPunctuation"),
	].join("\0");
}

function formatReadResult(
	args: ReadRenderArgs | undefined,
	result: { content: (TextContent | ImageContent)[]; details?: ReadToolDetails },
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
	_cwd: string,
	isError: boolean,
): ReadResultRenderValue {
	const model = result.details?.imageUnsupportedByModel;
	if (model && !isError) {
		const warning = theme.fg("warning", `[${model} does not support images; it saw a placeholder instead]`);
		return { text: `\n${warning}`, lines: ["", warning], widths: [0, visibleWidth(warning)] };
	}
	if (!options.expanded && !isError) {
		return { text: "", lines: [], widths: [] };
	}

	const rawPath = str(args?.file_path ?? args?.path);
	const output = getTextOutput(result, showImages);
	const lang = !isError && rawPath ? getLanguageFromPath(rawPath) : undefined;
	const sourceLines = trimTrailingEmptyLines(replaceTabs(output).split("\n"));
	const renderedLines = lang ? highlightCode(replaceTabs(output), lang) : sourceLines;
	const lines = trimTrailingEmptyLines(renderedLines);
	const maxLines = options.expanded ? lines.length : 1;
	const displayLines = lines.slice(0, maxLines);
	const displayWidths = sourceLines.slice(0, maxLines).map((line) => visibleWidth(line));
	const renderedDisplayLines = displayLines.map((line) =>
		lang ? replaceTabs(line) : theme.fg("toolOutput", replaceTabs(line)),
	);
	const outputLines = ["", ...renderedDisplayLines];
	const outputWidths = [0, ...displayWidths];
	let text = outputLines.join("\n");

	const truncation = result.details?.truncation;
	if (truncation?.truncated) {
		let warning: string;
		if (truncation.firstLineExceedsLimit) {
			warning = theme.fg(
				"warning",
				`[First line exceeds ${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit]`,
			);
		} else if (truncation.truncatedBy === "lines") {
			warning = theme.fg(
				"warning",
				`[Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${truncation.maxLines ?? DEFAULT_MAX_LINES} line limit)]`,
			);
		} else {
			warning = theme.fg(
				"warning",
				`[Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)]`,
			);
		}
		text += `\n${warning}`;
		outputLines.push(warning);
		outputWidths.push(visibleWidth(warning));
	}
	return { text, lines: outputLines, widths: outputWidths };
}

const readRecoveryHandlerSymbol = Symbol.for("pi.toolRecoveryHandler");

type ReadRecoveryHandler = (context: { signal?: AbortSignal }) => Promise<unknown> | unknown;

function attachReadRecoveryHandler(error: ToolExecutionError, handler: ReadRecoveryHandler): ToolExecutionError {
	registerBuiltInRecoveryError("read", error);
	Object.defineProperty(error, readRecoveryHandlerSymbol, { value: handler });
	return error;
}

function normalizeReadFailure(error: unknown): ToolExecutionError {
	if (error instanceof ToolExecutionError) return error;
	const code =
		typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
			? error.code
			: undefined;
	const message = error instanceof Error ? error.message : String(error);
	if (code === "ENOENT" || code === "ENOTDIR") {
		return new ToolExecutionError(message, {
			code: "TARGET_NOT_FOUND",
			category: "precondition",
			retryable: false,
			details: {},
		});
	}
	if (code === "EACCES" || code === "EPERM") {
		return new ToolExecutionError(message, {
			code: "PERMISSION_DENIED",
			category: "permission",
			retryable: false,
			details: {},
		});
	}
	if (code === "ABORT_ERR" || (error instanceof DOMException && error.name === "AbortError")) {
		return new ToolExecutionError("Operation aborted", {
			code: "CANCELLED",
			category: "cancelled",
			retryable: false,
			details: {},
		});
	}
	return new ToolExecutionError(message, { code: "UNCLASSIFIED", category: "unknown", retryable: false, details: {} });
}

function attachReadRecovery(
	error: ToolExecutionError,
	path: string,
	cwd: string,
	ops: ReadOperations,
): ToolExecutionError {
	if (error.code !== "TARGET_NOT_FOUND" || !ops.readDir) return error;
	const parentPath = dirname(resolveToCwd(path, cwd));
	return attachReadRecoveryHandler(error, async ({ signal }) => {
		if (signal?.aborted) return { type: "stop", reason: "cancelled" };
		try {
			const entries = (await ops.readDir!(parentPath)).slice(0, 200);
			if (signal?.aborted) return { type: "stop", reason: "cancelled" };
			const replacementResult: ToolRecoveryReplacementResult = {
				content: [
					{
						type: "text",
						text: `${error.message}\n\n父目录刷新结果（最多 200 项）：\n${entries.join("\n")}\n请根据目录内容修正 path。`,
					},
				],
				details: { recovery: { code: "TARGET_NOT_FOUND", entryCount: entries.length } },
			};
			return { type: "refresh_context", adapter: "read_parent_directory", replacementResult };
		} catch {
			return undefined;
		}
	});
}
export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const fallbackResizeOptions = options?.resizeOptions;
	const ops = options?.operations ?? defaultReadOperations;
	return {
		name: "read",
		label: "read",
		description: `Read the contents of a file. Text reads return numbered source lines; copy source text without the display prefixes when using edit. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. Text output is limited to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. Use offset/limit to read the regions you need.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		outputSchema: readOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ path, offset, limit }: { path: string; offset?: number; limit?: number },
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			return new Promise<{ content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined }>(
				(resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("Operation aborted"));
						return;
					}
					let aborted = false;
					const onAbort = () => {
						aborted = true;
						reject(new Error("Operation aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					(async () => {
						let release: (() => Promise<void>) | undefined;
						try {
							const candidates = readCandidates(path, ctx?.cwd || cwd, options?.operations ? undefined : ctx);
							if (!options?.operations) release = await holdFileWorkspace(candidates[0].absolutePath, ctx);
							const lookup = await findFile(
								candidates,
								(candidate) => ops.access(candidate),
								options?.operations ? "custom" : "local",
								signal,
							);
							if (aborted) return;
							if (lookup.kind === "failed") throw lookup.error;
							const absolutePath = lookup.candidate.absolutePath;
							const mimeType = ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
							let content: (TextContent | ImageContent)[];
							let details: ReadToolDetails | undefined;
							if (mimeType) {
								// Read image as binary.
								const buffer = await ops.readFile(absolutePath);
								const processed = await processImage(buffer, mimeType, {
									autoResizeImages,
									resizeOptions: ctx?.model?.inputLimits?.images?.resize ?? fallbackResizeOptions,
								});
								// Name the file: after several reads the model cannot otherwise tell which image is which.
								const shown = lookup.candidate.spelling;
								if (!processed.ok) {
									const textNote = `Read image file ${shown} [${mimeType}]\n${processed.message}`;
									content = [{ type: "text", text: textNote }];
								} else {
									let textNote = `Read image file ${shown} [${processed.mimeType}]`;
									if (processed.hints.length > 0) textNote += `\n${processed.hints.join("\n")}`;
									content = [
										{ type: "text", text: textNote },
										{ type: "image", data: processed.data, mimeType: processed.mimeType },
									];
									if (ctx?.model && !ctx.model.input.includes("image")) {
										details = { imageUnsupportedByModel: ctx.model.id };
									}
								}
							} else {
								const startLine = (offset ?? 1) - 1;
								if (
									!Number.isSafeInteger(startLine) ||
									startLine < 0 ||
									(limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
								) {
									throw new Error("Read offset and limit must be positive integers.");
								}
								const chunks = ops.createReadStream
									? ops.createReadStream(absolutePath, { signal })
									: [await ops.readFile(absolutePath)];
								const {
									lines: selectedLines,
									firstLineBytes,
									totalFileLines,
									revision,
									selectedCount,
									numberedBytes,
								} = await selectLinesFromStream(chunks, startLine, limit, signal);
								if (aborted) return;
								if (startLine >= totalFileLines)
									throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
								const numbered = selectedLines
									.map((line, index) => `${startLine + index + 1}| ${line}`)
									.join("\n");
								// 给行范围标题和补读说明预留空间，只展示完整源行。
								const truncation = truncateHead(numbered, { maxBytes: DEFAULT_MAX_BYTES - 512 });
								truncation.totalLines = selectedCount;
								truncation.totalBytes = numberedBytes;
								let outputText: string;
								if (truncation.firstLineExceedsLimit) {
									const lineSize = formatSize(firstLineBytes);
									outputText = `[Line ${startLine + 1} is ${lineSize}, exceeds the text output limit. Read a smaller text segment with a suitable tool before editing.]`;
									details = { truncation };
								} else {
									const displayedLines = selectedLines.slice(0, truncation.outputLines);
									const endLine = startLine + displayedLines.length;
									outputText = `[lines ${startLine + 1}-${endLine} of ${totalFileLines}]\n${displayedLines.map((line, index) => `${startLine + index + 1}| ${line}`).join("\n")}`;
									if (endLine < totalFileLines) {
										const remaining = totalFileLines - endLine;
										outputText += `\n\n[${remaining} more lines in file. Use offset=${endLine + 1} to continue.]`;
									}
									const source: ReadSourceDetails = {
										absolutePath,
										revision,
										startLine: startLine + 1,
										endLine,
										totalLines: totalFileLines,
										outputHash: sha256(outputText),
									};
									details = { ...(truncation.truncated ? { truncation } : {}), source };
								}
								content = [{ type: "text", text: outputText }];
							}

							if (aborted) return;
							signal?.removeEventListener("abort", onAbort);
							resolve({ content, details });
						} catch (error: unknown) {
							signal?.removeEventListener("abort", onAbort);
							if (!aborted) reject(attachReadRecovery(normalizeReadFailure(error), path, cwd, ops));
						} finally {
							await release?.();
						}
					})();
				},
			).then((result) => ({ ...result, structuredContent: toReadOutput(result.content) }));
		},
		...readRenderers,
		renderCall(args, theme, context) {
			const summary = getToolSummary(context.lastComponent);
			const classification = !context.expanded ? getCompactReadClassification(args, context.cwd) : undefined;
			const options = {
				expanded: context.expanded,
				isPartial: context.isPartial,
				isError: context.isError,
			};
			summary.setSummary(
				classification
					? formatCompactReadCall(classification, args, theme, options)
					: formatReadCall(args, theme, context.cwd, options),
			);
			return summary;
		},
		renderResult(result, options, theme, context) {
			const text = (context.lastComponent as ReadResultComponent | undefined) ?? new ReadResultComponent();
			const themeSignature = getReadThemeSignature(theme);
			const cached = readResultRenderCache.get(text);
			const cacheMatches =
				cached !== undefined &&
				cached.args === context.args &&
				cached.content === result.content &&
				cached.details === result.details &&
				cached.showImages === context.showImages &&
				cached.isError === context.isError &&
				cached.themeSignature === themeSignature;
			const renderCache = cacheMatches
				? cached
				: {
						args: context.args,
						content: result.content,
						details: result.details,
						showImages: context.showImages,
						isError: context.isError,
						themeSignature,
						values: new Map<string, ReadResultRenderValue>(),
					};
			const stateKey = `${options.expanded ? "expanded" : "collapsed"}:${options.isPartial ? "partial" : "complete"}`;
			let value = renderCache.values.get(stateKey);
			if (value === undefined) {
				value = formatReadResult(
					context.args,
					result,
					options,
					theme,
					context.showImages,
					context.cwd,
					context.isError,
				);
				renderCache.values.set(stateKey, value);
			}
			if (!cacheMatches) readResultRenderCache.set(text, renderCache);
			text.setValue(value);
			return text;
		},
	};
}

export function createReadTool(
	cwd: string,
	options?: ReadToolOptions,
): AgentTool<typeof readSchema, ReadToolDetails | undefined> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
