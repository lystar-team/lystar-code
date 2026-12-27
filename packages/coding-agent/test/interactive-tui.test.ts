import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AltScreenSearchTarget, Component, Terminal, TUI } from "@earendil-works/pi-tui";
import {
	Container,
	Editor,
	getKeybindings,
	isViewportTUI,
	resetCapabilitiesCache,
	ScrollView,
	setCapabilities,
	setKeybindings,
	Text,
} from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { FullscreenExitOutput, TuiMode } from "../src/core/settings-manager.ts";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { LystarWorkspace } from "../src/modes/interactive/components/lystar-workspace.ts";
import {
	BranchSummaryStatusIndicator,
	CompactionStatusIndicator,
	RetryStatusIndicator,
	type StatusIndicator,
	type StatusIndicatorKind,
	WorkingStatusIndicator,
} from "../src/modes/interactive/components/status-indicator.ts";
import { TurnSummaryComponent } from "../src/modes/interactive/components/turn-summary.ts";
import * as externalEditor from "../src/modes/interactive/external-editor.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	InteractiveMode,
} from "../src/modes/interactive/interactive-mode.ts";
import { LystarTUI } from "../src/modes/interactive/lystar-tui.ts";
import { WheelScrollNormalizer } from "../src/modes/interactive/mouse.ts";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./test-harness.ts";

const clipboardMocks = vi.hoisted(() => ({
	copyToClipboard: vi.fn<(text: string) => Promise<void>>(),
	readClipboardText: vi.fn<() => Promise<string | null>>(),
}));

vi.mock("../src/utils/clipboard.ts", () => clipboardMocks);

class RecordingTerminal extends VirtualTerminal implements Terminal {
	readonly writes: string[] = [];
	startCount = 0;
	stopCount = 0;

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.startCount += 1;
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	override stop(): void {
		this.stopCount += 1;
		super.stop();
	}
}

class InputSink implements Component {
	readonly inputs: string[] = [];

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	render(_width: number): string[] {
		return ["editor"];
	}

	invalidate(): void {}
}

describe("createInteractiveTui", () => {
	it("selects the alternate-screen renderer only when requested", async () => {
		const mainTerminal = new RecordingTerminal();
		const mainTui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: mainTerminal,
		});
		expect(mainTui.mode).toBe("regular");
		expect(isViewportTUI(mainTui)).toBe(false);
		mainTui.start();
		await mainTerminal.waitForRender();
		expect(mainTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(false);
		mainTui.stop();

		const altTerminal = new RecordingTerminal();
		const altTui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: altTerminal,
		});
		expect(altTui.mode).toBe("fullscreen");
		expect(isViewportTUI(altTui)).toBe(true);
		altTui.start();
		await altTerminal.waitForRender();
		expect(altTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(true);
		expect(altTerminal.writes.some((write) => write.includes("\x1b[5 q"))).toBe(true);
		altTui.stop();
		expect(altTerminal.writes.some((write) => write.includes("\x1b[0 q"))).toBe(true);
	});

	it("routes LYStar workspace viewport input before the inherited viewport", async () => {
		initTheme("dark");
		const terminal = new RecordingTerminal(40, 8);
		const chat = new Container();
		for (let index = 0; index < 30; index++) chat.addChild(new Text(`line-${index}`, 0, 0));
		const header = new Container();
		header.addChild(new Text("header", 0, 0));
		const workspace = new LystarWorkspace({
			getHeight: () => terminal.rows,
			header,
			scrollContainers: [chat],
			bottomContainers: [new Text("editor", 0, 0)],
			fixedBottomContainers: [],
			fullscreen: true,
			scrollbar: "hidden",
		});
		type WorkspaceInputContext = {
			workspace: LystarWorkspace;
			renderer: ReturnType<typeof createInteractiveTui>;
			ui: TUI;
			keybindings: KeybindingsManager;
			wheelScroll: WheelScrollNormalizer;
			loadPreviousTranscriptPage: () => Promise<void>;
		};
		const handleWorkspaceInput = (
			InteractiveMode.prototype as unknown as {
				handleWorkspaceInput(this: WorkspaceInputContext, data: string): { consume: true } | undefined;
			}
		).handleWorkspaceInput;
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			workspace,
			renderer: undefined as unknown as ReturnType<typeof createInteractiveTui>,
			ui: undefined as unknown as TUI,
			keybindings: new KeybindingsManager({
				"tui.altScreen.halfPageUp": "ctrl+u",
				"tui.altScreen.halfPageDown": "ctrl+d",
			}),
			wheelScroll: new WheelScrollNormalizer(),
			loadPreviousTranscriptPage: async () => {},
		}) as WorkspaceInputContext;
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			workspaceInputHandler: (data) => handleWorkspaceInput.call(context, data),
		});
		context.renderer = renderer;
		context.ui = renderer;
		renderer.addChild(workspace);

		renderer.start();
		try {
			await terminal.waitForRender();
			expect(terminal.getViewport()[0]).toContain("header");
			expect(terminal.getViewport()[1]).toContain("line-24");

			terminal.sendInput("\x1b[<96;10;4M");
			await terminal.waitForRender();

			expect(terminal.getViewport()[1]).toContain("line-21");
			expect(workspace.isFollowing()).toBe(false);

			terminal.sendInput("\x15");
			expect(workspace.render(terminal.columns)[1]).toContain("line-18");

			terminal.sendInput("\x1b[5~");
			expect(workspace.render(terminal.columns)[1]).toContain("line-14");

			terminal.sendInput("\x04");
			expect(workspace.render(terminal.columns)[1]).toContain("line-17");

			terminal.sendInput("\x1b[6~");
			expect(workspace.render(terminal.columns)[1]).toContain("line-21");

			terminal.sendInput("\x1b[1;5H");
			expect(workspace.render(terminal.columns)[1]).toContain("line-0");

			terminal.sendInput("\x1b[1;5F");
			expect(workspace.render(terminal.columns)[1]).toContain("line-24");
			expect(workspace.isFollowing()).toBe(true);

			terminal.sendInput("\x1b[5;2~");
			expect(workspace.render(terminal.columns)[1]).toContain("line-20");

			terminal.sendInput("\x1b[1;5F");
			expect(workspace.render(terminal.columns)[1]).toContain("line-24");
		} finally {
			renderer.stop();
		}
	});

	it("keeps clickable subagent cards from leaking a mouse gesture into overlay return", async () => {
		initTheme("dark");
		const terminal = new RecordingTerminal(40, 8);
		const target = {
			agentId: "worker",
			agent: "worker",
			agentSource: "builtin" as const,
			agentScope: "user" as const,
			task: "inspect the session",
			state: "running" as const,
		};
		const card = {
			render: () => ["card"],
			invalidate: () => {},
			isExpanded: () => false,
			setExpanded: (_expanded: boolean) => {},
			getCardClickActionAtRow: () => ({ type: "openSubagent" as const, target }),
		};
		const workspace = {
			isFullscreen: () => true,
			isNewContentIndicatorRow: () => false,
			getComponentHitAtScreenRow: () => ({ component: card, row: 0 }),
		};
		let renderer: LystarTUI;
		let overlayHandle: ReturnType<LystarTUI["showOverlay"]> | undefined;
		const returnPress = "\x1b[<0;2;2M";
		const overlay = {
			focused: false,
			render: () => ["overlay"],
			invalidate: () => {},
			handleInput: (data: string) => {
				if (data === returnPress) overlayHandle?.hide();
			},
		};
		type WorkspaceInputContext = {
			workspace: typeof workspace;
			renderer: LystarTUI;
			ui: TUI;
			keybindings: KeybindingsManager;
			wheelScroll: WheelScrollNormalizer;
			loadPreviousTranscriptPage: () => Promise<void>;
			openSubagentSession: () => void;
		};
		const handleWorkspaceInput = (
			InteractiveMode.prototype as unknown as {
				handleWorkspaceInput(this: WorkspaceInputContext, data: string): { consume: true } | undefined;
			}
		).handleWorkspaceInput;
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			workspace,
			renderer: undefined as unknown as LystarTUI,
			ui: undefined as unknown as TUI,
			keybindings: new KeybindingsManager(),
			wheelScroll: new WheelScrollNormalizer(),
			loadPreviousTranscriptPage: async () => {},
			openSubagentSession: () => {
				overlayHandle = renderer.showOverlay(overlay, { row: 1, col: 1, width: 20, maxHeight: 4 });
			},
		}) as WorkspaceInputContext;
		renderer = new LystarTUI(terminal, false, undefined, {
			copyOnSelect: false,
			workspaceInputHandler: (data) => handleWorkspaceInput.call(context, data),
		});
		context.renderer = renderer;
		context.ui = renderer;
		renderer.addChild(new Text(Array.from({ length: 8 }, (_, index) => `line-${index}`).join("\n"), 0, 0));
		renderer.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;3;2M");
			terminal.sendInput("\x1b[<3;3;2m");
			await terminal.waitForRender();
			expect(overlayHandle).toBeDefined();
			expect(renderer.hasActiveSelection()).toBe(false);

			terminal.sendInput(returnPress);
			terminal.sendInput("\x1b[<3;2;2m");
			await terminal.waitForRender();
			expect(renderer.hasActiveSelection()).toBe(false);
		} finally {
			if (overlayHandle?.isFocused()) overlayHandle.hide();
			renderer.stop();
		}
	});

	it("searches the LYStar workspace transcript with the inherited overlay and scrolls between matches", async () => {
		initTheme("dark");
		const terminal = new RecordingTerminal(50, 8);
		const chat = new Container();
		for (let index = 0; index < 30; index++) {
			const text = index === 4 ? "line-4 needle one" : index === 20 ? "line-20 needle two" : `line-${index}`;
			chat.addChild(new Text(text, 0, 0));
		}
		const header = new Container();
		header.addChild(new Text("header", 0, 0));
		const workspace = new LystarWorkspace({
			getHeight: () => terminal.rows,
			header,
			scrollContainers: [chat],
			bottomContainers: [new Text("editor", 0, 0)],
			fullscreen: true,
			scrollbar: "hidden",
		});
		const target = workspace.getAltScreenSearchTarget();
		const scrollTo = vi.fn((row: number) => target.scrollTo(row));
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			workspaceSearchTarget: () => ({ ...target, scrollTo }),
		});
		renderer.addChild(workspace);
		renderer.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[102;6u");
			terminal.sendInput("needle");
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("needle") && line.includes("1/2"))).toBe(true);
			expect(terminal.getViewport().some((line) => line.includes("line-4 needle"))).toBe(true);
			expect(scrollTo).toHaveBeenLastCalledWith(4);

			terminal.sendInput("\x07");
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("needle") && line.includes("2/2"))).toBe(true);
			expect(terminal.getViewport().some((line) => line.includes("line-20 needle"))).toBe(true);
			expect(scrollTo).toHaveBeenLastCalledWith(20);

			terminal.sendInput("\x1b");
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("Find transcript"))).toBe(false);
		} finally {
			renderer.stop();
		}
	});

	it("wires workspace search into constructed and switched fullscreen renderers", async () => {
		const harness = await createHarness();
		const runtimeHost = new AgentSessionRuntime(harness.session, {} as never, async () => {
			throw new Error("Session replacement is not used by this test");
		});
		type InteractiveModeSearchContext = {
			renderer: ReturnType<typeof createInteractiveTui>;
			workspace: LystarWorkspace;
			chatContainer: Container;
			switchTuiMode(mode: TuiMode, restoreProgress?: boolean, startRenderer?: boolean): boolean;
		};
		type SearchableRenderer = { getSearchTarget(): AltScreenSearchTarget | undefined };
		const mode = new InteractiveMode(runtimeHost, { tuiMode: "fullscreen" });
		const context = mode as unknown as InteractiveModeSearchContext;
		context.chatContainer.addChild(new Text("mode-search-needle", 0, 0));

		try {
			const initialTarget = (context.renderer as unknown as SearchableRenderer).getSearchTarget();
			expect(initialTarget?.getLines().join("")).toContain("mode-search-needle");

			expect(context.switchTuiMode("regular", false, false)).toBe(true);
			expect(context.switchTuiMode("fullscreen", false, false)).toBe(true);

			const switchedTarget = (context.renderer as unknown as SearchableRenderer).getSearchTarget();
			expect(switchedTarget?.getLines().join("")).toContain("mode-search-needle");
		} finally {
			harness.cleanup();
		}
	});

	it("does not grow completed card dividers after arrow keys or text input", async () => {
		initTheme("dark");
		const terminal = new RecordingTerminal(80, 24);
		const chat = new Container();
		chat.addChild(
			new TurnSummaryComponent({
				startedAt: 0,
				endedAt: 1000,
				outcome: "completed",
				totalTools: 1,
				successfulTools: 1,
				failedTools: 0,
				cancelledTools: 0,
				commandCount: 1,
				successfulCommands: 1,
				files: [],
				tools: [],
				retried: false,
				compacted: false,
				cancelled: false,
			}),
		);
		const input = new InputSink();
		const inputContainer = new Container();
		inputContainer.addChild(input);
		const header = new Container();
		header.addChild(new Text("header", 0, 0));
		const workspace = new LystarWorkspace({
			getHeight: () => terminal.rows,
			header,
			scrollContainers: [chat],
			bottomContainers: [inputContainer],
			fixedBottomContainers: [],
			fullscreen: true,
			scrollbar: "hidden",
		});
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		renderer.addChild(workspace);
		renderer.setFocus(input);
		renderer.start();

		try {
			await terminal.waitForRender();
			const baseline = [...chat.render(80)];
			const inputs = ["\x1b[A", "\x1b[B", "\x1b[C", "\x1b[D", "x"];
			for (const data of inputs) {
				terminal.sendInput(data);
				await terminal.waitForRender();
				expect([...chat.render(80)]).toEqual(baseline);
			}
			expect(input.inputs).toEqual(inputs);
		} finally {
			renderer.stop();
		}
	});

	it("expands web search cards independently without intercepting source links", async () => {
		initTheme("dark");
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const terminal = new RecordingTerminal(80, 14);
		const openedUrls: string[] = [];
		const url = "https://example.com/source";
		const secondUrl = "https://second.example/source";
		const message = {
			role: "assistant",
			content: [
				{
					type: "webSearchCall",
					id: "ws_1",
					status: "completed",
					action: { type: "search", query: "example", sources: [{ type: "url", url }] },
				},
				{
					type: "webSearchCall",
					id: "ws_2",
					status: "completed",
					action: { type: "search", query: "second", sources: [{ type: "url", url: secondUrl }] },
				},
			],
			timestamp: Date.now(),
		} as AssistantMessage;
		const chat = new Container();
		chat.addChild(new AssistantMessageComponent(message));
		const header = new Container();
		header.addChild(new Text("header", 0, 0));
		const workspace = new LystarWorkspace({
			getHeight: () => terminal.rows,
			header,
			scrollContainers: [chat],
			bottomContainers: [new Text("editor", 0, 0)],
			fixedBottomContainers: [],
			fullscreen: true,
			scrollbar: "hidden",
		});
		type WorkspaceInputContext = {
			workspace: LystarWorkspace;
			renderer: LystarTUI;
			ui: TUI;
			keybindings: KeybindingsManager;
			loadPreviousTranscriptPage: () => Promise<void>;
			componentExpansion: WeakMap<Component, boolean>;
			toolOutputExpanded: boolean;
			openSubagentSession: () => void;
			rememberCardExpansion: () => void;
		};
		const handleWorkspaceInput = (
			InteractiveMode.prototype as unknown as {
				handleWorkspaceInput(this: WorkspaceInputContext, data: string): { consume: true } | undefined;
			}
		).handleWorkspaceInput;
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			workspace,
			renderer: undefined as unknown as LystarTUI,
			ui: undefined as unknown as TUI,
			keybindings: new KeybindingsManager(),
			loadPreviousTranscriptPage: async () => {},
			componentExpansion: new WeakMap<Component, boolean>(),
			toolOutputExpanded: false,
			openSubagentSession: () => {},
			rememberCardExpansion: () => {},
		}) as WorkspaceInputContext;
		const renderer = new LystarTUI(terminal, false, undefined, {
			openUrl: (value) => openedUrls.push(value),
			workspaceInputHandler: (data) => handleWorkspaceInput.call(context, data),
		});
		context.renderer = renderer;
		context.ui = renderer;
		renderer.addChild(workspace);

		renderer.start();
		try {
			await terminal.waitForRender();
			const summaryRow = terminal.getViewport().findIndex((line) => line.includes("已搜索网页"));
			expect(summaryRow).toBeGreaterThanOrEqual(0);
			terminal.sendInput(`\x1b[<0;3;${summaryRow + 1}M`);
			terminal.sendInput(`\x1b[<3;3;${summaryRow + 1}m`);
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("example.com"))).toBe(true);
			expect(terminal.getViewport().some((line) => line.includes("second.example"))).toBe(false);

			const summaryRows = terminal
				.getViewport()
				.map((line, index) => (line.includes("已搜索网页") ? index : -1))
				.filter((index) => index >= 0);
			const secondSummaryRow = summaryRows.at(-1)!;
			terminal.sendInput(`\x1b[<0;3;${secondSummaryRow + 1}M`);
			terminal.sendInput(`\x1b[<0;3;${secondSummaryRow + 1}m`);
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("example.com"))).toBe(true);
			expect(terminal.getViewport().some((line) => line.includes("second.example"))).toBe(true);

			const sourceRow = terminal.getViewport().findIndex((line) => line.includes("example.com"));
			const sourceColumn = terminal.getViewport()[sourceRow]?.indexOf("example.com") ?? -1;
			expect(sourceRow).toBeGreaterThanOrEqual(0);
			expect(sourceColumn).toBeGreaterThanOrEqual(0);
			terminal.sendInput(`\x1b[<0;${sourceColumn + 1};${sourceRow + 1}M`);
			terminal.sendInput(`\x1b[<0;${sourceColumn + 1};${sourceRow + 1}m`);
			await terminal.waitForRender();
			expect(openedUrls).toEqual([url]);
		} finally {
			renderer.stop();
			resetCapabilitiesCache();
		}
	});

	it("routes viewport input to the focused overlay before the workspace", async () => {
		const terminal = new RecordingTerminal(40, 8);
		const workspaceInputHandler = vi.fn(() => ({ consume: true as const }));
		const received: string[] = [];
		const handleOverlayMouse = vi.fn(() => ({ handled: true as const }));
		const overlay: Component & { focused: boolean } = {
			focused: false,
			render: () => ["overlay"],
			invalidate: () => {},
			handleInput: (data) => received.push(data),
			handleMouse: handleOverlayMouse,
		};
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			workspaceInputHandler,
		});

		renderer.start();
		const handle = renderer.showOverlay(overlay, { row: 1, col: 1, width: 20, maxHeight: 4 });
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[5~");
			terminal.sendInput("\x1b[<64;10;2M");

			expect(received).toEqual(["\x1b[5~"]);
			expect(handleOverlayMouse).toHaveBeenCalledWith(
				expect.objectContaining({ type: "wheel", screenX: 9, screenY: 1 }),
			);
			expect(workspaceInputHandler).not.toHaveBeenCalled();
		} finally {
			handle.hide();
			renderer.stop();
		}
	});

	it("shows the configured jump-to-bottom shortcut while scrolled up", async () => {
		initTheme("dark");
		const previousKeybindings = getKeybindings();
		setKeybindings(new KeybindingsManager({ "tui.altScreen.bottom": "ctrl+j" }));
		const terminal = new RecordingTerminal(50, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		}) as LystarTUI;
		ui.setLayoutRoot(
			new ScrollView(new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0), {
				follow: "end",
				primary: true,
			}),
		);
		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<64;1;1M");
			await terminal.waitForRender();
			expect(terminal.getViewport()[3]).toContain("↓ Jump to latest message · Ctrl+J");
		} finally {
			ui.stop();
			setKeybindings(previousKeybindings);
		}
	});

	it("replaces the renderer and restores the previous screen for resume-hint exits", async () => {
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		let stableUi: TUI;
		const invalidatedModes: TuiMode[] = [];
		const component: Component & { focused: boolean } = {
			focused: false,
			render: () => ["content"],
			invalidate: () => invalidatedModes.push(stableUi.mode),
		};
		renderer.addChild(component);
		renderer.setFocus(component);

		type SwitchContext = {
			runtimeHost: {
				session: {
					settingsManager: {
						getFullscreenCopyOnSelect: () => boolean;
						getEditorPaddingX: () => number;
					};
				};
			};
			renderer: ReturnType<typeof createInteractiveTui>;
			ui: TUI;
			composer: { setFullscreen: (fullscreen: boolean) => void };
			workspace: { setFullscreen: (fullscreen: boolean) => void };
			defaultEditor: { setPaddingX: (padding: number) => void };
			editor: { setPaddingX: (padding: number) => void };
			options: { tuiMode?: TuiMode };
			themeController: { rebindTui: () => void };
			handleWorkspaceInput: (data: string) => { consume: true } | undefined;
			extensionTerminalInputSubscriptions: Set<never>;
		};
		const editor = { setPaddingX: vi.fn() };
		const handleWorkspaceInput = vi.fn(() => ({ consume: true as const }));
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			runtimeHost: {
				session: {
					settingsManager: {
						getFullscreenCopyOnSelect: () => true,
						getEditorPaddingX: () => 1,
					},
				},
			},
			renderer,
			ui: undefined as unknown as TUI,
			composer: { setFullscreen: vi.fn() },
			workspace: { setFullscreen: vi.fn() },
			defaultEditor: editor,
			editor,
			options: { tuiMode: "regular" as TuiMode },
			themeController: { rebindTui: () => {} },
			handleWorkspaceInput,
			extensionTerminalInputSubscriptions: new Set<never>(),
		}) as SwitchContext;
		stableUi = createInteractiveTuiReference(() => context.renderer);
		context.ui = stableUi;
		const { stopInteractiveTui, switchTuiMode } = InteractiveMode.prototype as unknown as {
			stopInteractiveTui(this: SwitchContext, fullscreenExitOutput: FullscreenExitOutput): void;
			switchTuiMode(this: SwitchContext, mode: TuiMode, restoreProgress?: boolean): boolean;
		};

		renderer.start();
		await terminal.waitForRender();
		expect(switchTuiMode.call(context, "fullscreen", false)).toBe(true);
		await terminal.waitForRender();

		expect(stableUi.mode).toBe("fullscreen");
		expect(context.renderer.children).toEqual([component]);
		expect(context.renderer.getFocusedComponent()).toBe(component);
		expect(component.focused).toBe(true);
		expect(invalidatedModes).toEqual(["fullscreen"]);
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);

		terminal.sendInput("\x1b[<64;10;4M");
		expect(handleWorkspaceInput).toHaveBeenCalledWith("\x1b[<64;10;4M");

		stopInteractiveTui.call(context, "resume-hint");

		expect(stableUi.mode).toBe("fullscreen");
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 2]);
	});
});

describe("InteractiveMode external editor", () => {
	it("prints one full transcript for each launch and resumes fullscreen with the edited prompt", async () => {
		initTheme("dark");
		const terminal = new RecordingTerminal(60, 10);
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const ui = createInteractiveTuiReference(() => renderer);
		const editor = new Editor(ui, getEditorTheme());
		const messages = Array.from({ length: 30 }, (_, i) => `message ${i}`);
		const parts = {
			document: new Text(messages.join("\n"), 0, 0),
			pendingMessages: new Container(),
			status: new Container(),
			editor,
			footer: new Text("footer", 0, 0),
		};
		for (const part of Object.values(parts)) ui.addChild(part);
		if (!(renderer instanceof LystarTUI)) throw new Error("Fullscreen mode must create LystarTUI");
		renderer.setLayoutRoot(createChatViewport(parts).root);
		ui.setFocus(editor);
		const context = { ui, editor, settingsManager: { getExternalEditorCommand: () => "editor" } };
		const { handleOpenExternalEditor } = InteractiveMode.prototype as unknown as {
			handleOpenExternalEditor(this: typeof context): Promise<void>;
		};
		const launch = vi.spyOn(externalEditor, "editInExternalEditor");
		ui.start();
		try {
			await terminal.waitForRender();
			for (const prompt of ["first edit", "second edit"]) {
				launch.mockImplementationOnce(async () => {
					await terminal.flush();
					const rows = terminal.getScrollBuffer().filter((line) => line.startsWith("message "));
					expect(rows.map((line) => line.trimEnd())).toEqual(messages);
					return { status: "complete", content: prompt };
				});
				await handleOpenExternalEditor.call(context);
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain(prompt);
				expect(terminal.getScrollBuffer()).toHaveLength(terminal.rows);
			}
		} finally {
			ui.stop({ preserveScreen: true });
		}
	});
});

describe("InteractiveMode right-click paste", () => {
	it("feeds clipboard text to the focused component as a bracketed paste", async () => {
		clipboardMocks.readClipboardText.mockResolvedValue("clipboard text");
		const handleInput = vi.fn<(data: string) => void>();
		const target = { render: () => [], invalidate: () => {}, handleInput } satisfies Component;
		const requestRender = vi.fn();
		const context = {
			renderer: { getFocusedComponent: () => target },
			ui: { requestRender },
		};
		const prototype = InteractiveMode.prototype as unknown as {
			handleRightClickPaste(this: typeof context): Promise<void>;
		};

		await prototype.handleRightClickPaste.call(context);

		expect(handleInput).toHaveBeenCalledWith("\x1b[200~clipboard text\x1b[201~");
		expect(requestRender).toHaveBeenCalledOnce();
	});
});

type CopyCommandContext = {
	session: { getLastAssistantText: () => string | undefined };
	ui: ReturnType<typeof createInteractiveTui>;
	renderer: ReturnType<typeof createInteractiveTui>;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
};

type CopyCommandOptions = { flashConfirmation?: boolean; preferSelection?: boolean };

type CopyCommandPrototype = {
	handleCopyCommand(this: CopyCommandContext, options?: CopyCommandOptions): Promise<void>;
};

const copyCommandPrototype = InteractiveMode.prototype as unknown as CopyCommandPrototype;

describe("InteractiveMode copy confirmation", () => {
	beforeEach(() => {
		clipboardMocks.copyToClipboard.mockReset();
		clipboardMocks.copyToClipboard.mockResolvedValue(undefined);
	});

	it("copies an active fullscreen selection when copy-on-select is disabled", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			copyOnSelect: false,
			fullscreenCopyOnSelect: false,
		});
		const getLastAssistantText = vi.fn(() => "assistant response");
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText },
			ui,
			renderer: ui,
			showStatus,
			showError,
		};
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));

		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			clipboardMocks.copyToClipboard.mockClear();

			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender();

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledOnce();
			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("alpha\nbeta");
			expect(getLastAssistantText).not.toHaveBeenCalled();
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("copies the last assistant message with an active fullscreen selection when copy-on-select is enabled", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const getLastAssistantText = vi.fn(() => "assistant response");
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText },
			ui,
			renderer: ui,
			showStatus,
			showError,
		};
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));

		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			clipboardMocks.copyToClipboard.mockClear();

			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender();

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledOnce();
			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("assistant response");
			expect(getLastAssistantText).toHaveBeenCalledOnce();
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("Copied!"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("flashes Copied! for the copy shortcut in fullscreen mode", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText: () => "assistant response" },
			ui,
			renderer: ui,
			showStatus,
			showError,
		};

		ui.start();
		try {
			await terminal.waitForRender();
			await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });
			await terminal.waitForRender();

			expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith("assistant response");
			expect(showStatus).not.toHaveBeenCalled();
			expect(showError).not.toHaveBeenCalled();
			expect(terminal.getViewport().some((line) => line.includes("已复制"))).toBe(true);
		} finally {
			ui.stop();
		}
	});

	it("keeps the status-line confirmation for the copy shortcut in regular mode", async () => {
		const ui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: new RecordingTerminal(),
		});
		const showStatus = vi.fn();
		const showError = vi.fn();
		const context: CopyCommandContext = {
			session: { getLastAssistantText: () => "assistant response" },
			ui,
			renderer: ui,
			showStatus,
			showError,
		};

		await copyCommandPrototype.handleCopyCommand.call(context, { flashConfirmation: true, preferSelection: true });

		expect(showStatus).toHaveBeenCalledWith("最近一条 Agent 消息已复制到剪贴板");
		expect(showError).not.toHaveBeenCalled();
	});
});

type RenderSessionEntriesContext = {
	renderer: ReturnType<typeof createInteractiveTui>;
	renderSessionItems: (items: unknown[]) => void;
};

describe("InteractiveMode transcript rebuild", () => {
	it("drops the fullscreen selection when session entries are re-rendered", async () => {
		// Regression test for #9311: selection coordinates survived session switches.
		const terminal = new RecordingTerminal(40, 4);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
			fullscreenCopyOnSelect: false,
		});
		if (!(ui instanceof LystarTUI)) throw new Error("Fullscreen mode must create LystarTUI");
		ui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		const context: RenderSessionEntriesContext = { renderer: ui, renderSessionItems: vi.fn() };
		const { renderSessionEntries } = InteractiveMode.prototype as unknown as {
			renderSessionEntries(this: RenderSessionEntriesContext, entries: unknown[]): void;
		};

		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			expect(ui.hasActiveSelection()).toBe(true);

			renderSessionEntries.call(context, []);

			expect(ui.hasActiveSelection()).toBe(false);
		} finally {
			ui.stop();
		}
	});
});

type StatusEditor = {
	embedWorkingStatus: boolean;
	setWorkingStatusIndicator: (indicator: StatusIndicator | undefined) => void;
};

type ClearStatusContext = {
	activeStatusIndicator: { kind: StatusIndicatorKind; dispose: () => void } | undefined;
	activeWorkingIndicatorEmbedded: boolean;
	statusContainer: Container;
	defaultEditor: StatusEditor;
	editor: Partial<StatusEditor>;
	options: { tuiMode?: TuiMode };
	ui: { getClearOnShrink: () => boolean };
	idleStatus: Component;
	setEditorWorkingStatusIndicator(indicator: StatusIndicator | undefined): boolean;
};

type InteractiveModePrototype = {
	showStatusIndicator(this: ClearStatusContext, indicator: StatusIndicator): void;
	clearStatusIndicator(this: ClearStatusContext, kind?: StatusIndicatorKind): void;
	setEditorWorkingStatusIndicator(this: ClearStatusContext, indicator: StatusIndicator | undefined): boolean;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

describe("clear-on-shrink status spacing", () => {
	it.each([true, false])("routes every status through the editor opt-in (%s)", (embedWorkingStatus) => {
		initTheme("dark");
		const tui = { requestRender: vi.fn() } as unknown as TUI;
		const editor: StatusEditor = { embedWorkingStatus, setWorkingStatusIndicator: vi.fn() };
		const context: ClearStatusContext = {
			activeStatusIndicator: undefined,
			activeWorkingIndicatorEmbedded: false,
			statusContainer: new Container(),
			defaultEditor: { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() },
			editor,
			options: { tuiMode: "regular" },
			ui: { getClearOnShrink: () => true },
			idleStatus: new Text("", 0, 0),
			setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
		};
		const indicators = [
			new WorkingStatusIndicator(tui, "Working"),
			new CompactionStatusIndicator(tui, "manual"),
			new CompactionStatusIndicator(tui, "threshold"),
			new CompactionStatusIndicator(tui, "overflow"),
			new BranchSummaryStatusIndicator(tui),
			new RetryStatusIndicator(tui, 1, 3, 1000),
		];
		try {
			for (const indicator of indicators) {
				interactiveModePrototype.showStatusIndicator.call(context, indicator);
				expect(context.activeStatusIndicator).toBe(indicator);
				expect(context.activeWorkingIndicatorEmbedded).toBe(embedWorkingStatus);
				if (embedWorkingStatus) {
					expect(editor.setWorkingStatusIndicator).toHaveBeenLastCalledWith(indicator);
					expect(context.statusContainer.children).toHaveLength(0);
				} else {
					expect(context.statusContainer.children).toEqual([indicator]);
				}
			}
		} finally {
			for (const indicator of indicators) indicator.dispose();
		}
	});

	it.each<StatusIndicatorKind>(["working", "compaction", "branchSummary", "retry"])(
		"does not reserve separate status height for an embedded %s indicator",
		(kind) => {
			const dispose = vi.fn();
			const editor: StatusEditor = { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() };
			const context: ClearStatusContext = {
				activeStatusIndicator: { kind, dispose },
				activeWorkingIndicatorEmbedded: true,
				statusContainer: new Container(),
				defaultEditor: editor,
				editor,
				options: { tuiMode: "regular" },
				ui: { getClearOnShrink: () => true },
				idleStatus: new Text("", 0, 0),
				setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
			};

			interactiveModePrototype.clearStatusIndicator.call(context);

			expect(dispose).toHaveBeenCalledOnce();
			expect(editor.setWorkingStatusIndicator).toHaveBeenCalledWith(undefined);
			expect(context.statusContainer.children).toHaveLength(0);
		},
	);

	it("uses the standalone row for a custom editor that has not opted in", () => {
		for (const [tuiMode, expectedChildren] of [
			["regular", 1],
			["fullscreen", 0],
		] as const) {
			const defaultEditor: StatusEditor = { embedWorkingStatus: true, setWorkingStatusIndicator: vi.fn() };
			const customEditor = { embedWorkingStatus: false, setWorkingStatusIndicator: vi.fn() };
			const context: ClearStatusContext = {
				activeStatusIndicator: { kind: "working", dispose: vi.fn() },
				activeWorkingIndicatorEmbedded: false,
				statusContainer: new Container(),
				defaultEditor,
				editor: customEditor,
				options: { tuiMode },
				ui: { getClearOnShrink: () => true },
				idleStatus: new Text("", 0, 0),
				setEditorWorkingStatusIndicator: interactiveModePrototype.setEditorWorkingStatusIndicator,
			};

			interactiveModePrototype.clearStatusIndicator.call(context);

			expect(defaultEditor.setWorkingStatusIndicator).toHaveBeenCalledWith(undefined);
			expect(customEditor.setWorkingStatusIndicator).not.toHaveBeenCalled();
			expect(context.statusContainer.children).toHaveLength(expectedChildren);
		}
	});
});
