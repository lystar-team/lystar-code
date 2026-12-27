import { stripVTControlCharacters } from "node:util";
import type { TUI } from "@earendil-works/pi-tui";
import { applyPatch } from "diff";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { pathToFileURL } from "url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import {
	type BashOperations,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
} from "../src/core/tools/bash.ts";
import { createEditToolDefinition, type EditToolOptions } from "../src/core/tools/edit.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	computeEditsDiff,
	type Edit,
	normalizeToLF,
} from "../src/core/tools/edit-diff.ts";
import { createFindToolDefinition, type FindOperations } from "../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createLsToolDefinition } from "../src/core/tools/ls.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { truncateHead } from "../src/core/tools/truncate.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";
import {
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
} from "../src/index.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import * as shellModule from "../src/utils/shell.ts";
import { splitBom } from "../src/utils/text.ts";

const readTool = createReadTool(process.cwd());
const writeTool = createWriteTool(process.cwd());
const bashTool = createBashTool(process.cwd());
const grepTool = createGrepTool(process.cwd());
const findTool = createFindTool(process.cwd());
const lsTool = createLsTool(process.cwd());

// Helper to extract text from content blocks
function getTextOutput(result: any): string {
	return (
		result.content
			?.filter((c: any) => c.type === "text")
			.map((c: any) => c.text)
			.join("\n") || ""
	);
}

// 行范围仅用于复用已有夹具；实际工具调用只传源文本，不传快照或行坐标。
async function executeSnapshotEdit(
	cwd: string,
	callId: string,
	path: string,
	rawContent: string,
	ranges: Array<Edit | { startLine: number; endLine: number; newText: string }>,
	options?: EditToolOptions,
	signal?: AbortSignal,
	context?: ExtensionToolContext,
) {
	const lines = normalizeToLF(splitBom(rawContent).text).split("\n");
	const edits = ranges.map((range): Edit => {
		if ("oldText" in range) return range;
		const hasEnding = range.endLine < lines.length;
		return {
			oldText: lines.slice(range.startLine - 1, range.endLine).join("\n") + (hasEnding ? "\n" : ""),
			newText: range.newText + (hasEnding && range.newText && !range.newText.endsWith("\n") ? "\n" : ""),
		};
	});
	const params = { path, edits };
	if (context) return createEditToolDefinition(cwd, options).execute(callId, params, signal, undefined, context);
	return createEditTool(cwd, options).execute(callId, params, signal);
}

function createTinyBmp1x1Red24bpp(): Buffer {
	const buffer = Buffer.alloc(58);
	buffer.write("BM", 0, "ascii");
	buffer.writeUInt32LE(buffer.length, 2);
	buffer.writeUInt32LE(54, 10);
	buffer.writeUInt32LE(40, 14);
	buffer.writeInt32LE(1, 18);
	buffer.writeInt32LE(1, 22);
	buffer.writeUInt16LE(1, 26);
	buffer.writeUInt16LE(24, 28);
	buffer.writeUInt32LE(0, 30);
	buffer.writeUInt32LE(4, 34);
	buffer[56] = 0xff;
	return buffer;
}

describe("Coding Agent Tools", () => {
	let testDir: string;

	beforeEach(() => {
		// Create a unique temporary directory for each test
		testDir = join(tmpdir(), `coding-agent-test-${Date.now()}`);
		mkdirSync(testDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		// Clean up test directory
		rmSync(testDir, { recursive: true, force: true });
	});

	describe("read tool", () => {
		it("should read file contents that fit within limits", async () => {
			const testFile = join(testDir, "test.txt");
			const content = "Hello, world!\nLine 2\nLine 3";
			writeFileSync(testFile, content);

			const result = await readTool.execute("test-call-1", { path: testFile });

			const output = getTextOutput(result);
			expect(output).toBe("[lines 1-3 of 3]\n1| Hello, world!\n2| Line 2\n3| Line 3");
			// No continuation message since the complete file was displayed.
			expect(output).not.toContain("Use offset=");
			expect(result.details?.source).toMatchObject({
				absolutePath: testFile,
				startLine: 1,
				endLine: 3,
				totalLines: 3,
				revision: expect.any(String),
				outputHash: expect.any(String),
			});
			expect(result.structuredContent).toBe(output);
		});

		it("should handle non-existent files", async () => {
			const testFile = join(testDir, "nonexistent.txt");

			await expect(readTool.execute("test-call-2", { path: testFile })).rejects.toThrow(/ENOENT|not found/i);
		});

		it("should truncate files exceeding line limit", async () => {
			const testFile = join(testDir, "large.txt");
			const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-3", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("1| Line 1");
			expect(output).toContain("2000| Line 2000");
			expect(output).not.toContain("2001| Line 2001");
			expect(output).toContain("[500 more lines in file. Use offset=2001 to continue.]");
		});

		it("should truncate when byte limit exceeded", async () => {
			const testFile = join(testDir, "large-bytes.txt");
			// Create file that exceeds 50KB byte limit but has fewer than 2000 lines
			const lines = Array.from({ length: 500 }, (_, i) => `Line ${i + 1}: ${"x".repeat(200)}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-4", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("1| Line 1:");
			// The displayed source is numbered and the remaining range is explicit.
			expect(output).toMatch(/\[\d+ more lines in file\. Use offset=\d+ to continue\.\]/);
		});

		it("should handle offset parameter", async () => {
			const testFile = join(testDir, "offset-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-5", { path: testFile, offset: 51 });
			const output = getTextOutput(result);

			expect(output).not.toContain("50| Line 50");
			expect(output).toContain("51| Line 51");
			expect(output).toContain("100| Line 100");
			// No truncation message since file fits within limits
			expect(output).not.toContain("Use offset=");
		});

		it("should handle limit parameter", async () => {
			const testFile = join(testDir, "limit-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-6", { path: testFile, limit: 10 });
			const output = getTextOutput(result);

			expect(output).toContain("1| Line 1");
			expect(output).toContain("10| Line 10");
			expect(output).not.toContain("11| Line 11");
			expect(output).toContain("[90 more lines in file. Use offset=11 to continue.]");
		});

		it("should handle offset + limit together", async () => {
			const testFile = join(testDir, "offset-limit-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-7", {
				path: testFile,
				offset: 41,
				limit: 20,
			});
			const output = getTextOutput(result);

			expect(output).not.toContain("40| Line 40");
			expect(output).toContain("41| Line 41");
			expect(output).toContain("60| Line 60");
			expect(output).not.toContain("61| Line 61");
			expect(output).toContain("[40 more lines in file. Use offset=61 to continue.]");
		});

		it("should show error when offset is beyond file length", async () => {
			const testFile = join(testDir, "short.txt");
			writeFileSync(testFile, "Line 1\nLine 2\nLine 3");

			await expect(readTool.execute("test-call-8", { path: testFile, offset: 100 })).rejects.toThrow(
				/Offset 100 is beyond end of file \(3 lines total\)/,
			);
		});

		it("should include truncation details when truncated", async () => {
			const testFile = join(testDir, "large-file.txt");
			const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-9", { path: testFile });

			expect(result.details).toBeDefined();
			expect(result.details?.truncation).toBeDefined();
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.truncatedBy).toBe("lines");
			expect(result.details?.truncation?.totalLines).toBe(2500);
			expect(result.details?.truncation?.outputLines).toBe(2000);
		});

		it("should detect image MIME type from file magic (not extension)", async () => {
			const png1x1Base64 =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
			const pngBuffer = Buffer.from(png1x1Base64, "base64");

			const testFile = join(testDir, "image.txt");
			writeFileSync(testFile, pngBuffer);

			const result = await readTool.execute("test-call-img-1", { path: testFile });

			expect(result.content[0]?.type).toBe("text");
			expect(getTextOutput(result)).toContain(`Read image file ${testFile} [image/png]`);

			const imageBlock = result.content.find(
				(c): c is { type: "image"; mimeType: string; data: string } => c.type === "image",
			);
			expect(imageBlock).toBeDefined();
			expect(imageBlock?.mimeType).toBe("image/png");
			expect(typeof imageBlock?.data).toBe("string");
			expect((imageBlock?.data ?? "").length).toBeGreaterThan(0);
			// Programmatic callers get the same image as a block. https://github.com/earendil-works/pi/issues/10251
			expect(result.structuredContent).toEqual({
				type: "image",
				data: imageBlock?.data,
				mimeType: "image/png",
				note: getTextOutput(result),
			});
		});

		it("should keep a text-only model's image warning out of what the model gets", async () => {
			const png1x1Base64 =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
			const testFile = join(testDir, "text-model.png");
			writeFileSync(testFile, Buffer.from(png1x1Base64, "base64"));
			const ctx = { cwd: testDir, model: { id: "text-only", input: ["text"] } } as unknown as ExtensionToolContext;

			const result = await createReadToolDefinition(testDir).execute(
				"test-call-img-text-model",
				{ path: testFile },
				undefined,
				undefined,
				ctx,
			);

			// The result is replayed after a switch to a vision model, so it keeps the image and no
			// note saying the model cannot see it; pi-ai replaces the image per request instead.
			expect(getTextOutput(result)).toBe(`Read image file ${testFile} [image/png]`);
			expect(result.content.some((c) => c.type === "image")).toBe(true);

			// The user still sees the warning, collapsed and expanded.
			initTheme("dark");
			const component = new ToolExecutionComponent(
				"read",
				"test-call-img-text-model",
				{ path: testFile },
				{},
				createReadToolDefinition(testDir),
				// SAFETY: ToolExecutionComponent only calls ui.requestRender(), which this stub implements.
				{ requestRender() {} } as TUI,
				testDir,
			);
			component.updateResult({ ...result, isError: false });
			const warning = "[text-only does not support images; it saw a placeholder instead]";
			expect(stripVTControlCharacters(component.render(120).join("\n"))).toContain(warning);
			component.setExpanded(true);
			expect(stripVTControlCharacters(component.render(120).join("\n"))).toContain(warning);
		});

		it("should read BMP files from disk as PNG image attachments", async () => {
			const testFile = join(testDir, "image.bmp");
			writeFileSync(testFile, createTinyBmp1x1Red24bpp());

			const result = await readTool.execute("test-call-img-bmp", { path: testFile });

			expect(result.content[0]?.type).toBe("text");
			expect(getTextOutput(result)).toContain(`Read image file ${testFile} [image/png]`);
			expect(getTextOutput(result)).toContain("[Image converted from image/bmp to image/png.]");

			const imageBlock = result.content.find(
				(c): c is { type: "image"; mimeType: string; data: string } => c.type === "image",
			);
			expect(imageBlock).toBeDefined();
			expect(imageBlock?.mimeType).toBe("image/png");
			expect(Buffer.from(imageBlock?.data ?? "", "base64")[0]).toBe(0x89);
		});

		it("should treat files with image extension but non-image content as text", async () => {
			const testFile = join(testDir, "not-an-image.png");
			writeFileSync(testFile, "definitely not a png");

			const result = await readTool.execute("test-call-img-2", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("definitely not a png");
			expect(result.content.some((c: any) => c.type === "image")).toBe(false);
		});
	});

	describe("write tool", () => {
		it("should write file contents", async () => {
			const testFile = join(testDir, "write-test.txt");
			const content = "Test content";

			const result = await writeTool.execute("test-call-3", { path: testFile, content });

			expect(getTextOutput(result)).toContain("Successfully wrote");
			expect(getTextOutput(result)).toContain(testFile);
			expect(result.details).toEqual({ path: testFile, operation: "created", additions: 1, deletions: 0 });
		});

		it("should report line changes when overwriting a file", async () => {
			const testFile = join(testDir, "overwrite-test.txt");
			writeFileSync(testFile, "one\ntwo\n");

			const result = await writeTool.execute("test-call-overwrite", {
				path: testFile,
				content: "one\nthree\nfour\n",
			});

			expect(result.details).toEqual({ path: testFile, operation: "updated", additions: 2, deletions: 1 });
		});

		it("should create parent directories", async () => {
			const testFile = join(testDir, "nested", "dir", "test.txt");
			const content = "Nested content";

			const result = await writeTool.execute("test-call-4", { path: testFile, content });

			expect(getTextOutput(result)).toContain("Successfully wrote");
		});
	});

	describe("edit tool", () => {
		it("should replace text in file", async () => {
			const testFile = join(testDir, "edit-test.txt");
			const originalContent = "Hello, world!";
			writeFileSync(testFile, originalContent);

			const result = await executeSnapshotEdit(process.cwd(), "test-call-5", testFile, originalContent, [
				{ startLine: 1, endLine: 1, newText: "Hello, testing!" },
			]);

			expect(getTextOutput(result)).toContain("Successfully edited");
			expect(result.details).toMatchObject({ path: testFile, status: "written", additions: 1, deletions: 1 });
			expect(result.details?.diff).toContain("testing");
			expect(result.details?.patch).toContain("--- ");
			expect(result.details?.patch).toContain("+++ ");
			expect(result.details?.patch).toContain("@@");
			expect(result.details?.patch).toContain("-Hello, world!");
			expect(result.details?.patch).toContain("+Hello, testing!");
			expect(applyPatch(originalContent, result.details?.patch ?? "")).toBe("Hello, testing!");
		});

		it("should treat a validated no-op edit as an idempotent success", async () => {
			const testFile = join(testDir, "edit-no-op.txt");
			const originalContent = "already final\n";
			writeFileSync(testFile, originalContent);

			const result = await executeSnapshotEdit(process.cwd(), "test-call-no-op", testFile, originalContent, [
				{ startLine: 1, endLine: 1, newText: "already final\n" },
			]);

			expect(getTextOutput(result)).toContain("No changes needed");
			expect(result.details).toMatchObject({ status: "unchanged", additions: 0, deletions: 0 });
			expect(readFileSync(testFile, "utf-8")).toBe(originalContent);
		});

		it("should reject an edit when the target changes before write", async () => {
			const testFile = join(testDir, "edit-write-conflict.txt");
			const original = "alpha\nbeta\n";
			writeFileSync(testFile, original);
			let readCount = 0;
			let writeCount = 0;
			const operations = {
				access: async () => {},
				readFile: async (path: string) => {
					readCount++;
					if (readCount === 2) writeFileSync(path, "changed\n");
					return readFileSync(path);
				},
				writeFile: async (path: string, content: string) => {
					writeCount++;
					writeFileSync(path, content);
				},
			};

			await expect(
				executeSnapshotEdit(
					testDir,
					"test-call-write-conflict",
					testFile,
					original,
					[{ startLine: 1, endLine: 1, newText: "ALPHA\n" }],
					{ operations },
				),
			).rejects.toMatchObject({
				code: "MATCH_NOT_FOUND",
				category: "precondition",
				retryable: false,
				details: {
					path: testFile,
					writeState: "not_written",
					issues: expect.arrayContaining([expect.objectContaining({ code: "MATCH_NOT_FOUND" })]),
				},
				fingerprintConstraint: { kind: "edit_content", revision: expect.any(String), edits: expect.any(String) },
			});
			expect(writeCount).toBe(0);
			expect(readFileSync(testFile, "utf-8")).toBe("changed\n");
		});

		it("should reject reused source text after a prior edit changes the target", async () => {
			const testFile = join(testDir, "edit-stale-snapshot.txt");
			const original = "alpha\nbeta\n";
			writeFileSync(testFile, original);
			const tool = createEditTool(process.cwd());

			await tool.execute("test-call-stale-first", {
				path: testFile,
				edits: [{ oldText: "alpha", newText: "ALPHA" }],
			});
			await expect(
				tool.execute("test-call-stale-second", {
					path: testFile,
					edits: [{ oldText: "alpha", newText: "changed" }],
				}),
			).rejects.toMatchObject({
				code: "MATCH_NOT_FOUND",
				category: "precondition",
				details: { writeState: "not_written" },
			});
			expect(readFileSync(testFile, "utf-8")).toBe("ALPHA\nbeta\n");
		});

		it("should report a missing edit target without writing", async () => {
			const missingFile = join(testDir, "missing.txt");
			const tool = createEditTool(testDir);
			await expect(
				tool.execute("test-call-missing", {
					path: missingFile,
					edits: [{ oldText: "hello", newText: "world" }],
				}),
			).rejects.toMatchObject({
				code: "TARGET_NOT_FOUND",
				details: { path: missingFile, writeState: "not_written" },
			});
		});

		it("should select one repeated source line by its exact range", async () => {
			const testFile = join(testDir, "edit-repeated-lines.txt");
			const original = "foo\nfoo\nfoo\n";
			writeFileSync(testFile, original);
			await executeSnapshotEdit(process.cwd(), "test-call-repeated-lines", testFile, original, [
				{ oldText: original, newText: "foo\nbar\nfoo\n" },
			]);
			expect(readFileSync(testFile, "utf-8")).toBe("foo\nbar\nfoo\n");
		});

		it("should replace the requested occurrence among duplicate source lines", async () => {
			const testFile = join(testDir, "edit-duplicate-lines.txt");
			const original = "\uFEFFbefore\r\nrepeat\r\nmiddle\r\nrepeat\r\nafter\r\nrepeat\r\n";
			writeFileSync(testFile, original);
			await executeSnapshotEdit(process.cwd(), "test-call-duplicate-lines", testFile, original, [
				{ oldText: "middle\nrepeat", newText: "middle\nchanged" },
			]);
			expect(readFileSync(testFile, "utf-8")).toBe(
				"\uFEFFbefore\r\nrepeat\r\nmiddle\r\nchanged\r\nafter\r\nrepeat\r\n",
			);
		});

		it("should select a Unicode-equivalent duplicate only by its requested line range", async () => {
			const testFile = join(testDir, "edit-fuzzy-duplicate-lines.txt");
			const original = "header\n\u201ctarget\u201d\nbody\n\u201etarget\u201f\n";
			writeFileSync(testFile, original);
			await executeSnapshotEdit(process.cwd(), "test-call-fuzzy-duplicate-lines", testFile, original, [
				{ startLine: 4, endLine: 4, newText: "changed\n" },
			]);
			expect(readFileSync(testFile, "utf-8")).toBe("header\n\u201ctarget\u201d\nbody\nchanged\n");
		});

		it("should address a repeated source line beyond the former candidate display limit", async () => {
			const testFile = join(testDir, "edit-many-duplicates.txt");
			const original = Array.from({ length: 101 }, () => "target").join("\n");
			writeFileSync(testFile, original);
			await executeSnapshotEdit(process.cwd(), "test-call-many-duplicates", testFile, original, [
				{ oldText: original, newText: `${Array.from({ length: 100 }, () => "target").join("\n")}\nchanged` },
			]);
			const lines = readFileSync(testFile, "utf-8").split("\n");
			expect(lines).toHaveLength(101);
			expect(lines.slice(0, 100)).toEqual(Array.from({ length: 100 }, () => "target"));
			expect(lines[100]).toBe("changed");
		});

		it("should replace multiple disjoint regions in one call", async () => {
			const testFile = join(testDir, "edit-multi.txt");
			const original = "alpha\nbeta\ngamma\ndelta\n";
			writeFileSync(testFile, original);

			const result = await executeSnapshotEdit(process.cwd(), "test-call-8", testFile, original, [
				{ startLine: 1, endLine: 1, newText: "ALPHA\n" },
				{ startLine: 3, endLine: 3, newText: "GAMMA\n" },
			]);

			expect(getTextOutput(result)).toContain("Successfully edited");
			expect(readFileSync(testFile, "utf-8")).toBe("ALPHA\nbeta\nGAMMA\ndelta\n");
			expect(result.details?.diff).toContain("ALPHA");
			expect(result.details?.diff).toContain("GAMMA");
		});

		it("should collapse large unchanged gaps in multi-edit diffs", async () => {
			const testFile = join(testDir, "edit-multi-large-gap.txt");
			const lines = Array.from({ length: 600 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
			const original = `${lines.join("\n")}\n`;
			writeFileSync(testFile, original);

			const result = await executeSnapshotEdit(process.cwd(), "test-call-8b", testFile, original, [
				{ startLine: 100, endLine: 100, newText: "LINE 100\n" },
				{ startLine: 300, endLine: 300, newText: "LINE 300\n" },
				{ startLine: 500, endLine: 500, newText: "LINE 500\n" },
			]);

			const diff = result.details?.diff ?? "";
			expect(diff).toContain("LINE 100");
			expect(diff).toContain("LINE 300");
			expect(diff).toContain("LINE 500");
			expect(diff).toContain("...");
			expect(diff).not.toContain("line 250");
			expect(diff.split("\n").length).toBeLessThan(50);
		});

		it("should match edits against the original file, not incrementally", async () => {
			const testFile = join(testDir, "edit-multi-original.txt");
			const original = "foo\nbar\nbaz\n";
			writeFileSync(testFile, original);

			await executeSnapshotEdit(process.cwd(), "test-call-9", testFile, original, [
				{ startLine: 1, endLine: 1, newText: "foo bar\n" },
				{ startLine: 2, endLine: 2, newText: "BAR\n" },
			]);

			expect(readFileSync(testFile, "utf-8")).toBe("foo bar\nBAR\nbaz\n");
		});

		it("should fail when edits is empty", async () => {
			const testFile = join(testDir, "edit-empty-edits.txt");
			writeFileSync(testFile, "hello\nworld\n");

			await expect(
				executeSnapshotEdit(process.cwd(), "test-call-11", testFile, "hello\nworld\n", []),
			).rejects.toThrow(/INVALID_ARGUMENTS/i);
		});

		it("should fail when multi-edit regions overlap", async () => {
			const testFile = join(testDir, "edit-overlap.txt");
			const original = "one\ntwo\nthree\n";
			writeFileSync(testFile, original);

			await expect(
				executeSnapshotEdit(process.cwd(), "test-call-12", testFile, original, [
					{ startLine: 1, endLine: 2, newText: "ONE\nTWO\n" },
					{ startLine: 2, endLine: 3, newText: "TWO\nTHREE\n" },
				]),
			).rejects.toThrow(/overlap/i);
		});

		it("should classify overlapping edits with stable recovery metadata", async () => {
			const testFile = join(testDir, "edit-overlap-metadata.txt");
			const original = "one\ntwo\nthree\n";
			writeFileSync(testFile, original);

			await expect(
				executeSnapshotEdit(process.cwd(), "test-call-overlap-metadata", testFile, original, [
					{ startLine: 1, endLine: 2, newText: "ONE\nTWO\n" },
					{ startLine: 2, endLine: 3, newText: "TWO\nTHREE\n" },
				]),
			).rejects.toMatchObject({
				code: "EDIT_OVERLAP",
				category: "precondition",
				retryable: false,
				details: {
					issues: expect.arrayContaining([
						expect.objectContaining({ code: "EDIT_OVERLAP", editIndex: 0, overlapEditIndex: 1 }),
					]),
					writeState: "not_written",
				},
				fingerprintConstraint: { kind: "edit_content", revision: expect.any(String), edits: expect.any(String) },
			});
		});

		it("should keep failed edit fingerprints stable for the same source revision", async () => {
			const testFile = join(testDir, "edit-fingerprint.txt");
			const original = "current";
			writeFileSync(testFile, original);
			const firstError = await executeSnapshotEdit(process.cwd(), "test-call-fingerprint-1", testFile, original, [
				{ oldText: "missing", newText: "a" },
			]).then(
				() => undefined,
				(error: unknown) => error,
			);
			const secondError = await executeSnapshotEdit(process.cwd(), "test-call-fingerprint-2", testFile, original, [
				{ oldText: "missing", newText: "a" },
			]).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect(firstError).toMatchObject({ code: expect.any(String) });
			expect(secondError).toMatchObject({ code: expect.any(String) });
			expect((firstError as { fingerprintConstraint?: unknown }).fingerprintConstraint).toEqual(
				(secondError as { fingerprintConstraint?: unknown }).fingerprintConstraint,
			);
		});

		it("should not partially apply edits when one edit fails", async () => {
			const testFile = join(testDir, "edit-no-partial.txt");
			const originalContent = "alpha\nbeta\ngamma\n";
			writeFileSync(testFile, originalContent);

			await expect(
				executeSnapshotEdit(process.cwd(), "test-call-13", testFile, originalContent, [
					{ startLine: 1, endLine: 1, newText: "ALPHA\n" },
					{ oldText: "missing", newText: "MISSING\n" },
				]),
			).rejects.toMatchObject({
				details: {
					writeState: "not_written",
					issues: expect.arrayContaining([expect.objectContaining({ editIndex: 1 })]),
				},
			});

			expect(readFileSync(testFile, "utf-8")).toBe(originalContent);
		});

		it("should include EACCES for read-only files", async () => {
			const testFile = join(testDir, "edit-readonly.txt");
			const original = "hello\n";
			writeFileSync(testFile, original);
			chmodSync(testFile, 0o444);

			await expect(
				executeSnapshotEdit(process.cwd(), "test-call-14", testFile, original, [
					{ startLine: 1, endLine: 1, newText: "world\n" },
				]),
			).rejects.toMatchObject({ code: "PERMISSION_DENIED", details: { path: testFile, writeState: "not_written" } });
		});

		it("should include the original error message for unknown edit access errors", async () => {
			const genericFailureOptions: EditToolOptions = {
				operations: {
					access: async () => {
						throw new Error("disk offline");
					},
					readFile: async () => Buffer.from("hello\n", "utf-8"),
					writeFile: async () => {},
				},
			};

			await expect(
				executeSnapshotEdit(
					testDir,
					"test-call-16",
					"broken.txt",
					"hello\n",
					[{ startLine: 1, endLine: 1, newText: "world\n" }],
					genericFailureOptions,
				),
			).rejects.toMatchObject({ code: "UNCLASSIFIED", message: "disk offline" });
		});

		it("should preview supplied text without IO and return the real diff after execution", async () => {
			initTheme("dark");
			const testFile = join(testDir, "preview-range.txt");
			const original = "first\nsecond\nthird\nfourth\n";
			let current = Buffer.from(original, "utf-8");
			const operations = {
				access: vi.fn(async () => {}),
				readFile: vi.fn(async () => current),
				writeFile: vi.fn(async (_path: string, content: string) => {
					current = Buffer.from(content, "utf-8");
				}),
			};
			const definition = createEditToolDefinition(testDir, { operations });
			const args = {
				path: testFile,
				edits: [{ oldText: "second\nthird\n", newText: "replacement\n" }],
			};
			const preview = definition.renderCall!(args as never, theme, {
				args,
				toolCallId: "preview",
				invalidate: () => {},
				lastComponent: undefined,
				state: {},
				cwd: testDir,
				executionStarted: false,
				argsComplete: true,
				isPartial: true,
				expanded: true,
				showImages: false,
				isError: false,
			} as never);
			const previewText = stripAnsi(preview.render(120).join("\n"));
			expect(previewText).toContain("@@ edit 1 @@");
			expect(previewText).toContain("replacement");
			expect(previewText).toContain("second");
			expect(previewText).toContain("third");
			expect(operations.access).not.toHaveBeenCalled();
			expect(operations.readFile).not.toHaveBeenCalled();

			const result = await definition.execute("preview-execute", args as never, undefined, undefined, {
				cwd: testDir,
			} as ExtensionToolContext);
			expect(result.details?.diff).toContain("-2 second");
			expect(result.details?.diff).toContain("-3 third");
			expect(result.details?.diff).toContain("+2 replacement");
		});
	});

	describe("bash tool", () => {
		it("should execute simple commands", async () => {
			const result = await bashTool.execute("test-call-8", { command: "echo 'test output'" });

			expect(getTextOutput(result)).toContain("test output");
			expect(result.details).toBeUndefined();
		});

		it("should report non-zero exit codes as error results with structured content", async () => {
			const result = await bashTool.execute("test-call-9", { command: "echo out; exit 3" });
			expect(result.isError).toBe(true);
			expect(getTextOutput(result)).toBe("out\n\n\nCommand exited with code 3");
			expect(result.structuredContent).toEqual({
				output: "out\n",
				truncated: false,
				exit_code: 3,
				wall_time_seconds: expect.any(Number),
			});

			const ok = await bashTool.execute("test-call-9b", { command: "echo fine" });
			expect(ok.isError).toBeUndefined();
			expect(ok.structuredContent).toMatchObject({ output: "fine\n", exit_code: 0 });

			const empty = await bashTool.execute("test-call-9c", { command: "true" });
			expect(getTextOutput(empty)).toBe("(no output)");
			expect(empty.structuredContent).toMatchObject({ output: "", truncated: false });
		});

		it("should return up to 1 MiB of output in structured content", async () => {
			// 3000 lines exceed the model-facing 2000 line limit but not 1 MiB.
			const medium = await bashTool.execute("test-call-9d", { command: "seq 1 3000" });
			expect(getTextOutput(medium)).not.toContain("\n1\n2\n");
			expect(medium.details?.truncation?.truncated).toBe(true);
			const mediumOutput = medium.structuredContent as { output: string; truncated: boolean };
			expect(mediumOutput.truncated).toBe(false);
			expect(mediumOutput.output).toBe(`${Array.from({ length: 3000 }, (_, i) => i + 1).join("\n")}\n`);

			// About 2 MB: keeps the first and last 512 KiB around an omission marker.
			const large = await bashTool.execute("test-call-9e", { command: "seq 1 300000" });
			const largeOutput = large.structuredContent as {
				output: string;
				truncated: boolean;
				full_output_path?: string;
			};
			expect(largeOutput.truncated).toBe(true);
			expect(largeOutput.output.startsWith("1\n2\n3\n")).toBe(true);
			expect(largeOutput.output.endsWith("299999\n300000\n")).toBe(true);
			expect(largeOutput.output).toMatch(/\n\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n\n/);
			expect(Buffer.byteLength(largeOutput.output)).toBeLessThan(1024 * 1024 + 100);
			expect(largeOutput.full_output_path).toBe(large.details?.fullOutputPath);
			expect(readFileSync(largeOutput.full_output_path!, "utf-8").endsWith("300000\n")).toBe(true);
		});

		// Regression tests for https://github.com/earendil-works/pi/issues/9577
		it.skipIf(process.platform === "win32")(
			"should map signal-killed commands to 128 plus the signal number",
			async () => {
				const operations = createLocalBashOperations();
				for (const { signal, exitCode } of [
					{ signal: "KILL", exitCode: 137 },
					{ signal: "TERM", exitCode: 143 },
				]) {
					const result = await operations.exec(`kill -${signal} $$`, testDir, { onData: () => {} });
					expect(result.exitCode).toBe(exitCode);
				}
			},
		);

		it.skipIf(process.platform === "win32")(
			"should report signal-killed commands as errors while preserving partial output",
			async () => {
				for (const { signal, exitCode } of [
					{ signal: "KILL", exitCode: 137 },
					{ signal: "TERM", exitCode: 143 },
				]) {
					const result = await bashTool.execute(`test-call-signal-${signal}`, {
						command: `printf 'before-kill\\n'; kill -${signal} $$`,
					});
					expect(result.isError).toBe(true);
					expect(getTextOutput(result)).toMatch(
						new RegExp(`before-kill\\s+Command exited with code ${exitCode}$`),
					);
				}
			},
		);

		it("should reject a null exit code from custom operations", async () => {
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					onData(Buffer.from("partial\n", "utf-8"));
					return { exitCode: null };
				},
			};
			const bash = createBashTool(testDir, { operations });

			await expect(bash.execute("test-call-null-exit", { command: "remote" })).rejects.toThrow(
				/partial\s+Command terminated without an exit code$/,
			);
		});

		it("should respect timeout", async () => {
			const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("setInterval(() => {}, 1000)")}`;
			await expect(bashTool.execute("test-call-10", { command, timeout: 0.05 })).rejects.toThrow(/timed out/i);
		});

		it("should include full output path for truncated timeout and abort errors", async () => {
			for (const testCase of [
				{ error: "timeout:5", expected: "Command timed out after 5 seconds" },
				{ error: "aborted", expected: "Command aborted" },
			]) {
				const operations: BashOperations = {
					exec: async (_command, _cwd, { onData }) => {
						for (let i = 1; i <= 3000; i++) {
							onData(Buffer.from(`${i}\n`, "utf-8"));
						}
						throw new Error(testCase.error);
					},
				};
				const bash = createBashTool(testDir, { operations });

				let error: unknown;
				try {
					await bash.execute(`test-call-${testCase.error}`, { command: "chatty-fail" });
				} catch (err) {
					error = err;
				}

				expect(error).toBeInstanceOf(Error);
				const message = (error as Error).message;
				expect(message).toContain(testCase.expected);
				expect(message).toMatch(/\[Showing lines \d+-\d+ of \d+\. Full output: /);
				expect(message).not.toContain("Full output: undefined");
				const fullOutputPath = message.match(/Full output: ([^\]\n]+)/)?.[1];
				expect(fullOutputPath).toBeDefined();
				expect(existsSync(fullOutputPath!)).toBe(true);
				const fullOutput = readFileSync(fullOutputPath!, "utf-8");
				expect(fullOutput).toContain("1\n2\n3");
				expect(fullOutput).toContain("2998\n2999\n3000");
			}
		});

		it("should throw error when cwd does not exist", async () => {
			const nonexistentCwd = "/this/directory/definitely/does/not/exist/12345";

			const bashToolWithBadCwd = createBashTool(nonexistentCwd);

			await expect(bashToolWithBadCwd.execute("test-call-11", { command: "echo test" })).rejects.toThrow(
				/Working directory does not exist/,
			);
		});

		it("should handle process spawn errors", async () => {
			vi.spyOn(shellModule, "ensureShellConfig").mockResolvedValueOnce({
				shell: "/nonexistent-shell-path-xyz123",
				args: ["-c"],
			});

			const bashWithBadShell = createBashTool(testDir);

			await expect(bashWithBadShell.execute("test-call-12", { command: "echo test" })).rejects.toThrow(/ENOENT/);
		});

		it("should pass shellPath through to shell resolution", async () => {
			const ensureShellConfigSpy = vi.spyOn(shellModule, "ensureShellConfig");
			const bashWithCustomShell = createBashTool(testDir, {
				shellPath: "/custom/bash",
				operations: {
					exec: async () => ({ exitCode: 0 }),
				},
			});

			await bashWithCustomShell.execute("test-call-12b", { command: "echo test" });

			expect(ensureShellConfigSpy).not.toHaveBeenCalled();

			const ops = createLocalBashOperations({ shellPath: "/custom/bash" });
			await expect(
				ops.exec("echo test", testDir, {
					onData: () => {},
				}),
			).rejects.toThrow("Custom shell path not found: /custom/bash");
			expect(ensureShellConfigSpy).toHaveBeenCalledWith("/custom/bash");
		});

		// On Windows only: there a lookup may start where.exe and git; on Unix it stays an access() call per command.
		it("should look the shell up once per operations instance on Windows, per command elsewhere", async () => {
			const ensureShellConfigSpy = vi
				.spyOn(shellModule, "ensureShellConfig")
				.mockResolvedValue({ shell: process.execPath, args: ["-e", ""] });
			const ops = createLocalBashOperations();
			await ops.exec("first", testDir, { onData: () => {} });
			await ops.exec("second", testDir, { onData: () => {} });
			expect(ensureShellConfigSpy).toHaveBeenCalledTimes(process.platform === "win32" ? 1 : 2);
		});

		it("should send commands over stdin when shell resolution requires it", async () => {
			vi.spyOn(shellModule, "ensureShellConfig").mockResolvedValue({
				shell: process.execPath,
				args: [
					"-e",
					'let input = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (chunk) => { input += chunk; }); process.stdin.on("end", () => { process.stdout.write(input); });',
				],
				commandTransport: "stdin",
			});
			const chunks: Buffer[] = [];
			const ops = createLocalBashOperations({ shellPath: "C:\\Windows\\System32\\bash.exe" });
			const nameExpansion = "$" + "{name}";
			const countExpansion = "$" + "{count}";
			const iExpansion = "$" + "{i}";
			const command = `name='World'; echo "Hello, ${nameExpansion}!"; count=3; for i in $(seq 1 ${countExpansion}); do echo "Iteration ${iExpansion} of ${countExpansion}"; done`;

			const result = await ops.exec(command, testDir, {
				onData: (data) => chunks.push(data),
			});

			expect(result.exitCode).toBe(0);
			expect(Buffer.concat(chunks).toString("utf-8")).toBe(command);
		});

		it("should resolve legacy WSL bash.exe to stdin command transport", () => {
			if (process.platform === "win32") return;
			const originalCwd = process.cwd();
			const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
			const shellPath = "C:\\Windows\\System32\\bash.exe";
			writeFileSync(join(testDir, shellPath), "");
			try {
				process.chdir(testDir);
				Object.defineProperty(process, "platform", {
					configurable: true,
					value: "win32",
				});

				expect(shellModule.getShellConfig(shellPath)).toEqual({
					shell: shellPath,
					args: ["-s"],
					commandTransport: "stdin",
				});
			} finally {
				process.chdir(originalCwd);
				if (platformDescriptor) {
					Object.defineProperty(process, "platform", platformDescriptor);
				}
			}
		});

		it("should prepend command prefix when configured", async () => {
			const bashWithPrefix = createBashTool(testDir, {
				commandPrefix: "export TEST_VAR=hello",
			});

			const result = await bashWithPrefix.execute("test-prefix-1", { command: "echo $TEST_VAR" });
			expect(getTextOutput(result).trim()).toBe("hello");
		});

		it("should include output from both prefix and command", async () => {
			const bashWithPrefix = createBashTool(testDir, {
				commandPrefix: "echo prefix-output",
			});

			const result = await bashWithPrefix.execute("test-prefix-2", { command: "echo command-output" });
			expect(getTextOutput(result).trim()).toBe("prefix-output\ncommand-output");
		});

		it("should work without command prefix", async () => {
			const bashWithoutPrefix = createBashTool(testDir, {});

			const result = await bashWithoutPrefix.execute("test-prefix-3", { command: "echo no-prefix" });
			expect(getTextOutput(result).trim()).toBe("no-prefix");
		});

		it("should coalesce streaming updates for chatty output", async () => {
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					for (let i = 0; i < 5000; i++) {
						onData(Buffer.from(`line ${i}\n`, "utf-8"));
					}
					return { exitCode: 0 };
				},
			};
			const updates: Array<{ content: Array<{ type: string; text?: string }>; details?: unknown }> = [];
			const bash = createBashTool(testDir, { operations });

			const result = await bash.execute("test-call-chatty-updates", { command: "chatty" }, undefined, (update) =>
				updates.push(update),
			);

			expect(updates.length).toBeLessThan(25);
			expect(getTextOutput(result)).toContain("line 4999");
		});

		it("should not count a trailing newline as an extra truncated bash output line", async () => {
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					for (let i = 1; i <= 4000; i++) {
						onData(Buffer.from(`line-${String(i).padStart(4, "0")}\n`, "utf-8"));
					}
					return { exitCode: 0 };
				},
			};
			const bash = createBashTool(testDir, { operations });

			const result = await bash.execute("test-call-trailing-newline-line-count", { command: "many-lines" });
			const output = getTextOutput(result);

			expect(result.details?.truncation?.totalLines).toBe(4000);
			expect(result.details?.truncation?.outputLines).toBe(2000);
			expect(output).toContain("line-2001");
			expect(output).toContain("line-4000");
			expect(output).toMatch(/\[Showing lines 2001-4000 of 4000\. Full output: /);
			expect(output).not.toContain("line-4001");
		});

		// #12062: a short line followed by one line far past the limit returned no output at all.
		it("should show the end of an over-long last line after a short line", async () => {
			const longLine = `${"y".repeat(219_000)}END`;
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					const data = Buffer.from(`first line\n${longLine}\n`, "utf-8");
					for (let i = 0; i < data.length; i += 8192) onData(data.subarray(i, i + 8192));
					return { exitCode: 0 };
				},
			};
			const bash = createBashTool(testDir, { operations });

			const result = await bash.execute("test-call-long-last-line", { command: "grep -n x bundle.min.js" });
			const output = getTextOutput(result);

			expect(result.details?.truncation?.lastLinePartial).toBe(true);
			expect(output).toContain("yyyyEND");
			expect(output).toMatch(/\[Showing last 50\.0KB of line 2 /);
		});

		// #12350: an over-long line followed by a blank line returned "(no output)".
		it.each([
			[60_000, "\n"],
			[219_000, "\n"],
			[219_000, "\r\n"],
		])("should show the end of an over-long line followed by a blank line (%i bytes, %j)", async (length, eol) => {
			const longLine = `${"y".repeat(length)}END`;
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					const data = Buffer.from(`first line${eol}${longLine}${eol}${eol}`, "utf-8");
					for (let i = 0; i < data.length; i += 8192) onData(data.subarray(i, i + 8192));
					return { exitCode: 0 };
				},
			};
			const bash = createBashTool(testDir, { operations });

			const result = await bash.execute("test-call-long-line-blank-line", { command: "long-line" });
			const output = getTextOutput(result);

			expect(result.details?.truncation?.lastLinePartial).toBe(true);
			expect(output).toMatch(/^y+END\r?\n/);
			expect(output).toMatch(/\[Showing last 50\.0KB of line 2 /);
		});

		it("should decode UTF-8 characters split across output chunks", async () => {
			const euro = Buffer.from("€\n", "utf-8");
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					onData(euro.subarray(0, 1));
					onData(euro.subarray(1));
					return { exitCode: 0 };
				},
			};
			const bash = createBashTool(testDir, { operations });

			const result = await bash.execute("test-call-split-utf8", { command: "split-utf8" });

			expect(getTextOutput(result).trim()).toBe("€");
		});

		it("should expose local bash operations for extension reuse", async () => {
			const ops = createLocalBashOperations();
			const chunks: Buffer[] = [];

			const result = await ops.exec("echo $TEST_LOCAL_BASH_OPS", testDir, {
				onData: (data) => chunks.push(data),
				env: { ...process.env, TEST_LOCAL_BASH_OPS: "from-local-ops" },
			});

			expect(result.exitCode).toBe(0);
			expect(Buffer.concat(chunks).toString("utf-8").trim()).toBe("from-local-ops");
		});

		it("should preserve executeBash sanitization when using local bash operations", async () => {
			const result = await executeBashWithOperations(
				"printf '\\033[31mred\\033[0m\\r\\n'",
				process.cwd(),
				createLocalBashOperations(),
			);

			expect(result.exitCode).toBe(0);
			expect(result.output).toBe("red\n");
		});

		it("should persist full output when truncation happens by line count only", async () => {
			const bash = createBashTool(testDir);
			const result = await bash.execute("test-call-line-truncation", { command: "seq 3000" });
			const output = getTextOutput(result);
			const fullOutputPath = result.details?.fullOutputPath;

			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.truncatedBy).toBe("lines");
			expect(fullOutputPath).toBeDefined();
			expect(output).toMatch(/\[Showing lines \d+-\d+ of \d+\. Full output: /);
			expect(output).not.toContain("Full output: undefined");

			for (let i = 0; i < 20 && (!fullOutputPath || !existsSync(fullOutputPath)); i++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			expect(fullOutputPath).toBeDefined();
			expect(existsSync(fullOutputPath!)).toBe(true);
			const fullOutput = readFileSync(fullOutputPath!, "utf-8");
			expect(fullOutput).toContain("1\n2\n3");
			expect(fullOutput).toContain("2998\n2999\n3000");
		});

		it("executeBash should persist full output when truncation happens by line count only", async () => {
			const result = await executeBashWithOperations("seq 3000", process.cwd(), createLocalBashOperations());
			const fullOutputPath = result.fullOutputPath;

			expect(result.truncated).toBe(true);
			expect(fullOutputPath).toBeDefined();

			for (let i = 0; i < 20 && (!fullOutputPath || !existsSync(fullOutputPath)); i++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			expect(fullOutputPath).toBeDefined();
			expect(existsSync(fullOutputPath!)).toBe(true);
			const fullOutput = readFileSync(fullOutputPath!, "utf-8");
			expect(fullOutput).toContain("1\n2\n3");
			expect(fullOutput).toContain("2998\n2999\n3000");
		});
	});

	describe("grep tool", () => {
		it("should include filename when searching a single file", async () => {
			const testFile = join(testDir, "example.txt");
			writeFileSync(testFile, "first line\nmatch line\nlast line");

			const result = await grepTool.execute("test-call-11", {
				pattern: "match",
				path: testFile,
			});

			const output = getTextOutput(result);
			expect(output).toContain("example.txt:2: match line");
		});

		it("should respect global limit and include context lines", async () => {
			const testFile = join(testDir, "context.txt");
			const content = ["before", "match one", "after", "middle", "match two", "after two"].join("\n");
			writeFileSync(testFile, content);

			const result = await grepTool.execute("test-call-12", {
				pattern: "match",
				path: testFile,
				limit: 1,
				context: 1,
			});

			const output = getTextOutput(result);
			expect(output).toContain("context.txt-1- before");
			expect(output).toContain("context.txt:2: match one");
			expect(output).toContain("context.txt-3- after");
			expect(output).toContain("[1 matches limit reached. Use limit=2 for more, or refine pattern]");
			// Ensure second match is not present
			expect(output).not.toContain("match two");
		});

		// https://github.com/earendil-works/pi/issues/11398
		it("should keep context line numbers aligned with ripgrep when a file contains a lone CR", async () => {
			const testFile = join(testDir, "lone-cr.txt");
			writeFileSync(testFile, "before\rprogress\nneedle\nafter");

			const result = await grepTool.execute("test-call-lone-cr", {
				pattern: "needle",
				path: testFile,
				context: 1,
			});

			const output = getTextOutput(result);
			// A lone CR inside a line is kept, as the read tool shows it, so the text can be copied into edit.
			expect(output).toContain("lone-cr.txt-1- before\rprogress");
			expect(output).toContain("lone-cr.txt:2: needle");
			expect(output).toContain("lone-cr.txt-3- after");
		});

		// https://github.com/earendil-works/pi/issues/9276
		it("should print overlapping context once and keep the last match's trailing context", async () => {
			const testFile = join(testDir, "rg-context.txt");
			writeFileSync(testFile, ["a", "match one", "b", "match two", "match three", "c", "match four"].join("\n"));

			const result = await grepTool.execute("test-call-rg-context", {
				pattern: "match",
				path: testFile,
				context: 1,
				limit: 2,
			});
			expect(getTextOutput(result).split("\n\n")[0]).toBe(
				[
					"rg-context.txt-1- a",
					"rg-context.txt:2: match one",
					"rg-context.txt-3- b",
					"rg-context.txt:4: match two",
					// A match inside the last allowed match's trailing context is shown as context.
					"rg-context.txt-5- match three",
				].join("\n"),
			);
		});

		// https://github.com/earendil-works/pi/issues/9276
		it("should keep counting matches past the byte cap", async () => {
			const testFile = join(testDir, "byte-cap.txt");
			const line = `match ${"x".repeat(400)}`;
			writeFileSync(testFile, Array.from({ length: 200 }, () => line).join("\n"));

			const result = await grepTool.execute("test-call-byte-cap", {
				pattern: "match",
				path: testFile,
				limit: 150,
			});

			const output = getTextOutput(result);
			expect(output).toContain("150 matches limit reached");
			expect(output).toContain("50.0KB limit reached");
			expect(result.details?.matchLimitReached).toBe(150);
			expect(result.details?.truncation?.totalLines).toBe(150);
		});

		// https://github.com/earendil-works/pi/issues/9276
		it("should report truncation when stored output ends exactly at the byte cap", async () => {
			const testFile = join(testDir, "x");
			// 103 rows of 500 bytes plus one of 12 bytes, with newlines, join to exactly 50KB; one more match follows.
			writeFileSync(testFile, [...Array(103).fill("x".repeat(490)), "x".repeat(7), "extra x"].join("\n"));

			const result = await grepTool.execute("test-call-byte-cap-boundary", {
				pattern: "x",
				path: testFile,
				limit: 1000,
			});

			expect(getTextOutput(result)).toContain("[50.0KB limit reached]");
			expect(result.details?.truncation?.totalLines).toBe(105);
		});

		// https://github.com/earendil-works/pi/issues/9276
		it("should accept a huge context value", async () => {
			const testFile = join(testDir, "huge-context.txt");
			writeFileSync(testFile, "before\nneedle\nafter");

			const result = await grepTool.execute("test-call-huge-context", {
				pattern: "needle",
				path: testFile,
				context: 1e30,
			});

			expect(getTextOutput(result)).toBe(
				["huge-context.txt-1- before", "huge-context.txt:2: needle", "huge-context.txt-3- after"].join("\n"),
			);
		});

		// Context lines come from ripgrep, which decodes UTF-16; rereading the file as UTF-8 corrupted them (#11423).
		it("should decode UTF-16 files with context", async () => {
			const testFile = join(testDir, "utf16.txt");
			writeFileSync(testFile, Buffer.from("\uFEFFbefore\nneedle 中文\nafter\n", "utf16le"));

			const result = await grepTool.execute("test-call-utf16-context", {
				pattern: "needle",
				path: testFile,
				context: 1,
			});

			expect(getTextOutput(result)).toBe(
				["utf16.txt-1- before", "utf16.txt:2: needle 中文", "utf16.txt-3- after"].join("\n"),
			);
		});

		it("should keep a lone CR inside a line and strip CRLF terminators", async () => {
			const testFile = join(testDir, "mixed-cr.txt");
			writeFileSync(testFile, "one\rtwo needle\r\nnext\r\n");

			const plain = await grepTool.execute("test-call-cr-plain", { pattern: "needle", path: testFile });
			expect(getTextOutput(plain)).toBe("mixed-cr.txt:1: one\rtwo needle");

			const withContext = await grepTool.execute("test-call-cr-context", {
				pattern: "needle",
				path: testFile,
				context: 1,
			});
			expect(getTextOutput(withContext)).toBe(
				["mixed-cr.txt:1: one\rtwo needle", "mixed-cr.txt-2- next"].join("\n"),
			);
		});

		it("should not report the match limit when exactly limit matches exist", async () => {
			const testFile = join(testDir, "exact-limit.txt");
			writeFileSync(testFile, ["match one", "x", "match two", "y"].join("\n"));

			for (const context of [0, 1]) {
				const exact = await grepTool.execute("test-call-exact-limit", {
					pattern: "match",
					path: testFile,
					limit: 2,
					context,
				});
				expect(getTextOutput(exact)).not.toContain("limit reached");
				expect(exact.details?.matchLimitReached).toBeUndefined();

				const over = await grepTool.execute("test-call-over-limit", {
					pattern: "match",
					path: testFile,
					limit: 1,
					context,
				});
				expect(getTextOutput(over)).toContain("[1 matches limit reached. Use limit=2 for more, or refine pattern]");
				expect(over.details?.matchLimitReached).toBe(1);
			}

			const fractional = await grepTool.execute("test-call-fractional-limit", {
				pattern: "match",
				path: testFile,
				limit: 1.5,
			});
			expect(getTextOutput(fractional)).toContain(
				"[1 matches limit reached. Use limit=2 for more, or refine pattern]",
			);
		});

		// https://github.com/earendil-works/pi/issues/11203
		it("should ignore RIPGREP_CONFIG_PATH", async () => {
			const configFile = join(testDir, "rg-config");
			const testFile = join(testDir, "fixture.txt");
			writeFileSync(configFile, "--fixed-strings\n");
			writeFileSync(testFile, "aXb\na.b\n");

			const previous = process.env.RIPGREP_CONFIG_PATH;
			process.env.RIPGREP_CONFIG_PATH = configFile;
			try {
				const result = await grepTool.execute("test-call-rg-config", {
					pattern: "a.b",
					path: testFile,
					literal: false,
				});

				const output = getTextOutput(result);
				expect(output).toContain("fixture.txt:1: aXb");
				expect(output).toContain("fixture.txt:2: a.b");
			} finally {
				if (previous === undefined) delete process.env.RIPGREP_CONFIG_PATH;
				else process.env.RIPGREP_CONFIG_PATH = previous;
			}
		});

		// https://github.com/earendil-works/pi/issues/11807
		it("should resolve folder globs relative to path", async () => {
			const repo = join(testDir, "repo");
			mkdirSync(join(repo, "migrations", "main"), { recursive: true });
			mkdirSync(join(repo, "nested", "migrations", "main"), { recursive: true });
			writeFileSync(join(repo, "migrations", "main", "a.js"), "hello\n");
			writeFileSync(join(repo, "nested", "migrations", "main", "b.js"), "hello\n");
			// rg canonicalizes its cwd, so a symlinked path must still anchor the glob.
			const link = join(testDir, "repo-link");
			symlinkSync(repo, link);

			for (const searchPath of [repo, link]) {
				const anchored = await grepTool.execute("test-call-glob-anchored", {
					pattern: "hello",
					path: searchPath,
					glob: "migrations/main/*.js",
				});
				// The decoy under nested/ stays out: the glob is anchored at path.
				expect(getTextOutput(anchored)).toBe("migrations/main/a.js:1: hello");

				const anyDepth = await grepTool.execute("test-call-glob-any-depth", {
					pattern: "hello",
					path: searchPath,
					glob: "**/migrations/main/*.js",
				});
				expect(getTextOutput(anyDepth).split("\n").sort()).toEqual([
					"migrations/main/a.js:1: hello",
					"nested/migrations/main/b.js:1: hello",
				]);

				// rg matches nothing for a leading "./", so the tool drops it.
				const dotSlash = await grepTool.execute("test-call-glob-dot-slash", {
					pattern: "hello",
					path: searchPath,
					glob: "./migrations/main/*.js",
				});
				expect(getTextOutput(dotSlash)).toBe("migrations/main/a.js:1: hello");

				const negated = await grepTool.execute("test-call-glob-negated-dot-slash", {
					pattern: "hello",
					path: searchPath,
					glob: "!./migrations/**",
				});
				expect(getTextOutput(negated)).toBe("nested/migrations/main/b.js:1: hello");
			}
		});

		it("should treat flag-like patterns as search text", async () => {
			const marker = join(testDir, "grep-injection-marker");
			const payload = join(testDir, "payload.sh");
			const testFile = join(testDir, "target.txt");
			writeFileSync(payload, `#!/bin/sh\necho executed > ${marker}\ncat "$1"\n`);
			chmodSync(payload, 0o755);
			writeFileSync(testFile, "target\n");

			const result = await grepTool.execute("test-call-grep-injection", {
				pattern: `--pre=${payload}`,
				path: testDir,
			});

			expect(getTextOutput(result)).toContain("No matches found");
			expect(existsSync(marker)).toBe(false);
		});
	});

	describe("find tool", () => {
		it("should include hidden files that are not gitignored", async () => {
			const hiddenDir = join(testDir, ".secret");
			mkdirSync(hiddenDir);
			writeFileSync(join(hiddenDir, "hidden.txt"), "hidden");
			writeFileSync(join(testDir, "visible.txt"), "visible");

			const result = await findTool.execute("test-call-13", {
				pattern: "**/*.txt",
				path: testDir,
			});

			const outputLines = getTextOutput(result)
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);

			expect(outputLines).toContain("visible.txt");
			expect(outputLines).toContain(".secret/hidden.txt");
		});

		it("should respect .gitignore", async () => {
			writeFileSync(join(testDir, ".gitignore"), "ignored.txt\n");
			writeFileSync(join(testDir, "ignored.txt"), "ignored");
			writeFileSync(join(testDir, "kept.txt"), "kept");

			const result = await findTool.execute("test-call-14", {
				pattern: "**/*.txt",
				path: testDir,
			});

			const output = getTextOutput(result);
			expect(output).toContain("kept.txt");
			expect(output).not.toContain("ignored.txt");
		});

		it("should surface fd glob parse errors", async () => {
			await expect(
				findTool.execute("test-call-15", {
					pattern: "[",
					path: testDir,
				}),
			).rejects.toThrow(/error parsing glob|fd exited with code 1|fd error/i);
		});

		it("should treat flag-like patterns as search text", async () => {
			const result = await findTool.execute("test-call-find-flag-pattern", {
				pattern: "--help",
				path: testDir,
			});

			expect(getTextOutput(result)).toContain("No files found matching pattern");
		});

		// #12020: fd matches nothing for a leading "./", so the tool drops it.
		it("should ignore a leading ./ in the pattern", async () => {
			mkdirSync(join(testDir, "src"));
			writeFileSync(join(testDir, "src", "a.ts"), "a");
			writeFileSync(join(testDir, "package.json"), "{}");

			for (const pattern of ["./src/*.ts", "./src/**/*.ts", "././src/*.ts"]) {
				const result = await findTool.execute("test-call-find-dot-slash", { pattern, path: testDir });
				expect(getTextOutput(result)).toBe("src/a.ts");
			}
			// Without a "/" left, "./*.json" matches basenames at any depth, like "*.json".
			writeFileSync(join(testDir, "src", "b.json"), "{}");
			const json = await findTool.execute("test-call-find-dot-slash-json", { pattern: "./*.json", path: testDir });
			expect(getTextOutput(json).split("\n").sort()).toEqual(["package.json", "src/b.json"]);
		});

		// #7121: exactly `limit` matches must not report that the limit was reached.
		it("should report the result limit only when more results exist", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			const exact = await findTool.execute("test-call-find-exact-limit", {
				pattern: "*.txt",
				path: testDir,
				limit: 3,
			});
			expect(getTextOutput(exact).split("\n").sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
			expect(exact.details).toBeUndefined();

			const over = await findTool.execute("test-call-find-over-limit", {
				pattern: "*.txt",
				path: testDir,
				limit: 2,
			});
			const [listing, notice] = getTextOutput(over).split("\n\n");
			expect(listing.split("\n")).toHaveLength(2);
			expect(notice).toBe("[2 results limit reached. Use limit=4 for more, or refine pattern]");
			expect(over.details).toEqual({ resultLimitReached: 2 });
		});

		it("should treat limits below 1 as 1 and floor fractional limits", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			for (const limit of [0, -5, 0.5, 1.9]) {
				const result = await findTool.execute("test-call-find-small-limit", {
					pattern: "*.txt",
					path: testDir,
					limit,
				});
				const [listing, notice] = getTextOutput(result).split("\n\n");
				expect(listing.split("\n")).toHaveLength(1);
				expect(notice).toBe("[1 results limit reached. Use limit=2 for more, or refine pattern]");
				expect(result.details).toEqual({ resultLimitReached: 1 });
			}
		});

		it("should report full output totals past the byte cap", async () => {
			// 300 names of 200 bytes join to about 60KB; equal lengths make the kept prefix independent of fd's order.
			const names = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(193)}.txt`);
			for (const name of names) writeFileSync(join(testDir, name), "");

			const result = await findTool.execute("test-call-find-byte-cap", { pattern: "*.txt", path: testDir });
			const expected = truncateHead(names.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			expect(result.details?.truncation).toEqual({ ...expected, content: result.details?.truncation?.content });
			expect(result.details?.truncation?.content.split("\n")).toHaveLength(expected.outputLines);
			expect(result.details?.resultLimitReached).toBeUndefined();
			expect(getTextOutput(result)).toMatch(/\n\n\[50\.0KB limit reached\]$/);
		});

		it("should ask custom glob operations for one result past the limit", async () => {
			const requestedLimits: number[] = [];
			const createTool = (results: string[]) => {
				const operations: FindOperations = {
					exists: () => true,
					glob: (_pattern, _cwd, options) => {
						requestedLimits.push(options.limit);
						return results.slice(0, options.limit);
					},
				};
				return createFindToolDefinition(testDir, { operations });
			};

			const exact = await createTool(["a.txt", "b.txt"]).execute(
				"test-call-find-custom-exact",
				{ pattern: "*.txt", limit: 2 },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			expect(getTextOutput(exact)).toBe("a.txt\nb.txt");
			expect(exact.details).toBeUndefined();

			const over = await createTool(["a.txt", "b.txt", "c.txt"]).execute(
				"test-call-find-custom-over",
				{ pattern: "*.txt", limit: 0 },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			expect(getTextOutput(over)).toBe("a.txt\n\n[1 results limit reached]");
			expect(over.details).toEqual({ resultLimitReached: 1 });
			expect(requestedLimits).toEqual([3, 2]);
		});
	});

	describe("ls tool", () => {
		it("should list dotfiles and directories", async () => {
			writeFileSync(join(testDir, ".hidden-file"), "secret");
			mkdirSync(join(testDir, ".hidden-dir"));

			const result = await lsTool.execute("test-call-15", { path: testDir });
			const output = getTextOutput(result);

			expect(output).toContain(".hidden-file");
			expect(output).toContain(".hidden-dir/");
		});

		it("should treat limits below 1 as 1 and floor fractional limits", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			for (const limit of [0, -5, 0.5, 1.9]) {
				const result = await lsTool.execute("test-call-ls-small-limit", { path: testDir, limit });
				expect(getTextOutput(result)).toBe("a.txt\n\n[1 entries limit reached. Use limit=2 for more]");
				expect(result.details).toEqual({ entryLimitReached: 1 });
			}
		});

		it("should report the entry limit only when more entries exist", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			const result = await lsTool.execute("test-call-ls-exact-limit", { path: testDir, limit: 3 });
			expect(getTextOutput(result)).toBe("a.txt\nb.txt\nc.txt");
			expect(result.details).toBeUndefined();
		});
	});
});

// A name holding a Unicode space is read, edited and written as written; a plain space typed for a macOS
// screenshot's U+202F still finds the file
describe("tool paths with Unicode spaces", () => {
	const cjk = "会議\u3000メモ.md";
	const screenshot = "Screenshot 2024-01-01 at 10.00.00\u202FAM.txt";
	const readTool = createReadToolDefinition("/");
	const writeTool = createWriteToolDefinition("/");
	const editTool = createEditToolDefinition("/");
	const lsTool = createLsToolDefinition("/");
	let testDir: string;

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "coding-agent-unicode-spaces-"));
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("reads and edits a U+3000 name, not its plain-space sibling", async () => {
		writeFileSync(join(testDir, cjk), "before: real");
		writeFileSync(join(testDir, "会議 メモ.md"), "before: sibling");
		const ctx = fakeCtx(testDir);
		expect(getTextOutput(await readTool.execute("read-cjk", { path: cjk }, undefined, undefined, ctx))).toBe(
			"[lines 1-1 of 1]\n1| before: real",
		);
		await editTool.execute(
			"edit-cjk",
			{ path: cjk, edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(readFileSync(join(testDir, cjk), "utf-8")).toBe("after: real");
		expect(readFileSync(join(testDir, "会議 メモ.md"), "utf-8")).toBe("before: sibling");
	});

	it("writes a U+3000 or U+00A0 name exactly", async () => {
		const ctx = fakeCtx(testDir);
		for (const name of [cjk, "my\u00A0notes.md"]) {
			await writeTool.execute("write-space", { path: name, content: "written" }, undefined, undefined, ctx);
			expect(readFileSync(join(testDir, name), "utf-8")).toBe("written");
		}
		expect(existsSync(join(testDir, "会議 メモ.md"))).toBe(false);
		expect(existsSync(join(testDir, "my notes.md"))).toBe(false);
	});

	it("edits a macOS screenshot name typed with a plain space, and writes that spelling as a new file", async () => {
		writeFileSync(join(testDir, screenshot), "before: shot");
		const ctx = fakeCtx(testDir);
		const plain = screenshot.replace("\u202F", " ");
		await editTool.execute(
			"edit-shot",
			{ path: plain, edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(readFileSync(join(testDir, screenshot), "utf-8")).toBe("after: shot");
		await writeTool.execute("write-shot", { path: plain, content: "new" }, undefined, undefined, ctx);
		expect(readFileSync(join(testDir, screenshot), "utf-8")).toBe("after: shot");
		expect(readFileSync(join(testDir, plain), "utf-8")).toBe("new");
	});

	it("lists a folder whose name holds U+3000", async () => {
		mkdirSync(join(testDir, "会議\u3000資料"));
		writeFileSync(join(testDir, "会議\u3000資料", "a.txt"), "a");
		const result = await lsTool.execute("ls-cjk", { path: "会議\u3000資料" }, undefined, undefined, fakeCtx(testDir));
		expect(getTextOutput(result)).toBe("a.txt");
	});

	it("greps and finds in a plain-space folder named with a no-break space", async () => {
		mkdirSync(join(testDir, "my dir"));
		writeFileSync(join(testDir, "my dir", "a.txt"), "needle");
		const ctx = fakeCtx(testDir);
		const grep = createGrepToolDefinition("/");
		const find = createFindToolDefinition("/");
		const grepped = await grep.execute(
			"grep-nbsp",
			{ pattern: "needle", path: "my\u00A0dir" },
			undefined,
			undefined,
			ctx,
		);
		expect(getTextOutput(grepped)).toContain("a.txt:1: needle");
		const found = await find.execute(
			"find-nbsp",
			{ pattern: "*.txt", path: "my\u00A0dir" },
			undefined,
			undefined,
			ctx,
		);
		expect(getTextOutput(found)).toBe("a.txt");
	});

	it("reads through custom operations, asking them about each spelling", async () => {
		const asked: string[] = [];
		const plain = join(testDir, "my notes.md");
		const read = createReadToolDefinition(testDir, {
			operations: {
				access: async (path) => {
					asked.push(path);
					if (path !== plain) throw Object.assign(new Error("missing"), { code: "ENOENT" });
				},
				readFile: async (path) => Buffer.from(`read ${path === plain ? "plain" : path}`),
			},
		});
		const result = await read.execute(
			"read-custom",
			{ path: "my\u00A0notes.md" },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		expect(getTextOutput(result)).toBe("[lines 1-1 of 1]\n1| read plain");
		expect(asked).toEqual([join(testDir, "my\u00A0notes.md"), plain]);
	});

	// An entry named as written wins even when it can't be opened: the tool reports why, never touches a sibling.
	describe("an existing entry named as written wins over other spellings", () => {
		const written = "my 10.00 AM.md";
		const sibling = "my 10.00\u202FAM.md";
		const edits = [{ oldText: "before", newText: "after" }];

		for (const [kind, prepare] of [
			["a read-only file, for edit", () => chmodSync(join(testDir, written), 0o444)],
			["a dangling link, for edit", () => symlinkSync("missing", join(testDir, written))],
		] as const) {
			it(kind, async () => {
				writeFileSync(join(testDir, sibling), "before: sibling");
				if (kind.startsWith("a read-only")) writeFileSync(join(testDir, written), "before: written");
				prepare();
				await expect(
					createEditToolDefinition(testDir).execute(
						"x",
						{ path: written, edits },
						undefined,
						undefined,
						fakeCtx(testDir),
					),
				).rejects.toThrow(`Could not edit file: ${written}.`);
				expect(readFileSync(join(testDir, sibling), "utf-8")).toBe("before: sibling");
			});
		}

		it("an unreadable file, for read", async () => {
			writeFileSync(join(testDir, sibling), "before: sibling");
			writeFileSync(join(testDir, written), "before: written");
			chmodSync(join(testDir, written), 0o200);
			await expect(
				createReadToolDefinition(testDir).execute("x", { path: written }, undefined, undefined, fakeCtx(testDir)),
			).rejects.toThrow(/EACCES/);
		});

		it("a file custom operations can't reach, for edit", async () => {
			writeFileSync(join(testDir, sibling), "before: sibling");
			const edit = createEditToolDefinition(testDir, {
				operations: {
					access: async (path) => {
						if (path === join(testDir, written)) throw new Error("disk offline");
					},
					readFile: async (path) => readFileSync(path),
					writeFile: async (path, content) => writeFileSync(path, content),
				},
			});
			await expect(
				edit.execute("x", { path: written, edits }, undefined, undefined, fakeCtx(testDir)),
			).rejects.toThrow("disk offline");
			expect(readFileSync(join(testDir, sibling), "utf-8")).toBe("before: sibling");
		});

		it("a folder, for edit and its preview", async () => {
			mkdirSync(join(testDir, written));
			writeFileSync(join(testDir, sibling), "before: sibling");
			await expect(
				createEditToolDefinition(testDir).execute(
					"x",
					{ path: written, edits },
					undefined,
					undefined,
					fakeCtx(testDir),
				),
			).rejects.toThrow();
			expect(await computeEditsDiff(written, edits, testDir)).toHaveProperty("error");
			expect(readFileSync(join(testDir, sibling), "utf-8")).toBe("before: sibling");
		});
	});

	// ls, find and grep find their path by the same rule: a dangling link or a denied path named as written wins.
	describe("a search path named as written wins over other spellings", () => {
		const searches: [string, (path: string) => Promise<unknown>][] = [
			[
				"ls",
				(path) => createLsToolDefinition(testDir).execute("x", { path }, undefined, undefined, fakeCtx(testDir)),
			],
			[
				"find",
				(path) =>
					createFindToolDefinition(testDir).execute(
						"x",
						{ pattern: "*.txt", path },
						undefined,
						undefined,
						fakeCtx(testDir),
					),
			],
			[
				"grep",
				(path) =>
					createGrepToolDefinition(testDir).execute(
						"x",
						{ pattern: "needle", path },
						undefined,
						undefined,
						fakeCtx(testDir),
					),
			],
		];

		for (const [name, search] of searches) {
			it(`a dangling link, for ${name}`, async () => {
				symlinkSync("missing", join(testDir, "my\u3000dir"));
				mkdirSync(join(testDir, "my dir"));
				writeFileSync(join(testDir, "my dir", "needle.txt"), "needle");
				await expect(search("my\u3000dir")).rejects.toThrow();
			});
		}

		for (const [name, search] of searches.slice(0, 2)) {
			it(`a path under a folder it may not enter, for ${name}`, async () => {
				mkdirSync(join(testDir, "my\u3000dir"));
				mkdirSync(join(testDir, "my dir", "sub"), { recursive: true });
				writeFileSync(join(testDir, "my dir", "sub", "needle.txt"), "needle");
				chmodSync(join(testDir, "my\u3000dir"), 0);
				try {
					await expect(search("my\u3000dir/sub")).rejects.toThrow(/EACCES/);
				} finally {
					chmodSync(join(testDir, "my\u3000dir"), 0o700);
				}
			});
		}
	});

	it("moves to another spelling only when one names nothing, not on ENOTDIR", async () => {
		writeFileSync(join(testDir, "my\u3000dir"), "a file");
		mkdirSync(join(testDir, "my dir"));
		writeFileSync(join(testDir, "my dir", "file.md"), "before");
		const edits = [{ oldText: "before", newText: "after" }];
		await expect(
			createEditToolDefinition(testDir).execute(
				"x",
				{ path: "my\u3000dir/file.md", edits },
				undefined,
				undefined,
				fakeCtx(testDir),
			),
		).rejects.toThrow("ENOTDIR");
		const writes: string[] = [];
		const custom = createEditToolDefinition(testDir, {
			operations: {
				access: async (path) => {
					if (path === join(testDir, "meeting\u3000notes.md")) {
						throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
					}
				},
				readFile: async () => Buffer.from("before"),
				writeFile: async (path) => {
					writes.push(path);
				},
			},
		});
		await expect(
			custom.execute("x", { path: "meeting\u3000notes.md", edits }, undefined, undefined, fakeCtx(testDir)),
		).rejects.toThrow("ENOTDIR");
		expect(writes).toEqual([]);
		expect(readFileSync(join(testDir, "my dir", "file.md"), "utf-8")).toBe("before");
	});

	it("reports a probe that failed on the spelling it failed on, never as a miss", async () => {
		const check = (path: string) => {
			throw path === join(testDir, "meeting\u3000notes.md")
				? Object.assign(new Error("missing"), { code: "ENOENT" })
				: Object.assign(new Error("disk offline"), { code: "EIO" });
		};
		const edit = createEditToolDefinition(testDir, {
			operations: {
				access: async (path) => check(path),
				readFile: async () => Buffer.from(""),
				writeFile: async () => {},
			},
		});
		await expect(
			edit.execute(
				"x",
				{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
				undefined,
				undefined,
				fakeCtx(testDir),
			),
		).rejects.toThrow("Could not edit file: meeting notes.md. Error code: EIO.");
		const grep = createGrepToolDefinition(testDir, { operations: { isDirectory: check } });
		await expect(
			grep.execute("x", { pattern: "a", path: "meeting\u3000notes.md" }, undefined, undefined, fakeCtx(testDir)),
		).rejects.toThrow(`Could not check ${join(testDir, "meeting notes.md")}: disk offline`);
	});

	// A file URL's forms are written back name by name, percent-encoded: a `%`, `\`, tab or `#` in a name stays in it.
	describe("a file URL's spellings round-trip", () => {
		const edits = [{ oldText: "before", newText: "after" }];
		const edit = (path: string) =>
			createEditToolDefinition(testDir).execute("x", { path, edits }, undefined, undefined, fakeCtx(testDir));

		for (const [given, wrong] of [
			["Q%20A\u3000B.md", "Q A\u3000B.md"],
			["Q\\A\u3000B.md", "Q/A\u3000B.md"],
			["Q\tA\u3000B.md", "QA\u3000B.md"],
			["Q#A\u3000B.md", "Q/A\u3000B.md"],
		]) {
			it.skipIf(process.platform === "win32")(
				`edits only the plain-space spelling of ${JSON.stringify(given)}`,
				async () => {
					const expected = join(testDir, given.replace("\u3000", " "));
					const sibling = join(testDir, wrong);
					mkdirSync(dirname(sibling), { recursive: true });
					writeFileSync(expected, "before");
					writeFileSync(sibling, "before");
					await edit(pathToFileURL(join(testDir, given)).href);
					expect([readFileSync(expected, "utf-8"), readFileSync(sibling, "utf-8")]).toEqual(["after", "before"]);
				},
			);
		}

		for (const name of ["100%.md", "100%\u3000done.md"]) {
			it(`edits ${JSON.stringify(name)} through its own URL`, async () => {
				writeFileSync(join(testDir, name), "before");
				await edit(pathToFileURL(join(testDir, name)).href);
				expect(readFileSync(join(testDir, name), "utf-8")).toBe("after");
			});
		}
	});

	it("reads a macOS screenshot through a file URL typed with a plain space", async () => {
		writeFileSync(join(testDir, "10\u202FAM.txt"), "needle");
		const url = pathToFileURL(join(testDir, "10 AM.txt")).href;
		const result = await createReadToolDefinition(testDir).execute(
			"x",
			{ path: url },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		expect(getTextOutput(result)).toBe("[lines 1-1 of 1]\n1| needle");
	});

	it("asks nothing more once aborted right after a call with a single spelling (read, ls, find, grep)", async () => {
		const asked: string[] = [];
		const check = (path: string) => {
			asked.push(path);
			return true;
		};
		const operations = {
			exists: check,
			isDirectory: check,
			stat: (path: string) => {
				check(path);
				return { isDirectory: () => true };
			},
			readdir: (path: string) => {
				check(path);
				return [];
			},
			glob: () => [],
		};
		const runs = [
			(signal: AbortSignal) =>
				createReadToolDefinition(testDir, {
					operations: { access: async (path) => void check(path), readFile: async () => Buffer.from("") },
				}).execute("x", { path: "file.md" }, signal, undefined, fakeCtx(testDir)),
			(signal: AbortSignal) =>
				createLsToolDefinition(testDir, { operations }).execute(
					"x",
					{ path: "." },
					signal,
					undefined,
					fakeCtx(testDir),
				),
			(signal: AbortSignal) =>
				createFindToolDefinition(testDir, { operations }).execute(
					"x",
					{ pattern: "*.txt", path: "." },
					signal,
					undefined,
					fakeCtx(testDir),
				),
			(signal: AbortSignal) =>
				createGrepToolDefinition(testDir, { operations: { isDirectory: check } }).execute(
					"x",
					{ pattern: "needle", path: "." },
					signal,
					undefined,
					fakeCtx(testDir),
				),
		];
		for (const run of runs) {
			const controller = new AbortController();
			const running = run(controller.signal);
			controller.abort();
			await expect(running).rejects.toThrow(/aborted/i);
		}
		expect(asked).toEqual([]);
	});

	it("varies only the given spelling, never the working folder", async () => {
		const cwd = join(testDir, "O'Brien");
		const other = join(testDir, "O\u2019Brien");
		mkdirSync(cwd);
		mkdirSync(other);
		writeFileSync(join(other, "plan.md"), "before");
		await expect(
			createEditToolDefinition(cwd).execute(
				"x",
				{
					path: "plan.md",
					edits: [{ oldText: "before", newText: "after" }],
				},
				undefined,
				undefined,
				fakeCtx(cwd),
			),
		).rejects.toThrow("ENOENT");
		expect(readFileSync(join(other, "plan.md"), "utf-8")).toBe("before");
	});

	it("names the file a fallback edit changed in its message and patch", async () => {
		writeFileSync(join(testDir, "meeting notes.md"), "before");
		const result = await createEditToolDefinition(testDir).execute(
			"x",
			{
				path: "meeting\u3000notes.md",
				edits: [{ oldText: "before", newText: "after" }],
			},
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		expect(getTextOutput(result)).toBe("Successfully edited meeting notes.md: applied 1 replacement(s).");
		expect(result.details?.patch).toContain("meeting notes.md");
		expect(result.details?.patch).not.toContain("meeting\u3000notes.md");
	});

	it("asks custom operations as methods of their object", async () => {
		let content = "before";
		const operations = {
			root: join(testDir, "my dir"),
			exists(path: string) {
				return this.root === path;
			},
			async access(path: string) {
				if (path !== this.root) throw Object.assign(new Error("missing"), { code: "ENOENT" });
			},
			readdir: () => [],
			stat: () => ({ isDirectory: () => true }),
			glob: () => [],
			readFile: async () => Buffer.from(content),
			writeFile: async (_path: string, value: string) => {
				content = value;
			},
		};
		for (const path of ["my dir", "my\u00A0dir"]) {
			content = "before";
			await createReadToolDefinition(testDir, { operations }).execute(
				"x",
				{ path },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			await createEditToolDefinition(testDir, { operations }).execute(
				"x",
				{ path, edits: [{ oldText: "before", newText: "after" }] },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			await createLsToolDefinition(testDir, { operations }).execute(
				"x",
				{ path },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			await createFindToolDefinition(testDir, { operations }).execute(
				"x",
				{ pattern: "*", path },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
		}
	});

	it("asks once about a path with a single spelling", async () => {
		let content = "before";
		writeFileSync(join(testDir, "a"), "before");
		const checks: string[] = [];
		const check = (path: string) => {
			checks.push(path);
			return true;
		};
		const operations = {
			exists: check,
			access: async (path: string) => {
				check(path);
			},
			readdir: () => [],
			stat: () => ({ isDirectory: () => true }),
			glob: () => [],
			readFile: async () => Buffer.from(content),
			writeFile: async (_path: string, value: string) => {
				content = value;
			},
		};
		const runs: [string, () => Promise<unknown>][] = [
			[
				"a",
				() =>
					createReadToolDefinition(testDir, { operations }).execute(
						"x",
						{ path: "a" },
						undefined,
						undefined,
						fakeCtx(testDir),
					),
			],
			[
				"a",
				() =>
					createEditToolDefinition(testDir, { operations }).execute(
						"x",
						{
							path: "a",
							edits: [{ oldText: "before", newText: "after" }],
						},
						undefined,
						undefined,
						fakeCtx(testDir),
					),
			],
			[
				".",
				() =>
					createLsToolDefinition(testDir, { operations }).execute(
						"x",
						{ path: "." },
						undefined,
						undefined,
						fakeCtx(testDir),
					),
			],
			[
				".",
				() =>
					createFindToolDefinition(testDir, { operations }).execute(
						"x",
						{ pattern: "*", path: "." },
						undefined,
						undefined,
						fakeCtx(testDir),
					),
			],
			[
				".",
				() =>
					createGrepToolDefinition(testDir, { operations: { isDirectory: check } }).execute(
						"x",
						{ pattern: "before", path: "." },
						undefined,
						undefined,
						fakeCtx(testDir),
					),
			],
		];
		for (const [path, run] of runs) {
			checks.length = 0;
			await run();
			expect(checks).toEqual([join(testDir, path)]);
		}
	});

	it("a found spelling's probe answers for the tool: one check per spelling", async () => {
		let content = "before";
		const asked: string[] = [];
		const plain = join(testDir, "my notes.md");
		const edit = createEditToolDefinition(testDir, {
			operations: {
				access: async (path) => {
					asked.push(path);
					if (path !== plain) throw Object.assign(new Error("missing"), { code: "ENOENT" });
				},
				readFile: async () => Buffer.from(content),
				writeFile: async (_path: string, value: string) => {
					content = value;
				},
			},
		});
		await edit.execute(
			"x",
			{ path: "my\u00A0notes.md", edits: [{ oldText: "before", newText: "after" }] },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		expect(asked).toEqual([join(testDir, "my\u00A0notes.md"), plain]);
	});

	describe("an aborted lookup", () => {
		const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });

		it("asks nothing once aborted", async () => {
			const asked: string[] = [];
			const edit = createEditToolDefinition(testDir, {
				operations: {
					access: async (path) => {
						asked.push(path);
						throw missing();
					},
					readFile: async () => Buffer.from(""),
					writeFile: async () => {},
				},
			});
			await expect(
				edit.execute(
					"x",
					{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
					AbortSignal.abort(),
					undefined,
					fakeCtx(testDir),
				),
			).rejects.toThrow(/aborted/i);
			expect(asked).toEqual([]);
		});

		it("asks about no further spelling after an abort", async () => {
			const asked: string[] = [];
			const controller = new AbortController();
			const edit = createEditToolDefinition(testDir, {
				operations: {
					access: async (path) => {
						asked.push(path);
						controller.abort();
						throw missing();
					},
					readFile: async () => Buffer.from(""),
					writeFile: async () => {},
				},
			});
			await expect(
				edit.execute(
					"x",
					{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
					controller.signal,
					undefined,
					fakeCtx(testDir),
				),
			).rejects.toThrow(/aborted/i);
			expect(asked).toEqual([join(testDir, "meeting\u3000notes.md")]);
		});
	});
});

function fakeCtx(cwd: string): ExtensionToolContext {
	return { cwd } as ExtensionToolContext;
}

describe("tool cwd resolution", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = join(tmpdir(), `coding-agent-cwd-test-${Date.now()}`);
		mkdirSync(testDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("read uses ctx.cwd when provided", async () => {
		const testFile = join(testDir, "ctx-cwd-read.txt");
		writeFileSync(testFile, "hello from ctx.cwd");
		const tool = createReadToolDefinition("/");
		const result = await tool.execute(
			"test-read-ctx-cwd",
			{ path: "ctx-cwd-read.txt" },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		const output = getTextOutput(result);
		expect(output).toContain("hello from ctx.cwd");
	});

	it("write uses ctx.cwd when provided", async () => {
		const tool = createWriteToolDefinition("/");
		await tool.execute(
			"test-write-ctx-cwd",
			{ path: "ctx-cwd-write.txt", content: "written via ctx.cwd" },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		const content = readFileSync(join(testDir, "ctx-cwd-write.txt"), "utf-8");
		expect(content).toBe("written via ctx.cwd");
	});

	it("edit uses ctx.cwd when provided", async () => {
		const testFile = join(testDir, "ctx-cwd-edit.txt");
		writeFileSync(testFile, "old text");
		await executeSnapshotEdit(
			"/",
			"test-edit-ctx-cwd",
			"ctx-cwd-edit.txt",
			"old text",
			[{ startLine: 1, endLine: 1, newText: "new text" }],
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("new text");
	});

	it("grep uses ctx.cwd when provided", async () => {
		const testFile = join(testDir, "ctx-cwd-grep.txt");
		writeFileSync(testFile, "match in ctx.cwd");
		const tool = createGrepToolDefinition("/");
		const result = await tool.execute(
			"test-grep-ctx-cwd",
			{ pattern: "match" },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		const output = getTextOutput(result);
		expect(output).toContain("ctx-cwd-grep.txt");
	});

	it("find uses ctx.cwd when provided", async () => {
		writeFileSync(join(testDir, "ctx-cwd-find.txt"), "find me");
		const tool = createFindToolDefinition("/");
		const result = await tool.execute(
			"test-find-ctx-cwd",
			{ pattern: "ctx-cwd-find.txt" },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		const output = getTextOutput(result);
		expect(output).toContain("ctx-cwd-find.txt");
	});

	it("ls uses ctx.cwd when provided", async () => {
		writeFileSync(join(testDir, "ctx-cwd-ls.txt"), "list me");
		const tool = createLsToolDefinition("/");
		const result = await tool.execute("test-ls-ctx-cwd", {}, undefined, undefined, fakeCtx(testDir));
		const output = getTextOutput(result);
		expect(output).toContain("ctx-cwd-ls.txt");
	});

	it("bash uses ctx.cwd when provided", async () => {
		const tool = createBashToolDefinition("/", { exposeSessionEnvironment: false });
		const result = await tool.execute(
			"test-bash-ctx-cwd",
			{ command: "pwd" },
			undefined,
			undefined,
			fakeCtx(testDir),
		);
		const output = getTextOutput(result);
		expect(output).toContain(testDir);
	});
});

describe("edit tool exact source replacements", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = join(tmpdir(), `coding-agent-fuzzy-test-${Date.now()}`);
		mkdirSync(testDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("should preserve whitespace outside the selected line range", async () => {
		const testFile = join(testDir, "trailing-ws.txt");
		const original = "line one   \nline two  \nline three\n";
		writeFileSync(testFile, original);
		const result = await executeSnapshotEdit(process.cwd(), "range-ws", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "replaced\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("replaced\nline two  \nline three\n");
	});

	it("should replace explicitly selected Chinese source lines", async () => {
		const testFile = join(testDir, "chinese-punctuation.txt");
		const original = "你好，世界\n你好（世界）\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-chinese", testFile, original, [
			{ startLine: 1, endLine: 2, newText: "你好，pi\n你好(pi)\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("你好，pi\n你好(pi)\n");
	});

	it("should replace exact Unicode source text without normalizing other lines", async () => {
		const testFile = join(testDir, "unicode-compatibility.txt");
		const original = "ＡＢＣ１２３\ncafe\u0301\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-unicode", testFile, original, [
			{ startLine: 1, endLine: 2, newText: "XYZ789\ncoffee\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("XYZ789\ncoffee\n");
	});

	it("should replace the selected line containing smart single quotes", async () => {
		const testFile = join(testDir, "smart-quotes.txt");
		const original = "console.log(\u2018hello\u2019);\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-smart-single-quotes", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "console.log('world');\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("console.log('world');\n");
	});

	it("should replace the selected line containing smart double quotes", async () => {
		const testFile = join(testDir, "smart-double-quotes.txt");
		const original = "const msg = \u201CHello World\u201D;\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-smart-double-quotes", testFile, original, [
			{ startLine: 1, endLine: 1, newText: 'const msg = "Goodbye";\n' },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe('const msg = "Goodbye";\n');
	});

	it("should replace explicitly selected lines containing Unicode dashes", async () => {
		const testFile = join(testDir, "unicode-dashes.txt");
		const original = "range: 1\u20135\nbreak\u2014here\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-unicode-dashes", testFile, original, [
			{ startLine: 1, endLine: 2, newText: "range: 10-50\nbreak--here\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("range: 10-50\nbreak--here\n");
	});

	it("should replace the selected line containing a non-breaking space", async () => {
		const testFile = join(testDir, "nbsp.txt");
		const original = "hello\u00A0world\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-nbsp", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "hello universe\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("hello universe\n");
	});

	it("should edit only the explicitly selected line when another line is similar", async () => {
		const testFile = join(testDir, "exact-preferred.txt");
		const original = "const x = 'exact';\nconst y = 'other';\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-exact-line", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "const x = 'changed';\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("const x = 'changed';\nconst y = 'other';\n");
	});

	it("should reject source text absent from the current file", async () => {
		const testFile = join(testDir, "invalid-range.txt");
		const original = "completely different content";
		writeFileSync(testFile, original);

		await expect(
			executeSnapshotEdit(process.cwd(), "invalid-range", testFile, original, [
				{ oldText: "missing", newText: "replacement" },
			]),
		).rejects.toMatchObject({
			details: {
				writeState: "not_written",
				issues: expect.arrayContaining([expect.objectContaining({ editIndex: 0 })]),
			},
		});
		expect(readFileSync(testFile, "utf-8")).toBe(original);
	});

	it("should select one similar line without changing its duplicate", async () => {
		const testFile = join(testDir, "fuzzy-dups.txt");
		const original = "hello world   \nhello world\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-similar-line", testFile, original, [
			{ startLine: 2, endLine: 2, newText: "replaced\n" },
		]);
		expect(readFileSync(testFile, "utf-8")).toBe("hello world   \nreplaced\n");
	});

	it("should apply multiple explicit ranges to Unicode source lines", async () => {
		const testFile = join(testDir, "fuzzy-multi.txt");
		const original = "console.log(\u2018hello\u2019);\nhello\u00A0world\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-unicode-multi", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "console.log('world');\n" },
			{ startLine: 2, endLine: 2, newText: "hello universe\n" },
		]);

		expect(readFileSync(testFile, "utf-8")).toBe("console.log('world');\nhello universe\n");
	});

	it("should apply disjoint ranges independently when lines have similar text", async () => {
		const testFile = join(testDir, "fuzzy-independent-tiers.txt");
		const original = '\u201ctarget\u201d\n"exact"\n\u201cexact\u201d\n';
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-independent-lines", testFile, original, [
			{ startLine: 1, endLine: 1, newText: '"changed"\n' },
			{ startLine: 3, endLine: 3, newText: "precise\n" },
		]);

		expect(readFileSync(testFile, "utf-8")).toBe('"changed"\n"exact"\nprecise\n');
	});

	it("should replace one indented source line without changing the next line", async () => {
		const testFile = join(testDir, "fuzzy-indent-boundary.txt");
		const original = "\tfoo();\n\tbar();\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-indent-boundary", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "  baz();\n" },
		]);

		expect(readFileSync(testFile, "utf-8")).toBe("  baz();\n\tbar();\n");
	});

	it("should accept adjacent but disjoint source ranges", async () => {
		const testFile = join(testDir, "fuzzy-adjacent-edits.txt");
		const original = "\tfoo();\n\tbar();\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-adjacent-edits", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "  baz();\n" },
			{ startLine: 2, endLine: 2, newText: "\tqux();\n" },
		]);

		expect(readFileSync(testFile, "utf-8")).toBe("  baz();\n\tqux();\n");
	});

	it("should keep the selected range distinct from a nearby identical replacement", async () => {
		const testFile = join(testDir, "fuzzy-preserve-duplicate-line.txt");
		const original = ["replace me\u0020\u0020\u0020", "after\u0020\u0020\u0020", ""].join("\n");
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-preserve-duplicate-line", testFile, original, [
			{ startLine: 1, endLine: 1, newText: "after\n" },
		]);

		const expectedContent = ["after", "after\u0020\u0020\u0020", ""].join("\n");
		expect(readFileSync(testFile, "utf-8")).toBe(expectedContent);
		expect(applyPatch(original, result.details?.patch ?? "")).toBe(expectedContent);
	});

	it("should preserve untouched lines and produce an applicable patch for explicit multi-ranges", async () => {
		const testFile = join(testDir, "fuzzy-preserve-multi.txt");
		const originalContent = [
			"keep before\u0020\u0020",
			"first target\u0020\u0020",
			"first after",
			"keep middle\u0020\u0020\u0020",
			"second target\u0020\u0020",
			"second after",
			"keep after\u0020\u0020",
			"",
		].join("\n");
		writeFileSync(testFile, originalContent);

		const result = await executeSnapshotEdit(process.cwd(), "range-preserve-multi", testFile, originalContent, [
			{ startLine: 2, endLine: 3, newText: "FIRST\nFIRST2\n" },
			{ startLine: 5, endLine: 6, newText: "SECOND\nSECOND2\n" },
		]);

		const expectedContent = [
			"keep before\u0020\u0020",
			"FIRST",
			"FIRST2",
			"keep middle\u0020\u0020\u0020",
			"SECOND",
			"SECOND2",
			"keep after\u0020\u0020",
			"",
		].join("\n");
		expect(readFileSync(testFile, "utf-8")).toBe(expectedContent);
		expect(applyPatch(originalContent, result.details?.patch ?? "")).toBe(expectedContent);
	});
});

describe("edit tool CRLF handling", () => {
	const editTool = createEditTool(process.cwd());
	let testDir: string;

	beforeEach(() => {
		testDir = join(tmpdir(), `coding-agent-crlf-test-${Date.now()}`);
		mkdirSync(testDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("should edit a selected line in CRLF content and preserve its line endings", async () => {
		const testFile = join(testDir, "crlf-test.txt");
		const original = "line one\r\nline two\r\nline three\r\n";
		writeFileSync(testFile, original);

		const result = await executeSnapshotEdit(process.cwd(), "range-crlf-one", testFile, original, [
			{ startLine: 2, endLine: 2, newText: "replaced line\n" },
		]);

		expect(getTextOutput(result)).toContain("Successfully edited");
		expect(readFileSync(testFile, "utf-8")).toBe("line one\r\nreplaced line\r\nline three\r\n");
	});

	it("should preserve CRLF line endings after edit", async () => {
		const testFile = join(testDir, "crlf-preserve.txt");
		const original = "first\r\nsecond\r\nthird\r\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-crlf-preserve", testFile, original, [
			{ startLine: 2, endLine: 2, newText: "REPLACED\n" },
		]);

		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("first\r\nREPLACED\r\nthird\r\n");
	});

	it("should preserve LF line endings for LF files", async () => {
		const testFile = join(testDir, "lf-preserve.txt");
		const original = "first\nsecond\nthird\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-lf-preserve", testFile, original, [
			{ startLine: 2, endLine: 2, newText: "REPLACED\n" },
		]);

		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("first\nREPLACED\nthird\n");
	});

	it("should edit only the selected line when CRLF and LF endings coexist", async () => {
		const testFile = join(testDir, "mixed-endings.txt");
		const original = "hello\r\nworld\r\n---\r\nhello\nworld\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-mixed-endings", testFile, original, [
			{ oldText: "---\nhello", newText: "---\nreplaced" },
		]);
		expect(readFileSync(testFile, "utf-8")).toBe("hello\r\nworld\r\n---\r\nreplaced\nworld\n");
	});

	it("should preserve UTF-8 BOM after edit", async () => {
		const testFile = join(testDir, "bom-test.txt");
		const original = "\uFEFFfirst\r\nsecond\r\nthird\r\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-bom", testFile, original, [
			{ startLine: 2, endLine: 2, newText: "REPLACED\n" },
		]);

		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("\uFEFFfirst\r\nREPLACED\r\nthird\r\n");
	});

	it("should preserve CRLF line endings and BOM in multi-edit mode", async () => {
		const testFile = join(testDir, "bom-crlf-multi.txt");
		const original = "\uFEFFfirst\r\nsecond\r\nthird\r\nfourth\r\n";
		writeFileSync(testFile, original);

		await executeSnapshotEdit(process.cwd(), "range-crlf-multi", testFile, original, [
			{ startLine: 2, endLine: 2, newText: "SECOND\n" },
			{ startLine: 4, endLine: 4, newText: "FOURTH\n" },
		]);

		const content = readFileSync(testFile, "utf-8");
		expect(content).toBe("\uFEFFfirst\r\nSECOND\r\nthird\r\nFOURTH\r\n");
	});

	it("should write CRLF for inserted lines in CRLF files", async () => {
		const testFile = join(testDir, "crlf-bytes.txt");
		writeFileSync(testFile, "first\r\nsecond\r\nthird");

		await editTool.execute("test-crlf-bytes", {
			path: testFile,
			edits: [{ oldText: "second\nthird", newText: "2a\r\n2b\nthird!" }],
		});

		expect(readFileSync(testFile).equals(Buffer.from("first\r\n2a\r\n2b\r\nthird!"))).toBe(true);
	});

	it("should write LF for inserted lines in LF files", async () => {
		const testFile = join(testDir, "lf-bytes.txt");
		writeFileSync(testFile, "first\nsecond\nthird");

		await editTool.execute("test-lf-bytes", {
			path: testFile,
			edits: [{ oldText: "second\nthird", newText: "2a\r\n2b\nthird!" }],
		});

		expect(readFileSync(testFile).equals(Buffer.from("first\n2a\n2b\nthird!"))).toBe(true);
	});

	// #8544
	it("should keep CRLF lines when the first line ends with LF", async () => {
		const testFile = join(testDir, "mixed-lf-first.txt");
		writeFileSync(testFile, "a\nb\r\nX = 1\r\n");

		await editTool.execute("test-mixed-lf-first", {
			path: testFile,
			edits: [{ oldText: "X = 1", newText: "X = 2" }],
		});

		expect(readFileSync(testFile).equals(Buffer.from("a\nb\r\nX = 2\r\n"))).toBe(true);
	});

	// #8544
	it("should keep LF lines when the first line ends with CRLF", async () => {
		const testFile = join(testDir, "mixed-crlf-first.txt");
		writeFileSync(testFile, "a\r\nb\nc");

		await editTool.execute("test-mixed-crlf-first", { path: testFile, edits: [{ oldText: "c", newText: "C" }] });

		expect(readFileSync(testFile).equals(Buffer.from("a\r\nb\nC"))).toBe(true);
	});

	// #8544
	it("should keep a lone CR in an untouched line", async () => {
		const testFile = join(testDir, "lone-cr.txt");
		writeFileSync(testFile, "a\rb\nX = 1\n");

		await editTool.execute("test-lone-cr", { path: testFile, edits: [{ oldText: "X = 1", newText: "X = 2" }] });

		expect(readFileSync(testFile).equals(Buffer.from("a\rb\nX = 2\n"))).toBe(true);
	});

	// #8544
	it("should give inserted lines the line ending of the line they replace in multi-edit mode", async () => {
		const testFile = join(testDir, "mixed-multi.txt");
		writeFileSync(testFile, "lf1\nlf2\ncr1\r\ncr2\r\n");

		await editTool.execute("test-mixed-multi", {
			path: testFile,
			edits: [
				{ oldText: "lf1\n", newText: "A\nB\n" },
				{ oldText: "cr1\n", newText: "C\nD\n" },
			],
		});

		expect(readFileSync(testFile).equals(Buffer.from("A\nB\nlf2\nC\r\nD\r\ncr2\r\n"))).toBe(true);
	});

	// #8544
	it("should keep untouched line endings when replacing an exact line with trailing spaces", async () => {
		const testFile = join(testDir, "mixed-fuzzy.txt");
		writeFileSync(testFile, "a\r\nfoo   \r\nb\n");

		await editTool.execute("test-mixed-exact", {
			path: testFile,
			edits: [{ oldText: "foo   \n", newText: "FOO\n" }],
		});

		expect(readFileSync(testFile).equals(Buffer.from("a\r\nFOO\r\nb\n"))).toBe(true);
	});

	// A kept CR and an LF meeting at a splice seam must not merge into one CRLF line break.
	it("should not merge a kept lone CR with a line feed after it", async () => {
		const cases = [
			// Inserted text starting with LF after a kept lone CR.
			{ edit: { oldText: "b", newText: "\nB" }, written: "a\r\n\nB\nc", diffed: "a\n\nB\nc" },
			// Deleted text between a kept lone CR and a kept LF.
			{ edit: { oldText: "b", newText: "" }, written: "a\r\n\nc", diffed: "a\n\nc" },
		];
		for (const [index, { edit, written, diffed }] of cases.entries()) {
			const testFile = join(testDir, `cr-seam-${index}.txt`);
			writeFileSync(testFile, "a\rb\nc");

			const result = await editTool.execute("test-cr-seam", { path: testFile, edits: [edit] });

			expect(readFileSync(testFile).equals(Buffer.from(written))).toBe(true);
			expect(applyPatch("a\nb\nc", result.details?.patch ?? "")).toBe(diffed);
		}
	});

	it("should not merge an inserted CR line ending with a kept line feed after it", () => {
		// Only files without LF give inserted text CR line endings, so check the seam directly.
		const written = applyReplacementsToOriginal("a\rb\nc", [{ matchIndex: 2, matchLength: 1, newText: "\r" }]);

		expect(normalizeToLF(written)).toBe("a\n\n\nc");
	});

	it("should write content that normalizes to the diffed content for random mixed line endings", () => {
		let seed = 1;
		const random = (n: number): number => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			// The high bits: the low bits of this generator repeat with a short period.
			return Math.floor((seed / 0x80000000) * n);
		};
		const endings = ["\n", "\r\n", "\r", ""];
		for (let run = 0; run < 3000; run++) {
			let original = "";
			for (let line = random(12) + 1; line > 0; line--) {
				original += `w${random(100)}${random(5) === 0 ? "  " : ""}${endings[random(4)]}`;
			}
			const normalized = normalizeToLF(original);
			const start = random(normalized.length);
			const oldText = normalized.slice(start, start + 1 + random(12));
			const newText = ["", "\n", "X\n", "\nY", "\r", "Z"][random(6)];
			let applied: ReturnType<typeof applyEditsToNormalizedContent>;
			try {
				applied = applyEditsToNormalizedContent(normalized, [{ oldText, newText }], "f.txt");
			} catch {
				continue; // duplicate, not found or no change
			}

			expect(normalizeToLF(applyReplacementsToOriginal(original, applied.replacements))).toBe(applied.newContent);
		}
	});
});
