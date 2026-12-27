/**
 * The `codemode` tool as an extension. The CLI loads it as a built-in extension; SDK users
 * add `createCodemodeExtension()` to their extension factories.
 *
 * `codemode` is registered inactive. Activate it with `--tools`, the `defaultTools` setting, or
 * `setActiveTools()`; the MCP extension activates it when MCP tools are only reachable from scripts.
 * While it is active, every prompt lists the tools and namespaces scripts can call in the `codemode`
 * section, as they are when the prompt starts, pending namespaces (`pi.registerPendingNamespace()`) as
 * connecting; pi appends the section when it changed.
 */

import type { ExtensionAPI, ExtensionFactory } from "../../core/extensions/types.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { CodemodeExecutionRegistry } from "./execution-registry.ts";
import {
	CODEMODE_WAIT_TOOL_NAME,
	type CodemodeToolOptions,
	createCodemodeToolDefinition,
	createCodemodeWaitToolDefinition,
} from "./tool.ts";

export interface CodemodeExtensionOptions {
	/** Overrides the `codemode.mode` setting. */
	mode?: CodemodeMode;
	/** Overrides the `codemode.inlineBudget` setting. */
	inlineBudget?: number;
	/** Expose the model catalog and classifiers to scripts as `models`. Default: `true`. */
	models?: boolean;
}

function readMode(pi: ExtensionAPI): CodemodeMode {
	return pi.getSettings().codemode?.mode === "only" ? "only" : SETTINGS_DEFAULTS.codemode.mode;
}

function readInlineBudget(pi: ExtensionAPI): number {
	const budget = pi.getSettings().codemode?.inlineBudget;
	return typeof budget === "number" && Number.isFinite(budget) && budget >= 0
		? budget
		: SETTINGS_DEFAULTS.codemode.inlineBudget;
}

export function createCodemodeExtension(options: CodemodeExtensionOptions = {}): ExtensionFactory {
	return (pi) => {
		const executionRegistry = new CodemodeExecutionRegistry();
		const toolOptions: CodemodeToolOptions = {
			get executionRegistry() {
				return pi.getActiveTools().includes(CODEMODE_WAIT_TOOL_NAME) ? executionRegistry : undefined;
			},
			appendEntry: (customType, data) => pi.appendEntry(customType, data),
			models: options.models ?? true,
			getToolNamespace: (name) => pi.getAllTools().find((tool) => tool.name === name)?.namespace,
			getToolGuidelines: () =>
				new Map(pi.getAllTools().map((tool) => [tool.name, tool.promptGuidelines ?? []] as const)),
			getMode: () => options.mode ?? readMode(pi),
			getInlineBudget: () => options.inlineBudget ?? readInlineBudget(pi),
		};
		pi.registerTool({ ...createCodemodeToolDefinition(toolOptions), defaultActive: false });
		pi.registerTool(createCodemodeWaitToolDefinition(toolOptions));
		pi.on("agent_start", (_event, ctx) => executionRegistry.startRun(ctx.sessionManager.getSessionId(), ctx.signal));
		pi.on("agent_end", (_event, ctx) => executionRegistry.endRun(ctx.sessionManager.getSessionId()));
		pi.on("session_tree", (_event, ctx) => executionRegistry.clearSession(ctx.sessionManager.getSessionId()));
		pi.on("session_shutdown", (_event, ctx) => executionRegistry.clearSession(ctx.sessionManager.getSessionId()));
	};
}

export default createCodemodeExtension();
