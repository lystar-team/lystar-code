import { existsSync } from "node:fs";

export interface SessionCwdIssue {
	sessionFile?: string;
	sessionCwd: string;
	fallbackCwd: string;
}

interface SessionCwdSource {
	getCwd(): string;
	getSessionFile(): string | undefined;
}

export function getMissingSessionCwdIssue(
	sessionManager: SessionCwdSource,
	fallbackCwd: string,
): SessionCwdIssue | undefined {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) {
		return undefined;
	}

	const sessionCwd = sessionManager.getCwd();
	if (!sessionCwd || existsSync(sessionCwd)) {
		return undefined;
	}

	return {
		sessionFile,
		sessionCwd,
		fallbackCwd,
	};
}

export function formatMissingSessionCwdError(issue: SessionCwdIssue): string {
	const sessionFile = issue.sessionFile ? `\n会话文件：${issue.sessionFile}` : "";
	return `会话保存的工作目录不存在：${issue.sessionCwd}${sessionFile}\n当前工作目录：${issue.fallbackCwd}`;
}

export function formatMissingSessionCwdPrompt(issue: SessionCwdIssue): string {
	return `会话工作目录不存在： ${issue.sessionCwd}`;
}

/** How to open a session whose stored cwd is missing: run it in the current cwd once, or fork it there. */
export type MissingSessionCwdChoice = "continue" | "fork";

/** Prompt options for a missing session cwd, naming the current cwd; `undefined` cancels. */
export function getMissingSessionCwdOptions(
	issue: SessionCwdIssue,
): Array<{ label: string; value: MissingSessionCwdChoice | undefined }> {
	return [
		{ label: `在 ${issue.fallbackCwd} 继续（下次仍会询问）`, value: "continue" },
		{ label: `在 ${issue.fallbackCwd} 创建分支（保留原会话）`, value: "fork" },
		{ label: "取消", value: undefined },
	];
}

export class MissingSessionCwdError extends Error {
	readonly code = "missing_session_cwd";
	readonly retryable = false;
	readonly details: SessionCwdIssue;
	readonly issue: SessionCwdIssue;

	constructor(issue: SessionCwdIssue) {
		super(formatMissingSessionCwdError(issue));
		this.name = "MissingSessionCwdError";
		this.details = issue;
		this.issue = issue;
	}
}

export function assertSessionCwdExists(sessionManager: SessionCwdSource, fallbackCwd: string): void {
	const issue = getMissingSessionCwdIssue(sessionManager, fallbackCwd);
	if (issue) {
		throw new MissingSessionCwdError(issue);
	}
}
