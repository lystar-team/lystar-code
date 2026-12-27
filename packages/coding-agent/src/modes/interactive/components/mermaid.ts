import { getCapabilities, Marked, type Token } from "@earendil-works/pi-tui";
import { type AnsiTheme, type MermaidArt, render, toAnsi } from "lovely-mermaid";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import type { MermaidRenderingMode } from "../../../core/settings-manager.ts";
import type { Theme, ThemeColor } from "../theme/theme.ts";

const markdownParser = new Marked();

type MermaidTheme = Pick<Theme, "fg" | "getFgAnsi">;

interface MermaidTransformerOptions {
	getMode: () => MermaidRenderingMode;
	theme?: MermaidTheme;
}

function isMermaid(token: Token): token is Token & { type: "code"; text: string; lang?: string } {
	return token.type === "code" && token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid";
}

function codeSpan(line: string): string {
	// Encode each diagram row as inline code (` ... `) so Markdown preserves its spacing and
	// box-drawing characters. Use a non-breaking space for blank rows because an
	// empty code span has no visible height.
	const content = line || "\u00a0";
	// CommonMark code spans use matching backtick delimiters, so choose one
	// longer than any backtick run in the content (``hel`lo`` -> <code>hel`lo</code>).
	// If the content starts or ends with a backtick, separating it from the
	// delimiter with a space keeps that backtick as content; CommonMark removes
	// the padding when rendering (`` `edge` `` -> <code>`edge`</code>).
	// Mermaid labels can preserve backticks, for example:
	//   `┌──────────────┐    ┌──────────────┐`
	// ```│ plain ` tick ├───▶│ two `` ticks │```
	//   `└──────────────┘    └──────────────┘`
	const longestBacktickRun = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
	const fence = "`".repeat(longestBacktickRun + 1);
	const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
	return `${fence}${padding}${content}${padding}${fence}`;
}

function themedLines(art: MermaidArt, theme: MermaidTheme): string[] {
	const foreground = (color: ThemeColor) => theme.getFgAnsi(color).slice(2, -1);
	const ansiTheme: AnsiTheme = {
		border: foreground("borderMuted"),
		text: foreground("text"),
		edge: foreground("accent"),
		edgeLabel: foreground("text"),
		title: `1;${foreground("accent")}`,
	};
	const linkLabels = getCapabilities().hyperlinks;
	const displayArt: MermaidArt = {
		...art,
		// Only osc 8 the text, not the whole box.
		styled: art.styled.map((row) =>
			row.map((span) => {
				if (span.href === undefined || (linkLabels && span.role === "text")) return span;
				const unlinked = { ...span };
				delete unlinked.href;
				return unlinked;
			}),
		),
	};
	return toAnsi(displayArt, ansiTheme);
}

type MermaidRenderFailure = "unavailable" | "tooWide";

const MAX_FAILED_RENDER_CACHE_ENTRIES = 64;

function sourceFallback(
	token: Token & { type: "code"; text: string; lang?: string },
	failure: MermaidRenderFailure,
	isStreaming: boolean,
	theme?: MermaidTheme,
): string {
	if (failure === "unavailable" || isStreaming) {
		return token.raw;
	}

	const warning = "Mermaid diagram not rendered: diagram exceeds current terminal width";
	const styledWarning = theme ? theme.fg("warning", warning) : warning;
	return `${token.raw}\n${codeSpan(styledWarning)}  \n`;
}

/** Create a transformer that replaces top-level Mermaid code blocks with Unicode terminal diagrams. */
export function createMermaidMarkdownTransformer(options: MermaidTransformerOptions): MarkdownTransformer {
	const failedRenderings = new Map<string, MermaidRenderFailure>();

	return (markdown, context) => {
		const mode = options.getMode();
		// Diagrams render in user and assistant text and in model-written summaries, not in thinking or other surfaces.
		if (
			mode === "off" ||
			(context.messageType !== "user" && context.messageType !== "assistant" && context.messageType !== "summary") ||
			(context.isStreaming && mode !== "streaming") ||
			// A Mermaid block names the language in its fence, so text without the word has none. The lex below covers
			// the whole message and runs on every frame while it streams.
			!/mermaid/i.test(markdown)
		) {
			return markdown;
		}

		return markdownParser
			.lexer(markdown)
			.map((token) => {
				if (!isMermaid(token)) return token.raw;

				const cacheKey = `${context.availableWidth}\u0000${token.text}`;
				const cachedFailure = failedRenderings.get(cacheKey);
				if (cachedFailure) {
					return sourceFallback(token, cachedFailure, context.isStreaming, options.theme);
				}

				let art: MermaidArt | null;
				try {
					art = render(token.text);
				} catch {
					art = null;
				}

				if (!art || art.width > context.availableWidth) {
					const failure: MermaidRenderFailure = art ? "tooWide" : "unavailable";
					if (failedRenderings.size === MAX_FAILED_RENDER_CACHE_ENTRIES) {
						const oldestKey = failedRenderings.keys().next().value;
						if (oldestKey !== undefined) {
							failedRenderings.delete(oldestKey);
						}
					}
					failedRenderings.set(cacheKey, failure);
					return sourceFallback(token, failure, context.isStreaming, options.theme);
				}

				const withWarning = (warning: string) => {
					const styledWarning = options.theme ? options.theme.fg("warning", warning) : warning;
					return `${token.raw}\n${codeSpan(styledWarning)}  \n`;
				};
				// Warnings come first: a diagram with warnings stays unrendered at any width.
				// While streaming, warnings come from unfinished source, so the partial diagram renders.
				if (!context.isStreaming && art.warnings.length > 0) {
					const suffix = art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : "";
					return withWarning(`Mermaid diagram not rendered: ${art.warnings[0]}${suffix}`);
				}
				if (art.width > context.availableWidth) {
					return context.isStreaming
						? token.raw
						: withWarning(
								`Mermaid diagram not rendered: needs ${art.width} columns, ${context.availableWidth} available`,
							);
				}
				const lines = options.theme ? themedLines(art, options.theme) : art.plain;
				// Markdown hard breaks keep every diagram row on its own line.
				return `${lines.map(codeSpan).join("  \n")}\n`;
			})
			.join("");
	};
}
