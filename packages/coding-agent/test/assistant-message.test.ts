import { readFileSync } from "node:fs";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type Container, Markdown, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { uiGlyphs } from "../src/modes/interactive/ui-glyphs.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const complexAssistantFixture = JSON.parse(
	readFileSync(new URL("./fixtures/assistant-message-with-thinking-code.json", import.meta.url), "utf-8"),
) as AssistantMessage;

function createAssistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "stopReason">> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: overrides.stopReason ?? "stop",
		timestamp: Date.now(),
	};
}

function createCodeBlock(lineCount: number, closed = true): string {
	const lines = Array.from({ length: lineCount }, (_, index) => `line-${String(index + 1).padStart(3, "0")}`);
	return ["```text", ...lines, ...(closed ? ["```"] : [])].join("\n");
}

describe("AssistantMessageComponent", () => {
	afterEach(() => vi.restoreAllMocks());

	test("reuses its Markdown across streaming and its end, and renders like a new component after a theme change", () => {
		initTheme("dark");
		const highlight = vi.spyOn(syntaxHighlight, "highlight");
		const streaming: boolean[] = [];
		const code = "```ts\nconst a = 1;\n```";
		const content = (text: string): AssistantMessage["content"] => [
			{ type: "thinking", thinking: "Thinking with **bold** text" },
			{ type: "text", text },
		];
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, { isStreaming }) => {
				streaming.push(isStreaming);
				return markdown;
			},
		]);
		component.updateContent(createAssistantMessage(content(code)), true);
		component.render(80);
		const message = createAssistantMessage(content(`${code}\n\nThe end.`));
		component.updateContent(message, false);
		component.render(80);
		expect(highlight).toHaveBeenCalledTimes(1);
		expect(streaming.at(-1)).toBe(false);

		initTheme("light");
		component.invalidate();
		expect(component.render(80)).toEqual(new AssistantMessageComponent(message).render(80));
		initTheme("dark");
	});

	test("adds OSC 133 zone markers to assistant messages without tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const lines = component.render(40);

		expect(lines).not.toHaveLength(0);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[lines.length - 1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	// #9549: container output is reused across frames, so markers must not be added to it in place.
	test("adds OSC 133 zone markers once across repeated renders", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const first = component.render(40);
		const second = component.render(40);

		expect(second).toBe(first);
		expect(second[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
		expect(second[second.length - 1]!.split(OSC133_ZONE_END)).toHaveLength(2);
	});

	test("does not add OSC 133 zone markers when assistant message contains tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
			]),
		);
		const rendered = component.render(60).join("\n");

		expect(rendered.includes(OSC133_ZONE_START)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_END)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_FINAL)).toBe(false);
	});

	test("renders assistant Markdown headings without source markers or quote rails", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{
					type: "text",
					text: `> feat: 完善移动端询价修正与报价流程
> - 接入询价处理阶段、实时状态和报价结果展示
>
> #### 流水线发版`,
				},
			]),
		);

		const lines = component.render(80).map(stripAnsi);
		const rendered = lines.join("\n");

		expect(rendered).toContain("feat: 完善移动端询价修正与报价流程");
		expect(rendered).toContain("- 接入询价处理阶段、实时状态和报价结果展示");
		expect(rendered).toContain("流水线发版");
		expect(rendered).not.toContain("####");
		expect(lines.some((line) => line.startsWith("│ "))).toBe(false);
	});

	test("hides configured markdown fences while keeping a code rail", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "```text\nstatus line\n```" }]),
			false,
			{ ...getMarkdownTheme(), showCodeBlockFences: false },
		);

		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).toContain("│ status line");
		expect(rendered).not.toContain("```text");
		expect(rendered).not.toContain("```");
	});

	test("shows thinking content by default", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "检查输入和边界条件" }]),
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).toContain("检查输入和边界条件");
		expect(rendered).not.toContain("◆ 思考过程");
	});

	test("can keep thinking out of the transcript while preserving answer text", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "只在实时状态显示" },
				{ type: "text", text: "最终回答" },
			]),
		);
		component.setShowThinking(false);

		const rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).not.toContain("只在实时状态显示");
		expect(rendered).toContain("最终回答");
	});

	test("keeps web search cards independently expandable", () => {
		initTheme("dark");
		const message = createAssistantMessage([
			{
				type: "webSearchCall",
				id: "ws_1",
				status: "completed",
				action: {
					type: "search",
					query: "OpenAI web search",
					sources: [
						{ type: "url", url: "https://developers.openai.com/api/docs/guides/tools-web-search" },
						{ type: "url", url: "https://first.example/source" },
					],
				},
			},
			{
				type: "webSearchCall",
				id: "ws_2",
				status: "completed",
				action: {
					type: "search",
					query: "second search",
					sources: [{ type: "url", url: "https://second.example/source" }],
				},
			},
			{
				type: "text",
				text: "Use web search.",
				annotations: [
					{
						type: "url_citation",
						startIndex: 4,
						endIndex: 14,
						title: "OpenAI Web Search",
						url: "https://developers.openai.com/api/docs/guides/tools-web-search",
					},
				],
			},
		]);
		const component = new AssistantMessageComponent(message);

		const collapsedLines = component.render(100).map(stripAnsi);
		const summaryRows = collapsedLines
			.map((line, index) => (line.includes("已搜索网页") ? index : -1))
			.filter((index) => index >= 0);
		const citationRow = collapsedLines.findIndex((line) => line.includes("OpenAI Web Search"));
		expect(summaryRows).toHaveLength(2);
		expect(collapsedLines.join("\n")).toContain(`${uiGlyphs.search} 已搜索网页 · 2 个来源`);
		expect(collapsedLines.filter((line) => line.includes(uiGlyphs.collapsed))).toHaveLength(2);
		expect(collapsedLines.join("\n")).not.toContain("来源\n");
		expect(component.getCardClickActionAtRow(citationRow)).toBeUndefined();
		expect(component.getCardClickActionAtRow(summaryRows[0] + 1)).toBeUndefined();

		const firstAction = component.getCardClickActionAtRow(summaryRows[0]);
		expect(firstAction?.type).toBe("toggle");
		if (firstAction?.type === "toggle") expect(firstAction.component.getCardStateKey?.()).toBe("web-search:ws_1");
		if (firstAction?.type === "toggle") firstAction.component.setExpanded(true);
		let rendered = component.render(100).map(stripAnsi);
		expect(rendered.join("\n")).toContain("first.example");
		expect(rendered.join("\n")).not.toContain("second.example");
		const firstSourceRow = rendered.findIndex((line) => line.includes("first.example"));
		expect(component.getCardClickActionAtRow(firstSourceRow)?.type).toBe("toggle");

		const updatedSummaryRows = rendered
			.map((line, index) => (line.includes("已搜索网页") ? index : -1))
			.filter((index) => index >= 0);
		const secondSummaryRow = updatedSummaryRows.at(-1)!;
		const secondAction = component.getCardClickActionAtRow(secondSummaryRow);
		expect(secondAction?.type).toBe("toggle");
		expect(secondAction).not.toEqual(firstAction);
		if (secondAction?.type === "toggle") secondAction.component.setExpanded(true);
		rendered = component.render(100).map(stripAnsi);
		expect(rendered.join("\n")).toContain("first.example");
		expect(rendered.join("\n")).toContain("second.example");

		component.updateContent(message);
		rendered = component.render(100).map(stripAnsi);
		expect(rendered.join("\n")).toContain("first.example");
		expect(rendered.join("\n")).toContain("second.example");

		component.setExpanded(false);
		rendered = component.render(100).map(stripAnsi);
		expect(rendered.join("\n")).not.toContain("first.example");
		expect(rendered.join("\n")).not.toContain("second.example");

		component.setExpanded(true);
		rendered = component.render(100).map(stripAnsi);
		expect(rendered.join("\n")).toContain("first.example");
		expect(rendered.join("\n")).toContain("second.example");
	});

	test("renders length stops with neutral truncation wording", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "private reasoning" }], { stopReason: "length" }),
			true,
		);
		const rendered = component.render(80).join("\n");

		expect(rendered).toContain("◆ 思考过程");
		expect(rendered).toContain("回复在完成前已被截断。");
	});

	test("coalesces adjacent thinking blocks into one hidden thinking label", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "first thought" },
				{ type: "thinking", thinking: "" },
				{ type: "thinking", thinking: "second thought" },
				{ type: "text", text: "answer" },
			]),
			true,
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered.match(/◆ 思考过程/g)).toHaveLength(1);
		expect(rendered).toContain("answer");
	});

	test("renders nothing for hidden thinking with an empty label", () => {
		initTheme("dark");

		const thinkingOnly = new AssistantMessageComponent(
			createAssistantMessage(
				[
					{ type: "thinking", thinking: "reasoning" },
					{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
				],
				{ stopReason: "toolUse" },
			),
			true,
			undefined,
			"",
		);
		expect(thinkingOnly.render(80)).toEqual([]);

		const withText = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			]),
			true,
			undefined,
			"",
		);
		expect(withText.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "answer"]);
	});

	test("keeps label row and spacing for hidden thinking with a label", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			]),
			true,
		);
		expect(component.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "◆ 思考过程", "", "answer"]);
	});

	test("collapses individual thinking runs when clicked", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "first reasoning" },
				{ type: "text", text: "answer" },
				{ type: "thinking", thinking: "second reasoning" },
			]),
		);
		const width = 80;
		const lines = component.render(width);
		const firstThinkingRow = lines.findIndex((line) => stripAnsi(line).includes("first reasoning"));
		expect(firstThinkingRow).toBeGreaterThanOrEqual(0);
		const event: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 1,
			y: firstThinkingRow,
			screenX: 1,
			screenY: firstThinkingRow,
			width,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		expect(component.handleMouse(event)?.handled).toBe(true);

		const collapsed = stripAnsi(component.render(width).join("\n"));
		expect(collapsed).not.toContain("first reasoning");
		expect(collapsed).toContain("◆ 思考过程");
		expect(collapsed).toContain("second reasoning");
	});

	test("uses configured output padding for text and thinking", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "hello" },
				{ type: "thinking", thinking: "reasoning" },
			]),
			false,
			undefined,
			"Thinking...",
			1,
		);
		const lines = component.render(80).map((line) => stripAnsi(line));

		expect(lines.some((line) => line.includes(" hello"))).toBe(true);
		expect(lines.some((line) => line.includes(" reasoning"))).toBe(true);

		component.setOutputPad(0);
		const updatedLines = component.render(80).map((line) => stripAnsi(line));
		expect(updatedLines.some((line) => line.startsWith("hello"))).toBe(true);
		expect(updatedLines.some((line) => line.startsWith("reasoning"))).toBe(true);
	});

	test("chains Markdown transformers in registration order", () => {
		initTheme("dark");
		const calls: string[] = [];
		const message = createAssistantMessage([{ type: "text", text: "The result is $x^2$." }]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				calls.push("formula");
				expect(context).toEqual({ messageType: "assistant", isStreaming: false, availableWidth: 78 });
				return markdown.replace("$x^2$", "x²");
			},
			(markdown) => {
				calls.push("suffix");
				return `${markdown} Done.`;
			},
		]);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("The result is x². Done.");
		expect(calls).toEqual(["formula", "suffix"]);
	});

	test("reuses the Markdown child while a simple assistant response streams and when it ends", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const contentContainer = (component as unknown as { contentContainer: Container }).contentContainer;
		const getMarkdown = (): Markdown | undefined =>
			contentContainer.children.find((child): child is Markdown => child instanceof Markdown);

		component.updateContent(createAssistantMessage([{ type: "text", text: "partial response" }]), true);
		component.render(80);
		const firstMarkdown = getMarkdown();
		expect(firstMarkdown).toBeDefined();

		component.updateContent(
			createAssistantMessage([{ type: "text", text: "partial response with more content" }]),
			true,
		);
		const secondMarkdown = getMarkdown();
		expect(secondMarkdown).toBe(firstMarkdown);
		expect(stripAnsi(component.render(80).join("\n"))).toContain("more content");

		component.updateContent(
			createAssistantMessage([{ type: "text", text: "partial response with more content" }]),
			false,
		);
		component.render(80);
		expect(getMarkdown()).toBe(secondMarkdown);
	});

	test("transitions the complex fixture from streaming thinking to a completed answer", () => {
		initTheme("dark");
		const thinkingContent = complexAssistantFixture.content.find((content) => content.type === "thinking");
		const textContent = complexAssistantFixture.content.find((content) => content.type === "text");
		if (!thinkingContent || thinkingContent.type !== "thinking")
			throw new Error("fixture is missing thinking content");
		if (!textContent || textContent.type !== "text") throw new Error("fixture is missing text content");

		const component = new AssistantMessageComponent();
		const partialThinking = { ...thinkingContent, thinking: thinkingContent.thinking.slice(0, 600) };
		component.updateContent({ ...complexAssistantFixture, content: [partialThinking] }, true);
		const thinkingRender = stripAnsi(component.render(120).join("\n"));
		expect(thinkingRender).toContain("findModel");

		const partialText = { ...textContent, text: textContent.text.slice(0, 480) };
		component.updateContent({ ...complexAssistantFixture, content: [partialThinking, partialText] }, true);
		const mixedRender = stripAnsi(component.render(120).join("\n"));
		expect(mixedRender).toContain("current flow in main.ts");

		component.updateContent(complexAssistantFixture, false);
		const completedRender = stripAnsi(component.render(120).join("\n"));
		expect(completedRender).toContain("findInitialModelForSession");
		expect(completedRender).toContain("findModel");
		expect(stripAnsi(component.render(80).join("\n"))).toContain("findModel");
	});

	test("rebuilds streaming Markdown when content structure or layout changes", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent();
		const contentContainer = (component as unknown as { contentContainer: Container }).contentContainer;
		const getMarkdown = (): Markdown | undefined =>
			contentContainer.children.find((child): child is Markdown => child instanceof Markdown);
		const simpleMessage = createAssistantMessage([{ type: "text", text: "partial response" }]);

		component.updateContent(simpleMessage, true);
		component.render(80);
		const simpleMarkdown = getMarkdown();
		expect(simpleMarkdown).toBeDefined();

		component.updateContent(
			createAssistantMessage([
				{ type: "text", text: "partial response" },
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
			]),
			true,
		);
		expect(getMarkdown()).not.toBe(simpleMarkdown);
		expect(stripAnsi(component.render(80).join("\n"))).not.toContain(OSC133_ZONE_START);

		component.updateContent(simpleMessage, true);
		component.render(80);
		const restoredMarkdown = getMarkdown();
		expect(restoredMarkdown).not.toBe(simpleMarkdown);

		component.setOutputPad(0);
		component.render(80);
		expect(getMarkdown()).not.toBe(restoredMarkdown);

		component.invalidate();
		component.render(80);
		expect(getMarkdown()).not.toBe(restoredMarkdown);
	});

	test("identifies partial assistant Markdown as streaming", () => {
		initTheme("dark");
		const streamingStates: boolean[] = [];
		const message = createAssistantMessage([{ type: "text", text: "partial" }]);
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				streamingStates.push(context.isStreaming);
				return context.isStreaming ? markdown : `${markdown} transformed`;
			},
		]);

		component.updateContent(message, true);
		expect(stripAnsi(component.render(80).join("\n"))).not.toContain("transformed");

		component.updateContent(message, false);
		expect(stripAnsi(component.render(80).join("\n"))).toContain("partial transformed");
		expect(streamingStates).toEqual([true, false]);
	});

	test("reapplies Markdown transformers when available width changes", () => {
		initTheme("dark");
		const availableWidths: number[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "answer" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown, context) => {
					availableWidths.push(context.availableWidth);
					return `${markdown} (${context.availableWidth})`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("answer (78)");
		component.render(80);
		expect(stripAnsi(component.render(60).join("\n"))).toContain("answer (58)");
		expect(availableWidths).toEqual([78, 58]);
	});

	test("continues the Markdown transformer chain when a transformer throws", () => {
		initTheme("dark");
		const calls: string[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "still visible" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown) => {
					calls.push("first");
					return markdown.replace("still", "remains");
				},
				() => {
					calls.push("throw");
					throw new Error("broken transformer");
				},
				(markdown) => {
					calls.push("last");
					return `${markdown} after error`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("remains visible after error");
		expect(calls).toEqual(["first", "throw", "last"]);
	});

	test("transforms text and thinking Markdown without mutating the original message", () => {
		initTheme("dark");
		const message = createAssistantMessage([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, { messageType }) => {
				return `${messageType}:${markdown}`;
			},
		]);

		const rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("assistant:answer");
		expect(rendered).toContain("assistant-thinking:reasoning");
		expect(message.content).toEqual([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
	});

	test("collapses completed code blocks over 200 lines and restores them on expansion", () => {
		initTheme("dark");
		const source = createCodeBlock(500);
		const message = createAssistantMessage([{ type: "text", text: source }]);
		const component = new AssistantMessageComponent(message);

		const collapsed = stripAnsi(component.render(80).join("\n"));
		expect(collapsed).toContain("line-001");
		expect(collapsed).toContain("line-020");
		expect(collapsed).toContain("... 已省略 460 行 ...");
		expect(collapsed).toContain("line-481");
		expect(collapsed).toContain("line-500");
		expect(collapsed).not.toContain("line-250");
		expect(message.content[0]).toEqual({ type: "text", text: source });

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(80).join("\n"));
		expect(expanded).toContain("line-250");
		expect(expanded).not.toContain("已省略");

		component.setExpanded(false);
		const collapsedAgain = stripAnsi(component.render(80).join("\n"));
		expect(collapsedAgain).toContain("... 已省略 460 行 ...");
		expect(collapsedAgain).not.toContain("line-250");
	});

	test("collapses completed long Markdown and restores the exact source on expansion", () => {
		initTheme("dark");
		const source = `HEAD-${"a".repeat(9000)}-MIDDLE-${"b".repeat(9000)}-TAIL`;
		const message = createAssistantMessage([{ type: "text", text: source }]);
		const component = new AssistantMessageComponent(message);

		const collapsed = stripAnsi(component.render(80).join("\n"));
		expect(collapsed).toContain("HEAD-");
		expect(collapsed).toContain("-TAIL");
		expect(collapsed).toContain("已省略");
		expect(collapsed).not.toContain("-MIDDLE-");
		expect(message.content[0]).toEqual({ type: "text", text: source });

		component.setExpanded(true);
		const expanded = stripAnsi(component.render(80).join("\n"));
		expect(expanded).toContain("-MIDDLE-");
		expect(expanded).not.toContain("已省略");
	});

	test("keeps fenced blocks intact when collapsing surrounding long Markdown", () => {
		initTheme("dark");
		const source = `${"a".repeat(1900)}\n\`\`\`ts\nconst insideFence = "${"x".repeat(1000)}";\n\`\`\`\n${"b".repeat(15000)}-TAIL`;
		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: source }]));

		const collapsed = stripAnsi(component.render(80).join("\n"));
		expect(collapsed).toContain("const insideFence");
		expect(collapsed).toContain("已省略");
		expect(collapsed).toContain("-TAIL");
	});

	test("does not react to expansion for short or incomplete streaming code blocks", () => {
		initTheme("dark");
		const shortComponent = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: createCodeBlock(200) }]),
		);
		const shortVersion = shortComponent.getRenderVersion();
		shortComponent.setExpanded(true);
		expect(shortComponent.getRenderVersion()).toBe(shortVersion);

		const streamingComponent = new AssistantMessageComponent();
		streamingComponent.updateContent(
			createAssistantMessage([{ type: "text", text: createCodeBlock(500, false) }]),
			true,
		);
		const streamingVersion = streamingComponent.getRenderVersion();
		const streaming = stripAnsi(streamingComponent.render(80).join("\n"));
		expect(streaming).toContain("line-250");
		expect(streaming).not.toContain("已省略");
		streamingComponent.setExpanded(true);
		expect(streamingComponent.getRenderVersion()).toBe(streamingVersion);
	});

	test("uses configured output padding for user messages", () => {
		initTheme("dark");

		const paddedComponent = new UserMessageComponent("hello", undefined, 1);
		const paddedLines = paddedComponent.render(40).map((line) => stripAnsi(line));
		expect(paddedLines.some((line) => line.startsWith("│  ❯ hello"))).toBe(true);

		const unpaddedComponent = new UserMessageComponent("hello", undefined, 0);
		const unpaddedLines = unpaddedComponent.render(40).map((line) => stripAnsi(line));
		expect(unpaddedLines.some((line) => line.startsWith("│ ❯ hello"))).toBe(true);
	});
});
