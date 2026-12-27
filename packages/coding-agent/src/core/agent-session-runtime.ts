import { constants, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, join, parse } from "node:path";
import { pathsEqual, resolvePath } from "../utils/paths.ts";
import type { AgentSession } from "./agent-session.ts";
import type { AgentSessionRuntimeDiagnostic, AgentSessionServices } from "./agent-session-services.ts";
import type {
	ProjectTrustContext,
	ReplacedSessionContext,
	SessionShutdownEvent,
	SessionStartEvent,
} from "./extensions/index.ts";
import type { CreateAgentSessionResult } from "./sdk.ts";
import { assertSessionCwdExists } from "./session-cwd.ts";
import { SessionLockedError, SessionManager } from "./session-manager.ts";
import type { SessionProfile } from "./session-profile.ts";
import { type SessionShareResult, shareSessionAsPrivateGist } from "./session-share.ts";
import { requestWebSessionHandoff } from "./web-companion.ts";

/**
 * Result returned by runtime creation.
 *
 * The caller gets the created session, its cwd-bound services, and all
 * diagnostics collected during setup.
 */
export interface CreateAgentSessionRuntimeResult extends CreateAgentSessionResult {
	services: AgentSessionServices;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}

/**
 * Creates a full runtime for a target cwd and session manager.
 *
 * The factory closes over process-global fixed inputs, recreates cwd-bound
 * services for the effective cwd, resolves session options against those
 * services, and finally creates the AgentSession.
 *
 * When a replacement returns a different model runtime, the previous one is
 * disposed (`ModelRuntime.dispose()`) and must not be returned again.
 */
export type CreateAgentSessionRuntimeFactory = (options: {
	cwd: string;
	agentDir: string;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
	deferExtensionLifecycle?: boolean;
	projectTrustContext?: ProjectTrustContext;
	sessionProfile?: SessionProfile;
}) => Promise<CreateAgentSessionRuntimeResult>;

/**
 * Thrown when /import references a JSONL file path that does not exist.
 */
export class SessionImportFileNotFoundError extends Error {
	readonly code = "not_found";
	readonly retryable = false;
	readonly filePath: string;

	constructor(filePath: string) {
		super(`File not found: ${filePath}`);
		this.name = "SessionImportFileNotFoundError";
		this.filePath = filePath;
	}
}

function extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") {
		return content;
	}

	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

const DISPOSE_ABORT_SETTLE_TIMEOUT_MS = 2_000;
const WEB_HANDOFF_BUSY_RETRY_MS = 200;

async function abortBeforeDispose(session: AgentSession): Promise<void> {
	await new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, DISPOSE_ABORT_SETTLE_TIMEOUT_MS);
		void session.abort().then(
			() => {
				clearTimeout(timer);
				resolve();
			},
			() => {
				clearTimeout(timer);
				resolve();
			},
		);
	});
}

export async function openSessionWithWebHandoff(
	sessionPath: string,
	agentDir: string,
	sessionDir?: string,
	cwdOverride?: string,
): Promise<SessionManager> {
	while (true) {
		try {
			return await SessionManager.openAsync(sessionPath, sessionDir, cwdOverride);
		} catch (error) {
			if (!(error instanceof SessionLockedError)) throw error;
			try {
				if (!(await requestWebSessionHandoff(agentDir, sessionPath))) throw error;
				return SessionManager.openAsync(sessionPath, sessionDir, cwdOverride);
			} catch (handoffError) {
				const handoff = handoffError as { code?: unknown; retryable?: unknown };
				if (handoff.code !== "session_operation_active" || handoff.retryable !== true) throw handoffError;
				await new Promise((resolve) => setTimeout(resolve, WEB_HANDOFF_BUSY_RETRY_MS));
			}
		}
	}
}

/**
 * Owns the current AgentSession plus its cwd-bound services.
 *
 * Session replacement methods tear down the current runtime first, then create
 * and apply the next runtime. If creation fails, the error is propagated to the
 * caller. The caller is responsible for user-facing error handling.
 */
export class AgentSessionRuntime {
	private rebindSession?: (session: AgentSession) => Promise<void>;
	private beforeSessionInvalidate?: () => void;
	private _session: AgentSession;
	private _services: AgentSessionServices;
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	private readonly writerHandoff: boolean;
	private extensionLifecycleDeferred: boolean;
	private _diagnostics: AgentSessionRuntimeDiagnostic[];
	private _modelFallbackMessage?: string;
	/** `type\0message` of every diagnostic takeUnreportedDiagnostics() returned so far. */
	private readonly reportedDiagnosticKeys = new Set<string>();
	/** Credential writes still in progress on model runtimes that a session replacement retired. */
	private readonly retiredCredentialWrites = new Set<Promise<void>>();

	constructor(
		_session: AgentSession,
		_services: AgentSessionServices,
		createRuntime: CreateAgentSessionRuntimeFactory,
		_diagnostics: AgentSessionRuntimeDiagnostic[] = [],
		_modelFallbackMessage?: string,
		writerHandoff = false,
		extensionLifecycleDeferred = false,
	) {
		this._session = _session;
		this._services = _services;
		this.createRuntime = createRuntime;
		this.writerHandoff = writerHandoff;
		this.extensionLifecycleDeferred = extensionLifecycleDeferred;
		this._diagnostics = _diagnostics;
		this._modelFallbackMessage = _modelFallbackMessage;
	}

	get services(): AgentSessionServices {
		return this._services;
	}

	get session(): AgentSession {
		return this._session;
	}

	get cwd(): string {
		return this._services.cwd;
	}

	get diagnostics(): readonly AgentSessionRuntimeDiagnostic[] {
		return this._diagnostics;
	}

	get modelFallbackMessage(): string | undefined {
		return this._modelFallbackMessage;
	}

	/**
	 * Return the current runtime's diagnostics that were not reported yet, and mark them reported.
	 *
	 * The host calls this at startup and after each session replacement (/new, /resume, /fork,
	 * import), whose runtime collects its diagnostics again. A diagnostic with the same type and
	 * message as one returned before is left out, so an unchanged settings warning is not repeated
	 * on every replacement.
	 */
	takeUnreportedDiagnostics(): AgentSessionRuntimeDiagnostic[] {
		return this._diagnostics.filter((diagnostic) => {
			const key = `${diagnostic.type}\0${diagnostic.message}`;
			if (this.reportedDiagnosticKeys.has(key)) return false;
			this.reportedDiagnosticKeys.add(key);
			return true;
		});
	}

	setRebindSession(rebindSession?: (session: AgentSession) => Promise<void>): void {
		this.rebindSession = rebindSession;
	}

	/**
	 * Set a synchronous callback that runs after `session_shutdown` handlers finish
	 * but before the current session is invalidated.
	 *
	 * This is for host-owned UI teardown that must not yield to the event loop,
	 * such as detaching extension-provided TUI components before the old extension
	 * context becomes stale.
	 */
	setBeforeSessionInvalidate(beforeSessionInvalidate?: () => void): void {
		this.beforeSessionInvalidate = beforeSessionInvalidate;
	}

	private async emitBeforeSwitch(
		reason: "new" | "resume",
		targetSessionFile?: string,
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_switch")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_switch",
			reason,
			targetSessionFile,
		});
		return { cancelled: result?.cancel === true };
	}

	private async emitBeforeFork(
		entryId: string,
		options: { position: "before" | "at" },
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_fork")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_fork",
			entryId,
			...options,
		});
		return { cancelled: result?.cancel === true };
	}

	private async teardownCurrent(reason: SessionShutdownEvent["reason"], targetSessionFile?: string): Promise<void> {
		// Settle any active response first so the aborted turn (including tool
		// results) is persisted to the outgoing session before it is replaced.
		await abortBeforeDispose(this.session);
		await this.session.emitSessionShutdownEvent({
			type: "session_shutdown",
			reason,
			targetSessionFile,
		});
		this.beforeSessionInvalidate?.();
		this.session.dispose();
	}

	async activateExtensionLifecycle(): Promise<void> {
		if (!this.extensionLifecycleDeferred) return;
		await this.session.activateExtensionLifecycle();
		this.extensionLifecycleDeferred = false;
	}

	private apply(result: CreateAgentSessionRuntimeResult): void {
		const previousModelRuntime = this._services.modelRuntime;
		this._session = result.session;
		this._services = result.services;
		this._diagnostics = result.diagnostics;
		this._modelFallbackMessage = result.modelFallbackMessage;
		// A factory may give every session the same model runtime; only a replaced one is retired.
		if (result.services.modelRuntime !== previousModelRuntime) {
			const settling = previousModelRuntime.dispose();
			this.retiredCredentialWrites.add(settling);
			void settling.finally(() => this.retiredCredentialWrites.delete(settling));
		}
	}

	private async createReplacement(
		options: Parameters<CreateAgentSessionRuntimeFactory>[0],
	): Promise<CreateAgentSessionRuntimeResult> {
		try {
			return await this.createRuntime(options);
		} catch (error) {
			options.sessionManager.dispose();
			throw error;
		}
	}

	private async commitReplacement(
		result: CreateAgentSessionRuntimeResult,
		reason: SessionShutdownEvent["reason"],
		targetSessionFile: string | undefined,
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>,
	): Promise<void> {
		try {
			await this.teardownCurrent(reason, targetSessionFile);
		} catch (error) {
			result.session.dispose();
			throw error;
		}
		this.apply(result);
		await this.finishSessionReplacement(withSession);
	}

	private async finishSessionReplacement(withSession?: (ctx: ReplacedSessionContext) => Promise<void>): Promise<void> {
		if (this.rebindSession) {
			await this.rebindSession(this.session);
		}
		if (withSession) {
			await withSession(this.session.createReplacedSessionContext());
		}
	}

	async switchSession(
		sessionPath: string,
		options?: {
			cwdOverride?: string;
			withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
			projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
		},
	): Promise<{ cancelled: boolean }> {
		const beforeResult = await this.emitBeforeSwitch("resume", sessionPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.session.sessionFile;
		const sessionDir = this.session.sessionManager.getCustomSessionDir();
		const sessionManager = this.writerHandoff
			? await openSessionWithWebHandoff(sessionPath, this.services.agentDir, sessionDir, options?.cwdOverride)
			: SessionManager.open(sessionPath, sessionDir, options?.cwdOverride);
		try {
			assertSessionCwdExists(sessionManager, this.cwd);
		} catch (error) {
			sessionManager.dispose();
			throw error;
		}
		const result = await this.createReplacement({
			cwd: sessionManager.getCwd(),
			agentDir: this.services.agentDir,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
			deferExtensionLifecycle: this.extensionLifecycleDeferred,
			projectTrustContext: options?.projectTrustContextFactory?.(sessionManager.getCwd()),
		});
		await this.commitReplacement(result, "resume", sessionManager.getSessionFile(), options?.withSession);
		return { cancelled: false };
	}

	async newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}): Promise<{ cancelled: boolean }> {
		const beforeResult = await this.emitBeforeSwitch("new");
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.session.sessionFile;
		const sessionDir = this.session.sessionManager.getCustomSessionDir();
		const sessionManager = this.session.sessionManager.isPersisted()
			? SessionManager.create(this.cwd, sessionDir)
			: SessionManager.inMemory(this.cwd);
		if (options?.parentSession) {
			sessionManager.newSession({ parentSession: options.parentSession });
		}

		const result = await this.createReplacement({
			cwd: this.cwd,
			agentDir: this.services.agentDir,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "new", previousSessionFile },
			deferExtensionLifecycle: this.extensionLifecycleDeferred,
		});
		if (options?.setup) {
			try {
				await options.setup(result.session.sessionManager);
				result.session.agent.state.messages = result.session.sessionManager.buildSessionContext().messages;
			} catch (error) {
				result.session.dispose();
				throw error;
			}
		}
		await this.commitReplacement(result, "new", sessionManager.getSessionFile(), options?.withSession);
		return { cancelled: false };
	}

	async fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean; selectedText?: string }> {
		const position = options?.position ?? "before";
		const beforeResult = await this.emitBeforeFork(entryId, { position });
		if (beforeResult.cancelled) {
			return { cancelled: true };
		}
		let targetLeafId: string | null;
		let selectedText: string | undefined;

		const selectedEntry = this.session.sessionManager.getEntry(entryId);
		if (!selectedEntry) {
			throw new Error("Invalid entry ID for forking");
		}

		if (position === "at") {
			targetLeafId = selectedEntry.id;
		} else {
			if (selectedEntry.type !== "message" || selectedEntry.message.role !== "user") {
				throw new Error("Invalid entry ID for forking");
			}
			targetLeafId = selectedEntry.parentId;
			selectedText = extractUserMessageText(selectedEntry.message.content);
		}

		const previousSessionFile = this.session.sessionFile;
		if (this.session.sessionManager.isPersisted()) {
			const currentSessionFile = this.session.sessionFile;
			if (!currentSessionFile) {
				throw new Error("Persisted session is missing a session file");
			}
			const sessionDir = this.session.sessionManager.getCustomSessionDir();
			if (!targetLeafId) {
				const sessionManager = SessionManager.create(this.cwd, sessionDir);
				sessionManager.newSession({ parentSession: currentSessionFile });
				const result = await this.createReplacement({
					cwd: this.cwd,
					agentDir: this.services.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
					deferExtensionLifecycle: this.extensionLifecycleDeferred,
				});
				await this.commitReplacement(result, "fork", sessionManager.getSessionFile(), options?.withSession);
				return { cancelled: false, selectedText };
			}

			if (!existsSync(currentSessionFile)) {
				throw new Error("This session has not been saved yet. Send a message before cloning or forking it.");
			}
			const sessionManager = this.session.sessionManager.createBranchedSessionManager(targetLeafId);
			const forkedSessionPath = sessionManager.getSessionFile();
			if (!forkedSessionPath) {
				sessionManager.dispose();
				throw new Error("Failed to create forked session");
			}
			const result = await this.createReplacement({
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
				deferExtensionLifecycle: this.extensionLifecycleDeferred,
			});
			await this.commitReplacement(result, "fork", sessionManager.getSessionFile(), options?.withSession);
			return { cancelled: false, selectedText };
		}

		const sessionManager = this.session.sessionManager;
		await this.teardownCurrent("fork", sessionManager.getSessionFile());
		if (!targetLeafId) {
			sessionManager.newSession({ parentSession: previousSessionFile });
		} else {
			sessionManager.createBranchedSession(targetLeafId);
		}
		this.apply(
			await this.createRuntime({
				cwd: this.cwd,
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
				deferExtensionLifecycle: this.extensionLifecycleDeferred,
			}),
		);
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false, selectedText };
	}

	/**
	 * Import a session JSONL file and switch runtime state to the imported session.
	 *
	 * @returns `{ cancelled: true }` when cancelled by `session_before_switch`, otherwise `{ cancelled: false }`.
	 * @throws {SessionImportFileNotFoundError} When the input path does not exist.
	 * @throws {MissingSessionCwdError} When the imported session cwd cannot be resolved and no override is provided.
	 */
	async importFromJsonl(
		inputPath: string,
		cwdOverride?: string,
		sourceBaseDir: string = process.cwd(),
	): Promise<{ cancelled: boolean }> {
		const resolvedPath = resolvePath(inputPath, sourceBaseDir);
		if (!existsSync(resolvedPath)) {
			throw new SessionImportFileNotFoundError(resolvedPath);
		}

		const sessionDir = this.session.sessionManager.getSessionDir();
		if (!existsSync(sessionDir)) {
			mkdirSync(sessionDir, { recursive: true });
		}

		let destinationPath = join(sessionDir, basename(resolvedPath));
		const sourceAlreadyStored = pathsEqual(destinationPath, resolvedPath);
		if (!sourceAlreadyStored) {
			const { name, ext } = parse(destinationPath);
			let suffix = 1;
			while (existsSync(destinationPath)) {
				destinationPath = join(sessionDir, `${name}-${suffix++}${ext}`);
			}
		}
		const beforeResult = await this.emitBeforeSwitch("resume", destinationPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.session.sessionFile;
		if (!sourceAlreadyStored) copyFileSync(resolvedPath, destinationPath, constants.COPYFILE_EXCL);
		const sessionManager = SessionManager.open(
			destinationPath,
			this.session.sessionManager.getCustomSessionDir(),
			cwdOverride,
		);
		try {
			assertSessionCwdExists(sessionManager, this.cwd);
		} catch (error) {
			sessionManager.dispose();
			if (!sourceAlreadyStored) rmSync(destinationPath, { force: true });
			throw error;
		}
		const result = await this.createReplacement({
			cwd: sessionManager.getCwd(),
			agentDir: this.services.agentDir,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
			deferExtensionLifecycle: this.extensionLifecycleDeferred,
		});
		await this.commitReplacement(result, "resume", sessionManager.getSessionFile());
		return { cancelled: false };
	}

	async shareViaPrivateGist(options: { signal?: AbortSignal; themeName?: string } = {}): Promise<SessionShareResult> {
		return shareSessionAsPrivateGist({
			signal: options.signal,
			exportHtml: (path) =>
				this.session.exportToHtml(path, options.themeName ? { themeName: options.themeName } : undefined),
		});
	}

	/**
	 * Dispose the session for process exit. Also waits for credential writes in progress, including
	 * those of model runtimes retired by earlier session replacements: an OAuth refresh may already
	 * have spent the old single-use refresh token, so exiting before the new one is saved would lose
	 * the login (#11692).
	 */
	async dispose(): Promise<void> {
		await abortBeforeDispose(this.session);
		await this.session.emitSessionShutdownEvent({
			type: "session_shutdown",
			reason: "quit",
		});
		this.beforeSessionInvalidate?.();
		this.session.dispose();
		await Promise.all([this.services.modelRuntime.settleCredentialWrites(), ...this.retiredCredentialWrites]);
	}
}

/**
 * Create the initial runtime from a runtime factory and initial session target.
 *
 * The same factory is stored on the returned AgentSessionRuntime and reused for
 * later /new, /resume, /fork, and import flows.
 */
export async function createAgentSessionRuntime(
	createRuntime: CreateAgentSessionRuntimeFactory,
	options: {
		cwd: string;
		agentDir: string;
		sessionManager: SessionManager;
		sessionStartEvent?: SessionStartEvent;
		deferExtensionLifecycle?: boolean;
		projectTrustContext?: ProjectTrustContext;
		sessionProfile?: SessionProfile;
		writerHandoff?: boolean;
	},
): Promise<AgentSessionRuntime> {
	try {
		assertSessionCwdExists(options.sessionManager, options.cwd);
		const result = await createRuntime(options);
		return new AgentSessionRuntime(
			result.session,
			result.services,
			createRuntime,
			result.diagnostics,
			result.modelFallbackMessage,
			options.writerHandoff === true,
			options.deferExtensionLifecycle === true,
		);
	} catch (error) {
		options.sessionManager.dispose();
		throw error;
	}
}

export {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionServicesOptions,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./agent-session-services.ts";
