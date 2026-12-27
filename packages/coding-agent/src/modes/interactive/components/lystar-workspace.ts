import type { AltScreenSearchTarget, Component, ScrollViewScrollbar } from "@earendil-works/pi-tui";
import { type Container, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { t } from "../../../locales/zh-CN.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { uiGlyphs } from "../ui-glyphs.ts";

export const WORKSPACE_HEADER_SEPARATOR = "  │  ";
const FULL_HEADER_MIN_WIDTH = 100;
const MEDIUM_HEADER_MIN_WIDTH = 72;
const WORKSPACE_HEADER_SEPARATOR_GLYPH = "│";

export interface WorkspaceComponentHit {
	component: Component;
	row: number;
}

export interface WorkspaceScrollAnchor {
	component: Component;
	componentRow: number;
	viewportOffset: number;
}

interface RenderedComponentRange {
	component: Component;
	start: number;
	end: number;
}

interface RenderedComponentBlock extends RenderedComponentRange {
	index: number;
	lines: string[];
}

interface WorkspaceSearchDocument {
	width: number;
	components: Component[];
	versions: Array<number | undefined>;
	lines: string[];
	ranges: Array<{ start: number; end: number }>;
}

interface SearchComponentCacheEntry {
	width: number;
	version: number;
	lines: string[];
}

interface RenderVersionedComponent extends Component {
	getRenderVersion(): number;
}

function isRenderVersioned(component: Component): component is RenderVersionedComponent {
	return "getRenderVersion" in component && typeof component.getRenderVersion === "function";
}

export interface WorkspaceHeaderState {
	product?: string;
	path: string;
	branch?: string;
	session?: string;
	task?: string;
	context: string;
	compactContext?: string;
	contextWarning?: boolean;
}

function renderWorkspaceHeaderDivider(row: string, width: number): string {
	const divider = Array.from({ length: Math.max(1, width) }, () => "─");
	const plainRow = stripAnsi(row);
	for (let index = 0; index < plainRow.length; index++) {
		if (plainRow[index] !== WORKSPACE_HEADER_SEPARATOR_GLYPH && plainRow[index] !== "|") continue;
		const column = visibleWidth(plainRow.slice(0, index));
		if (column < divider.length) divider[column] = "┴";
	}
	return theme.fg("toolDivider", divider.join(""));
}

function renderWorkspaceHeaderPart(text: string, color: "text" | "warning"): string {
	return text
		.replaceAll("|", WORKSPACE_HEADER_SEPARATOR_GLYPH)
		.split(WORKSPACE_HEADER_SEPARATOR_GLYPH)
		.map(
			(part, index, parts) =>
				`${theme.fg(color, part)}${index < parts.length - 1 ? theme.fg("toolDivider", WORKSPACE_HEADER_SEPARATOR_GLYPH) : ""}`,
		)
		.join("");
}

export class WorkspaceHeader implements Component {
	private readonly getState: () => WorkspaceHeaderState;

	constructor(getState: () => WorkspaceHeaderState) {
		this.getState = getState;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const state = this.getState();
		const separator = theme.fg("toolDivider", WORKSPACE_HEADER_SEPARATOR);
		const separatorWidth = visibleWidth(separator);
		const product = state.product ? theme.bold(theme.fg("accent", state.product)) : undefined;
		const path = theme.fg("muted", state.path);
		const branch = state.branch ? theme.fg("text", state.branch) : undefined;
		const taskText = state.task ?? state.session;
		const task = taskText ? theme.fg("text", taskText) : undefined;
		const contextText = width >= FULL_HEADER_MIN_WIDTH ? state.context : (state.compactContext ?? state.context);
		const right = renderWorkspaceHeaderPart(contextText, state.contextWarning ? "warning" : "text");
		const rightWidth = visibleWidth(right);
		if (rightWidth + separatorWidth >= width) {
			const row = truncateToWidth(right, width, theme.fg("dim", "..."));
			return [row, renderWorkspaceHeaderDivider(row, width)];
		}

		const leftMaxWidth = Math.max(0, width - rightWidth - separatorWidth);
		const candidateParts =
			width >= FULL_HEADER_MIN_WIDTH
				? [[product, path, branch, task], [path, branch, task], [branch, task], [task], [path]]
				: width >= MEDIUM_HEADER_MIN_WIDTH
					? [[path, branch, task], [branch, task], [task], [path]]
					: [[task], [path]];
		const candidates = candidateParts
			.map((parts) => parts.filter((part): part is string => Boolean(part)).join(separator))
			.filter((candidate, index, all) => candidate && all.indexOf(candidate) === index);
		const left =
			candidates.find((candidate) => visibleWidth(candidate) <= leftMaxWidth) ??
			truncateToWidth(candidates[0] ?? "", leftMaxWidth, theme.fg("dim", "..."));
		const gap = " ".repeat(Math.max(0, width - visibleWidth(left) - separatorWidth - rightWidth));
		const row = `${left}${gap}${separator}${right}`;
		return [row, renderWorkspaceHeaderDivider(row, width)];
	}
}

export interface WorkspaceComposerInfo {
	primary: string;
	secondary?: string;
	provider?: string;
	model?: string;
	thinking?: string;
}

export interface WorkspaceComposerOptions {
	editor: Container;
	brand?: string;
	structuredEditor?: Component & {
		renderWorkspace(width: number): { body: string[]; autocomplete: string[] };
	};
	getInfo: () => WorkspaceComposerInfo;
	fullscreen: boolean;
}

export class WorkspaceComposer implements Component {
	private readonly options: WorkspaceComposerOptions;
	private fullscreen: boolean;

	constructor(options: WorkspaceComposerOptions) {
		this.options = options;
		this.fullscreen = options.fullscreen;
	}

	setFullscreen(fullscreen: boolean): void {
		this.fullscreen = fullscreen;
	}

	invalidate(): void {
		this.options.editor.invalidate();
	}

	render(width: number): readonly string[] {
		const editorWidth = this.fullscreen ? Math.max(1, width - 2) : width;
		if (!this.fullscreen || width < 4) return this.options.editor.render(editorWidth);
		const structuredEditor = this.options.structuredEditor;
		const structured =
			structuredEditor && this.options.editor.children.includes(structuredEditor)
				? structuredEditor.renderWorkspace(editorWidth)
				: undefined;
		const lines = structured ? [] : this.options.editor.render(editorWidth);
		if (!structured && lines.length === 0) return lines;

		const innerWidth = width - 2;
		const bottomBorder = structured
			? -1
			: lines.findIndex((line, index) => index > 0 && stripAnsi(line).startsWith("─"));
		const body = structured?.body ?? (bottomBorder > 0 ? lines.slice(1, bottomBorder) : lines);
		const autocomplete = structured?.autocomplete ?? (bottomBorder > 0 ? lines.slice(bottomBorder + 1) : []);
		const border = (text: string) => theme.fg("borderMuted", text);
		const visibleBody = body.length > 0 ? body : [""];
		const arrowRow = Math.floor(visibleBody.length / 2);
		const framedBody = visibleBody.map((line, index) => {
			let content = truncateToWidth(line, innerWidth, "", true);
			if (index === arrowRow && content.startsWith("  ")) {
				content = theme.fg("mdLink", `${uiGlyphs.prompt} `) + content.slice(2);
			}
			return `${border("│")}${content}${border("│")}`;
		});

		const info = this.options.getInfo();
		const secondary = truncateToWidth(info.secondary?.trim() ?? "", Math.max(0, Math.floor(innerWidth / 2)), "…");
		const secondaryLabel = secondary ? ` ${secondary} ` : "";
		const primaryWidth = Math.max(0, innerWidth - visibleWidth(secondaryLabel) - 4);
		const structuredCandidates = info.model
			? [
					[info.provider ? `${info.provider}/${info.model}` : info.model, info.thinking],
					[info.model, info.thinking],
					[info.model, info.thinking?.replace(/^思考\s*/, "")],
					[info.model],
				]
					.map((parts) => parts.filter(Boolean).join(" · "))
					.filter((candidate, index, all) => candidate && all.indexOf(candidate) === index)
			: [];
		const primarySource =
			structuredCandidates.find((candidate) => visibleWidth(candidate) <= primaryWidth) ??
			structuredCandidates.at(-1) ??
			info.primary.trim();
		const primary = truncateToWidth(primarySource, primaryWidth, "…");
		const primaryLabel = primary ? ` ${primary} ` : "";
		const dividerWidth = Math.max(0, innerWidth - visibleWidth(primaryLabel) - visibleWidth(secondaryLabel) - 2);
		const bottom = `${border("╰─")}${theme.fg("dim", primaryLabel)}${border("─".repeat(dividerWidth))}${theme.fg("dim", secondaryLabel)}${border("─╯")}`;
		const brandLabel = this.options.brand?.trim() ? ` ${this.options.brand.trim()} ` : "";
		const brandWidth = visibleWidth(brandLabel);
		const top =
			brandWidth > 0 && brandWidth + 1 <= innerWidth
				? `${border("╭")}${border("─".repeat(innerWidth - brandWidth - 1))}${theme.bold(theme.fg("mdLink", brandLabel))}${border("─╮")}`
				: `${border("╭")}${border("─".repeat(innerWidth))}${border("╮")}`;
		const framed = [top, ...framedBody, bottom];
		for (const line of autocomplete) {
			framed.push(` ${truncateToWidth(line, innerWidth, "", true)} `);
		}
		return framed;
	}
}

export interface WorkspaceOptions {
	getHeight: () => number;
	header: Container;
	topStatus?: Component;
	scrollContainers: Container[];
	bottomContainers: Component[];
	fixedBottomContainers?: Component[];
	optionalBottomPriority?: Component[];
	fullscreen: boolean;
	scrollbar?: ScrollViewScrollbar;
	scrollbarStyle?: (text: string) => string;
	horizontalPadding?: number;
}

export class LystarWorkspace implements Component {
	private readonly options: WorkspaceOptions;
	private fullscreen: boolean;
	private bottomContainersVisible = true;
	private scrollbar: ScrollViewScrollbar;
	private following = true;
	private scrollTop = 0;
	private viewportScreenTop = 0;
	private viewportHeight = 0;
	private contentRanges: RenderedComponentRange[] = [];
	private blockCache = new Map<Component, { width: number; version: number; lines: string[] }>();
	private componentInvalidationGeneration = new WeakMap<Component, number>();
	private invalidationGeneration = 0;
	private scrollComponents: Component[] = [];
	private scrollContainerSnapshots: Array<{
		children: Component[];
		length: number;
		first: Component | undefined;
		last: Component | undefined;
	}> = [];
	private historyStartIndex = 0;
	private historyEndIndex = 0;
	private jumpToTop = false;
	private hasNewerHistory = false;
	private indicatorRow = -1;
	private pendingScrollAnchor: WorkspaceScrollAnchor | undefined;
	private contentRenderWidth = 1;
	private contentPadding = 0;
	private searchDocument: WorkspaceSearchDocument | undefined;
	private searchComponentCache = new Map<Component, SearchComponentCacheEntry>();
	private searchJump: { componentIndex: number; row: number } | undefined;

	constructor(options: WorkspaceOptions) {
		this.options = options;
		this.fullscreen = options.fullscreen;
		this.scrollbar = options.scrollbar ?? "auto";
	}

	setFullscreen(fullscreen: boolean): void {
		if (this.fullscreen === fullscreen) return;
		this.fullscreen = fullscreen;
		this.resetScrollback();
	}

	/** 退出全屏并输出 transcript 时，只保留会话内容，不写入输入控件。 */
	setBottomContainersVisible(visible: boolean): void {
		this.bottomContainersVisible = visible;
	}

	invalidate(): void {
		this.options.header.invalidate();
		this.options.topStatus?.invalidate();
		for (const component of this.options.bottomContainers) component.invalidate();
		// 历史组件进入窗口时再按代刷新，避免主题切换同步重建完整会话。
		this.invalidationGeneration++;
		this.blockCache = new Map();
		this.searchDocument = undefined;
		this.searchComponentCache.clear();
	}

	setScrollbar(scrollbar: ScrollViewScrollbar): void {
		this.scrollbar = scrollbar;
	}

	isFullscreen(): boolean {
		return this.fullscreen;
	}

	isFollowing(): boolean {
		return this.following;
	}

	resetScrollback(): void {
		this.following = true;
		this.scrollTop = 0;
		this.viewportScreenTop = 0;
		this.viewportHeight = 0;
		this.contentRanges = [];
		this.scrollComponents = [];
		this.scrollContainerSnapshots = [];
		this.historyStartIndex = 0;
		this.historyEndIndex = 0;
		this.jumpToTop = false;
		this.hasNewerHistory = false;
		this.indicatorRow = -1;
		this.pendingScrollAnchor = undefined;
		this.blockCache = new Map();
		this.componentInvalidationGeneration = new WeakMap();
		this.searchDocument = undefined;
		this.searchComponentCache.clear();
		this.searchJump = undefined;
	}

	isAtTop(): boolean {
		return this.fullscreen && this.scrollTop <= 0;
	}

	captureScrollAnchor(predicate: (component: Component) => boolean = () => true): WorkspaceScrollAnchor | undefined {
		if (!this.fullscreen || this.viewportHeight <= 0) return undefined;

		if (this.jumpToTop) {
			const component = this.getScrollComponents().find(predicate);
			if (component) {
				return { component, componentRow: 0, viewportOffset: 0 };
			}
		}

		const viewportStart = this.scrollTop;
		for (const range of this.contentRanges) {
			if (!predicate(range.component) || range.end <= viewportStart) continue;
			const contentRow = Math.max(viewportStart, range.start);
			return {
				component: range.component,
				componentRow: contentRow - range.start,
				viewportOffset: contentRow - viewportStart,
			};
		}
		return undefined;
	}

	restoreScrollAnchor(anchor: WorkspaceScrollAnchor): void {
		if (!this.fullscreen) return;
		this.pendingScrollAnchor = anchor;
		this.following = false;
		this.jumpToTop = false;
	}

	scrollBy(lines: number): void {
		if (!this.fullscreen || lines === 0) return;
		const maxScrollTop = this.getMaxScrollTop();
		this.scrollTop = Math.max(0, Math.min(maxScrollTop, this.scrollTop + lines));
		this.following = !this.hasNewerHistory && this.scrollTop >= maxScrollTop;
	}

	pageUp(): void {
		this.scrollBy(-Math.max(1, this.viewportHeight - 2));
	}

	pageDown(): void {
		this.scrollBy(Math.max(1, this.viewportHeight - 2));
	}

	halfPageUp(): void {
		this.scrollBy(-Math.max(1, Math.floor(this.viewportHeight / 2)));
	}

	halfPageDown(): void {
		this.scrollBy(Math.max(1, Math.floor(this.viewportHeight / 2)));
	}

	scrollToTop(): void {
		if (!this.fullscreen) return;
		this.jumpToTop = true;
		this.scrollTop = 0;
		this.following = false;
	}

	scrollToBottom(): void {
		if (!this.fullscreen) return;
		this.jumpToTop = false;
		this.following = true;
		this.scrollTop = this.getMaxScrollTop();
	}

	getAltScreenSearchTarget(): AltScreenSearchTarget {
		return {
			getLines: () => this.getSearchDocument().lines,
			getViewport: () => {
				const document = this.getSearchDocument();
				const start = document.ranges[this.historyStartIndex]?.start ?? 0;
				return { scrollTop: start + this.scrollTop, viewportHeight: this.viewportHeight };
			},
			scrollTo: (row) => this.scrollToSearchRow(row),
			getScreenBox: () => ({
				x: this.contentPadding,
				y: this.viewportScreenTop,
				width: this.contentRenderWidth,
				height: this.viewportHeight,
			}),
		};
	}

	private getSearchComponentLines(component: Component, width: number, version: number | undefined): string[] {
		if (version === undefined) return [...component.render(width)];

		const cached = this.searchComponentCache.get(component);
		if (cached && cached.width === width && cached.version === version) return cached.lines;

		const lines = [...component.render(width)];
		this.searchComponentCache.set(component, { width, version, lines });
		return lines;
	}

	private getSearchDocument(): WorkspaceSearchDocument {
		const components = this.getScrollComponents();
		const versions = components.map((component) =>
			isRenderVersioned(component) ? component.getRenderVersion() : undefined,
		);
		const allVersioned = versions.every((version) => version !== undefined);
		const cached = this.searchDocument;
		const sameComponents =
			cached &&
			cached.width === this.contentRenderWidth &&
			cached.components.length === components.length &&
			cached.components.every((component, index) => component === components[index]);
		if (
			cached &&
			allVersioned &&
			sameComponents &&
			cached.versions.every((version, index) => version === versions[index])
		) {
			return cached;
		}

		const appendOnly =
			cached &&
			cached.width === this.contentRenderWidth &&
			cached.components.length < components.length &&
			cached.components.every((component, index) => component === components[index]) &&
			cached.versions.every((version, index) => version !== undefined && version === versions[index]);
		if (appendOnly) {
			const lines = [...cached.lines];
			const ranges = [...cached.ranges];
			for (let index = cached.components.length; index < components.length; index++) {
				const start = lines.length;
				lines.push(...this.getSearchComponentLines(components[index]!, this.contentRenderWidth, versions[index]));
				ranges.push({ start, end: lines.length });
			}
			const document = { width: this.contentRenderWidth, components: [...components], versions, lines, ranges };
			this.searchDocument = document;
			return document;
		}

		const lines: string[] = [];
		const ranges: Array<{ start: number; end: number }> = [];
		for (let index = 0; index < components.length; index++) {
			const start = lines.length;
			lines.push(...this.getSearchComponentLines(components[index]!, this.contentRenderWidth, versions[index]));
			ranges.push({ start, end: lines.length });
		}
		const activeComponents = new Set(components);
		for (const component of this.searchComponentCache.keys()) {
			if (!activeComponents.has(component)) this.searchComponentCache.delete(component);
		}
		const document = { width: this.contentRenderWidth, components: [...components], versions, lines, ranges };
		this.searchDocument = document;
		return document;
	}

	private scrollToSearchRow(row: number): void {
		const document = this.getSearchDocument();
		const targetRow = Math.max(0, Math.min(Math.max(0, document.lines.length - 1), row));
		const componentIndex = document.ranges.findIndex((range) => targetRow >= range.start && targetRow < range.end);
		if (componentIndex < 0) return;
		this.searchJump = { componentIndex, row: targetRow - document.ranges[componentIndex]!.start };
		this.following = false;
	}

	getComponentAtScreenRow(row: number): Component | undefined {
		return this.getComponentHitAtScreenRow(row)?.component;
	}

	getComponentHitAtScreenRow(row: number): WorkspaceComponentHit | undefined {
		if (!this.fullscreen || row < this.viewportScreenTop || row >= this.viewportScreenTop + this.viewportHeight) {
			return undefined;
		}
		if (row === this.indicatorRow) return undefined;
		const contentRow = this.scrollTop + row - this.viewportScreenTop;
		const range = this.contentRanges.find((item) => contentRow >= item.start && contentRow < item.end);
		return range ? { component: range.component, row: contentRow - range.start } : undefined;
	}

	isNewContentIndicatorRow(row: number): boolean {
		return row === this.indicatorRow;
	}

	render(width: number): string[] {
		const horizontalPadding = this.fullscreen
			? Math.min(this.options.horizontalPadding ?? 2, Math.max(0, Math.floor((width - 1) / 2)))
			: 0;
		const renderWidth = Math.max(1, width - horizontalPadding * 2);
		this.contentRenderWidth = renderWidth;
		this.contentPadding = horizontalPadding;
		const headerLines = this.options.header.render(renderWidth);
		const topStatusLines = this.options.topStatus?.render(renderWidth) ?? [];
		const bottomSections = this.bottomContainersVisible
			? this.options.bottomContainers.map((component) => ({
					component,
					lines: component.render(renderWidth),
				}))
			: [];
		const bottomLines = bottomSections.flatMap((section) => section.lines);

		if (!this.fullscreen) {
			const { blocks: contentBlocks, ranges } = this.renderScrollContent(renderWidth);
			const contentLines = contentBlocks.flatMap((block) => block.lines);
			this.contentRanges = ranges;
			this.viewportScreenTop = headerLines.length + topStatusLines.length;
			this.viewportHeight = contentLines.length;
			this.scrollTop = 0;
			this.indicatorRow = -1;
			return [...headerLines, ...topStatusLines, ...contentLines, ...bottomLines];
		}

		const height = Math.max(1, this.options.getHeight());
		const maxTopHeight = Math.min(topStatusLines.length > 0 && height >= 12 ? 4 : 3, Math.max(0, height - 1));
		const visibleStatus = topStatusLines.slice(0, maxTopHeight);
		const visibleHeader = headerLines.slice(0, Math.max(0, maxTopHeight - visibleStatus.length));
		const visibleTop = [...visibleHeader, ...visibleStatus];
		const maxBottomHeight = Math.max(0, height - visibleTop.length - 1);
		// 先预留输入框和快捷栏，状态与 Extension Widget 只使用剩余空间。
		const fixedComponents = new Set(this.options.fixedBottomContainers ?? []);
		const fixedHeight = bottomSections.reduce(
			(total, section) => total + (fixedComponents.has(section.component) ? section.lines.length : 0),
			0,
		);
		let visibleBottom: string[];
		if (maxBottomHeight === 0) {
			visibleBottom = [];
		} else if (fixedHeight >= maxBottomHeight) {
			let fixedBudget = maxBottomHeight;
			const fixedLineCounts = new Map<Component, number>();
			for (let index = bottomSections.length - 1; index >= 0; index--) {
				const section = bottomSections[index];
				if (!fixedComponents.has(section.component)) continue;
				const lineCount = Math.min(fixedBudget, section.lines.length);
				fixedLineCounts.set(section.component, lineCount);
				fixedBudget -= lineCount;
			}
			visibleBottom = bottomSections.flatMap((section) => {
				if (!fixedComponents.has(section.component)) return [];
				const lineCount = fixedLineCounts.get(section.component) ?? 0;
				if (lineCount === 0) return [];
				return section.component instanceof WorkspaceComposer
					? section.lines.slice(0, lineCount)
					: section.lines.slice(-lineCount);
			});
		} else {
			let optionalBudget = maxBottomHeight - fixedHeight;
			const optionalLineCounts = new Map<Component, number>();
			const optionalSections = new Map(
				bottomSections
					.filter((section) => !fixedComponents.has(section.component))
					.map((section) => [section.component, section]),
			);
			const allocationOrder: Component[] = [];
			for (const component of [
				...(this.options.optionalBottomPriority ?? []),
				...bottomSections.map((section) => section.component).reverse(),
			]) {
				if (!optionalSections.has(component) || allocationOrder.includes(component)) continue;
				allocationOrder.push(component);
			}
			for (const component of allocationOrder) {
				const section = optionalSections.get(component);
				if (!section) continue;
				const lineCount = Math.min(optionalBudget, section.lines.length);
				optionalLineCounts.set(component, lineCount);
				optionalBudget -= lineCount;
			}
			visibleBottom = bottomSections.flatMap((section) => {
				if (fixedComponents.has(section.component)) return section.lines;
				const visibleLineCount = Math.min(section.lines.length, optionalLineCounts.get(section.component) ?? 0);
				return visibleLineCount > 0 ? section.lines.slice(-visibleLineCount) : [];
			});
		}
		this.viewportHeight = Math.max(1, height - visibleTop.length - visibleBottom.length);
		this.viewportScreenTop = visibleTop.length;

		const {
			blocks: contentBlocks,
			ranges,
			height: contentHeight,
		} = this.renderScrollContent(renderWidth, this.viewportHeight);
		this.contentRanges = ranges;
		const maxScrollTop = Math.max(0, contentHeight - this.viewportHeight);
		if (this.following) {
			this.scrollTop = maxScrollTop;
		} else {
			this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScrollTop));
		}

		const viewport = this.renderViewport(contentBlocks, this.scrollTop, this.viewportHeight);
		while (viewport.length < this.viewportHeight) viewport.push("");
		this.indicatorRow = -1;
		if (!this.following && this.scrollTop < maxScrollTop && viewport.length > 0) {
			const remaining = maxScrollTop - this.scrollTop;
			viewport[viewport.length - 1] = truncateToWidth(
				theme.fg("accent", t("workspace.moreLines", { count: remaining })),
				renderWidth,
				"",
			);
			this.indicatorRow = this.viewportScreenTop + viewport.length - 1;
		}

		const padding = " ".repeat(horizontalPadding);
		const lines = [...visibleTop, ...viewport, ...visibleBottom].map(
			(line) => `${padding}${truncateToWidth(line, renderWidth, "", true)}${padding}`,
		);
		return this.renderScrollbar(lines, width, this.viewportScreenTop, this.viewportHeight, contentHeight);
	}

	private renderScrollbar(
		lines: string[],
		width: number,
		viewportTop: number,
		viewportHeight: number,
		contentHeight: number,
	): string[] {
		if (width < 2 || viewportHeight < 1 || this.scrollbar === "hidden") return lines;
		const maxScrollTop = Math.max(0, contentHeight - viewportHeight);
		if (this.scrollbar === "auto" && maxScrollTop === 0) return lines;

		const thumbSize =
			maxScrollTop === 0 ? viewportHeight : Math.max(1, Math.round(viewportHeight ** 2 / contentHeight));
		const thumbTop =
			maxScrollTop === 0 ? 0 : Math.round((this.scrollTop / maxScrollTop) * Math.max(0, viewportHeight - thumbSize));
		return lines.map((line, index) => {
			const viewportRow = index - viewportTop;
			if (viewportRow < 0 || viewportRow >= viewportHeight) return line;
			const glyph = viewportRow >= thumbTop && viewportRow < thumbTop + thumbSize ? "┃" : "│";
			const styledGlyph = this.options.scrollbarStyle?.(glyph) ?? glyph;
			const content = sliceByColumn(line, 0, width - 1, true);
			return `${content}${" ".repeat(Math.max(0, width - 1 - visibleWidth(content)))}${styledGlyph}`;
		});
	}

	private getMaxScrollTop(): number {
		const contentHeight = this.contentRanges.reduce((height, range) => Math.max(height, range.end), 0);
		return Math.max(0, contentHeight - this.viewportHeight);
	}

	private getScrollComponents(): Component[] {
		const snapshots = this.options.scrollContainers.map((container) => ({
			children: container.children,
			length: container.children.length,
			first: container.children[0],
			last: container.children.at(-1),
		}));
		const unchanged =
			snapshots.length === this.scrollContainerSnapshots.length &&
			snapshots.every((snapshot, index) => {
				const previous = this.scrollContainerSnapshots[index];
				return (
					previous !== undefined &&
					snapshot.children === previous.children &&
					snapshot.length === previous.length &&
					snapshot.first === previous.first &&
					snapshot.last === previous.last
				);
			});
		if (unchanged) return this.scrollComponents;

		// 会话尾部通常只会向 chatContainer 追加新组件。保留已有索引，避免每条消息都复制完整组件列表。
		const appendOnly =
			snapshots.length === this.scrollContainerSnapshots.length &&
			snapshots.every((snapshot, index) => {
				const previous = this.scrollContainerSnapshots[index];
				if (!previous || snapshot.children !== previous.children || snapshot.length < previous.length) return false;
				if (previous.length === 0) return true;
				return snapshot.children[previous.length - 1] === previous.last;
			});
		if (appendOnly) {
			let offset = 0;
			for (let index = 0; index < snapshots.length; index++) {
				const snapshot = snapshots[index]!;
				const previous = this.scrollContainerSnapshots[index]!;
				const appended = snapshot.children.slice(previous.length);
				if (appended.length > 0) {
					this.scrollComponents.splice(offset + previous.length, 0, ...appended);
				}
				offset += snapshot.length;
			}
			this.scrollContainerSnapshots = snapshots;
			return this.scrollComponents;
		}

		this.scrollComponents = snapshots.flatMap((snapshot) => snapshot.children);
		this.searchDocument = undefined;
		this.scrollContainerSnapshots = snapshots;
		return this.scrollComponents;
	}

	private renderScrollContent(
		width: number,
		viewportHeight?: number,
	): {
		blocks: RenderedComponentBlock[];
		ranges: RenderedComponentRange[];
		height: number;
	} {
		const components = this.getScrollComponents();
		const renderedThisPass = new Map<Component, string[]>();
		const renderComponent = (component: Component): string[] => {
			const rendered = renderedThisPass.get(component);
			if (rendered) return rendered;

			if ((this.componentInvalidationGeneration.get(component) ?? 0) < this.invalidationGeneration) {
				component.invalidate();
				this.componentInvalidationGeneration.set(component, this.invalidationGeneration);
			}

			let lines: string[];
			if (isRenderVersioned(component)) {
				const version = component.getRenderVersion();
				const cached = this.blockCache.get(component);
				if (cached && cached.width === width && cached.version === version) {
					lines = cached.lines;
				} else {
					lines = [...component.render(width)];
					this.blockCache.set(component, { width, version, lines });
				}
			} else {
				lines = [...component.render(width)];
			}
			renderedThisPass.set(component, lines);
			return lines;
		};
		const buildBlocks = (start: number, end: number) => {
			const blocks: RenderedComponentBlock[] = [];
			let height = 0;
			for (let index = start; index < end; index++) {
				const component = components[index]!;
				const lines = renderComponent(component);
				if (lines.length === 0) continue;
				const block = { component, index, start: height, end: height + lines.length, lines };
				blocks.push(block);
				height = block.end;
			}
			return { blocks, height };
		};

		if (viewportHeight === undefined) {
			const { blocks, height } = buildBlocks(0, components.length);
			return { blocks, ranges: blocks, height };
		}
		if (components.length === 0) {
			this.historyStartIndex = 0;
			this.historyEndIndex = 0;
			this.hasNewerHistory = false;
			return { blocks: [], ranges: [], height: 0 };
		}

		const bufferHeight = viewportHeight * 2;
		let start = 0;
		let end = 0;
		let jumpedToTop = false;
		let anchoredWindow: ReturnType<typeof buildBlocks> | undefined;
		const searchJump = this.searchJump;
		const pendingAnchor = this.pendingScrollAnchor;
		const anchorIndex = pendingAnchor ? components.indexOf(pendingAnchor.component) : -1;
		if (pendingAnchor && anchorIndex >= 0) {
			start = anchorIndex;
			end = anchorIndex + 1;
			let beforeHeight = renderComponent(components[anchorIndex]!).length;
			while (start > 0 && beforeHeight < bufferHeight) {
				start--;
				beforeHeight += renderComponent(components[start]!).length;
			}
			let afterHeight = renderComponent(components[anchorIndex]!).length;
			while (end < components.length && afterHeight < viewportHeight + bufferHeight) {
				afterHeight += renderComponent(components[end]!).length;
				end++;
			}
			anchoredWindow = buildBlocks(start, end);
			const anchorBlock = anchoredWindow.blocks.find((block) => block.component === pendingAnchor.component);
			this.scrollTop = anchorBlock
				? Math.max(0, anchorBlock.start + pendingAnchor.componentRow - pendingAnchor.viewportOffset)
				: 0;
			this.pendingScrollAnchor = undefined;
		} else {
			this.pendingScrollAnchor = undefined;
		}

		if (anchoredWindow) {
			// 已按组件身份定位，下面只负责裁剪缓冲区。
		} else if (searchJump) {
			start = searchJump.componentIndex;
			let beforeHeight = 0;
			while (start > 0 && beforeHeight < bufferHeight) {
				start--;
				beforeHeight += renderComponent(components[start]!).length;
			}
			const targetRow = beforeHeight + searchJump.row;
			end = searchJump.componentIndex + 1;
			let includedHeight =
				targetRow + renderComponent(components[searchJump.componentIndex]!).length - searchJump.row;
			while (end < components.length && includedHeight < targetRow + viewportHeight + bufferHeight) {
				includedHeight += renderComponent(components[end]!).length;
				end++;
			}
			this.scrollTop = Math.max(0, targetRow - Math.floor(viewportHeight / 3));
			this.searchJump = undefined;
		} else if (
			this.following ||
			this.historyEndIndex <= this.historyStartIndex ||
			this.historyEndIndex > components.length
		) {
			end = components.length;
			start = end;
			let tailHeight = 0;
			while (start > 0 && tailHeight < viewportHeight + bufferHeight) {
				start--;
				tailHeight += renderComponent(components[start]!).length;
			}
		} else if (this.jumpToTop) {
			start = 0;
			end = 0;
			let headHeight = 0;
			while (end < components.length && headHeight < viewportHeight + bufferHeight) {
				headHeight += renderComponent(components[end]!).length;
				end++;
			}
			this.scrollTop = 0;
			this.jumpToTop = false;
			jumpedToTop = true;
		} else {
			start = this.historyStartIndex;
			end = this.historyEndIndex;
			const current = buildBlocks(start, end);
			let expandedHeight = current.height;

			if (start > 0 && this.scrollTop <= bufferHeight) {
				let prependedHeight = 0;
				while (start > 0 && prependedHeight < bufferHeight) {
					start--;
					prependedHeight += renderComponent(components[start]!).length;
				}
				this.scrollTop += prependedHeight;
				expandedHeight += prependedHeight;
			}
			if (end < components.length && this.scrollTop + viewportHeight + bufferHeight >= expandedHeight) {
				let appendedHeight = 0;
				while (end < components.length && appendedHeight < bufferHeight) {
					appendedHeight += renderComponent(components[end]!).length;
					end++;
				}
			}
		}

		let { blocks, height } = anchoredWindow ?? buildBlocks(start, end);
		// 只保留视口前后缓冲区；裁掉上方块时同步重定位局部滚动坐标。
		if (!this.following && !jumpedToTop && blocks.length > 0) {
			const keepStart = Math.max(0, this.scrollTop - bufferHeight);
			const keepEnd = this.scrollTop + viewportHeight + bufferHeight;
			let first = 0;
			while (first < blocks.length - 1 && blocks[first]!.end <= keepStart) first++;
			let last = first + 1;
			while (last < blocks.length && blocks[last]!.start < keepEnd) last++;

			const removedHeight = blocks[first]!.start;
			blocks = blocks.slice(first, last).map((block) => ({
				...block,
				start: block.start - removedHeight,
				end: block.end - removedHeight,
			}));
			start = blocks[0]!.index;
			end = blocks.at(-1)!.index + 1;
			height = blocks.at(-1)!.end;
			this.scrollTop = Math.max(0, this.scrollTop - removedHeight);
		}

		this.historyStartIndex = start;
		this.historyEndIndex = end;
		this.hasNewerHistory = end < components.length;
		const retainedComponents = new Set(blocks.map((block) => block.component));
		for (const component of this.blockCache.keys()) {
			if (!retainedComponents.has(component)) this.blockCache.delete(component);
		}
		return { blocks, ranges: blocks, height };
	}

	private renderViewport(blocks: RenderedComponentBlock[], start: number, height: number): string[] {
		const end = start + height;
		const lines: string[] = [];
		for (const block of blocks) {
			if (block.end <= start) continue;
			if (block.start >= end) break;
			const from = Math.max(0, start - block.start);
			const to = Math.min(block.lines.length, end - block.start);
			lines.push(...block.lines.slice(from, to));
		}
		return lines;
	}
}
