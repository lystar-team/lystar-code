import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { Container, Text } from "@earendil-works/pi-tui";
import { spawn } from "child_process";
import { type Static, Type } from "typebox";
import { formatToolSummary, getToolSummary } from "../../modes/interactive/components/tool-summary.ts";
import { theme } from "../../modes/interactive/theme/theme.ts";
import { uiGlyphs } from "../../modes/interactive/ui-glyphs.ts";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	ensureShellConfig,
	getShellEnv,
	killProcessTree,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import type { ExtensionContext, ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { getTextOutput, invalidArgText, str } from "./render-utils.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { prepareShellResources, stopToolUnit } from "./shell-resources.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { systemdTools } from "./tool-workspace.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** Output limit of `structuredContent.output`, which programmatic callers such as codemode scripts receive. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const toolUnitArgs = [
	"--user",
	"--collect",
	"--property=MemoryHigh=3G",
	"--property=MemoryMax=4G",
	"--property=TasksMax=512",
	"--property=CPUQuota=400%",
	"--property=IOWeight=50",
	"--property=CPUWeight=50",
];

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});
const managedBashSchema = Type.Object({
	...bashSchema.properties,
	background: Type.Optional(
		Type.Boolean({
			description:
				"For long-running dev servers: start as an independent user service with journal logs. Run the server in foreground, without & or nohup. Returns its unit for systemctl --user status, restart or stop.",
		}),
	),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: ["You can inspect PI_* environment variables for current model and session details."],
} as const;

export type BashToolInput = Static<typeof managedBashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * `output` is not limited like the model-facing output: callers decide how much of it reaches the model.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
}

/**
 * Pluggable operations for the bash tool.
 * Override these to delegate command execution to remote systems (for example SSH).
 */
export interface BashOperations {
	/**
	 * Execute a command and stream output.
	 * @param command The command to execute
	 * @param cwd Working directory
	 * @param options Execution options
	 * @returns Promise resolving to the exit code. Report signal terminations as 128 + signal number;
	 * a null exit code is treated as a failed command.
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
			background?: boolean;
		},
	) => Promise<{ exitCode: number | null }>;
}

/**
 * Timeout of the local shell backend. Its message keeps the `timeout:<seconds>` form custom operations throw.
 * `shellExit` is set when the shell itself exited before the deadline, so the tool was only still waiting
 * because background processes kept writing to the inherited stdout/stderr pipes (#11613).
 */
class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
	}
}

/** Shared process execution used by the built-in shell tools. */
export function createLocalShellOperations(
	shellName: string,
	resolveShellConfig: () => ShellConfig | Promise<ShellConfig>,
): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env, background }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = await resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}

			const transport = shellConfig.commandTransport ?? "argv";
			const commandFromStdin = transport === "stdin";
			const shellEnv = getShellEnv(env);
			if (signal?.aborted) throw new Error("aborted");
			if (systemdTools && shellConfig.shell.startsWith("/")) await fsAccess(shellConfig.shell, constants.X_OK);
			const shellArgs = transport === "argv" ? [...shellConfig.args, command] : shellConfig.args;
			const unit = background ? `lystar-dev-${randomUUID()}.service` : undefined;
			if (unit && (!systemdTools || transport !== "argv")) throw new Error("当前执行环境不支持独立后台服务");
			const scope = systemdTools && !unit ? `lystar-task-${randomUUID()}.scope` : undefined;
			const managedUnit = unit ?? scope;
			const resources = managedUnit
				? await prepareShellResources(command, cwd, shellEnv, managedUnit, signal)
				: undefined;
			let stopping: Promise<boolean> | undefined;
			let serviceStarted = false;
			try {
				if (signal?.aborted) throw new Error("aborted");

				const unitArgs = unit
					? [
							...toolUnitArgs,
							"--slice=lystardaemons.slice",
							"--property=KillMode=control-group",
							"--service-type=exec",
							"--expand-environment=no",
							`--unit=${unit}`,
							`--working-directory=${cwd}`,
							`--description=LYStar ${shellEnv.PI_SESSION_ID ?? ""} ${cwd}`,
							...["PATH", "PI_SESSION_ID", "PI_SESSION_FILE", "TMPDIR", "TEMP", "TMP"]
								.filter((key) => shellEnv[key] !== undefined)
								.map((key) => `--setenv=${key}`),
						]
					: scope
						? [...toolUnitArgs, "--slice=lystarjobs.slice", "--scope", "--quiet", `--unit=${scope}`]
						: [];
				const child = spawn(
					systemdTools ? "/usr/bin/systemd-run" : shellConfig.shell,
					systemdTools
						? [...unitArgs, "--", ...(resources?.prefix ?? []), shellConfig.shell, ...shellArgs]
						: shellArgs,
					{
						cwd,
						detached: process.platform !== "win32",
						env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
						stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
						windowsHide: true,
					},
				);
				// The shell runs once spawn() returns: its run time and the deadline count from here, not from after the
				// setup below, and not the work of spawn() itself.
				const startedAt = performance.now();
				if (commandFromStdin) {
					child.stdin?.on("error", () => {});
					child.stdin?.end(command);
				}
				if (child.pid) trackDetachedChildPid(child.pid);
				let shellExitedAfterMs: number | undefined;
				child.once("exit", () => {
					shellExitedAfterMs = performance.now() - startedAt;
				});
				let timedOut = false;
				let resourceError: string | undefined;
				let exitedBeforeDeadlineAfterMs: number | undefined;
				let timeoutHandle: NodeJS.Timeout | undefined;
				const onAbort = () => {
					if (child.pid) killProcessTree(child.pid);
					// Children can detach from the shell process group but remain in its dedicated scope.
					if (managedUnit) stopping ??= stopToolUnit(managedUnit);
				};

				try {
					resources?.watch((message) => {
						if (child.exitCode !== null || child.signalCode !== null || resourceError) return;
						resourceError = message;
						onAbort();
					});
					// Set timeout if provided.
					if (timeoutMs !== undefined) {
						timeoutHandle = setTimeout(
							() => {
								timedOut = true;
								exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
								// Also when the shell already exited: on Unix the group kill still reaches background
								// processes holding the pipes. Windows cannot find them once the shell pid is gone.
								onAbort();
							},
							timeoutMs - (performance.now() - startedAt),
						);
					}
					// Stream stdout and stderr.
					child.stdout?.on("data", onData);
					child.stderr?.on("data", onData);
					// Handle abort signal by killing the entire process tree.
					if (signal) {
						if (signal.aborted) onAbort();
						else signal.addEventListener("abort", onAbort, { once: true });
					}
					// Handle shell spawn errors and wait for the process to terminate without hanging
					// on inherited stdio handles held by detached descendants.
					const exitCode = await waitForChildProcess(child);
					if (resourceError) throw new Error(resourceError);
					if (signal?.aborted) {
						throw new Error("aborted");
					}
					// A signal-killed shell has no exit code. Use the standard shell convention so
					// callers do not mistake the termination for a successful command.
					const signalCode = child.signalCode;
					const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
					if (timedOut) {
						throw new ShellTimeoutError(
							timeout,
							exitedBeforeDeadlineAfterMs !== undefined
								? {
										exitCode: resolvedExitCode,
										afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10,
									}
								: undefined,
						);
					}
					if (unit && resolvedExitCode === 0) {
						serviceStarted = true;
						onData(Buffer.from(`\n${unit}\nsystemctl --user status ${unit}\njournalctl --user -u ${unit}\n`));
					}
					return { exitCode: resolvedExitCode };
				} finally {
					if (child.pid) untrackDetachedChildPid(child.pid);
					if (timeoutHandle) clearTimeout(timeoutHandle);
					if (signal) signal.removeEventListener("abort", onAbort);
				}
			} finally {
				if (stopping) await stopping;
				const stopped = !managedUnit || (!serviceStarted && (await stopToolUnit(managedUnit)));
				await resources?.close(stopped).catch((error: unknown) => console.error("清理工具工作目录失败", error));
			}
		},
	};
}

/**
 * Create bash operations using pi's built-in local shell execution backend.
 *
 * This is useful for extensions that intercept user_bash and still want pi's
 * standard local shell behavior while wrapping or rewriting commands.
 */
export function createLocalBashOperations(options?: { shellPath?: string }): BashOperations {
	let cached: ShellConfig | undefined;
	return createLocalShellOperations("bash", async () => {
		if (process.platform !== "win32") return ensureShellConfig(options?.shellPath);
		if (!cached || !existsSync(cached.shell)) cached = await ensureShellConfig(options?.shellPath);
		return cached;
	});
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
};

class BashResultRenderComponent extends Container {}

function formatDuration(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

function formatShellCall(
	args: { command?: string; timeout?: number } | undefined,
	prompt: string,
	options: {
		isPartial: boolean;
		isError: boolean;
		duration?: string;
	},
): string {
	const command = str(args?.command);
	const timeout = args?.timeout as number | undefined;
	const timeoutSuffix = timeout ? `超时 ${timeout}s` : undefined;
	const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
	const detail = [options.duration, timeoutSuffix].filter(Boolean).join("  ");
	return formatToolSummary({
		icon: uiGlyphs.tool,
		subject: `${prompt} ${commandDisplay}`,
		isPartial: options.isPartial,
		isError: options.isError,
		labels: { running: "正在运行", success: "已运行", error: "运行失败" },
		detail: detail || undefined,
	});
}

function rebuildBashResultRenderComponent(
	component: BashResultRenderComponent,
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: BashToolDetails;
	},
	options: ToolRenderResultOptions,
	showImages: boolean,
	isError: boolean,
): void {
	component.clear();

	let output = getTextOutput(result as any, showImages).trim();
	const truncation = result.details?.truncation;
	const fullOutputPath = result.details?.fullOutputPath;
	if (!options.isPartial && truncation?.truncated && fullOutputPath && output.endsWith("]")) {
		const footerStart = output.lastIndexOf("\n\n[");
		if (footerStart !== -1 && output.slice(footerStart).includes(fullOutputPath)) {
			output = output.slice(0, footerStart).trimEnd();
		}
	}

	if (!options.expanded) {
		if (isError && output) {
			const summary = getToolSummary(undefined);
			summary.setText(theme.fg("error", output.split("\n").find((line) => line.trim()) ?? output));
			component.addChild(summary);
		}
		return;
	}

	if (output) {
		const styledOutput = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");

		component.addChild(new Text(`\n${styledOutput}`, 0, 0));
	}

	if (truncation?.truncated || fullOutputPath) {
		const warnings: string[] = [];
		if (fullOutputPath) {
			warnings.push(`Full output: ${fullOutputPath}`);
		}
		if (truncation?.truncated) {
			if (truncation.truncatedBy === "lines") {
				warnings.push(`Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
			} else {
				warnings.push(
					`Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`,
				);
			}
		}
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
	}
}

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}
export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	return {
		name: config.name,
		label: config.label,
		description:
			`Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.` +
			(systemdTools && !options?.operations
				? " Use $TMPDIR for scratch and project paths for durable files or files shared with background services. Use background=true for long-running development servers."
				: ""),
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: systemdTools && !options?.operations ? managedBashSchema : bashSchema,
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ command, timeout, background }: BashToolInput,
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			if (background && options?.operations) throw new Error("自定义命令执行器不支持独立后台服务");
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({ tempFilePrefix: config.tempFilePrefix });
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				// The file path is only final after closing: a write can still fail while the file flushes.
				await output.closeTempFile();
				return output.snapshot({ persistIfTruncated: true });
			};

			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, ...outputFileDetails(snapshot) };
					const file = snapshot.fullOutputFile;
					const fullOutput =
						file?.kind === "failed"
							? `Could not save the full output: ${file.error}`
							: `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			const startedAt = performance.now();

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						env: spawnContext.env,
						...(background === true ? { background: true } : {}),
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// Both facts matter: the command's real result, and that its background processes
							// were still writing output when the timeout hit (#11613).
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						throw new Error(appendStatus(text, status));
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode === null) {
					throw new Error(appendStatus(outputText, "Command terminated without an exit code"));
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				if (exitCode !== 0) {
					const failure = appendStatus(outputText, `Command exited with code ${exitCode}`);
					return {
						content: [{ type: "text", text: failure }],
						details,
						structuredContent,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: outputText }], details, structuredContent };
			} finally {
				clearUpdateTimer();
			}
		},
		...createShellRenderers(config.prompt),
		renderCall(args, _theme, context) {
			const state = context.state;
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}
			if ((!context.isPartial || context.isError) && state.startedAt !== undefined) {
				state.endedAt ??= Date.now();
			}
			const duration =
				!context.isPartial && context.durationMs !== undefined
					? formatDuration(context.durationMs)
					: state.startedAt !== undefined && state.endedAt !== undefined
						? formatDuration(state.endedAt - state.startedAt)
						: undefined;
			const summary = getToolSummary(context.lastComponent);
			summary.setText(
				formatShellCall(args, config.prompt, {
					isPartial: context.isPartial,
					isError: context.isError,
					duration,
				}),
			);
			return summary;
		},
		renderResult(result, options, _theme, context) {
			const component =
				(context.lastComponent as BashResultRenderComponent | undefined) ?? new BashResultRenderComponent();
			rebuildBashResultRenderComponent(component, result as any, options, context.showImages, context.isError);
			component.invalidate();
			return component;
		},
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
