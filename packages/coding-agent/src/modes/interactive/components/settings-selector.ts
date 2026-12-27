import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels, type Model, type Transport } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	getCapabilities,
	Input,
	type ScrollViewScrollbar,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
	type WheelScrollLines,
} from "@earendil-works/pi-tui";
import {
	DEFAULT_HTTP_IDLE_TIMEOUT_MS,
	formatHttpIdleTimeoutMs,
	HTTP_IDLE_TIMEOUT_CHOICES,
} from "../../../core/http-dispatcher.ts";
import {
	getLystarSetting,
	getLystarSettingsForUi,
	type LystarSettingDefinition,
	type LystarSettingValue,
} from "../../../core/lystar-settings-catalog.ts";
import { SETTINGS_DEFAULTS } from "../../../core/settings-defaults.ts";
import type {
	DefaultProjectTrust,
	FullscreenExitOutput,
	MermaidRenderingMode,
	NoticeSettings,
	QuietStartup,
	SessionShareDestination,
	SettingsManager,
	TuiMode,
	WarningSettings,
} from "../../../core/settings-manager.ts";
import {
	getSelectListTheme,
	getSettingsListTheme,
	parseAutoThemeSetting,
	SYSTEM_THEME_NAME,
	type TerminalTheme,
	theme,
} from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText } from "./keybinding-hints.ts";
import { SteppedSubmenu, type SteppedSubmenuStep } from "./settings-submenu.ts";

const MODEL_PICKER_LAYOUT = { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 46 };
const SETTINGS_SUBMENU_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

const THINKING_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "关闭思考",
	minimal: "极简思考（约 1k tokens）",
	low: "低强度思考（约 2k tokens）",
	medium: "中等强度思考（约 8k tokens）",
	high: "高强度思考（约 16k tokens）",
	xhigh: "超高强度思考（约 32k tokens）",
	max: "最大强度思考",
	ultra: "极致强度思考",
};

const DEFAULT_PROJECT_TRUST_LABELS: Record<DefaultProjectTrust, string> = {
	ask: "询问",
	always: "始终信任",
	never: "不信任",
};

const DEFAULT_PROJECT_TRUST_BY_LABEL = new Map(
	Object.entries(DEFAULT_PROJECT_TRUST_LABELS).map(([value, label]) => [label, value as DefaultProjectTrust]),
);

const WARNING_SETTING_IDS = new Set(["anthropic-extra-usage"]);

export interface SettingsConfig {
	settingsManager: SettingsManager;
	autoCompact: boolean;
	steeringMode: "all" | "one-at-a-time";
	followUpMode: "all" | "one-at-a-time";
	defaultModel?: string;
	currentModel?: Model<any>;
	availableDefaultModels?: readonly Model<any>[];
	showImages?: boolean;
	imageWidthCells?: number;
	autoResizeImages?: boolean;
	blockImages?: boolean;
	enableSkillCommands?: boolean;
	transport?: Transport;
	httpIdleTimeoutMs?: number;
	thinkingLevel?: ThinkingLevel;
	availableThinkingLevels?: ThinkingLevel[];
	modelThinkingLevels?: Record<string, ThinkingLevel>;
	sessionShareDestination?: SessionShareDestination;
	currentTheme: string;
	terminalTheme: TerminalTheme;
	availableThemes: string[];
	tuiMode: TuiMode;
	fullscreenExitOutput: FullscreenExitOutput;
	fullscreenScrollbar: ScrollViewScrollbar;
	fullscreenWheelScrollLines?: WheelScrollLines;
	fullscreenCopyOnSelect?: boolean;
	warnings?: WarningSettings;
	hideThinkingBlock?: boolean;
	mermaidRenderingMode?: MermaidRenderingMode;
	showCacheMissNotices?: boolean;
	collapseChangelog?: boolean;
	enableInstallTelemetry?: boolean;
	doubleEscapeAction?: "fork" | "tree" | "none";
	treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all";
	showHardwareCursor?: boolean;
	editorPaddingX?: number;
	outputPad?: 0 | 1;
	autocompleteMaxVisible?: number;
	quietStartup?: QuietStartup;
	defaultProjectTrust?: DefaultProjectTrust;
	clearOnShrink?: boolean;
	showTerminalProgress?: boolean;
	notices?: NoticeSettings;
	showLinkUrls?: boolean;
}

export interface SettingsCallbacks {
	onShowLinkUrlsChange?: (show: boolean) => void;
	onNoticeChange?: (key: keyof NoticeSettings, shown: boolean) => void;
	onSettingChange?: (id: string, value: LystarSettingValue) => void;
	onBeforeSettingChange?: (id: string, value: LystarSettingValue) => boolean;
	onAutoCompactChange?: (enabled: boolean) => void;
	onShowImagesChange?: (enabled: boolean) => void;
	onImageWidthCellsChange?: (width: number) => void;
	onAutoResizeImagesChange?: (enabled: boolean) => void;
	onBlockImagesChange?: (blocked: boolean) => void;
	onEnableSkillCommandsChange?: (enabled: boolean) => void;
	onSteeringModeChange?: (mode: "all" | "one-at-a-time") => void;
	onFollowUpModeChange?: (mode: "all" | "one-at-a-time") => void;
	onTransportChange?: (transport: Transport) => void;
	onHttpIdleTimeoutMsChange?: (timeoutMs: number) => void;
	onModelThinkingLevelChange?: (provider: string, modelId: string, level: ThinkingLevel) => void;
	onModelThinkingLevelRemove?: (provider: string, modelId: string) => void;
	onThemeChange?: (theme: string) => void;
	onSessionShareDestinationChange?: (destination: SessionShareDestination) => void;
	onThemePreview?: (theme: string) => void;
	onHideThinkingBlockChange?: (hidden: boolean) => void;
	onMermaidRenderingModeChange?: (mode: MermaidRenderingMode) => void;
	onShowCacheMissNoticesChange?: (shown: boolean) => void;
	onCollapseChangelogChange?: (collapsed: boolean) => void;
	onEnableInstallTelemetryChange?: (enabled: boolean) => void;
	onDoubleEscapeActionChange?: (action: "fork" | "tree" | "none") => void;
	onTreeFilterModeChange?: (mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all") => void;
	onShowHardwareCursorChange?: (enabled: boolean) => void;
	onEditorPaddingXChange?: (padding: number) => void;
	onOutputPadChange?: (padding: 0 | 1) => void;
	onAutocompleteMaxVisibleChange?: (maxVisible: number) => void;
	onQuietStartupChange?: (quiet: QuietStartup) => void;
	onDefaultProjectTrustChange?: (defaultProjectTrust: DefaultProjectTrust) => void;
	onClearOnShrinkChange?: (enabled: boolean) => void;
	onShowTerminalProgressChange?: (enabled: boolean) => void;
	onTuiModeChange?: (mode: TuiMode) => void;
	onFullscreenExitOutputChange?: (output: FullscreenExitOutput) => void;
	onFullscreenScrollbarChange?: (mode: ScrollViewScrollbar) => void;
	onFullscreenWheelScrollLinesChange?: (lines: WheelScrollLines) => void;
	onFullscreenCopyOnSelectChange?: (enabled: boolean) => void;
	onWarningsChange?: (warnings: WarningSettings) => void;
	onCancel: () => void;
}

class SelectSubmenu extends Container {
	private selectList: SelectList;

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		onSelect: (value: string) => void,
		onCancel: () => void,
		onSelectionChange?: (value: string) => void,
	) {
		super();
		this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
		if (description) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("muted", description), 0, 0));
		}
		this.addChild(new Spacer(1));
		this.selectList = new SelectList(
			options,
			Math.min(options.length, 10),
			getSelectListTheme(),
			SETTINGS_SUBMENU_SELECT_LIST_LAYOUT,
		);
		const currentIndex = options.findIndex((option) => option.value === currentValue);
		if (currentIndex !== -1) this.selectList.setSelectedIndex(currentIndex);
		this.selectList.onSelect = (item) => onSelect(item.value);
		this.selectList.onCancel = onCancel;
		if (onSelectionChange) this.selectList.onSelectionChange = (item) => onSelectionChange(item.value);
		this.addChild(this.selectList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  Enter 选择 · Esc 返回"), 0, 0));
	}

	handleInput(data: string): void {
		this.selectList.handleInput(data);
	}
}

class ValueInputSubmenu implements Component {
	private readonly input: Input;
	private readonly setting: LystarSettingDefinition;
	private readonly onSelect: (value: LystarSettingValue) => boolean;
	private error?: string;

	constructor(
		setting: LystarSettingDefinition,
		currentValue: LystarSettingValue,
		onSelect: (value: LystarSettingValue) => boolean,
		onCancel: () => void,
	) {
		this.setting = setting;
		this.onSelect = onSelect;
		this.input = new Input("值：");
		this.input.setValue(String(currentValue));
		this.input.onEscape = onCancel;
		this.input.onSubmit = (raw) => {
			try {
				const value = parseInputValue(this.setting, raw);
				if (this.onSelect(value)) return;
				this.error = "当前状态不允许修改该设置";
			} catch (error) {
				this.error = error instanceof Error ? error.message : String(error);
			}
		};
	}

	render(width: number): string[] {
		const lines = [
			theme.bold(theme.fg("accent", this.setting.label)),
			"",
			theme.fg("muted", this.setting.description),
			...(this.setting.range
				? [theme.fg("muted", `允许范围：${this.setting.range.min} - ${this.setting.range.max}`)]
				: []),
			"",
			...this.input.render(width),
		];
		if (this.error) lines.push(theme.fg("error", this.error));
		lines.push("", theme.fg("dim", "  Enter 保存 · Esc 返回"));
		return lines;
	}

	invalidate(): void {}

	handleInput(data: string): void {
		this.input.handleInput(data);
	}
}

function parseInputValue(setting: LystarSettingDefinition, raw: string): LystarSettingValue {
	if (setting.kind === "integer") {
		if (!/^(?:0|[1-9]\d*)$/.test(raw)) throw new Error("请输入非负整数");
		const value = Number(raw);
		if (!Number.isSafeInteger(value)) throw new Error("整数超出安全范围");
		return value;
	}
	return raw;
}

function serializeValue(value: LystarSettingValue): string {
	return String(value);
}

function parseChoiceValue(setting: LystarSettingDefinition, value: string): LystarSettingValue {
	if (setting.kind === "boolean") return value === "true";
	if (setting.kind === "integer") return Number(value);
	return setting.options?.find((option) => String(option) === value) ?? value;
}

function themeItems(availableThemes: string[], currentTheme?: string): SelectItem[] {
	return availableThemes.map((name) => ({
		value: name,
		label: currentTheme === undefined ? name : `${name === currentTheme ? "✓ " : "  "}${name}`,
	}));
}

interface ToggleSetting<K extends string> {
	key: K;
	label: string;
	description: string;
}

const WARNING_TOGGLES: readonly ToggleSetting<keyof WarningSettings>[] = [
	{
		key: "anthropicExtraUsage",
		label: "Anthropic extra usage",
		description: "Warn when Anthropic subscription auth may use paid extra usage",
	},
];

const NOTICE_TOGGLES: readonly ToggleSetting<keyof NoticeSettings>[] = [
	{
		key: "cacheMisses",
		label: "Cache misses",
		description: "Show a notice when a response re-bills a significant part of the prompt cache",
	},
	{
		key: "cacheWarming",
		label: "Cache warming",
		description: "Show the cost of cache warming requests",
	},
	{
		key: "compactionCosts",
		label: "Compaction costs",
		description: "Show the cost of compactions and branch summaries",
	},
	{
		key: "reasoningDrops",
		label: "Reasoning drops",
		description: "Show a notice when a provider drops reasoning items from a request",
	},
];

/**
 * A submenu of true/false settings that are stored together in one settings object, such as `warnings`.
 */
class ToggleSettingsSubmenu<K extends string> extends Container {
	private settingsList: SettingsList;

	constructor(
		toggles: readonly ToggleSetting<K>[],
		values: Partial<Record<K, boolean>>,
		defaults: Record<K, boolean>,
		onChange: (key: K, value: boolean) => void,
		onCancel: () => void,
	) {
		super();

		const items: SettingItem[] = toggles.map((toggle) => ({
			id: toggle.key,
			label: toggle.label,
			description: toggle.description,
			currentValue: (values[toggle.key] ?? defaults[toggle.key]) ? "true" : "false",
			values: ["true", "false"],
		}));

		this.settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			// Item ids are the toggle keys.
			(id, newValue) => onChange(id as K, newValue === "true"),
			onCancel,
		);

		this.addChild(this.settingsList);
	}

	handleInput(data: string): void {
		this.settingsList.handleInput(data);
	}
}

const CLEAR_OVERRIDE_VALUE = "__clear__";

function modelSettingKey(model: Model<any>): string {
	return `${model.provider}/${model.id}`;
}

function modelDisplayLabel(model: Model<any>): string {
	return `${model.id} [${model.provider}]`;
}

function modelThinkingOverridesSummary(overrides: Record<string, ThinkingLevel>): string {
	const count = Object.keys(overrides).length;
	if (count === 0) return "none";
	return `${count} configured`;
}

function modelItemLabel(model: Model<any>): string {
	return `${model.id} ${theme.fg("muted", `[${model.provider}]`)}`;
}

const AUTOMATIC_THEME_VALUE = "/";

/** The system theme comes first, then automatic mode, then the remaining themes. */
function singleModeThemeItems(availableThemes: string[], currentTheme: string): SelectItem[] {
	const items = themeItems(availableThemes, currentTheme);
	const systemIndex = items.findIndex((item) => item.value === SYSTEM_THEME_NAME);
	if (systemIndex !== -1) items.splice(systemIndex, 1);
	return [
		{ value: AUTOMATIC_THEME_VALUE, label: "自动", description: "根据终端浅色或深色外观切换主题" },
		...themeItems(availableThemes, currentTheme),
	];
}

function preferredTheme(availableThemes: string[], preferred: string | undefined, fallback: string): string {
	if (preferred && availableThemes.includes(preferred)) return preferred;
	if (availableThemes.includes(fallback)) return fallback;
	return availableThemes[0] ?? fallback;
}

function defaultAutomaticThemes(
	currentThemeSetting: string,
	availableThemes: string[],
): { lightTheme: string; darkTheme: string } {
	const autoTheme = parseAutoThemeSetting(currentThemeSetting);
	if (autoTheme) return autoTheme;
	const fixedTheme = currentThemeSetting.includes("/") ? undefined : currentThemeSetting;
	const themeName = preferredTheme(availableThemes, fixedTheme, "dark");

	return { lightTheme: themeName, darkTheme: themeName };
}

class ThemeSubmenu extends Container {
	private inputComponent: Component | undefined;
	private readonly currentThemeSetting: string;
	private readonly terminalTheme: TerminalTheme;
	private readonly availableThemes: string[];
	private readonly onPreview: (theme: string) => void;
	private readonly onDone: (selectedValue?: string) => void;
	private mode: "single" | "automatic";
	private singleTheme: string;
	private lightTheme: string;
	private darkTheme: string;

	constructor(
		currentThemeSetting: string,
		terminalTheme: TerminalTheme,
		availableThemes: string[],
		onPreview: (theme: string) => void,
		onDone: (selectedValue?: string) => void,
	) {
		super();
		this.currentThemeSetting = currentThemeSetting;
		this.terminalTheme = terminalTheme;
		this.availableThemes = availableThemes;
		this.onPreview = onPreview;
		this.onDone = onDone;
		const autoTheme = parseAutoThemeSetting(currentThemeSetting);
		const automaticThemes = defaultAutomaticThemes(currentThemeSetting, availableThemes);
		const fixedTheme = autoTheme || currentThemeSetting.includes("/") ? undefined : currentThemeSetting;
		this.mode = autoTheme ? "automatic" : "single";
		this.lightTheme = automaticThemes.lightTheme;
		this.darkTheme = automaticThemes.darkTheme;
		this.singleTheme = preferredTheme(
			availableThemes,
			fixedTheme ?? (autoTheme ? this.getActiveAutomaticTheme() : undefined),
			SYSTEM_THEME_NAME,
		);
		if (this.mode === "automatic") this.showAutomaticMenu();
		else this.showSingleMenu();
	}

	handleInput(data: string): void {
		this.inputComponent?.handleInput?.(data);
	}

	private setContent(component: Component, inputComponent: Component = component): void {
		this.clear();
		this.addChild(component);
		this.inputComponent = inputComponent;
	}

	private showSingleMenu(): void {
		this.mode = "single";
		this.setContent(
			new SelectSubmenu(
				"主题",
				"选择主题，或使用“自动”跟随终端外观。",
				singleModeThemeItems(this.availableThemes, this.singleTheme),
				this.singleTheme,
				(value) => {
					if (value === AUTOMATIC_THEME_VALUE) {
						this.mode = "automatic";
						this.onPreview(this.getThemeSetting());
						this.showAutomaticMenu();
						return;
					}
					this.singleTheme = value;
					this.onDone(value);
				},
				() => this.cancel(),
				(value) => this.onPreview(value === AUTOMATIC_THEME_VALUE ? this.getAutomaticThemeSetting() : value),
			),
		);
	}

	private showAutomaticMenu(): void {
		this.mode = "automatic";
		const content = new Container();
		content.addChild(new Text(theme.bold(theme.fg("accent", "自动主题")), 0, 0));
		content.addChild(new Spacer(1));
		content.addChild(new Text(theme.fg("muted", "分别选择终端浅色和深色外观使用的主题。"), 0, 0));
		content.addChild(new Spacer(1));
		const items: SettingItem[] = [
			{
				id: "light-theme",
				label: "浅色主题",
				description: "终端为浅色外观时使用的主题",
				currentValue: this.lightTheme,
				submenu: (currentValue, done) =>
					this.createThemeSelect("浅色主题", currentValue, done, (value) => {
						this.lightTheme = value;
						this.onPreview(this.getThemeSetting());
						done(value);
					}),
			},
			{
				id: "dark-theme",
				label: "深色主题",
				description: "终端为深色外观时使用的主题",
				currentValue: this.darkTheme,
				submenu: (currentValue, done) =>
					this.createThemeSelect("深色主题", currentValue, done, (value) => {
						this.darkTheme = value;
						this.onPreview(this.getThemeSetting());
						done(value);
					}),
			},
			{
				id: "apply",
				label: "应用",
				description: "保存主题设置并返回",
				currentValue: "保存并返回",
				values: ["保存并返回"],
			},
			{
				id: "single-mode",
				label: "主题模式",
				description: "切换为固定主题",
				currentValue: "使用固定主题",
				values: ["使用固定主题"],
			},
		];
		const settingsList = new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id) => {
				if (id === "single-mode") {
					this.mode = "single";
					this.singleTheme = this.getActiveAutomaticTheme();
					this.onPreview(this.singleTheme);
					this.showSingleMenu();
				} else if (id === "apply") {
					this.onDone(this.getAutomaticThemeSetting());
				}
			},
			() => this.cancel(),
		);
		content.addChild(settingsList);
		this.setContent(content, settingsList);
	}

	private createThemeSelect(
		title: string,
		currentValue: string,
		done: (selectedValue?: string) => void,
		onSelect: (value: string) => void,
	): SelectSubmenu {
		return new SelectSubmenu(
			title,
			"选择主题",
			themeItems(this.availableThemes, currentValue),
			currentValue,
			onSelect,
			() => {
				this.onPreview(this.getThemeSetting());
				done();
			},
			(value) => this.onPreview(value),
		);
	}

	private getThemeSetting(): string {
		return this.mode === "automatic" ? this.getAutomaticThemeSetting() : this.singleTheme;
	}

	private getActiveAutomaticTheme(): string {
		return this.terminalTheme === "light" ? this.lightTheme : this.darkTheme;
	}

	private getAutomaticThemeSetting(): string {
		return `${this.lightTheme}/${this.darkTheme}`;
	}

	private cancel(): void {
		this.onPreview(this.currentThemeSetting);
		this.onDone();
	}
}

export class SettingsSelectorComponent extends Container {
	private readonly settingsList: SettingsList;
	private readonly values = new Map<string, LystarSettingValue>();
	private readonly config: SettingsConfig;
	private readonly callbacks: SettingsCallbacks;

	constructor(config: SettingsConfig, callbacks: SettingsCallbacks) {
		super();
		this.config = config;
		this.callbacks = callbacks;
		for (const setting of getLystarSettingsForUi()) this.values.set(setting.id, setting.get(config.settingsManager));
		this.values.set("autocompact", config.autoCompact);
		this.values.set("steering-mode", config.steeringMode);
		this.values.set("follow-up-mode", config.followUpMode);
		this.values.set("theme", config.currentTheme);
		this.values.set("tui-mode", config.tuiMode);
		this.values.set("fullscreen-exit-output", config.fullscreenExitOutput);
		this.values.set("fullscreen-scrollbar", config.fullscreenScrollbar);

		const supportsImages = getCapabilities().images;
		const followUpKey = keyDisplayText("app.message.followUp");
		const cycleThinkingKey = keyDisplayText("app.thinking.cycle");
		let currentWarnings = { ...config.warnings };
		let currentNotices = { ...config.notices };
		const currentModelThinkingLevels = { ...config.modelThinkingLevels };
		const availableDefaultModels = config.availableDefaultModels ?? [];
		const defaultModelByValue = new Map(availableDefaultModels.map((model) => [modelSettingKey(model), model]));
		const currentDefaultModelKey = defaultModelByValue.has(config.defaultModel ?? "")
			? config.defaultModel
			: undefined;
		const currentModelKey = config.currentModel ? modelSettingKey(config.currentModel) : undefined;

		const items: SettingItem[] = [
			{
				id: "autocompact",
				label: "Auto-compact",
				description: "Automatically compact context when it gets too large",
				currentValue: config.autoCompact ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "steering-mode",
				label: "Steering mode",
				description:
					"Enter while streaming queues steering messages. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.",
				currentValue: config.steeringMode,
				values: ["one-at-a-time", "all"],
			},
			{
				id: "follow-up-mode",
				label: "Follow-up mode",
				description: `${followUpKey} queues follow-up messages until agent stops. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.`,
				currentValue: config.followUpMode,
				values: ["one-at-a-time", "all"],
			},
			{
				id: "transport",
				label: "Transport",
				description: "Preferred transport for providers that support multiple transports",
				currentValue: config.transport ?? "auto",
				values: ["sse", "websocket", "websocket-cached", "auto"],
			},
			{
				id: "share-destination",
				label: "Session share destination",
				description:
					"Where to upload sessions with /share (auto prefers Radius when authenticated, otherwise GitHub Gist)",
				currentValue: config.sessionShareDestination ?? "auto",
				values: ["auto", "gist", "radius"],
			},
			{
				id: "http-idle-timeout",
				label: "HTTP idle timeout",
				description:
					"Maximum idle gap while waiting for HTTP headers or body chunks. Disable for local models that pause longer than five minutes.",
				currentValue: formatHttpIdleTimeoutMs(config.httpIdleTimeoutMs ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS),
				values: HTTP_IDLE_TIMEOUT_CHOICES.map((choice) => choice.label),
			},
			{
				id: "hide-thinking",
				label: "Hide thinking",
				description: "Hide thinking blocks in assistant responses",
				currentValue: config.hideThinkingBlock ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "mermaid-rendering",
				label: "Mermaid diagrams",
				description: "Render Mermaid code blocks as Unicode diagrams",
				currentValue: config.mermaidRenderingMode ?? "off",
				values: ["off", "final", "streaming"],
			},
			{
				id: "show-link-urls",
				label: "Show link URLs",
				description: "Print link targets after link text, also when the terminal makes links clickable",
				currentValue: config.showLinkUrls ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "collapse-changelog",
				label: "Collapse changelog",
				description: "Show condensed changelog after updates",
				currentValue: config.collapseChangelog ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "quiet-startup",
				label: "Quiet startup",
				description: "Disable verbose printing at startup (header: keep only the startup header)",
				currentValue: String(config.quietStartup),
				values: ["true", "header", "false"],
			},
			{
				id: "default-project-trust",
				label: "Default project trust",
				description: "Fallback behavior when no extension or saved trust decision decides project trust",
				currentValue: DEFAULT_PROJECT_TRUST_LABELS[config.defaultProjectTrust ?? "ask"],
				values: Object.values(DEFAULT_PROJECT_TRUST_LABELS),
			},
			{
				id: "double-escape-action",
				label: "Double-escape action",
				description: "Action when pressing Escape twice with empty editor",
				currentValue: config.doubleEscapeAction ?? "tree",
				values: ["tree", "fork", "none"],
			},
			{
				id: "tree-filter-mode",
				label: "Tree filter mode",
				description: "Default filter when opening /tree",
				currentValue: config.treeFilterMode ?? "default",
				values: ["default", "no-tools", "user-only", "labeled-only", "all"],
			},
			{
				id: "warnings",
				label: "Warnings",
				description: "Enable or disable individual warnings",
				currentValue: "configure",
				submenu: (_currentValue, done) =>
					new ToggleSettingsSubmenu(
						WARNING_TOGGLES,
						currentWarnings,
						SETTINGS_DEFAULTS.warnings,
						(key, value) => {
							currentWarnings = { ...currentWarnings, [key]: value };
							callbacks.onWarningsChange?.(currentWarnings);
						},
						() => done(),
					),
			},
			{
				id: "notices",
				label: "Notices",
				description: "Notices about cache misses, cache warming, compaction costs and dropped reasoning",
				currentValue: "configure",
				submenu: (_currentValue, done) =>
					new ToggleSettingsSubmenu(
						NOTICE_TOGGLES,
						currentNotices,
						SETTINGS_DEFAULTS.notices,
						(key, shown) => {
							currentNotices = { ...currentNotices, [key]: shown };
							callbacks.onNoticeChange?.(key, shown);
						},
						() => done(),
					),
			},
			{
				id: "model-thinking",
				label: "Default thinking level per model",
				description: `Override the default thinking level for specific models. ${cycleThinkingKey} cycles in-session.`,
				currentValue: modelThinkingOverridesSummary(currentModelThinkingLevels),
				submenu: (_currentValue, done) => {
					const steps: SteppedSubmenuStep[] = [
						{
							key: "model",
							title: "Per-Model Thinking Level",
							description: "Select a model to configure",
							options: () => {
								const sorted = [...availableDefaultModels].sort((a, b) => {
									const aKey = modelSettingKey(a);
									const bKey = modelSettingKey(b);
									if (aKey === currentModelKey) return -1;
									if (bKey === currentModelKey) return 1;
									if (aKey === currentDefaultModelKey) return -1;
									if (bKey === currentDefaultModelKey) return 1;
									return a.provider.localeCompare(b.provider);
								});
								const items: SelectItem[] = sorted.map((model) => {
									const key = modelSettingKey(model);
									const override = currentModelThinkingLevels[key];
									return {
										value: key,
										label: modelItemLabel(model),
										description: override ?? undefined,
									};
								});
								if (items.length === 0) {
									items.push({
										value: "__none__",
										label: "No models available",
										description: "Log in to a provider or configure an API key first",
									});
								}
								return items;
							},
							preselect: () => currentModelKey ?? currentDefaultModelKey,
							searchable: true,
							layout: MODEL_PICKER_LAYOUT,
						},
						{
							key: "level",
							title: (ctx) => {
								const m = defaultModelByValue.get(ctx.model);
								return `Thinking Level for ${m ? modelDisplayLabel(m) : ctx.model}`;
							},
							description: "Select default thinking level for this model",
							options: (ctx) => {
								const model = defaultModelByValue.get(ctx.model);
								if (!model) return [];
								const levels = (
									model.reasoning ? getSupportedThinkingLevels(model) : ["off"]
								) as ThinkingLevel[];
								const activeLevel = currentModelThinkingLevels[ctx.model];
								const items: SelectItem[] = levels.map((level) => ({
									value: level,
									label: `${level === activeLevel ? "✓ " : "  "}${level}`,
									description: THINKING_DESCRIPTIONS[level],
								}));
								if (currentModelThinkingLevels[ctx.model] !== undefined) {
									items.push({
										value: CLEAR_OVERRIDE_VALUE,
										label: "  (clear override)",
										description: `Revert to global default (${config.thinkingLevel})`,
									});
								}
								return items;
							},
							preselect: (ctx) => currentModelThinkingLevels[ctx.model],
						},
					];

					const summary = () => modelThinkingOverridesSummary(currentModelThinkingLevels);

					return new SteppedSubmenu(
						steps,
						(selections) => {
							const model = defaultModelByValue.get(selections.model);
							if (!model) return;
							if (selections.level === CLEAR_OVERRIDE_VALUE) {
								callbacks.onModelThinkingLevelRemove?.(model.provider, model.id);
								delete currentModelThinkingLevels[selections.model];
							} else {
								callbacks.onModelThinkingLevelChange?.(
									model.provider,
									model.id,
									selections.level as ThinkingLevel,
								);
								currentModelThinkingLevels[selections.model] = selections.level as ThinkingLevel;
							}
						},
						() => {
							done(summary());
						},
						{ loop: true },
					);
				},
			},
			{
				id: "tui-mode",
				label: "TUI mode",
				description: "Interface layout; regular mode uses the terminal's normal scrollback",
				currentValue: config.tuiMode,
				values: ["regular", "fullscreen"],
			},
			{
				id: "fullscreen-exit-output",
				label: "Fullscreen exit output",
				description: "Print the transcript or only a session resume hint when exiting fullscreen mode",
				currentValue: config.fullscreenExitOutput,
				values: ["transcript", "resume-hint"],
			},
			{
				id: "fullscreen-scrollbar",
				label: "Fullscreen scrollbar",
				description: "Scrollbar behavior in fullscreen mode; has no effect in regular mode",
				currentValue: config.fullscreenScrollbar,
				values: ["auto", "always", "hidden"],
			},
			{
				id: "fullscreen-copy-on-select",
				label: "Fullscreen copy on select",
				description: `Automatically copy selected text in fullscreen mode; disable to copy selections with ${keyDisplayText("app.message.copy")}`,
				currentValue: config.fullscreenCopyOnSelect ? "true" : "false",
				values: ["true", "false"],
			},
			{
				id: "fullscreen-wheel-scroll-lines",
				label: "Fullscreen wheel scrolling",
				description:
					"Lines per mouse-wheel event in fullscreen mode; 'auto' speeds up fast wheel spins where the terminal does not",
				currentValue: String(config.fullscreenWheelScrollLines),
				values: [
					"auto",
					...[...new Set([1, 2, 3, 5, 10, config.fullscreenWheelScrollLines])]
						.filter((lines): lines is number => typeof lines === "number")
						.sort((a, b) => a - b)
						.map(String),
				],
			},
			{
				id: "theme",
				label: "Theme",
				description: "Color theme for the interface",
				currentValue: config.currentTheme,
				submenu: (currentValue, done) =>
					new ThemeSubmenu(
						currentValue,
						config.terminalTheme,
						config.availableThemes,
						(themeName) => callbacks.onThemePreview?.(themeName),
						done,
					),
			},
		];

		// Only show image toggle if terminal supports it
		if (supportsImages) {
			// Insert after autocompact
			items.splice(1, 0, {
				id: "show-images",
				label: "Show images",
				description: "Render images inline in terminal",
				currentValue: config.showImages ? "true" : "false",
				values: ["true", "false"],
			});
			items.splice(2, 0, {
				id: "image-width-cells",
				label: "Image width",
				description: "Preferred inline image width in terminal cells",
				currentValue: String(config.imageWidthCells),
				values: ["60", "80", "120"],
			});
		}

		// Image auto-resize toggle (always available, affects both attached and read images)
		items.splice(supportsImages ? 3 : 1, 0, {
			id: "auto-resize-images",
			label: "Auto-resize images",
			description: "Resize large images to 2000x2000 max for better model compatibility",
			currentValue: config.autoResizeImages ? "true" : "false",
			values: ["true", "false"],
		});

		// Block images toggle (always available, insert after auto-resize-images)
		const autoResizeIndex = items.findIndex((item) => item.id === "auto-resize-images");
		items.splice(autoResizeIndex + 1, 0, {
			id: "block-images",
			label: "Block images",
			description: "Prevent images from being sent to LLM providers",
			currentValue: config.blockImages ? "true" : "false",
			values: ["true", "false"],
		});

		// Skill commands toggle (insert after block-images)
		const blockImagesIndex = items.findIndex((item) => item.id === "block-images");
		items.splice(blockImagesIndex + 1, 0, {
			id: "skill-commands",
			label: "Skill commands",
			description: "Register skills as /skill:name commands",
			currentValue: config.enableSkillCommands ? "true" : "false",
			values: ["true", "false"],
		});

		// Hardware cursor toggle (insert after skill-commands)
		const skillCommandsIndex = items.findIndex((item) => item.id === "skill-commands");
		items.splice(skillCommandsIndex + 1, 0, {
			id: "show-hardware-cursor",
			label: "Show hardware cursor",
			description: "Use the terminal cursor instead of Pi's drawn cursor",
			currentValue: config.showHardwareCursor ? "true" : "false",
			values: ["true", "false"],
		});

		// Editor padding toggle (insert after show-hardware-cursor)
		const hardwareCursorIndex = items.findIndex((item) => item.id === "show-hardware-cursor");
		items.splice(hardwareCursorIndex + 1, 0, {
			id: "editor-padding",
			label: "Editor padding",
			description: "Horizontal padding for input editor (0-3)",
			currentValue: String(config.editorPaddingX),
			values: ["0", "1", "2", "3"],
		});

		// Output padding toggle (insert after editor-padding)
		const editorPaddingIndex = items.findIndex((item) => item.id === "editor-padding");
		items.splice(editorPaddingIndex + 1, 0, {
			id: "output-padding",
			label: "Output padding",
			description: "Horizontal padding for messages, tool output, and command output",
			currentValue: String(config.outputPad),
			values: ["0", "1"],
		});

		// Autocomplete max visible toggle (insert after output-padding)
		const outputPaddingIndex = items.findIndex((item) => item.id === "output-padding");
		items.splice(outputPaddingIndex + 1, 0, {
			id: "autocomplete-max-visible",
			label: "Autocomplete max items",
			description: "Max visible items in autocomplete dropdown (3-20)",
			currentValue: String(config.autocompleteMaxVisible),
			values: ["3", "5", "7", "10", "15", "20"],
		});

		// Clear on shrink toggle (insert after autocomplete-max-visible)
		const autocompleteIndex = items.findIndex((item) => item.id === "autocomplete-max-visible");
		items.splice(autocompleteIndex + 1, 0, {
			id: "clear-on-shrink",
			label: "Clear on shrink",
			description: "Clear empty rows when content shrinks (may cause flicker)",
			currentValue: config.clearOnShrink ? "true" : "false",
			values: ["true", "false"],
		});

		// Terminal progress toggle (insert after clear-on-shrink)
		const clearOnShrinkIndex = items.findIndex((item) => item.id === "clear-on-shrink");
		items.splice(clearOnShrinkIndex + 1, 0, {
			id: "terminal-progress",
			label: "Terminal progress",
			description: "Show OSC 9;4 progress indicators in the terminal tab bar",
			currentValue: config.showTerminalProgress ? "true" : "false",
			values: ["true", "false"],
		});

		const catalogItems = this.createItems();
		const catalogItemsById = new Map(catalogItems.map((item) => [item.id, item]));
		for (let i = 0; i < items.length; i++) {
			const catalogItem = catalogItemsById.get(items[i]!.id);
			if (catalogItem) items[i] = catalogItem;
		}
		for (const catalogItem of catalogItems) {
			if (!items.some((item) => item.id === catalogItem.id)) items.push(catalogItem);
		}

		// Add borders
		this.addChild(new DynamicBorder());
		this.settingsList = new SettingsList(
			items,
			10,
			getSettingsListTheme(),
			(id, newValue) => {
				if (getLystarSetting(id)) this.changeSetting(id, newValue);
				switch (id) {
					case "autocompact":
						callbacks.onAutoCompactChange?.(newValue === "true");
						break;
					case "show-images":
						callbacks.onShowImagesChange?.(newValue === "true");
						break;
					case "image-width-cells":
						callbacks.onImageWidthCellsChange?.(parseInt(newValue, 10));
						break;
					case "auto-resize-images":
						callbacks.onAutoResizeImagesChange?.(newValue === "true");
						break;
					case "block-images":
						callbacks.onBlockImagesChange?.(newValue === "true");
						break;
					case "skill-commands":
						callbacks.onEnableSkillCommandsChange?.(newValue === "true");
						break;
					case "steering-mode":
						callbacks.onSteeringModeChange?.(newValue as "all" | "one-at-a-time");
						break;
					case "follow-up-mode":
						callbacks.onFollowUpModeChange?.(newValue as "all" | "one-at-a-time");
						break;
					case "transport":
						callbacks.onTransportChange?.(newValue as Transport);
						break;
					case "share-destination":
						callbacks.onSessionShareDestinationChange?.(newValue as SessionShareDestination);
						break;
					case "http-idle-timeout": {
						const choice = HTTP_IDLE_TIMEOUT_CHOICES.find((item) => item.label === newValue);
						if (choice) {
							callbacks.onHttpIdleTimeoutMsChange?.(choice.timeoutMs);
						}
						break;
					}
					case "hide-thinking":
						callbacks.onHideThinkingBlockChange?.(newValue === "true");
						break;
					case "mermaid-rendering":
						callbacks.onMermaidRenderingModeChange?.(newValue as MermaidRenderingMode);
						break;
					case "cache-miss-notices":
						callbacks.onShowCacheMissNoticesChange?.(newValue === "true");
						break;
					case "show-link-urls":
						callbacks.onShowLinkUrlsChange?.(newValue === "true");
						break;
					case "collapse-changelog":
						callbacks.onCollapseChangelogChange?.(newValue === "true");
						break;
					case "quiet-startup":
						callbacks.onQuietStartupChange?.(newValue === "header" ? "header" : newValue === "true");
						break;
					case "install-telemetry":
						callbacks.onEnableInstallTelemetryChange?.(newValue === "true");
						break;
					case "default-project-trust": {
						const defaultProjectTrust = DEFAULT_PROJECT_TRUST_BY_LABEL.get(newValue);
						if (defaultProjectTrust) {
							callbacks.onDefaultProjectTrustChange?.(defaultProjectTrust);
						}
						break;
					}
					case "double-escape-action":
						callbacks.onDoubleEscapeActionChange?.(newValue as "fork" | "tree" | "none");
						break;
					case "tree-filter-mode":
						callbacks.onTreeFilterModeChange?.(
							newValue as "default" | "no-tools" | "user-only" | "labeled-only" | "all",
						);
						break;
					case "show-hardware-cursor":
						callbacks.onShowHardwareCursorChange?.(newValue === "true");
						break;
					case "editor-padding":
						callbacks.onEditorPaddingXChange?.(parseInt(newValue, 10));
						break;
					case "output-padding":
						callbacks.onOutputPadChange?.(newValue === "0" ? 0 : 1);
						break;
					case "autocomplete-max-visible":
						callbacks.onAutocompleteMaxVisibleChange?.(parseInt(newValue, 10));
						break;
					case "clear-on-shrink":
						callbacks.onClearOnShrinkChange?.(newValue === "true");
						break;
					case "terminal-progress":
						callbacks.onShowTerminalProgressChange?.(newValue === "true");
						break;
					case "tui-mode":
						callbacks.onTuiModeChange?.(newValue as TuiMode);
						break;
					case "fullscreen-exit-output":
						callbacks.onFullscreenExitOutputChange?.(newValue as FullscreenExitOutput);
						break;
					case "fullscreen-scrollbar":
						callbacks.onFullscreenScrollbarChange?.(newValue as ScrollViewScrollbar);
						break;
					case "fullscreen-copy-on-select":
						callbacks.onFullscreenCopyOnSelectChange?.(newValue === "true");
						break;
					case "fullscreen-wheel-scroll-lines":
						callbacks.onFullscreenWheelScrollLinesChange?.(newValue === "auto" ? "auto" : parseInt(newValue, 10));
						break;
					case "theme":
						callbacks.onThemeChange?.(newValue);
						break;
				}
			},
			callbacks.onCancel,
			{ enableSearch: true },
		);
		this.addChild(this.settingsList);
		this.addChild(new DynamicBorder());
	}

	getSettingsList(): SettingsList {
		return this.settingsList;
	}

	getPersistentSettingIds(): string[] {
		return getLystarSettingsForUi().map((setting) => setting.id);
	}

	private createItems(): SettingItem[] {
		const items: SettingItem[] = [];
		for (const setting of getLystarSettingsForUi()) {
			if (WARNING_SETTING_IDS.has(setting.id)) continue;
			items.push(this.createItem(setting));
		}
		const warnings = [...WARNING_SETTING_IDS]
			.map((id) => getLystarSetting(id))
			.filter((setting): setting is LystarSettingDefinition => setting !== undefined);
		if (warnings.length > 0) {
			items.splice(2, 0, {
				id: "warnings",
				label: "警告设置",
				description: "配置运行时警告。",
				currentValue: "",
				submenu: (_currentValue, done) => this.createWarningsSubmenu(warnings, () => done()),
			});
		}
		return items;
	}

	private createItem(setting: LystarSettingDefinition): SettingItem {
		const currentValue = this.currentValue(setting);
		if (setting.id === "theme") {
			return {
				id: setting.id,
				label: setting.label,
				description: setting.description,
				currentValue: serializeValue(currentValue),
				formatValue: (value) => value,
				submenu: (value, done) =>
					new ThemeSubmenu(
						value,
						this.config.terminalTheme,
						this.config.availableThemes,
						(themeName) => this.callbacks.onThemePreview?.(themeName),
						(nextValue) => {
							if (nextValue !== undefined && this.commit(setting, nextValue)) done(nextValue);
							else done();
						},
					),
			};
		}
		if (setting.kind === "integer" || setting.kind === "string") {
			return {
				id: setting.id,
				label: setting.label,
				description: setting.description,
				currentValue: serializeValue(currentValue),
				formatValue: (value) => setting.format(parseInputValue(setting, value)),
				submenu: (_value, done) =>
					new ValueInputSubmenu(
						setting,
						this.currentValue(setting),
						(value) => {
							if (!this.commit(setting, value)) return false;
							done(serializeValue(value));
							return true;
						},
						() => done(),
					),
			};
		}
		return {
			id: setting.id,
			label: setting.label,
			description: setting.description,
			currentValue: serializeValue(currentValue),
			values: (setting.options ?? []).map(serializeValue),
			formatValue: (value) => setting.format(parseChoiceValue(setting, value)),
		};
	}

	private createWarningsSubmenu(settings: readonly LystarSettingDefinition[], onCancel: () => void): Component {
		const items = settings.map((setting) => ({
			id: setting.id,
			label: setting.label,
			description: setting.description,
			currentValue: serializeValue(this.currentValue(setting)),
			values: (setting.options ?? []).map(serializeValue),
			formatValue: (value: string) => setting.format(parseChoiceValue(setting, value)),
		}));
		return new SettingsList(
			items,
			Math.min(items.length, 10),
			getSettingsListTheme(),
			(id, value) => this.changeSetting(id, value),
			onCancel,
		);
	}

	private changeSetting(id: string, rawValue: string): void {
		const setting = getLystarSetting(id);
		if (!setting) return;
		const value = parseChoiceValue(setting, rawValue);
		if (this.commit(setting, value)) return;
		this.settingsList.updateValue(id, serializeValue(this.currentValue(setting)));
	}

	private currentValue(setting: LystarSettingDefinition): LystarSettingValue {
		return this.values.get(setting.id) ?? setting.get(this.config.settingsManager);
	}

	private commit(setting: LystarSettingDefinition, value: LystarSettingValue): boolean {
		if (this.callbacks.onBeforeSettingChange?.(setting.id, value) === false) return false;
		setting.set(this.config.settingsManager, value);
		this.values.set(setting.id, value);
		this.callbacks.onSettingChange?.(setting.id, value);
		return true;
	}
}
