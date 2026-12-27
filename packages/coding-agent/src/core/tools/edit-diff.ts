/**
 * Shared diff computation utilities for the edit and similar tools.
 */

import * as Diff from "diff";
import { constants } from "fs";
import { access, readFile } from "fs/promises";
import { splitBom } from "../../utils/text.ts";
import { findFile, readCandidates } from "./path-utils.ts";

export function detectLineEnding(content: string): "\r\n" | "\n" {
	const crlfIdx = content.indexOf("\r\n");
	const lfIdx = content.indexOf("\n");
	if (lfIdx === -1) return "\n";
	if (crlfIdx === -1) return "\n";
	return crlfIdx < lfIdx ? "\r\n" : "\n";
}

export function restoreLineEndings(text: string, ending: "\r\n" | "\n"): string {
	return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Apply replacements matched in `normalizeToLF(originalContent)` to `originalContent` itself.
 * Text outside the replaced ranges keeps its bytes, including its line endings. Line breaks in
 * the new text get the line ending of the line where the replaced range starts. The result,
 * normalized to LF, equals the replacements applied to the normalized content.
 */
export function applyReplacementsToOriginal(originalContent: string, replacements: TextReplacement[]): string {
	// Only CRLF changes length when normalizing: the LF of the n-th CRLF (at original offset p) is at
	// p - n in the normalized text. Adding the number of CRLFs before a normalized offset gives the
	// original offset, and a range that covers that LF covers the whole CRLF.
	let crlfBefore = 0;
	let nextCrlf = originalContent.indexOf("\r\n");
	const toOriginal = (offset: number): number => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};

	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string): void => {
		if (part.length === 0) return;
		// A CR before a seam and an LF after it would merge into one CRLF line break, for example a kept
		// lone CR followed by inserted text that starts with LF, or both sides of a deleted range. Adding
		// an LF turns the CR into a CRLF of its own, so the written file has the line breaks the diff shows.
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(originalContent.slice(position, start));
		const ending = getLineEndingAt(originalContent, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(originalContent.slice(position));
	return parts.join("");
}

/**
 * Line ending of the line containing `offset`: its own LF or CRLF, or that of the line before
 * for an unterminated last line. A lone CR only counts in files without any LF (classic Mac
 * line endings); elsewhere it is more likely a control character inside a line.
 */
function getLineEndingAt(content: string, offset: number): "\r\n" | "\n" | "\r" {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

/**
 * Normalize text for fuzzy matching. Applies progressive transformations:
 * - Strip trailing whitespace from each line
 * - Normalize smart quotes to ASCII equivalents
 * - Normalize Unicode dashes/hyphens to ASCII hyphen
 * - Normalize special Unicode spaces to regular space
 */
export function normalizeForFuzzyMatch(text: string): string {
	return text
		.split("\n")
		.map((line) => normalizeMatchSegment(line.trimEnd()))
		.join("\n");
}

function normalizeMatchSegment(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function splitLinesWithEndings(content: string): string[] {
	return content.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

interface LineSpan {
	start: number;
	end: number;
}

interface MatchedEdit {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

export interface EditIssue {
	code: "MATCH_NOT_FOUND" | "MATCH_AMBIGUOUS" | "EDIT_OVERLAP" | "EMPTY_OLD_TEXT";
	editIndex: number;
	message: string;
	candidateLines?: number[];
	matchCount?: number;
	overlapEditIndex?: number;
}

export class EditMatchError extends Error {
	readonly issues: readonly EditIssue[];
	readonly issueCount: number;
	readonly totalEdits: number;

	constructor(issues: readonly EditIssue[], issueCount: number, totalEdits: number) {
		const first = issues[0].message;
		const summary = issues.slice(1, 6).map((issue) => issue.message.split("\n")[0]);
		const remaining = issueCount - Math.min(issues.length, 6);
		super(
			first +
				(first.includes("No changes were written") ? "" : "\nNo changes were written.") +
				(issueCount > 1
					? `\nBatch validation: ${issueCount} issue(s) in ${totalEdits} edit(s).\n${summary.join("\n")}${remaining > 0 ? `\n${remaining} more issue(s); inspect the remaining edits before retrying.` : ""}`
					: ""),
		);
		this.name = "EditMatchError";
		this.issues = issues;
		this.issueCount = issueCount;
		this.totalEdits = totalEdits;
	}
}

export type TextReplacement = Pick<MatchedEdit, "matchIndex" | "matchLength" | "newText">;

function getLineSpans(content: string): LineSpan[] {
	let offset = 0;
	return splitLinesWithEndings(content).map((line) => {
		const span = { start: offset, end: offset + line.length };
		offset = span.end;
		return span;
	});
}

function getReplacementLineRange(lines: LineSpan[], replacement: TextReplacement) {
	const replacementStart = replacement.matchIndex;
	const replacementEnd = replacement.matchIndex + replacement.matchLength;

	let startLine = -1;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (replacementStart >= line.start && replacementStart < line.end) {
			startLine = i;
			break;
		}
	}
	if (startLine === -1) {
		throw new Error("Replacement range is outside the base content.");
	}

	let endLine = startLine;
	while (endLine < lines.length && lines[endLine].end < replacementEnd) {
		endLine++;
	}
	if (endLine >= lines.length) {
		throw new Error("Replacement range is outside the base content.");
	}

	return { startLine, endLine: endLine + 1 };
}

function applyReplacements(content: string, replacements: TextReplacement[], offset = 0): string {
	let result = content;
	for (let i = replacements.length - 1; i >= 0; i--) {
		const replacement = replacements[i];
		const matchIndex = replacement.matchIndex - offset;
		result =
			result.substring(0, matchIndex) + replacement.newText + result.substring(matchIndex + replacement.matchLength);
	}
	return result;
}

/**
 * Turn replacements matched against `baseContent` into replacements of
 * `originalContent` that keep unchanged line blocks from the original.
 *
 * This is useful when `baseContent` is a normalized view of the original. Each
 * replacement is widened to the lines it actually touches, and those touched
 * lines are rewritten from the normalized base; all other lines keep their
 * original text. The actual replacement ranges drive preservation so
 * duplicate normalized lines cannot be aligned to the wrong occurrence.
 */
function widenReplacementsToLines(
	originalContent: string,
	baseContent: string,
	replacements: TextReplacement[],
): TextReplacement[] {
	const originalLines = getLineSpans(originalContent);
	const baseLines = getLineSpans(baseContent);
	if (originalLines.length !== baseLines.length) {
		throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
	}

	const groups: Array<{ startLine: number; endLine: number; replacements: TextReplacement[] }> = [];
	const sortedReplacements = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex);
	for (const replacement of sortedReplacements) {
		const range = getReplacementLineRange(baseLines, replacement);
		const current = groups[groups.length - 1];
		if (current && range.startLine < current.endLine) {
			current.endLine = Math.max(current.endLine, range.endLine);
			current.replacements.push(replacement);
			continue;
		}
		groups.push({ ...range, replacements: [replacement] });
	}

	return groups.map((group) => {
		const groupStartOffset = baseLines[group.startLine].start;
		const groupEndOffset = baseLines[group.endLine - 1].end;
		const originalStart = originalLines[group.startLine].start;
		return {
			matchIndex: originalStart,
			matchLength: originalLines[group.endLine - 1].end - originalStart,
			newText: applyReplacements(
				baseContent.slice(groupStartOffset, groupEndOffset),
				group.replacements,
				groupStartOffset,
			),
		};
	});
}

/** Preserve LYStar's unchanged-line API for edits against a normalized view. */
export function applyReplacementsPreservingUnchangedLines(
	originalContent: string,
	baseContent: string,
	replacements: TextReplacement[],
): string {
	return applyReplacements(originalContent, widenReplacementsToLines(originalContent, baseContent, replacements));
}

export interface FuzzyMatchResult {
	/** Whether a match was found */
	found: boolean;
	/** The index where the match starts (in the content that should be used for replacement) */
	index: number;
	/** Length of the matched text */
	matchLength: number;
	/** Whether fuzzy matching was used (false = exact match) */
	usedFuzzyMatch: boolean;
	/**
	 * The content to use for replacement operations.
	 * When exact match: original content. When fuzzy match: normalized content.
	 */
	contentForReplacement: string;
}

export interface Edit {
	oldText: string;
	newText: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
	/** Sorted replacements of `baseContent` that turn it into `newContent` */
	replacements: TextReplacement[];
}

export interface TextEditResult extends AppliedEditsResult {
	finalContent: string;
	applied: number;
	edits: Array<{ index: number; startLine: number; endLine: number; status: "applied" | "unchanged" }>;
}

/**
 * Find oldText in content, trying exact match first, then fuzzy match.
 * When fuzzy matching is used, the returned contentForReplacement is the
 * fuzzy-normalized version of the content (trailing whitespace stripped,
 * Unicode quotes/dashes normalized to ASCII).
 */
export function fuzzyFindText(content: string, oldText: string): FuzzyMatchResult {
	// Try exact match first
	const exactMatches = findAllOccurrences(content, oldText);
	if (exactMatches.count > 0) {
		return {
			found: true,
			index: exactMatches.offsets[0],
			matchLength: oldText.length,
			usedFuzzyMatch: false,
			contentForReplacement: content,
		};
	}

	// Try fuzzy match - work entirely in normalized space
	const fuzzyContent = normalizeForFuzzyMatch(content);
	const fuzzyOldText = normalizeForFuzzyMatch(oldText);
	const fuzzyMatches = findAllOccurrences(fuzzyContent, fuzzyOldText);

	if (fuzzyMatches.count === 0) {
		return {
			found: false,
			index: -1,
			matchLength: 0,
			usedFuzzyMatch: false,
			contentForReplacement: content,
		};
	}

	// When fuzzy matching, return offsets in normalized space. Callers can use
	// the normalized content to compute replacements, then decide how much of
	// that normalized output should be written back.
	return {
		found: true,
		index: fuzzyMatches.offsets[0],
		matchLength: fuzzyOldText.length,
		usedFuzzyMatch: true,
		contentForReplacement: fuzzyContent,
	};
}

/** Strip UTF-8 BOM if present, return both the BOM (if any) and the text without it */
export function stripBom(content: string): { bom: string; text: string } {
	return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

function findAllOccurrences(
	content: string,
	text: string,
	preferIndentBoundary = false,
): { count: number; offsets: number[] } {
	const offsets: number[] = [];
	const preferredOffsets: number[] = [];
	let count = 0;
	let preferredCount = 0;
	let hasIndentBoundaryMatch = false;
	if (text.length === 0) return { count, offsets };
	let searchStart = 0;
	while (true) {
		const offset = content.indexOf(text, searchStart);
		if (offset === -1)
			return hasIndentBoundaryMatch ? { count: preferredCount, offsets: preferredOffsets } : { count, offsets };
		count++;
		if (offsets.length < 5) offsets.push(offset);
		if (preferIndentBoundary) {
			const lineStart = offset === 0 ? 0 : content.lastIndexOf("\n", offset - 1) + 1;
			if (offset === lineStart) hasIndentBoundaryMatch = true;
			if (offset === lineStart || /\S/.test(content.slice(lineStart, offset))) {
				preferredCount++;
				if (preferredOffsets.length < 5) preferredOffsets.push(offset);
			}
		}
		searchStart = offset + 1;
	}
}

function getLineStarts(content: string): number[] {
	const lineStarts = [0];
	for (let index = 0; index < content.length; index++) {
		if (content[index] === "\n") lineStarts.push(index + 1);
	}
	return lineStarts;
}

function getLineNumber(offset: number, lineStarts: number[]): number {
	let low = 0;
	let high = lineStarts.length;
	while (low + 1 < high) {
		const middle = Math.floor((low + high) / 2);
		if (lineStarts[middle] <= offset) {
			low = middle;
		} else {
			high = middle;
		}
	}
	return low + 1;
}

function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(
			`Could not find the exact text in ${path}.\nNo changes were written. Re-read the target region and retry with unique oldText, preserving indentation and punctuation.`,
		);
	}
	return new Error(
		`Could not find edits[${editIndex}] in ${path}.\nNo changes were written. Re-read the target region and retry with unique oldText, preserving indentation and punctuation.`,
	);
}

function getDuplicateError(path: string, editIndex: number, displayedLines: number[], count: number): Error {
	const remaining = count - displayedLines.length;
	const more = remaining > 0 ? ` +${remaining} more` : "";
	return new Error(
		`Found ${count} occurrences of edits[${editIndex}] in ${path} at lines ${displayedLines.join(", ")}${more}.\nInclude one stable unchanged line before or after the intended block, then retry.\nNo changes were written.`,
	);
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
	if (totalEdits === 1) {
		return new Error(`oldText must not be empty in ${path}.`);
	}
	return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`);
}

function findEditMatch(
	content: string,
	oldText: string,
	path: string,
	editIndex: number,
	totalEdits: number,
	lineStarts: number[],
): MatchedEdit | EditIssue {
	const preferIndentBoundary = /^[^\S\n]+\S/.test(oldText);
	const exactMatches = findAllOccurrences(content, oldText, preferIndentBoundary);
	if (exactMatches.count > 1) {
		const candidateLines = exactMatches.offsets.map((offset) => getLineNumber(offset, lineStarts));
		return {
			code: "MATCH_AMBIGUOUS",
			editIndex,
			candidateLines,
			matchCount: exactMatches.count,
			message: getDuplicateError(path, editIndex, candidateLines, exactMatches.count).message,
		};
	}
	if (exactMatches.count === 1) {
		return { editIndex, matchIndex: exactMatches.offsets[0], matchLength: oldText.length, newText: "" };
	}

	return { code: "MATCH_NOT_FOUND", editIndex, message: getNotFoundError(path, editIndex, totalEdits).message };
}

/** 所有替换先针对同一份原文定位，再整批检查重叠；模糊候选只用于错误诊断。 */
function matchEdits(normalizedContent: string, edits: readonly Edit[], path: string): MatchedEdit[] {
	const normalizedEdits = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
	}));

	const lineStarts = getLineStarts(normalizedContent);
	const matchedEdits: MatchedEdit[] = [];
	const issues: EditIssue[] = [];
	let issueCount = 0;
	const addIssue = (issue: EditIssue): void => {
		issueCount++;
		if (issues.length < 20) issues.push(issue);
	};
	for (let index = 0; index < normalizedEdits.length; index++) {
		const edit = normalizedEdits[index];
		if (edit.oldText.length === 0) {
			addIssue({
				code: "EMPTY_OLD_TEXT",
				editIndex: index,
				message: getEmptyOldTextError(path, index, normalizedEdits.length).message,
			});
			continue;
		}
		const match = findEditMatch(normalizedContent, edit.oldText, path, index, normalizedEdits.length, lineStarts);
		if ("code" in match) addIssue(match);
		else matchedEdits.push({ ...match, newText: edit.newText });
	}

	matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex);
	const ends = matchedEdits.map((edit) => edit.matchIndex + edit.matchLength).sort((left, right) => left - right);
	let ended = 0;
	for (let i = 0; i < matchedEdits.length; i++) {
		const current = matchedEdits[i];
		while (ended < ends.length && ends[ended] <= current.matchIndex) ended++;
		const conflicts = i - ended;
		issueCount += conflicts;
		if (conflicts === 0 || issues.length >= 20) continue;
		// Count all pairs, but materialize only the bounded diagnostic sample.
		for (let previousIndex = 0; previousIndex < i && issues.length < 20; previousIndex++) {
			const previous = matchedEdits[previousIndex];
			if (previous.matchIndex + previous.matchLength <= current.matchIndex) continue;
			issues.push({
				code: "EDIT_OVERLAP",
				editIndex: previous.editIndex,
				overlapEditIndex: current.editIndex,
				message: `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			});
		}
	}
	if (issueCount > 0) throw new EditMatchError(issues, issueCount, normalizedEdits.length);

	return matchedEdits;
}

export function applyEditsToNormalizedContent(
	normalizedContent: string,
	edits: readonly Edit[],
	path: string,
): AppliedEditsResult {
	const replacements = matchEdits(normalizedContent, edits, path);
	return {
		replacements,
		baseContent: normalizedContent,
		newContent: applyReplacements(normalizedContent, replacements),
	};
}

/** 用 LF 视图定位，把偏移映射回原文；目标范围之外的字节和混合换行保持不变。 */
export function applyEditsToContent(rawContent: string, edits: readonly Edit[], path: string): TextEditResult {
	const { bom, text: content } = splitBom(rawContent);
	const baseContent = normalizeToLF(content);
	const replacements = matchEdits(baseContent, edits, path);
	const lineStarts = getLineStarts(baseContent);
	const output: string[] = [bom];
	let endsWithCr = false;
	const append = (part: string) => {
		if (!part) return;
		if (endsWithCr && part.startsWith("\n")) output.push("\n");
		output.push(part);
		endsWithCr = part.endsWith("\r");
	};
	const results: TextEditResult["edits"] = [];
	let rawOffset = 0;
	let normalizedOffset = 0;
	let copiedUntil = 0;
	const toRawOffset = (target: number): number => {
		while (normalizedOffset < target) {
			rawOffset += content[rawOffset] === "\r" && content[rawOffset + 1] === "\n" ? 2 : 1;
			normalizedOffset++;
		}
		return rawOffset;
	};
	for (const replacement of replacements) {
		const start = toRawOffset(replacement.matchIndex);
		const end = toRawOffset(replacement.matchIndex + replacement.matchLength);
		const original = content.slice(start, end);
		const ending =
			/\r\n|\r|\n/.exec(content.slice(start))?.[0] ??
			content
				.slice(0, start)
				.match(/\r\n|\r|\n/g)
				?.at(-1) ??
			"\n";
		const newText =
			replacement.newText ===
			baseContent.slice(replacement.matchIndex, replacement.matchIndex + replacement.matchLength)
				? original
				: replacement.newText.replace(/\n/g, ending);
		append(content.slice(copiedUntil, start));
		append(newText);
		copiedUntil = end;
		results.push({
			index: replacement.editIndex,
			startLine: getLineNumber(replacement.matchIndex, lineStarts),
			endLine: getLineNumber(replacement.matchIndex + replacement.matchLength - 1, lineStarts),
			status: newText === original ? "unchanged" : "applied",
		});
	}
	append(content.slice(copiedUntil));
	const finalContent = output.join("");
	return {
		baseContent,
		replacements,
		newContent: normalizeToLF(splitBom(finalContent).text),
		finalContent,
		applied: results.filter((edit) => edit.status === "applied").length,
		edits: results.sort((left, right) => left.index - right.index),
	};
}

/** Generate a standard unified patch. */
export function generateUnifiedPatch(path: string, oldContent: string, newContent: string, contextLines = 4): string {
	return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: contextLines,
		headerOptions: Diff.FILE_HEADERS_ONLY,
	});
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Returns both the diff string and the first changed line number (in the new file).
 */
export function generateDiffString(
	oldContent: string,
	newContent: string,
	contextLines = 4,
): { diff: string; firstChangedLine: number | undefined; additions: number; deletions: number } {
	const lineNumWidth = String(Math.max(countLines(oldContent), countLines(newContent))).length;
	const { output, firstChangedLine, additions, deletions } = formatDisplayDiff(
		Diff.diffLines(oldContent, newContent),
		1,
		1,
		lineNumWidth,
		contextLines,
	);
	return { diff: output.join("\n"), firstChangedLine, additions, deletions };
}

/** Number of lines as `text.split("\n").length` counts them, without building the array. */
function countLines(text: string): number {
	return countLineFeeds(text, 0, text.length) + 1;
}

function countLineFeeds(text: string, start: number, end: number): number {
	let count = 0;
	for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) {
		count++;
	}
	return count;
}

/** Format jsdiff line parts as display diff lines, numbering from the given 1-based old and new lines. */
function formatDisplayDiff(
	parts: Diff.ChangeObject<string>[],
	oldStartLine: number,
	newStartLine: number,
	lineNumWidth: number,
	contextLines: number,
): { additions: number; deletions: number; output: string[]; firstChangedLine: number | undefined } {
	const output: string[] = [];
	let additions = 0;
	let deletions = 0;

	let oldLineNum = oldStartLine;
	let newLineNum = newStartLine;
	let lastWasChange = false;
	let firstChangedLine: number | undefined;

	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const raw = part.value.split("\n");
		if (raw[raw.length - 1] === "") {
			raw.pop();
		}

		if (part.added || part.removed) {
			if (part.added) additions += raw.length;
			if (part.removed) deletions += raw.length;
			// Capture the first changed line (in the new file)
			if (firstChangedLine === undefined) {
				firstChangedLine = newLineNum;
			}

			// Show the change
			for (const line of raw) {
				if (part.added) {
					const lineNum = String(newLineNum).padStart(lineNumWidth, " ");
					output.push(`+${lineNum} ${line}`);
					newLineNum++;
				} else {
					// removed
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(`-${lineNum} ${line}`);
					oldLineNum++;
				}
			}
			lastWasChange = true;
		} else {
			// Context lines - only show a few before/after changes
			const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);
			const hasLeadingChange = lastWasChange;
			const hasTrailingChange = nextPartIsChange;

			if (hasLeadingChange && hasTrailingChange) {
				if (raw.length <= contextLines * 2) {
					for (const line of raw) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				} else {
					const leadingLines = raw.slice(0, contextLines);
					const trailingLines = raw.slice(raw.length - contextLines);
					const skippedLines = raw.length - leadingLines.length - trailingLines.length;

					for (const line of leadingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}

					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;

					for (const line of trailingLines) {
						const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
						output.push(` ${lineNum} ${line}`);
						oldLineNum++;
						newLineNum++;
					}
				}
			} else if (hasLeadingChange) {
				const shownLines = raw.slice(0, contextLines);
				const skippedLines = raw.length - shownLines.length;

				for (const line of shownLines) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}

				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}
			} else if (hasTrailingChange) {
				const skippedLines = Math.max(0, raw.length - contextLines);
				if (skippedLines > 0) {
					output.push(` ${"".padStart(lineNumWidth, " ")} ...`);
					oldLineNum += skippedLines;
					newLineNum += skippedLines;
				}

				for (const line of raw.slice(skippedLines)) {
					const lineNum = String(oldLineNum).padStart(lineNumWidth, " ");
					output.push(` ${lineNum} ${line}`);
					oldLineNum++;
					newLineNum++;
				}
			} else {
				// Skip these context lines entirely
				oldLineNum += raw.length;
				newLineNum += raw.length;
			}

			lastWasChange = false;
		}
	}

	return { output, firstChangedLine, additions, deletions };
}

/** Display diff and unified patch of an edit, as returned in the edit tool's details. */
export interface EditDiff {
	diff: string;
	patch: string;
	firstChangedLine: number | undefined;
}

/**
 * Unchanged lines diffed on each side of a replacement. Well above the 4 context lines shown, so jsdiff
 * aligns a change within its window as it would over the whole file.
 */
const DIFF_WINDOW_MARGIN_LINES = 32;

/**
 * Diff an edit only around its replacements, so time and memory follow the size of the change instead of
 * the file. The result matches generateDiffString and generateUnifiedPatch over the whole contents, except
 * that jsdiff may align runs of repeated lines differently within a window.
 */
export function generateEditDiff(
	path: string,
	baseContent: string,
	newContent: string,
	replacements: TextReplacement[],
	contextLines = 4,
): EditDiff {
	const lineNumWidth = String(Math.max(countLines(baseContent), countLines(newContent))).length;
	const skipMarker = ` ${"".padStart(lineNumWidth, " ")} ...`;
	const output: string[] = [];
	const hunks: Diff.StructuredPatchHunk[] = [];
	let firstChangedLine: number | undefined;
	for (const window of getDiffWindows(baseContent, replacements)) {
		const oldText = baseContent.slice(window.oldStart, window.oldEnd);
		const newText = newContent.slice(window.newStart, window.newEnd);
		const shown = formatDisplayDiff(
			Diff.diffLines(oldText, newText),
			window.oldLine + 1,
			window.newLine + 1,
			lineNumWidth,
			contextLines,
		);
		firstChangedLine ??= shown.firstChangedLine;
		// Both windows around a run of unchanged lines mark it as skipped; the whole-file diff shows one marker.
		if (output.at(-1) === skipMarker && shown.output[0] === skipMarker) shown.output.shift();
		// A loop, not push(...lines): spreading a replacement of many lines overflows the call stack.
		for (const line of shown.output) output.push(line);
		const patch = Diff.structuredPatch(path, path, oldText, newText, undefined, undefined, { context: contextLines });
		for (const hunk of patch.hunks) {
			hunks.push({ ...hunk, oldStart: hunk.oldStart + window.oldLine, newStart: hunk.newStart + window.newLine });
		}
	}
	const patch = Diff.formatPatch(
		{ oldFileName: path, newFileName: path, oldHeader: undefined, newHeader: undefined, hunks },
		Diff.FILE_HEADERS_ONLY,
	);
	return { diff: output.join("\n"), patch, firstChangedLine };
}

/** Matching ranges of the old and new contents around one or more replacements: offsets and 0-based first lines. */
interface DiffWindow {
	oldStart: number;
	oldEnd: number;
	oldLine: number;
	newStart: number;
	newEnd: number;
	newLine: number;
}

/** Start of the line that contains `offset`. */
function lineStartBefore(text: string, offset: number): number {
	// lastIndexOf treats a negative position as 0 and would find a line feed at offset 0.
	return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

/** Whole-line windows with margin around the replacements, which are sorted and disjoint; overlapping windows merge. */
function getDiffWindows(baseContent: string, replacements: TextReplacement[]): DiffWindow[] {
	const windows: DiffWindow[] = [];
	// Offset and line deltas of the replacements before the current one, and a line-counting cursor.
	let offsetDelta = 0;
	let lineDelta = 0;
	let cursorOffset = 0;
	let cursorLine = 0;
	for (const replacement of replacements) {
		const matchEnd = replacement.matchIndex + replacement.matchLength;
		let start = lineStartBefore(baseContent, replacement.matchIndex);
		for (let i = 0; i < DIFF_WINDOW_MARGIN_LINES && start > 0; i++) {
			start = lineStartBefore(baseContent, start - 1);
		}
		let end = matchEnd;
		for (let i = 0; i <= DIFF_WINDOW_MARGIN_LINES && end < baseContent.length; i++) {
			const lineFeed = baseContent.indexOf("\n", i === 0 ? Math.max(matchEnd - 1, replacement.matchIndex) : end);
			end = lineFeed === -1 ? baseContent.length : lineFeed + 1;
		}
		const replacementOffsetDelta = replacement.newText.length - replacement.matchLength;
		const replacementLineDelta =
			countLineFeeds(replacement.newText, 0, replacement.newText.length) -
			countLineFeeds(baseContent, replacement.matchIndex, matchEnd);
		const previous = windows.at(-1);
		if (previous && start <= previous.oldEnd) {
			previous.oldEnd = Math.max(previous.oldEnd, end);
			previous.newEnd = previous.oldEnd + offsetDelta + replacementOffsetDelta;
		} else {
			cursorLine += countLineFeeds(baseContent, cursorOffset, start);
			cursorOffset = start;
			windows.push({
				oldStart: start,
				oldEnd: end,
				oldLine: cursorLine,
				newStart: start + offsetDelta,
				newEnd: end + offsetDelta + replacementOffsetDelta,
				newLine: cursorLine + lineDelta,
			});
		}
		offsetDelta += replacementOffsetDelta;
		lineDelta += replacementLineDelta;
	}
	return windows;
}

export interface EditDiffResult {
	diff: string;
	firstChangedLine: number | undefined;
	additions: number;
	deletions: number;
}

export interface EditDiffError {
	error: string;
}

/** An access failure as `edit` and its preview report it: its code when it has one. */
export function accessErrorText(error: unknown): string {
	return error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
}

/**
 * Compute the diff for one or more edit operations without applying them.
 * Used for preview rendering in the TUI before the tool executes.
 */
export async function computeEditsDiff(
	path: string,
	edits: Edit[],
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	try {
		// Find the file as the edit tool does, and check it exists and is readable
		const lookup = await findFile(
			readCandidates(path, cwd),
			(candidate) => access(candidate, constants.R_OK),
			"local",
		);
		const { spelling: shown, absolutePath } = lookup.candidate;
		if (lookup.kind === "failed")
			return { error: `Could not edit file: ${shown}. ${accessErrorText(lookup.error)}.` };

		// Read the file
		const rawContent = await readFile(absolutePath, "utf-8");

		const { baseContent, newContent } = applyEditsToContent(rawContent, edits, path);
		return generateDiffString(baseContent, newContent);
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
}

/**
 * Compute the diff for a single edit operation without applying it.
 * Kept as a convenience wrapper for single-edit callers.
 */
export async function computeEditDiff(
	path: string,
	oldText: string,
	newText: string,
	cwd: string,
): Promise<EditDiffResult | EditDiffError> {
	return computeEditsDiff(path, [{ oldText, newText }], cwd);
}
