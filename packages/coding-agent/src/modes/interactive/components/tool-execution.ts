import {
	Box,
	type Component,
	Container,
	getCapabilities,
	Image,
	MouseRegion,
	Spacer,
	Text,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";
import { formatToolCallWithArgs, getTextOutput as getRenderedTextOutput } from "../../../core/tools/render-utils.ts";
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { theme } from "../theme/theme.ts";
import { uiGlyphs } from "../ui-glyphs.ts";
import {
	type InteractiveCard,
	type InteractiveCardAction,
	isInteractiveCard,
	resolveInteractiveCardAction,
} from "./interactive-card.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import type { SubagentRunTarget } from "./subagent-run.ts";
import { renderCardHover } from "./tool-card-layout.ts";
import { formatToolSummary } from "./tool-summary.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

const FALLBACK_PREVIEW_LINES = 10;

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

export type ToolExecutionStatus = "pending" | "running" | "success" | "error" | "cancelled";

export type ToolExecutionAgentTarget = SubagentRunTarget;

export class ToolExecutionComponent extends Container {
	private contentBox: Box;
	private contentText: Text;
	private contentTextRegion: MouseRegion;
	private selfRenderContainer: Container;
	private selfRenderHeight = 0;
	// Self-rendered output for the content lines it was built from, so an unchanged tool returns the same array.
	private selfLines?: { source: readonly string[]; lines: string[]; width: number; version: number };
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private rendererState: any = {};
	private imageComponents: Image[] = [];
	/** Inputs of imageComponents, so updateDisplay can reuse images and keep their converted PNG data. */
	private imageSources: Array<{ data: string; mimeType: string; widthCells: number }> = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private args: any;
	private argsRevision = 0;
	private expanded = false;
	private hovered = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	/** `updateArgs()` ran since the last display update; the next render applies it. */
	private argsPending = false;
	private result?: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		isError: boolean;
		details?: any;
		durationMs?: number;
	};
	private hideComponent = false;
	private cancelled = false;
	private preserveExpandedEditCall = false;
	private renderVersion = 0;
	private lastRenderedWidth = 0;
	private lastRenderedLineCount = 0;

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.cwd = cwd;

		// Always create all shell variants. contentBox is used for default renderer-based composition.
		// selfRenderContainer is used when the tool renders its own framing.
		// contentText is reserved for generic fallback rendering when no tool definition exists.
		this.contentBox = new Box(1, 0, (text: string) => theme.bg("toolPendingBg", text));
		this.contentText = new Text("", 1, 0, (text: string) => theme.bg("toolPendingBg", text));
		this.contentTextRegion = this.createResultRegion(this.contentText);
		this.selfRenderContainer = new Container();

		if (this.hasRendererDefinition()) {
			this.addChild(this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox);
		} else {
			this.addChild(this.contentTextRegion);
		}

		this.updateDisplay();
	}

	private getCallRenderer(): ToolDefinition<any, any>["renderCall"] | undefined {
		return this.toolDefinition?.renderCall;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		return this.toolDefinition?.renderResult;
	}

	private hasRendererDefinition(): boolean {
		return this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" {
		return this.toolDefinition?.renderShell ?? "default";
	}

	private getRenderContext(lastComponent: Component | undefined, preserveCallRenderer = false): ToolRenderContext {
		return {
			args: this.args,
			argsRevision: this.argsRevision,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			preserveCallRenderer,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			resultDetails: this.result?.details,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private createCallFallback(): Component {
		const args = this.args && typeof this.args === "object" && !Array.isArray(this.args) ? this.args : undefined;
		const path =
			args && typeof args.path === "string"
				? args.path
				: args && typeof args.file_path === "string"
					? args.file_path
					: undefined;
		if (!["write", "edit", "apply_patch"].includes(this.toolName)) {
			return new Text(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded), 0, 0);
		}

		const fallback =
			this.toolName === "write"
				? {
						icon: uiGlyphs.write,
						subject: path ?? this.toolName,
						labels: { running: "正在写入", success: "已写入", error: "写入失败" },
					}
				: this.toolName === "edit"
					? {
							icon: uiGlyphs.edit,
							subject: path ?? this.toolName,
							labels: { running: "正在编辑", success: "已编辑", error: "编辑失败" },
						}
					: this.toolName === "apply_patch"
						? {
								icon: uiGlyphs.patch,
								subject: this.toolName,
								labels: { running: "正在应用补丁", success: "已应用补丁", error: "应用补丁失败" },
							}
						: {
								icon: uiGlyphs.tool,
								subject: this.toolName,
								labels: { running: "正在执行", success: "已执行", error: "执行失败" },
							};
		return new Text(
			formatToolSummary({
				icon: fallback.icon,
				subject: fallback.subject,
				isPartial: this.isPartial,
				isError: this.result?.isError ?? false,
				labels: fallback.labels,
			}),
			0,
			0,
		);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}
		const lines = output.split("\n");
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		const remaining = lines.length - displayLines.length;
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${theme.fg("muted", `\n...（还有 ${remaining} 行，`)} ${keyHint("app.tools.expand", "展开")}${theme.fg("muted", "）")}`;
		}
		return new Text(text, 0, 0);
	}

	private createResultRegion(component: Component): MouseRegion {
		return new MouseRegion(component, (event) => {
			if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
	}
	private createCollapsedErrorPreview(): Component | undefined {
		const output = this.getTextOutput();
		const firstLine = output.split("\n").find((line) => line.trim());
		return firstLine ? new Text(theme.fg("error", firstLine.trim()), 0, 0) : undefined;
	}

	private releaseCompletedEditArgs(): void {
		if (this.toolName !== "edit") return;
		if (this.args && typeof this.args === "object" && !Array.isArray(this.args)) {
			const path =
				typeof this.args.path === "string"
					? this.args.path
					: typeof this.args.file_path === "string"
						? this.args.file_path
						: undefined;
			this.args = path ? { ...(typeof this.args.path === "string" ? { path } : { file_path: path }) } : {};
		}
		if (!this.result?.details || typeof this.result.details !== "object" || Array.isArray(this.result.details))
			return;
		const details = { ...this.result.details };
		delete details.diff;
		delete details.patch;
		this.result = { ...this.result, details };
	}

	/**
	 * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
	 * frames runs its renderer once per frame, not once per delta (#9265).
	 */
	updateArgs(args: any): void {
		this.args = args;
		this.argsRevision++;
		this.argsPending = true;
		this.ui.requestRender();
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateDisplay();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateDisplay();
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: any;
			isError: boolean;
			/** Execution time of a final result. */
			durationMs?: number;
		},
		isPartial = false,
	): boolean {
		this.cancelled = false;
		this.result = result;
		this.isPartial = isPartial;
		const visibleChanged = !isPartial || this.expanded || !this.toolDefinition;
		this.preserveExpandedEditCall = !isPartial && !result.isError && this.toolName === "edit" && this.expanded;
		if (visibleChanged) {
			this.updateDisplay(!this.preserveExpandedEditCall);
		}
		if (!isPartial) this.releaseCompletedEditArgs();
		return visibleChanged;
	}

	markCancelled(message: string): void {
		this.updateResult({ content: [{ type: "text", text: message }], isError: true });
		this.cancelled = true;
		this.renderVersion++;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		if (!expanded) this.preserveExpandedEditCall = false;
		this.updateDisplay();
	}

	setHovered(hovered: boolean): void {
		if (this.hovered === hovered) return;
		this.hovered = hovered;
		this.renderVersion++;
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	getCardStateKey(): string {
		return `tool:${this.toolCallId}`;
	}

	getToolName(): string {
		return this.toolName;
	}

	getCardClickActionAtRow(row: number): InteractiveCardAction | undefined {
		if (row < 0 || row >= this.lastRenderedLineCount) return undefined;
		if (this.lastRenderedWidth > 0) {
			const callLineCount = this.callRendererComponent?.render(this.lastRenderedWidth).length ?? 0;
			if (row >= callLineCount && isInteractiveCard(this.resultRendererComponent)) {
				const action = resolveInteractiveCardAction(this.resultRendererComponent, row - callLineCount);
				if (action) return action;
			}
		}
		return { type: "toggle", component: this };
	}

	getChildCards(): readonly InteractiveCard[] {
		return [this.callRendererComponent, this.resultRendererComponent].filter(isInteractiveCard);
	}

	getAgentTargetAtRow(row: number): ToolExecutionAgentTarget | undefined {
		if (this.toolName !== "subagent" || row < 0 || this.lastRenderedWidth <= 0) return undefined;
		const callLines = this.callRendererComponent?.render(this.lastRenderedWidth) ?? [];
		if (row < callLines.length) return undefined;
		const resultRow = row - callLines.length;
		const result = this.resultRendererComponent as
			| (Component & { getAgentTargetAtRow?: (row: number) => SubagentRunTarget | undefined })
			| undefined;
		return result?.getAgentTargetAtRow?.(resultRow);
	}

	getRenderVersion(): number {
		const nestedVersion = [this.callRendererComponent, this.resultRendererComponent].reduce(
			(version, component) => version + (isInteractiveCard(component) ? (component.getRenderVersion?.() ?? 0) : 0),
			0,
		);
		return this.renderVersion + nestedVersion;
	}

	getExecutionStatus(): ToolExecutionStatus {
		if (this.cancelled) return "cancelled";
		if (this.result) return this.result.isError ? "error" : this.isPartial ? "running" : "success";
		return this.executionStarted ? "running" : "pending";
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	override render(width: number): string[] {
		this.lastRenderedWidth = width;
		if (this.argsPending) this.updateDisplay();
		if (this.hideComponent) {
			this.lastRenderedLineCount = 0;
			this.selfLines = undefined;
			return [];
		}

		if (this.hasRendererDefinition() && this.getRenderShell() === "self") {
			const contentLines = this.selfRenderContainer.render(width);
			this.selfRenderHeight = contentLines.length;
			if (contentLines.length === 0 && this.imageComponents.length === 0) {
				this.lastRenderedLineCount = 0;
				this.selfLines = undefined;
				return [];
			}

			if (
				!this.imageComponents.length &&
				this.selfLines?.source === contentLines &&
				this.selfLines.width === width &&
				this.selfLines.version === this.renderVersion
			)
				return this.selfLines.lines;
			const lines: string[] = contentLines.length > 0 ? [...contentLines] : [];
			for (let i = 0; i < this.imageComponents.length; i++) {
				const spacer = this.imageSpacers[i];
				if (spacer) {
					lines.push(...spacer.render(width));
				}
				const imageComponent = this.imageComponents[i];
				if (imageComponent) {
					lines.push(...imageComponent.render(width));
				}
			}
			const rendered = renderCardHover(this.renderExpansionIndicator(lines, width), width, this.hovered);
			this.lastRenderedLineCount = rendered.length;
			this.selfLines = this.imageComponents.length
				? undefined
				: { source: contentLines, lines: rendered, width, version: this.renderVersion };
			return rendered;
		}

		const rendered = renderCardHover(
			this.renderExpansionIndicator([...super.render(width)], width),
			width,
			this.hovered,
		);
		this.lastRenderedLineCount = rendered.length;
		return rendered;
	}

	private renderExpansionIndicator(lines: string[], width: number): string[] {
		if (lines.length === 0 || width <= 0) return lines;
		const indicator = theme.fg("dim", this.expanded ? uiGlyphs.expanded : uiGlyphs.collapsed);
		const indicatorWidth = visibleWidth(indicator);
		if (indicatorWidth >= width) return [truncateToWidth(indicator, width, ""), ...lines.slice(1)];
		const left = truncateToWidth(lines[0] ?? "", Math.max(1, width - indicatorWidth - 1), "…");
		const gap = " ".repeat(Math.max(1, width - visibleWidth(left) - indicatorWidth));
		return [`${left}${gap}${indicator}`, ...lines.slice(1)];
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (!this.hasRendererDefinition() || this.getRenderShell() !== "self") return super.handleMouse(event);
		if (event.y <= 0 || event.y > this.selfRenderHeight) return undefined;
		return this.selfRenderContainer.handleMouse({
			...event,
			y: event.y - 1,
			height: this.selfRenderHeight,
		});
	}

	private updateDisplay(updateCall = !this.preserveExpandedEditCall): void {
		this.argsPending = false;
		this.renderVersion++;

		let hasContent = false;
		this.hideComponent = false;
		if (this.hasRendererDefinition()) {
			const renderContainer = this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox;
			if (renderContainer instanceof Box) renderContainer.setPaddingX(this.outputPad);
			renderContainer.clear();

			const callRenderer = this.getCallRenderer();
			if (!callRenderer) {
				renderContainer.addChild(this.createResultRegion(this.createCallFallback()));
				hasContent = true;
			} else if (!updateCall && this.callRendererComponent) {
				renderContainer.addChild(this.createResultRegion(this.callRendererComponent));
				hasContent = true;
			} else {
				try {
					const component = callRenderer(this.args, theme, this.getRenderContext(this.callRendererComponent));
					this.callRendererComponent = component;
					renderContainer.addChild(this.createResultRegion(component));
					hasContent = true;
				} catch {
					this.callRendererComponent = undefined;
					renderContainer.addChild(this.createResultRegion(this.createCallFallback()));
					hasContent = true;
				}
			}

			if (this.result) {
				const collapsedError =
					this.result.isError && !this.expanded ? this.createCollapsedErrorPreview() : undefined;
				if (collapsedError) {
					renderContainer.addChild(collapsedError);
					hasContent = true;
				} else {
					const resultRenderer = this.getResultRenderer();
					if (!resultRenderer) {
						const component = this.createResultFallback();
						if (component) {
							renderContainer.addChild(this.createResultRegion(component));
							hasContent = true;
						}
					} else {
						try {
							const component = resultRenderer(
								{ content: this.result.content as any, details: this.result.details },
								{ expanded: this.expanded, isPartial: this.isPartial },
								theme,
								this.getRenderContext(this.resultRendererComponent, !updateCall),
							);
							this.resultRendererComponent = component;
							renderContainer.addChild(this.createResultRegion(component));
							hasContent = true;
						} catch {
							this.resultRendererComponent = undefined;
							const component = this.createResultFallback();
							if (component) {
								renderContainer.addChild(this.createResultRegion(component));
								hasContent = true;
							}
						}
					}
				}
			}
		} else {
			this.contentText.setPaddingX(this.outputPad);
			this.contentText.setText(this.formatToolExecution());
			hasContent = true;
		}

		const previousImages = this.imageComponents;
		const previousSources = this.imageSources;
		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		this.imageSources = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (this.result) {
			const imageBlocks = this.result.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (const img of imageBlocks) {
				if (caps.images && this.showImages && this.expanded && img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const source = { data: img.data, mimeType: img.mimeType, widthCells: this.imageWidthCells };
					const index = this.imageComponents.length;
					const previous = previousSources[index];
					const imageComponent =
						previous?.data === source.data &&
						previous.mimeType === source.mimeType &&
						previous.widthCells === source.widthCells
							? previousImages[index]
							: new Image(
									source.data,
									source.mimeType,
									{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
									{ maxWidthCells: source.widthCells },
								);
					if (source.mimeType !== "image/png") {
						ensurePngTranscoder(() => {
							this.invalidate();
							this.ui.requestRender();
						});
					}
					this.imageComponents.push(imageComponent);
					this.imageSources.push(source);
					this.addChild(imageComponent);
				}
			}
		}

		if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hideComponent = true;
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}

	private formatToolExecution(): string {
		let text = formatToolSummary({
			icon: uiGlyphs.tool,
			subject: this.toolName,
			isPartial: this.isPartial,
			isError: this.result?.isError ?? false,
			labels: { running: "正在执行", success: "已执行", error: "执行失败" },
		});
		if (!this.expanded) {
			const output = this.getTextOutput();
			return output
				? `${text}\n${theme.fg("error", output.split("\n").find((line) => line.trim()) ?? output)}`
				: text;
		}
		const content = JSON.stringify(this.args, null, 2);
		if (content) {
			text += `\n\n${content}`;
		}
		const output = this.getTextOutput();
		if (output) {
			text += `\n${output}`;
		}
		return text;
	}
}
