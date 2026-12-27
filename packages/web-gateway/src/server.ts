import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import { mkdir, opendir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";

import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Duplex, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzip, gzipSync } from "node:zlib";
import {
	apiKeyCharacterError,
	type Command,
	type CompletionResult,
	type ContentChunk,
	type GitBranches,
	type GitCommit,
	type GitDiff,
	type GitHistory,
	type GitMutationResult,
	type GitStats,
	type GitStatus,
	type HostDirectoryListing,
	type ImageModelSettings,
	isGitMutation,
	isSessionResultActivity,
	isSessionResultOperation,
	type JsonValue,
	MAX_TRANSCRIPT_PAGE_SIZE,
	type ModelOptions,
	type ModelProviderSummary,
	type ModelSummary,
	type OperationSnapshot,
	type ProjectFileSaveResult,
	type ProjectInstruction,
	type ProjectResource,
	type ProjectResourcePreview,
	type ProjectTrust,
	type ReadImageContentResult,
	type RequestOptions,
	type RuntimeProtocolClient,
	type ServerEvent,
	type SessionActivity,
	type SessionInfoResult,
	type SessionProgress,
	type SessionResultState,
	type SessionStateSnapshot,
	type SessionSummary,
	type SessionTreeNode,
	type SettingSummary,
	type SubagentConfig,
	type SubagentSnapshot,
	type ThinkingLevel,
	type TranscriptItem,
} from "@lystar/code-web-protocol";
import {
	configureServiceEventLog,
	flushServiceEventLog,
	getRuntimeServiceStatus,
	loadProductBranding,
	loadSessionNameSettings,
	loadToolRecoverySettings,
	restartRuntimeService,
	saveProductBranding,
	saveSessionNameSettings,
	saveToolRecoverySettings,
	stopRuntimeService,
} from "@lystar/code-web-runtime";
import { WebSocket, WebSocketServer } from "ws";
import {
	bearerToken,
	cookieValue,
	DEFAULT_RUNTIME_HOST,
	DEFAULT_RUNTIME_PORT,
	DEFAULT_WEB_HOST,
	isValidClientId,
	loadWebGatewayConfig,
	parseGatewayPort,
	validateWebPassword,
	WebConfigStore,
	type WebGatewayConfig,
	webAccessAddresses,
} from "./config.ts";
import { logGatewayConnection, watchGatewayEventLoop, withGatewayRequest } from "./connection-log.ts";
import {
	type CpuSnapshot,
	calculateCpuUsage,
	diskUsage,
	hostCpu,
	hostMemory,
	hostUptimeSeconds,
	readCpuSnapshot,
} from "./host-diagnostics.ts";
import { ModelProviderVisibilityRegistry } from "./model-provider-visibility-registry.ts";
import { ProductUpdateController } from "./product-update.ts";
import {
	mergeProgress,
	progressCoalescingKey,
	shouldSendProgressImmediately,
	type WebSessionProgressEvent,
} from "./progress-coalescing.ts";
import { downloadProjectFile, uploadProjectFile } from "./project-file-transfer.ts";
import { type ProjectGroup, ProjectGroupRegistry } from "./project-group-registry.ts";
import { ProjectRegistry, type WebProject } from "./project-registry.ts";
import { PushNotifications, parsePushSubscription } from "./push-notifications.ts";
import { markRoomAgentSessions, type RoomSessionMembership } from "./room-session-visibility.ts";
import { connectRuntimeClient, ensurePersistentRuntime, type RuntimeInitialSnapshot } from "./runtime-client.ts";
import { SessionResultRegistry } from "./session-result-registry.ts";
import { readTranscriptForResponse } from "./transcript-request.ts";
import { WebSocketWriter } from "./websocket-writer.ts";
import { WorkspaceDatabase } from "./workspace-database.ts";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_BINARY_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const UPLOAD_CLEANUP_MS = 5 * 60 * 1000;
const PROGRESS_BATCH_MS = 50;
const PUBLIC_SESSION_FIRST_MESSAGE_LIMIT = 512;
// 手机浏览器切到后台时页面会离线，短时间空闲只释放可重建的缓存，久闲才关闭 Runtime 连接和会话租约。
const BROWSER_CONTEXT_CACHE_IDLE_MS = 30 * 60_000;
const BROWSER_CONTEXT_IDLE_MS = 6 * 60 * 60_000;
// 移动网络挂起时一次心跳可能收不到回应，连续丢失多次才判定连接已死。
const WEBSOCKET_MAX_MISSED_PONGS = 2;
const MAX_SESSION_DETAIL_EVENTS = 256;
const MAX_WEBSOCKET_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_SESSION_DETAIL_BYTES = MAX_WEBSOCKET_BUFFER_BYTES;
const STATIC_GZIP_CACHE_LIMIT_BYTES = 16 * 1024 * 1024;
const STATIC_GZIP_MIN_BYTES = 1024;
const COMPRESSIBLE_STATIC_EXTENSIONS = new Set(["css", "html", "js", "json", "map", "mjs", "svg", "txt", "xml"]);
const BOOTSTRAP_PROJECT_REFRESH_CONCURRENCY = 3;

function acceptsGzip(header: string | string[] | undefined): boolean {
	const encodings = Array.isArray(header) ? header.join(",") : (header ?? "");
	let wildcardAllowed = false;
	for (const coding of encodings.split(",")) {
		const [name, ...parameters] = coding.trim().toLowerCase().split(";");
		let quality = 1;
		for (const parameter of parameters) {
			const [key, value] = parameter.trim().split("=", 2);
			if (key === "q") {
				const parsed = Number(value);
				quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
			}
		}
		if (name === "gzip") return quality > 0;
		if (name === "*") wildcardAllowed = quality > 0;
	}
	return wildcardAllowed;
}
const UPLOAD_EXTENSIONS: Record<string, string> = {
	"application/pdf": ".pdf",
	"application/zip": ".zip",
	"image/apng": ".apng",
	"image/bmp": ".bmp",
	"image/gif": ".gif",
	"image/jpeg": ".jpg",
	"image/png": ".png",
	"image/webp": ".webp",
	"text/css": ".css",
	"text/html": ".html",
	"text/javascript": ".js",
	"text/markdown": ".md",
	"text/plain": ".txt",
	"text/typescript": ".ts",
};

function uploadExtension(filename: string | undefined, mimeType: string): string {
	const extension = filename ? extname(filename).toLowerCase() : "";
	return /^\.[a-z0-9][a-z0-9._-]{0,15}$/u.test(extension) ? extension : (UPLOAD_EXTENSIONS[mimeType] ?? ".bin");
}

function xmlAttribute(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function promptFileTag(reference: { path: string; filename: string; mimeType: string }): string {
	return `<file name="${xmlAttribute(reference.path)}" filename="${xmlAttribute(reference.filename)}" mimeType="${xmlAttribute(reference.mimeType)}"></file>`;
}

function replacePromptFilePath(text: string, sourcePath: string, targetPath: string): string {
	return text.replaceAll(`name="${xmlAttribute(sourcePath)}"`, `name="${xmlAttribute(targetPath)}"`);
}

async function persistSessionAttachment(
	sessionPath: string,
	input: { sourcePath: string; contentHash: string; filename?: string; mimeType: string },
): Promise<{ path: string }> {
	const resolvedSessionPath = resolve(sessionPath);
	const directory = join(
		dirname(resolvedSessionPath),
		".attachments",
		basename(resolvedSessionPath, extname(resolvedSessionPath)),
	);
	const path = join(directory, `${input.contentHash}${uploadExtension(input.filename, input.mimeType)}`);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	try {
		await rename(input.sourcePath, path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EEXIST") {
			await unlink(input.sourcePath).catch(() => {});
		} else if (code === "EXDEV") {
			const temporaryPath = join(directory, `.${input.contentHash}.${process.pid}.${randomUUID()}.tmp`);
			try {
				await pipeline(
					createReadStream(input.sourcePath),
					createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
				);
				await rename(temporaryPath, path).catch((renameError: unknown) => {
					if ((renameError as NodeJS.ErrnoException).code !== "EEXIST") throw renameError;
				});
			} finally {
				await unlink(temporaryPath).catch(() => {});
			}
			await unlink(input.sourcePath).catch(() => {});
		} else {
			throw error;
		}
	}
	return { path };
}

export type WebSessionSummary = Omit<SessionSummary, "path" | "cwd"> & {
	pinned?: boolean;
	result?: SessionResultState;
};
export type WebSessionSnapshot = Omit<SessionStateSnapshot, "path" | "cwd">;
type WebTranscriptItem = Omit<TranscriptItem, "payload">;
export type WebOperation = Omit<
	OperationSnapshot,
	"sessionPath" | "clientInstanceId" | "clientRequestId" | "payloadHash"
> & {
	sessionId?: string;
};
export interface WebLease {
	leaseId: string;
	leaseGeneration: number;
	createdAt: number;
	updatedAt: number;
}

interface SessionRef {
	id: string;
	path: string;
	projectId: string;
	cwd: string;
}

interface SessionDeleteFailure {
	sessionId: string;
	status: number;
	code: string;
	message: string;
}

interface SessionDeleteResult {
	deletedIds: string[];
	failures: SessionDeleteFailure[];
}

type ModelSettingsResult = {
	models: ModelSummary[];
	providers: (ModelProviderSummary & { catalogProvider?: string })[];
	imageModelProviders?: ImageModelSettings;
};

type ContextLease = {
	leaseId: string;
	leaseGeneration: number;
	sessionPath: string;
	createdAt: number;
	updatedAt: number;
};

type SessionLease = ContextLease & { clientInstanceId: string };

interface RuntimeConnectionStatus {
	pid?: number;
	processMemory?: {
		rssBytes: number;
		heapUsedBytes: number;
		externalBytes: number;
	};
}

interface BrowserContext {
	id: string;
	client?: RuntimeProtocolClient;
	connectPromise?: Promise<RuntimeProtocolClient>;
	initial?: RuntimeInitialSnapshot;
	leases: Map<string, ContextLease>;
	leasesToRestore: Map<string, ContextLease>;
	leaseRestoreClient?: RuntimeProtocolClient;
	leaseRestoreTimer?: ReturnType<typeof setTimeout>;
	leaseRestoreAttempt: number;
	sockets: Set<WebSocket>;
	projectFileWatches: Map<string, string>;
	sessionListPromises: Map<string, Promise<GatewaySessionSummary[]>>;
	sessionListCache: Map<string, SessionListCache>;
	projectSessionListGenerations: Map<string, number>;
	/** 浏览器离线期间会话列表发生过变化、需要在下次建连时重扫的项目。 */
	staleProjects: Set<string>;
	pendingProjectUpdates: Map<string, { generation: number; project: WebProjectResponse }>;
	sessionSummaryState: Map<string, { name?: string; activity: SessionActivity; operationUpdatedAt?: number }>;
	sessionSnapshotState: Map<string, WebSessionSnapshot>;
	sessionDetailState: Map<string, SessionDetailState>;
	sessionListGeneration: number;
	bootstrapGeneration: number;
	bootstrapCache?: BootstrapCache;
	bootstrapPromise?: Promise<BootstrapResponse>;
	bootstrapPushPromise?: Promise<void>;
	bootstrapRetryTimer?: ReturnType<typeof setTimeout>;
	bootstrapRetryAttempt: number;
	resumeGeneration?: number;
	resumeSessionIds: Set<string>;
	activeRequests: number;
	idleTimer?: ReturnType<typeof setTimeout>;
	cachesReleased: boolean;
	deliveredWorkspace?: DeliveredWorkspace;
	reconnectTimer?: ReturnType<typeof setTimeout>;
	progressTimer?: ReturnType<typeof setTimeout>;
	pendingProgress: PendingProgressEvent[];
	reconnectAttempt: number;
	connectionState: "unknown" | "connected" | "disconnected";
}

interface WebProjectResponse {
	id: string;
	name: string;
	path: string;
	pinned?: boolean;
	color?: WebProject["color"];
	archived?: boolean;
	sessions: WebSessionSummary[];
	sessionsLoaded?: boolean;
	sessionsError?: string;
}

interface BootstrapResponse {
	workspaceRevision: number;
	projects: WebProjectResponse[];
	projectGroups: ProjectGroup[];
	capabilities: readonly string[];
	connection: { connected: boolean; host: string; productVersion?: string };
	pendingUiRequests: Array<Extract<ServerEvent, { type: "ui_request" }>>;
	operations: WebOperation[];
	leases: Array<{ sessionId: string; lease: WebLease }>;
}

interface BootstrapCache {
	generation: number;
	value: BootstrapResponse;
}

/** 已推送给某个浏览器上下文的工作区状态，重连时以它为基线只补差量。 */
interface DeliveredWorkspace {
	revision: number;
	projects: WebProjectResponse[];
}

interface WorkspaceUpdatePayload {
	type: "workspace_updated";
	workspaceRevision: number;
	projectIds: string[];
	projects: WebProjectResponse[];
	sessionSummaries: Array<{ projectId: string; sessions: WebSessionSummary[] }>;
	projectGroups: ProjectGroup[];
}

interface GatewaySecuritySettingsResponse {
	host: string;
	ipAddresses: string[];
	accessPort: number;
	port: number;
	runtimePort: number;
	passwordConfigured: boolean;
	editable: {
		host: boolean;
		port: boolean;
		runtimePort: boolean;
		password: boolean;
	};
}

type GatewaySecuritySettingsSaveResponse = GatewaySecuritySettingsResponse & {
	accepted: true;
	passwordChanged: boolean;
	restartPending: true;
	runtimePreserved: true;
};

type WebSubagentUpdatedEvent = {
	type: "subagent_updated";
	sessionId: string;
	snapshot: SubagentSnapshot;
	progress?: SessionProgress[];
};

interface PendingProgressEvent {
	key?: string;
	event: WebSessionProgressEvent;
}

interface SessionDetailRecord {
	seq: number;
	payload: string;
	bytes: number;
}

interface SessionDetailState {
	nextSeq: number;
	events: SessionDetailRecord[];
	bytes: number;
}

function sessionActivityFromProgress(progress: SessionProgress): SessionActivity | undefined {
	switch (progress.type) {
		case "phase":
			return progress.phase === "waiting_for_input"
				? "waiting_for_input"
				: progress.phase === "idle"
					? "idle"
					: "running";
		case "compaction":
			return progress.status === "running" || progress.status === "waiting_retry" ? "running" : undefined;
		case "retry":
			return progress.status === "running" || progress.status === "waiting" ? "running" : undefined;
		case "assistant_delta":
		case "thinking_delta":
		case "tool_start":
		case "tool_update":
		case "tool_end":
		case "user_message":
		case "bash":
			return "running";
		case "tool_state":
			return ["success", "error", "cancelled", "interrupted"].includes(progress.activity.state)
				? undefined
				: "running";
		case "queue_update":
		case "status":
		case "usage":
			return undefined;
	}
}

function sessionActivityFromOperation(status: OperationSnapshot["status"]): SessionActivity | undefined {
	if (status === "accepted" || status === "running") return "running";
	if (status === "waiting_for_input") return "waiting_for_input";
	if (status === "completed" || status === "failed" || status === "aborted" || status === "interrupted") return status;
	return undefined;
}

type GatewaySessionSummary = SessionSummary & { roomMember?: true };

interface ProjectSessionsResult {
	sessions: SessionSummary[];
	rooms: readonly RoomSessionMembership[];
}

interface SessionListCache {
	generation: number;
	value: GatewaySessionSummary[];
	dirty?: boolean;
}
interface BootstrapProjectRefreshJob {
	sessionListGeneration: number;
	project: WebProject;
}

interface BootstrapProjectRefreshState {
	activeWorkers: number;
	jobs: BootstrapProjectRefreshJob[];
}
interface StaticGzipCacheEntry {
	size: number;
	mtimeMs: number;
	inode: number;
	body: Buffer;
}

interface UploadedFile {
	byteLength: number;
	contentHash: string;
	expiresAt: number;
	filename?: string;
	mimeType: string;
	persistedPath?: string;
}

interface PersistedUpload {
	byteLength: number;
	filename: string;
	mimeType: string;
	path: string;
	sourcePath: string;
}

class HttpError extends Error {
	readonly status: number;
	readonly code: string;
	readonly details?: JsonValue;

	constructor(status: number, code: string, message: string, details?: JsonValue) {
		super(message);
		this.name = "HttpError";
		this.status = status;
		this.code = code;
		this.details = details;
	}
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
	const code = object(error)?.code;
	return typeof code === "string" ? code : undefined;
}

function jsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function contentHash(content: Uint8Array): string {
	return createHash("sha256").update(content).digest("hex");
}

export function scopedRuntimeClientId(profile: string | undefined, browserClientId: string): string {
	return createHash("sha256")
		.update(`${profile ?? "default"}\0${browserClientId}`)
		.digest("hex");
}

function statusOf(error: unknown): number {
	if (error instanceof HttpError) return error.status;
	const candidate = object(error);
	return typeof candidate?.status === "number" && candidate.status >= 400 && candidate.status < 600
		? candidate.status
		: 500;
}

function toError(error: unknown): HttpError {
	if (error instanceof HttpError) return error;
	const candidate = object(error);
	const code = typeof candidate?.code === "string" ? candidate.code : "internal_error";
	const message = error instanceof Error ? error.message : String(error);
	if (code === "session_control_locked" || code === "session_locked")
		return new HttpError(409, code, "当前会话正在其他进程中使用");
	if (code === "web_companion_protocol_incompatible")
		return new HttpError(503, code, "当前 TUI 与 Web Runtime 的共享协议不兼容，请重启 TUI 后重试");
	if (code === "session_operation_active") return new HttpError(409, code, message);
	if (code === "invalid_session_lease") return new HttpError(409, code, "会话控制权已失效，请重新取得控制权");
	if (code === "operation_request_conflict") return new HttpError(409, code, "同一请求编号对应了不同内容");
	if (code === "operation_journal_corrupt") return new HttpError(503, code, "任务记录损坏，后台当前不可写");
	if (code === "instruction_conflict")
		return new HttpError(409, code, "全局 AGENTS.md 已被外部修改，请重新加载后再保存");
	if (code === "instruction_path_invalid") return new HttpError(400, code, "全局 AGENTS.md 路径无效");
	if (code === "project_file_conflict") return new HttpError(409, code, message);
	if (code === "api_key_invalid") return new HttpError(400, code, message);
	if (code === "invalid_content_chunk") return new HttpError(502, code, message);
	if (code === "git_credentials_required") return new HttpError(409, code, message);
	if (code === "project_file_not_editable" || code === "project_file_too_large") {
		return new HttpError(400, code, message);
	}
	if (
		[
			"invalid_project_path",
			"file_path_required",
			"file_name_required",
			"file_name_invalid",
			"file_not_regular",
			"file_not_directory",
			"upload_target_not_directory",
			"archive_name_invalid",
			"archive_empty",
		].includes(code)
	)
		return new HttpError(400, code, message);
	if (code === "project_path_escape" || code === "EACCES" || code === "EPERM")
		return new HttpError(403, code, message);
	if (code === "ENOENT" || code === "ENOTDIR") return new HttpError(404, "file_not_found", "文件或目录不存在");
	if (code === "file_not_found" || code === "upload_not_found" || code === "resource_not_found")
		return new HttpError(404, code, message);
	if (["file_name_conflict", "archive_name_conflict", "upload_offset_conflict"].includes(code))
		return new HttpError(409, code, message);
	if (["archive_entry_limit", "archive_path_too_long", "archive_too_large", "archive_entry_too_large"].includes(code))
		return new HttpError(413, code, message);
	return new HttpError(statusOf(error), code, message);
}

function parseJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolvePromise, reject) => {
		const contentLength = Number(request.headers["content-length"] ?? 0);
		if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
			reject(new HttpError(413, "request_too_large", "请求内容超过大小限制"));
			request.resume();
			return;
		}
		const chunks: Buffer[] = [];
		let total = 0;
		request.on("data", (chunk: Buffer) => {
			total += chunk.byteLength;
			if (total > MAX_BODY_BYTES) {
				reject(new HttpError(413, "request_too_large", "请求内容超过大小限制"));
				request.destroy();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => {
			if (chunks.length === 0) {
				resolvePromise({});
				return;
			}
			try {
				const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				const record = object(value);
				if (!record) throw new Error("请求体必须是 JSON 对象");
				resolvePromise(record);
			} catch (error) {
				reject(new HttpError(400, "invalid_json", error instanceof Error ? error.message : "请求体不是有效 JSON"));
			}
		});
		request.on("error", reject);
	});
}

// 手机端拉取项目与会话列表时响应可达兆级，大响应统一压缩发送。
const API_GZIP_MIN_BYTES = 32 * 1024;
const requestByResponse = new WeakMap<ServerResponse, IncomingMessage>();

function sendJson(response: ServerResponse, status: number, value: unknown, headers?: Record<string, string>): void {
	const body = JSON.stringify(value);
	const bytes = Buffer.byteLength(body);
	const request = requestByResponse.get(response);
	if (request && bytes >= API_GZIP_MIN_BYTES && acceptsGzip(request.headers["accept-encoding"])) {
		const compressed = gzipSync(body, { level: 1 });
		response.writeHead(status, {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": compressed.byteLength,
			"Content-Encoding": "gzip",
			Vary: "Accept-Encoding",
			"Cache-Control": "no-store",
			...headers,
		});
		response.end(compressed);
		return;
	}
	response.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": bytes,
		"Cache-Control": "no-store",
		...headers,
	});
	response.end(body);
}

function sendError(response: ServerResponse, error: unknown): void {
	const value = toError(error);
	sendJson(response, value.status, {
		error: {
			code: value.code,
			message: value.message,
			...(value.details === undefined ? {} : { details: value.details }),
		},
	});
}

function setSecurityHeaders(response: ServerResponse): void {
	response.setHeader("X-Content-Type-Options", "nosniff");
	response.setHeader("X-Frame-Options", "DENY");
	response.setHeader("Referrer-Policy", "same-origin");
	response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
	response.setHeader(
		"Content-Security-Policy",
		"default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
	);
}

function orderSessionSummaries<T extends SessionSummary>(
	sessions: readonly T[],
	sessionOrder?: readonly string[],
): T[] {
	if (!sessionOrder?.length) return [...sessions];
	const sessionsById = new Map(sessions.map((session) => [session.id, session]));
	const orderedIds = new Set<string>();
	const ordered = sessionOrder.flatMap((sessionId) => {
		const session = sessionsById.get(sessionId);
		if (!session) return [];
		orderedIds.add(sessionId);
		return [session];
	});
	return [...ordered, ...sessions.filter((session) => !orderedIds.has(session.id))];
}

function publicSessionSummary(
	session: GatewaySessionSummary,
	pinnedSessionIds?: readonly string[],
	readState?: SessionResultState,
): WebSessionSummary {
	const { path: _path, cwd: _cwd, ...result } = session;
	return {
		...result,
		...(pinnedSessionIds?.includes(result.id) ? { pinned: true } : {}),
		...(readState ? { result: readState } : {}),
		firstMessage:
			result.firstMessage.length > PUBLIC_SESSION_FIRST_MESSAGE_LIMIT
				? `${result.firstMessage.slice(0, PUBLIC_SESSION_FIRST_MESSAGE_LIMIT - 1)}…`
				: result.firstMessage,
	};
}

/** 项目设置（不含会话列表）的比较串，用于判断能否只补会话差量。 */
function projectSettingsKey(project: WebProjectResponse): string {
	const { sessions: _sessions, ...settings } = project;
	return JSON.stringify(settings);
}

function publicSessionSnapshot(snapshot: SessionStateSnapshot): WebSessionSnapshot {
	const { path: _path, cwd: _cwd, ...result } = snapshot;
	return result;
}

function sameSessionSnapshot(left: WebSessionSnapshot, right: WebSessionSnapshot): boolean {
	const leftModel = left.model;
	const rightModel = right.model;
	return (
		left.id === right.id &&
		left.name === right.name &&
		left.createdAt === right.createdAt &&
		left.updatedAt === right.updatedAt &&
		left.phase === right.phase &&
		left.activity === right.activity &&
		leftModel?.provider === rightModel?.provider &&
		leftModel?.id === rightModel?.id &&
		left.thinkingLevel === right.thinkingLevel &&
		left.fastMode === right.fastMode &&
		left.attached === right.attached &&
		left.writeAccess === right.writeAccess &&
		left.leafId === right.leafId &&
		left.queuedSteerCount === right.queuedSteerCount &&
		left.queuedFollowUpCount === right.queuedFollowUpCount &&
		JSON.stringify(left.queuedSteerMessages ?? []) === JSON.stringify(right.queuedSteerMessages ?? []) &&
		JSON.stringify(left.queuedFollowUpMessages ?? []) === JSON.stringify(right.queuedFollowUpMessages ?? []) &&
		left.contextTokens === right.contextTokens &&
		left.contextWindow === right.contextWindow &&
		left.transcriptGeneration === right.transcriptGeneration &&
		left.transcriptRevision === right.transcriptRevision &&
		left.toolActivityEpoch === right.toolActivityEpoch &&
		left.toolActivityRevision === right.toolActivityRevision &&
		JSON.stringify(left.toolActivities ?? []) === JSON.stringify(right.toolActivities ?? [])
	);
}

function publicTranscriptItem(item: TranscriptItem): WebTranscriptItem {
	// Web 页面只使用投影后的 view；原始 payload 可能包含大型工具输出，不能重复传输。
	const { payload: _payload, ...result } = item;
	return result;
}

function publicLease(lease: {
	leaseId: string;
	leaseGeneration: number;
	createdAt: number;
	updatedAt: number;
}): WebLease {
	return {
		leaseId: lease.leaseId,
		leaseGeneration: lease.leaseGeneration,
		createdAt: lease.createdAt,
		updatedAt: lease.updatedAt,
	};
}

function publicOperation(operation: OperationSnapshot, sessionId?: string): WebOperation {
	const {
		sessionPath: _sessionPath,
		clientInstanceId: _clientInstanceId,
		clientRequestId: _clientRequestId,
		payloadHash: _payloadHash,
		...result
	} = operation;
	return { ...result, ...(sessionId ? { sessionId } : {}) };
}

function parsePathParts(pathname: string): string[] {
	return pathname
		.split("/")
		.filter(Boolean)
		.map((part) => {
			try {
				return decodeURIComponent(part);
			} catch {
				throw new HttpError(400, "invalid_path", "请求路径不是有效编码");
			}
		});
}

function isInside(root: string, candidate: string): boolean {
	const value = relative(root, candidate);
	return value === "" || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

async function readChunks(read: (offset: number) => Promise<ContentChunk>, maxBytes: number): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let offset = 0;
	let total = 0;
	while (total < maxBytes) {
		const chunk = await read(offset);
		if (chunk.offset !== offset || (!chunk.done && chunk.nextOffset <= offset)) {
			throw new HttpError(502, "invalid_content_chunk", "后台返回了无效的文件分块");
		}
		const bytes = Buffer.from(chunk.data, "base64");
		const accepted = bytes.subarray(0, Math.min(bytes.byteLength, maxBytes - total));
		total += accepted.byteLength;
		chunks.push(new Uint8Array(accepted));
		offset = chunk.nextOffset;
		if (chunk.done || accepted.byteLength < bytes.byteLength) break;
	}
	const result = new Uint8Array(total);
	let position = 0;
	for (const part of chunks) {
		result.set(part, position);
		position += part.byteLength;
	}
	return result;
}

export class WebGatewayServer {
	readonly config: WebGatewayConfig;
	readonly registry: ProjectRegistry;
	readonly projectGroups: ProjectGroupRegistry;
	private readonly workspace: WorkspaceDatabase;
	private workspaceSnapshot?: ReturnType<WorkspaceDatabase["snapshot"]>;
	private readonly workspaceReadySockets = new WeakSet<WebSocket>();
	private workspaceTimer?: ReturnType<typeof setInterval>;
	private readonly sessionResults: SessionResultRegistry;
	private readonly modelProviderVisibility: ModelProviderVisibilityRegistry;
	private readonly contexts = new Map<string, BrowserContext>();
	private readonly bootstrapProjectRefreshes = new WeakMap<BrowserContext, BootstrapProjectRefreshState>();
	private readonly roomMembershipCache = new Map<string, readonly RoomSessionMembership[]>();
	private readonly roomMembershipRequests = new Map<string, Promise<ProjectSessionsResult>>();
	private readonly roomMembershipGeneration = new Map<string, number>();
	private roomMembershipEpoch = 0;
	private readonly sessions = new Map<string, SessionRef>();
	private readonly sessionIdsByPath = new Map<string, string>();
	private readonly webSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });
	private readonly server: Server;
	private readonly connections = new Set<Socket>();
	private closePromise?: Promise<void>;
	private readonly heartbeatTimer: ReturnType<typeof setInterval>;
	private readonly stopEventLoopWatch: () => void;
	private readonly uploadCleanupTimer: ReturnType<typeof setInterval>;
	private readonly uploadedFiles = new Map<string, UploadedFile>();
	private uploadReservedBytes = 0;
	private activeUploads = 0;
	private readonly staticGzipCache = new Map<string, StaticGzipCacheEntry>();
	private staticGzipCacheBytes = 0;
	private readonly productUpdate: ProductUpdateController;
	private readonly pushNotifications: PushNotifications;
	private pushContext?: BrowserContext;
	private modelCatalogRevision = 1;
	private readonly modelOptionsCache = new Map<string, { revision: number; value: ModelOptions }>();
	private readonly modelOptionsPromises = new Map<string, Promise<ModelOptions>>();
	private modelSettingsCache?: { revision: number; value: ModelSettingsResult };
	private modelSettingsPromise?: Promise<ModelSettingsResult>;
	private lastRuntimeModelCatalogEvent?: string;
	private readonly socketLiveness = new WeakMap<WebSocket, number>();
	private readonly socketIds = new WeakMap<WebSocket, string>();
	private readonly socketWriters = new WeakMap<WebSocket, WebSocketWriter>();
	private readonly detailSubscriptions = new WeakMap<WebSocket, Set<string>>();
	private readonly projectSubscriptions = new WeakMap<WebSocket, Set<string>>();
	private previousCpuSnapshot?: CpuSnapshot;
	private restartHandler?: () => void;
	private listening = false;
	private closed = false;

	constructor(config: WebGatewayConfig) {
		configureServiceEventLog(config.agentDir, config.serviceProfile);
		this.config = { ...config, host: DEFAULT_WEB_HOST };
		this.workspace = new WorkspaceDatabase(config.agentDir);
		this.registry = new ProjectRegistry(config.agentDir, this.workspace);
		this.projectGroups = new ProjectGroupRegistry(config.agentDir, this.workspace);
		this.modelProviderVisibility = new ModelProviderVisibilityRegistry(config.agentDir);
		this.sessionResults = new SessionResultRegistry(
			config.agentDir,
			(result) => {
				for (const context of this.contexts.values()) {
					context.bootstrapCache = undefined;
					this.broadcast(context, { type: "session_result", result });
				}
			},
			this.workspace,
		);
		this.productUpdate = new ProductUpdateController(config.agentDir);
		this.pushNotifications = new PushNotifications(config.agentDir, config.serviceProfile);
		this.server = createServer((request, response) => void this.handleRequest(request, response));
		this.server.on("connection", (socket) => {
			this.connections.add(socket);
			socket.once("close", () => this.connections.delete(socket));
		});
		this.server.on("upgrade", (request, socket, head) => void this.handleUpgrade(request, socket, head));
		this.webSockets.on("connection", (socket, request) => void this.handleWebSocket(socket, request));
		this.stopEventLoopWatch = watchGatewayEventLoop();
		this.heartbeatTimer = setInterval(() => this.checkWebSocketLiveness(), 15_000);
		this.heartbeatTimer.unref?.();
		this.uploadCleanupTimer = setInterval(() => void this.cleanupUploadedFiles(), UPLOAD_CLEANUP_MS);
		this.uploadCleanupTimer.unref?.();
	}

	async listen(): Promise<void> {
		await this.registry.load();
		void this.removeStaleUploads().catch(() => {});
		await this.projectGroups.load();
		await this.modelProviderVisibility.load();
		await this.sessionResults.load();
		this.workspaceSnapshot = this.workspace.snapshot();
		this.workspaceTimer = setInterval(() => {
			try {
				this.synchronizeWorkspace();
			} catch (error) {
				logGatewayConnection("workspace_sync_failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}, 500);
		this.workspaceTimer.unref?.();
		await this.pushNotifications.load();
		await new Promise<void>((resolvePromise, reject) => {
			this.server.once("error", reject);
			this.server.listen(this.config.port, this.config.host, () => {
				this.server.off("error", reject);
				this.listening = true;
				resolvePromise();
			});
		});
		logGatewayConnection("service_listening", {
			profile: this.config.serviceProfile ?? "default",
			port: this.config.port,
		});
		this.ensurePushConnection();
	}

	close(): Promise<void> {
		this.closePromise ??= this.shutdown();
		return this.closePromise;
	}

	private async shutdown(): Promise<void> {
		logGatewayConnection("service_stopping");
		this.closed = true;
		this.stopEventLoopWatch();
		clearInterval(this.heartbeatTimer);
		clearInterval(this.uploadCleanupTimer);
		clearInterval(this.workspaceTimer);
		// 未完成的 HTTP 请求和未响应关闭帧的 WebSocket 不能阻塞重新监听。
		const forceClose = setTimeout(() => {
			for (const socket of this.webSockets.clients) socket.terminate();
			for (const socket of this.connections) socket.destroy();
		}, 1_000);
		try {
			await this.cleanupUploadedFiles(true);
			for (const context of this.contexts.values()) {
				if (context.idleTimer) clearTimeout(context.idleTimer);
				if (context.reconnectTimer) clearTimeout(context.reconnectTimer);
				if (context.leaseRestoreTimer) clearTimeout(context.leaseRestoreTimer);
				if (context.bootstrapRetryTimer) clearTimeout(context.bootstrapRetryTimer);
				this.clearPendingProgress(context);
				for (const socket of context.sockets) socket.close(1001, "Web Gateway stopped");
				await context.client?.close().catch(() => {});
			}
			this.contexts.clear();
			this.roomMembershipCache.clear();
			this.roomMembershipRequests.clear();
			this.pushContext = undefined;
			await new Promise<void>((resolvePromise) => {
				if (!this.listening) {
					resolvePromise();
					return;
				}
				this.server.close(() => resolvePromise());
			});
			for (const socket of this.webSockets.clients) socket.terminate();
			this.webSockets.close();
			this.listening = false;
		} finally {
			clearTimeout(forceClose);
			await this.workspace.close();
			logGatewayConnection("service_stopped");
			flushServiceEventLog();
		}
	}

	getToken(): string {
		return this.config.token;
	}

	private restartAfterResponse(response: ServerResponse): void {
		response.once("finish", () => {
			setImmediate(() => this.restartHandler?.());
		});
	}

	setRestartHandler(handler: () => void): void {
		this.restartHandler = handler;
	}

	private createContext(id: string): BrowserContext {
		return {
			id,
			leases: new Map(),
			leasesToRestore: new Map(),
			leaseRestoreAttempt: 0,
			sockets: new Set(),
			projectFileWatches: new Map(),
			sessionListPromises: new Map(),
			sessionListCache: new Map(),
			projectSessionListGenerations: new Map(),
			staleProjects: new Set(),
			pendingProjectUpdates: new Map(),
			sessionSummaryState: new Map(),
			sessionSnapshotState: new Map(),
			sessionDetailState: new Map(),
			sessionListGeneration: 0,
			bootstrapGeneration: 0,
			resumeSessionIds: new Set(),
			activeRequests: 0,
			pendingProgress: [],
			reconnectAttempt: 0,
			bootstrapRetryAttempt: 0,
			connectionState: "unknown",
			cachesReleased: false,
		};
	}

	private touchContext(context: BrowserContext): void {
		if (context.idleTimer) {
			clearTimeout(context.idleTimer);
			context.idleTimer = undefined;
		}
		context.cachesReleased = false;
	}

	private clearPendingProgress(context: BrowserContext): void {
		if (context.progressTimer) {
			clearTimeout(context.progressTimer);
			context.progressTimer = undefined;
		}
		context.pendingProgress.length = 0;
	}

	private flushPendingProgress(context: BrowserContext): void {
		if (context.progressTimer) {
			clearTimeout(context.progressTimer);
			context.progressTimer = undefined;
		}
		if (context.pendingProgress.length === 0) return;
		const pending = context.pendingProgress.splice(0);
		for (const entry of pending) this.broadcastSessionProgress(context, entry.event);
	}

	private enqueueProgress(context: BrowserContext, event: WebSessionProgressEvent): void {
		if (shouldSendProgressImmediately(event.progress)) {
			this.flushPendingProgress(context);
			this.broadcastSessionProgress(context, event);
			return;
		}
		const key = progressCoalescingKey(event);
		const textDelta = event.progress.type === "assistant_delta" || event.progress.type === "thinking_delta";
		const previousIndex = key
			? textDelta
				? context.pendingProgress.length - 1
				: context.pendingProgress.findIndex((entry) => entry.key === key)
			: -1;
		const previous = context.pendingProgress[previousIndex];
		if (key && previous?.key === key) {
			context.pendingProgress.splice(previousIndex, 1);
			context.pendingProgress.push({
				key,
				event: { ...event, progress: mergeProgress(previous.event.progress, event.progress) },
			});
		} else {
			context.pendingProgress.push({ key, event });
		}
		const pendingText = context.pendingProgress.at(-1)?.event.progress;
		if (
			context.pendingProgress.length >= 64 ||
			(textDelta && pendingText && "text" in pendingText && pendingText.text.length >= 16 * 1024)
		) {
			this.flushPendingProgress(context);
			return;
		}
		if (context.progressTimer) return;
		const timer = setTimeout(() => {
			context.progressTimer = undefined;
			this.flushPendingProgress(context);
		}, PROGRESS_BATCH_MS);
		timer.unref?.();
		context.progressTimer = timer;
	}

	private scheduleContextCleanup(context: BrowserContext): void {
		if (this.contextCleanupBlocked(context) || context.idleTimer) return;
		const timer = setTimeout(
			() => {
				context.idleTimer = undefined;
				if (this.contextCleanupBlocked(context)) return;
				// 先释放可重建的缓存，保留 Runtime 连接和会话租约，让用户回到页面时不必重建会话。
				if (!context.cachesReleased) {
					context.cachesReleased = true;
					this.releaseContextCaches(context);
					this.scheduleContextCleanup(context);
					return;
				}
				this.destroyContext(context);
			},
			context.cachesReleased ? BROWSER_CONTEXT_IDLE_MS : BROWSER_CONTEXT_CACHE_IDLE_MS,
		);
		timer.unref?.();
		context.idleTimer = timer;
	}

	private contextCleanupBlocked(context: BrowserContext): boolean {
		return (
			(this.pushContext === context && this.pushNotifications.hasSubscriptions) ||
			this.closed ||
			this.contexts.get(context.id) !== context ||
			context.sockets.size > 0 ||
			context.activeRequests > 0 ||
			context.connectPromise !== undefined ||
			context.reconnectTimer !== undefined ||
			context.leaseRestoreTimer !== undefined ||
			context.bootstrapRetryTimer !== undefined
		);
	}

	private releaseContextCaches(context: BrowserContext): void {
		this.clearPendingProgress(context);
		context.sessionListPromises.clear();
		context.sessionListCache.clear();
		context.projectSessionListGenerations.clear();
		context.pendingProjectUpdates.clear();
		context.bootstrapCache = undefined;
	}

	private destroyContext(context: BrowserContext): void {
		this.contexts.delete(context.id);
		if (this.pushContext === context) this.pushContext = undefined;
		context.leases.clear();
		context.leasesToRestore.clear();
		context.deliveredWorkspace = undefined;
		this.releaseContextCaches(context);
		const client = context.client;
		context.client = undefined;
		context.initial = undefined;
		void client?.close().catch(() => {});
	}

	private invalidateBootstrap(context: BrowserContext, projectId?: string): void {
		context.bootstrapGeneration += 1;
		context.sessionListGeneration += 1;
		if (projectId) {
			context.projectSessionListGenerations.set(projectId, context.sessionListGeneration);
			context.sessionListCache.delete(projectId);
			context.sessionListPromises.delete(projectId);
			context.pendingProjectUpdates.delete(projectId);
			// 没有连接时客户端无法通过 HTTP 自行刷新，下次建连补扫这个项目。
			if (context.sockets.size === 0) context.staleProjects.add(projectId);
		} else {
			context.projectSessionListGenerations.clear();
			context.sessionListCache.clear();
			context.sessionListPromises.clear();
			context.pendingProjectUpdates.clear();
		}
		if (context.sockets.size === 0) this.invalidateSessionDetails(context);
	}

	private invalidateAllBootstraps(_projectId?: string): void {
		this.synchronizeWorkspace();
	}

	private synchronizeWorkspace(): void {
		const previous = this.workspaceSnapshot;
		if (this.closed || this.workspace.revision === previous?.revision) return;
		const snapshot = this.workspace.snapshot();
		const previousProjects = new Map(previous?.projects.map((project) => [project.id, project]));
		const changedResults = new Set(
			Object.keys(snapshot.results).filter(
				(id) => JSON.stringify(snapshot.results[id]) !== JSON.stringify(previous?.results[id]),
			),
		);
		const projects: WebProjectResponse[] = [];
		const sessionSummaries: Array<{ projectId: string; sessions: WebSessionSummary[] }> = [];
		for (const project of snapshot.projects) {
			const old = previousProjects.get(project.id);
			const sessions = project.recentSessions ?? [];
			if (old === project && !sessions.some((session) => changedResults.has(session.id))) continue;
			const { recentSessions: oldSessions = [], ...oldSettings } = old ?? {};
			const { recentSessions: _sessions, ...settings } = project;
			if (
				!old ||
				JSON.stringify(settings) !== JSON.stringify(oldSettings) ||
				sessions.length !== oldSessions.length ||
				sessions.some((session, index) => session.id !== oldSessions[index]?.id)
			) {
				projects.push(
					this.publicProject(project, sessions, project.sessionsIndexed === true, undefined, snapshot.results),
				);
				continue;
			}
			const changed = sessions.filter(
				(session, index) =>
					changedResults.has(session.id) ||
					(old !== project && JSON.stringify(session) !== JSON.stringify(oldSessions[index])),
			);
			if (changed.length > 0)
				sessionSummaries.push({
					projectId: project.id,
					sessions: changed.map((session) =>
						publicSessionSummary(session, project.pinnedSessionIds, snapshot.results[session.id]),
					),
				});
		}
		this.workspaceSnapshot = snapshot;
		const byId = new Map(snapshot.projects.map((project) => [project.id, project]));
		const update: WorkspaceUpdatePayload = {
			type: "workspace_updated",
			workspaceRevision: snapshot.revision,
			projectIds: snapshot.projects.map((project) => project.id),
			projects,
			sessionSummaries,
			projectGroups: snapshot.groups,
		};
		for (const context of this.contexts.values()) {
			context.bootstrapCache = undefined;
			for (const [projectId, cached] of context.sessionListCache) {
				const project = byId.get(projectId);
				if (!project) context.sessionListCache.delete(projectId);
				else if (project !== previousProjects.get(projectId))
					cached.value = orderSessionSummaries(project.recentSessions ?? [], project.sessionOrder);
			}
			if (context.sockets.size > 0 && context.client?.getSnapshot().connected)
				this.refreshBootstrapProjects(
					context,
					snapshot.projects.filter((project) => !project.sessionsIndexed),
				);
			this.deliverWorkspaceUpdate(context, update);
		}
	}

	/** 只推给已经拿到完整工作区的连接，避免增量事件与整包互相越序。 */
	private deliverWorkspaceUpdate(context: BrowserContext, update: WorkspaceUpdatePayload): void {
		const payload = JSON.stringify(update);
		let delivered = false;
		for (const socket of context.sockets) {
			if (!this.workspaceReadySockets.has(socket)) continue;
			this.sendWebSocket(socket, payload);
			delivered = true;
		}
		if (delivered) this.applyDeliveredWorkspaceUpdate(context, update);
	}

	/** 记录已送达的工作区变化，重连时以它为基线只补差量。 */
	private applyDeliveredWorkspaceUpdate(context: BrowserContext, update: WorkspaceUpdatePayload): void {
		const delivered = context.deliveredWorkspace;
		if (!delivered) return;
		const byId = new Map(delivered.projects.map((project) => [project.id, project]));
		for (const project of update.projects) byId.set(project.id, project);
		for (const entry of update.sessionSummaries) {
			const project = byId.get(entry.projectId);
			if (!project) continue;
			const incoming = new Map(entry.sessions.map((session) => [session.id, session]));
			byId.set(entry.projectId, {
				...project,
				sessions: project.sessions.map((session) => incoming.get(session.id) ?? session),
			});
		}
		delivered.revision = update.workspaceRevision;
		delivered.projects = update.projectIds.flatMap((id) => {
			const project = byId.get(id);
			return project ? [project] : [];
		});
	}

	/** 客户端声明的工作区版本：与已送达基线一致时只补差量，否则回退整包。 */
	private buildWorkspaceDelta(context: BrowserContext): WorkspaceUpdatePayload | undefined {
		const delivered = context.deliveredWorkspace;
		if (!delivered) return undefined;
		const snapshot = this.workspace.snapshot();
		const previousById = new Map(delivered.projects.map((project) => [project.id, project]));
		const projects: WebProjectResponse[] = [];
		const sessionSummaries: Array<{ projectId: string; sessions: WebSessionSummary[] }> = [];
		for (const project of snapshot.projects) {
			const sessions = project.recentSessions ?? [];
			const next = this.publicProject(
				project,
				sessions,
				project.sessionsIndexed === true,
				undefined,
				snapshot.results,
			);
			const previous = previousById.get(project.id);
			if (!previous) {
				projects.push(next);
				continue;
			}
			const previousSessions = previous.sessions;
			if (
				previousSessions.length !== next.sessions.length ||
				projectSettingsKey(previous) !== projectSettingsKey(next)
			) {
				projects.push(next);
				continue;
			}
			const changed = next.sessions.filter(
				(session, index) => JSON.stringify(session) !== JSON.stringify(previousSessions[index]),
			);
			if (changed.length > 0) sessionSummaries.push({ projectId: project.id, sessions: changed });
		}
		return {
			type: "workspace_updated",
			workspaceRevision: snapshot.revision,
			projectIds: snapshot.projects.map((project) => project.id),
			projects,
			sessionSummaries,
			projectGroups: snapshot.groups,
		};
	}
	private projectSessionListGeneration(context: BrowserContext, projectId: string): number {
		let generation = context.projectSessionListGenerations.get(projectId);
		if (generation === undefined) {
			generation = context.sessionListGeneration;
			context.projectSessionListGenerations.set(projectId, generation);
		}
		return generation;
	}

	private invalidateModelCatalog(): void {
		this.modelCatalogRevision += 1;
		this.modelOptionsCache.clear();
		this.modelOptionsPromises.clear();
		this.modelSettingsCache = undefined;
		this.modelSettingsPromise = undefined;
		for (const context of this.contexts.values()) {
			if (context.sockets.size > 0) {
				this.broadcast(context, { type: "model_catalog_changed", revision: this.modelCatalogRevision });
			}
		}
	}

	private async modelOptions(context: BrowserContext, includeProviders: readonly string[]): Promise<ModelOptions> {
		const overrides = this.modelProviderVisibility.read();
		const normalizedProviders = [
			...new Set([
				...includeProviders,
				...Object.entries(overrides).flatMap(([provider, visible]) => (visible ? [provider] : [])),
			]),
		].sort();
		const key = normalizedProviders.join("\0");
		const cached = this.modelOptionsCache.get(key);
		if (cached?.revision === this.modelCatalogRevision) return cached.value;
		const pending = this.modelOptionsPromises.get(key);
		if (pending) return pending;
		const revision = this.modelCatalogRevision;
		const promise = this.getClient(context).then((client) =>
			client.request<ModelOptions>({
				command: "list_model_options",
				...(normalizedProviders.length > 0 ? { includeProviders: normalizedProviders } : {}),
			}),
		);
		const tracked = promise
			.then(async (value) => {
				if (revision !== this.modelCatalogRevision) {
					if (this.modelOptionsPromises.get(key) === tracked) this.modelOptionsPromises.delete(key);
					return this.modelOptions(context, includeProviders);
				}
				this.modelOptionsCache.set(key, { revision, value });
				return value;
			})
			.finally(() => {
				if (this.modelOptionsPromises.get(key) === tracked) this.modelOptionsPromises.delete(key);
			});
		this.modelOptionsPromises.set(key, tracked);
		return tracked;
	}

	private async modelSettings(context: BrowserContext): Promise<ModelSettingsResult> {
		if (this.modelSettingsCache?.revision === this.modelCatalogRevision) return this.modelSettingsCache.value;
		if (this.modelSettingsPromise) return this.modelSettingsPromise;
		const revision = this.modelCatalogRevision;
		const promise = this.getClient(context).then(async (client) => {
			const [models, providers, imageModelProviders] = await Promise.all([
				client.request<ModelSummary[]>({ command: "list_models" }),
				client.request<ModelProviderSummary[]>({ command: "list_model_providers" }),
				client.request<{ imageModelProviders?: ImageModelSettings }>({ command: "get_image_model_settings" }),
			]);
			return { models, providers, imageModelProviders: imageModelProviders.imageModelProviders };
		});
		const tracked = promise
			.then(async (value) => {
				if (revision !== this.modelCatalogRevision) {
					if (this.modelSettingsPromise === tracked) this.modelSettingsPromise = undefined;
					return this.modelSettings(context);
				}
				this.modelSettingsCache = { revision, value };
				return value;
			})
			.finally(() => {
				if (this.modelSettingsPromise === tracked) this.modelSettingsPromise = undefined;
			});
		this.modelSettingsPromise = tracked;
		return tracked;
	}

	private async syncProjectWatcher(context: BrowserContext, projectId: string): Promise<void> {
		const project = this.registry.get(projectId);
		const cwd = project?.cwd ?? context.projectFileWatches.get(projectId);
		if (!cwd) return;
		const subscribed =
			project && [...context.sockets].some((socket) => this.projectSubscriptionsFor(socket).has(projectId));
		if (subscribed) context.projectFileWatches.set(projectId, cwd);
		else context.projectFileWatches.delete(projectId);
		try {
			const client = context.client ?? (subscribed ? await this.getClient(context) : undefined);
			if (!client) return;
			await client.request({
				command: context.projectFileWatches.has(projectId) ? "watch_project_files" : "unwatch_project_files",
				cwd,
			});
		} catch (error) {
			logGatewayConnection("project_watcher_failed", {
				projectId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private contextFor(request: IncomingMessage, response?: ServerResponse, url?: URL): BrowserContext {
		const header = request.headers["x-lystar-client-id"];
		const headerValue = Array.isArray(header) ? header[0] : header;
		const queryValue = url?.searchParams.get("clientId") ?? undefined;
		const cookieClientId = cookieValue(request.headers.cookie, "lystar_web_client");
		const browserClientId = isValidClientId(headerValue)
			? headerValue
			: isValidClientId(queryValue)
				? queryValue
				: isValidClientId(cookieClientId)
					? cookieClientId
					: randomUUID();
		if (
			response &&
			!isValidClientId(headerValue) &&
			!isValidClientId(queryValue) &&
			!isValidClientId(cookieClientId)
		) {
			response.setHeader("Set-Cookie", `lystar_web_client=${browserClientId}; Path=/; SameSite=Lax; HttpOnly`);
		}
		const id = scopedRuntimeClientId(this.config.serviceProfile, browserClientId);
		let context = this.contexts.get(id);
		if (!context) {
			context = this.createContext(id);
			this.contexts.set(id, context);
		}
		this.touchContext(context);
		return context;
	}

	private assertToken(request: IncomingMessage, websocket = false, url?: URL): void {
		const header = Array.isArray(request.headers.authorization)
			? request.headers.authorization[0]
			: request.headers.authorization;
		const candidate = bearerToken(header) ?? (websocket ? url?.searchParams.get("token")?.trim() : undefined);
		if (!candidate || candidate !== this.config.token)
			throw new HttpError(401, "unauthorized", "需要有效的 Web 密码");
	}

	private async getClient(context: BrowserContext): Promise<RuntimeProtocolClient> {
		if (context.client?.getSnapshot().connected) return context.client;
		if (context.connectPromise) return context.connectPromise;
		const wasDisconnected = context.connectionState === "disconnected";
		let connectedClient: RuntimeProtocolClient | undefined;
		const promise = connectRuntimeClient(
			this.config,
			context.id,
			(event) => this.handleHostEvent(context, event),
			(error) => this.handleRuntimeDisconnect(context, connectedClient, error),
		)
			.then(async (result) => {
				if (this.closed) {
					await result.client.close().catch(() => {});
					throw new Error("Web Gateway 已关闭");
				}
				connectedClient = result.client;
				context.client = result.client;
				context.initial = result.initial;
				for (const projectId of context.projectFileWatches.keys()) void this.syncProjectWatcher(context, projectId);
				void this.restoreContextLeases(context, result.client).catch((error: unknown) => {
					logGatewayConnection("lease_restore_failed", {
						clientInstanceId: context.id,
						error: error instanceof Error ? error.message : String(error),
					});
				});
				if (context.client !== result.client) throw new Error("Web Runtime 在恢复会话控制权时断开");
				context.connectionState = "connected";
				logGatewayConnection("runtime_connected", { clientInstanceId: context.id });
				context.reconnectAttempt = 0;
				if (wasDisconnected) this.invalidateModelCatalog();
				if (wasDisconnected && context.sockets.size > 0) {
					this.broadcast(context, { type: "connection_state", connected: true, message: "Web Runtime 已恢复" });
					void this.pushBootstrap(context);
				}
				return result.client;
			})
			.finally(() => {
				if (context.connectPromise === promise) context.connectPromise = undefined;
				if (!context.client && (context.sockets.size > 0 || context === this.pushContext))
					this.scheduleReconnect(context);
				this.scheduleContextCleanup(context);
			});
		context.connectPromise = promise;
		return promise;
	}

	private handleRuntimeDisconnect(context: BrowserContext, client?: RuntimeProtocolClient, error?: Error): void {
		if (this.closed || (client && context.client && context.client !== client)) return;
		logGatewayConnection("runtime_disconnected", {
			clientInstanceId: context.id,
			error: error?.message ?? "connection_closed",
		});
		context.client = undefined;
		context.initial = undefined;
		if (context.leaseRestoreTimer) clearTimeout(context.leaseRestoreTimer);
		context.leaseRestoreTimer = undefined;
		this.clearPendingProgress(context);
		this.invalidateBootstrap(context);
		if (context.sockets.size > 0) this.invalidateSessionDetails(context);
		this.roomMembershipEpoch += 1;
		this.roomMembershipCache.clear();
		this.roomMembershipRequests.clear();
		const shouldNotify = context.connectionState !== "disconnected" && context.sockets.size > 0;
		context.connectionState = "disconnected";
		if (shouldNotify) {
			this.broadcast(context, {
				type: "connection_state",
				connected: false,
				message: error?.message ?? "Web Runtime 已断开",
			});
		}
		this.scheduleReconnect(context);
		this.scheduleContextCleanup(context);
	}

	private scheduleReconnect(context: BrowserContext): void {
		if (
			this.closed ||
			context.reconnectTimer ||
			context.connectPromise ||
			(context.sockets.size === 0 && !(this.pushContext === context && this.pushNotifications.hasSubscriptions))
		)
			return;
		const delay = Math.min(5_000, 250 * 2 ** Math.min(context.reconnectAttempt, 5));
		context.reconnectAttempt += 1;
		logGatewayConnection("runtime_reconnect_scheduled", {
			clientInstanceId: context.id,
			delayMs: delay,
			attempt: context.reconnectAttempt,
		});
		const timer = setTimeout(() => {
			context.reconnectTimer = undefined;
			void this.getClient(context).catch(() => {});
		}, delay);
		timer.unref?.();
		context.reconnectTimer = timer;
	}

	private scheduleLeaseRestore(context: BrowserContext, client: RuntimeProtocolClient): void {
		if (this.closed || context.client !== client || context.leaseRestoreTimer || context.sockets.size === 0) return;
		const subscribed = [...context.leasesToRestore.keys()].some((sessionId) =>
			[...context.sockets].some((socket) => this.subscriptionsFor(socket).has(sessionId)),
		);
		if (!subscribed) return;
		const delayMs = Math.min(30_000, 500 * 2 ** Math.min(context.leaseRestoreAttempt, 6));
		context.leaseRestoreAttempt += 1;
		logGatewayConnection("lease_restore_scheduled", {
			clientInstanceId: context.id,
			delayMs,
			attempt: context.leaseRestoreAttempt,
		});
		const timer = setTimeout(() => {
			context.leaseRestoreTimer = undefined;
			if (this.closed || context.client !== client || context.sockets.size === 0) {
				this.scheduleContextCleanup(context);
				return;
			}
			void this.restoreContextLeases(context, client).catch((error: unknown) => {
				logGatewayConnection("lease_restore_failed", {
					clientInstanceId: context.id,
					error: error instanceof Error ? error.message : String(error),
				});
				this.scheduleLeaseRestore(context, client);
			});
		}, delayMs);
		timer.unref?.();
		context.leaseRestoreTimer = timer;
	}

	private async restoreContextLeases(context: BrowserContext, client: RuntimeProtocolClient): Promise<void> {
		if (context.leaseRestoreTimer) clearTimeout(context.leaseRestoreTimer);
		context.leaseRestoreTimer = undefined;
		const subscribedSessionIds = new Set<string>();
		for (const socket of context.sockets) {
			for (const sessionId of this.subscriptionsFor(socket)) subscribedSessionIds.add(sessionId);
		}
		if (context.leaseRestoreClient !== client) {
			for (const [sessionId, lease] of context.leases) context.leasesToRestore.set(sessionId, lease);
			context.leases.clear();
			context.leaseRestoreClient = client;
		}
		const previousLeases = [...context.leasesToRestore.entries()];
		const restoreLease = async ([sessionId, previous]: [string, ContextLease]): Promise<void> => {
			try {
				const result = await client.request<{ lease: ContextLease }>({
					command: "acquire_session",
					sessionPath: previous.sessionPath,
					deferActivation: true,
					clientInstanceId: context.id,
				});
				if (context.client !== client || context.leasesToRestore.get(sessionId) !== previous) return;
				context.leasesToRestore.delete(sessionId);
				context.leases.set(sessionId, result.lease);
				context.leaseRestoreAttempt = 0;
				logGatewayConnection("lease_restored", {
					clientInstanceId: context.id,
					sessionId,
					sessionPath: previous.sessionPath,
				});
				context.bootstrapCache = undefined;
				const payload = JSON.stringify({ type: "session_lease", sessionId, lease: publicLease(result.lease) });
				for (const socket of context.sockets) {
					if (this.subscriptionsFor(socket).has(sessionId)) this.sendWebSocket(socket, payload);
				}
			} catch (error) {
				if (context.client === client && context.leasesToRestore.get(sessionId) === previous)
					logGatewayConnection("lease_restore_failed", {
						clientInstanceId: context.id,
						sessionId,
						sessionPath: previous.sessionPath,
						error: error instanceof Error ? error.message : String(error),
					});
			}
		};
		const ordered = [
			...previousLeases.filter(([sessionId]) => subscribedSessionIds.has(sessionId)),
			...previousLeases.filter(([sessionId]) => !subscribedSessionIds.has(sessionId)),
		];
		await Promise.all(ordered.map(restoreLease));
		this.scheduleLeaseRestore(context, client);
	}

	private async buildBootstrap(context: BrowserContext): Promise<BootstrapResponse> {
		const cached = context.bootstrapCache;
		if (
			cached &&
			cached.generation === context.bootstrapGeneration &&
			cached.value.workspaceRevision === this.workspace.revision
		)
			return cached.value;
		if (context.bootstrapPromise) return context.bootstrapPromise;
		const startedAt = Date.now();
		logGatewayConnection("bootstrap_started", {
			clientInstanceId: context.id,
			projects: this.registry.list().length,
		});
		const promise = (async () => {
			const client = await this.getClient(context);
			const hello = client.getSnapshot().hello;
			const initial = await client.request<RuntimeInitialSnapshot>({ command: "get_snapshot" });
			if (context.client !== client || !client.getSnapshot().connected)
				throw new Error("Web Runtime 在读取工作区时断开");
			context.initial = initial;
			const generation = context.bootstrapGeneration;
			const sessionIdsByPath = new Map(this.sessionIdsByPath);
			await this.sessionResults.observe(this.registry.list().flatMap((project) => project.recentSessions ?? []));
			const shared = this.workspace.snapshot();
			const registeredProjects = shared.projects;
			const projects = registeredProjects.map((project) => {
				const sessions = project.recentSessions ?? [];
				for (const session of sessions) sessionIdsByPath.set(session.path, session.id);
				return this.publicProject(project, sessions, project.sessionsIndexed === true, undefined, shared.results);
			});
			const operations = new Map(initial.operations.map((operation) => [operation.operationId, operation]));
			for (const operation of client.getSnapshot().operations.values()) {
				const previous = operations.get(operation.operationId);
				if (!previous || operation.updatedAt > previous.updatedAt) operations.set(operation.operationId, operation);
			}
			for (const snapshot of initial.sessions) {
				this.sessionIdsByPath.set(snapshot.path, snapshot.id);
				sessionIdsByPath.set(snapshot.path, snapshot.id);
			}
			const value: BootstrapResponse = {
				workspaceRevision: shared.revision,
				projects,
				projectGroups: shared.groups,
				capabilities: hello?.capabilities ?? [],
				connection: {
					connected: true,
					host: "Web Host",
					...(hello?.productVersion ? { productVersion: hello.productVersion } : {}),
				},
				pendingUiRequests: initial.pendingUiRequests ?? [],
				operations: [...operations.values()].map((operation) =>
					publicOperation(operation, sessionIdsByPath.get(operation.sessionPath)),
				),
				leases: [...context.leases.entries()].map(([sessionId, lease]) => ({
					sessionId,
					lease: publicLease(lease),
				})),
			};
			context.bootstrapCache = { generation, value };
			// 只补从未索引过和离线期间变化的项目；其余项目由浏览器订阅时按需刷新，避免每次建连都重扫全部项目目录。
			this.refreshBootstrapProjects(
				context,
				registeredProjects.filter((project) => !project.sessionsIndexed || context.staleProjects.has(project.id)),
			);
			return value;
		})();
		context.bootstrapPromise = promise;
		try {
			const result = await promise;
			logGatewayConnection("bootstrap_succeeded", {
				clientInstanceId: context.id,
				elapsedMs: Date.now() - startedAt,
			});
			return result;
		} catch (error) {
			logGatewayConnection("bootstrap_failed", {
				clientInstanceId: context.id,
				elapsedMs: Date.now() - startedAt,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		} finally {
			if (context.bootstrapPromise === promise) context.bootstrapPromise = undefined;
		}
	}

	private async listProjectSessions(context: BrowserContext, project: WebProject): Promise<GatewaySessionSummary[]> {
		const generation = this.projectSessionListGeneration(context, project.id);
		const cached = context.sessionListCache.get(project.id);
		const pending = context.sessionListPromises.get(project.id);
		if (pending) return pending;
		if (cached?.generation === generation && !cached.dirty) return cached.value;
		if (cached) cached.dirty = false;
		const sessionsRevision = this.registry.getSessionRevision(project.id);
		const request = (async () => {
			const client = await this.getClient(context);
			const cachedRooms = this.roomMembershipCache.get(project.cwd);
			const pendingRooms = this.roomMembershipRequests.get(project.cwd);
			const membershipGeneration = this.roomMembershipGeneration.get(project.cwd) ?? 0;
			const membershipEpoch = this.roomMembershipEpoch;
			let result: ProjectSessionsResult;
			if (cachedRooms || pendingRooms) {
				const [sessions, rooms] = await Promise.all([
					client.request<SessionSummary[]>(
						{ command: "list_sessions", cwd: project.cwd, metadataOnly: true },
						{ keepConnectionOnTimeout: true },
					),
					pendingRooms
						? pendingRooms.then(
								(response) => response.rooms,
								() =>
									client.request<RoomSessionMembership[]>(
										{ command: "room_project_list", cwd: project.cwd },
										{ keepConnectionOnTimeout: true },
									),
							)
						: Promise.resolve(cachedRooms ?? []),
				]);
				result = { sessions, rooms };
			} else {
				const request = client.request<ProjectSessionsResult>(
					{ command: "list_project_sessions", cwd: project.cwd },
					{ keepConnectionOnTimeout: true },
				);
				this.roomMembershipRequests.set(project.cwd, request);
				try {
					result = await request;
				} finally {
					if (this.roomMembershipRequests.get(project.cwd) === request)
						this.roomMembershipRequests.delete(project.cwd);
				}
			}
			const { sessions, rooms } = result;
			if (
				!cachedRooms &&
				membershipEpoch === this.roomMembershipEpoch &&
				membershipGeneration === (this.roomMembershipGeneration.get(project.cwd) ?? 0)
			)
				this.roomMembershipCache.set(project.cwd, rooms);
			const sessionsById = new Map<string, SessionSummary>();
			for (const session of sessions) {
				const existing = sessionsById.get(session.id);
				if (!existing || session.updatedAt > existing.updatedAt) sessionsById.set(session.id, session);
			}
			const uniqueSessions = [...sessionsById.values()].sort(
				(left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id),
			);
			for (const session of uniqueSessions) {
				if (!this.sessions.has(session.id)) {
					this.sessions.set(session.id, {
						id: session.id,
						path: session.path,
						projectId: project.id,
						cwd: session.cwd,
					});
				}
				this.sessionIdsByPath.set(session.path, session.id);
			}
			await this.sessionResults.observe(uniqueSessions);
			const roomAwareSessions = markRoomAgentSessions(uniqueSessions, rooms);
			if (generation === this.projectSessionListGeneration(context, project.id))
				await this.registry.setRecentSessions(project.id, uniqueSessions, sessionsRevision);
			const refreshedProject = this.registry.get(project.id) ?? project;
			const orderedSessions = orderSessionSummaries(roomAwareSessions, refreshedProject.sessionOrder);
			if (generation === this.projectSessionListGeneration(context, project.id)) {
				context.sessionListCache.set(project.id, {
					generation,
					value: orderedSessions,
					...(cached?.dirty ? { dirty: true } : {}),
				});
				this.updateBootstrapProject(
					context,
					context.bootstrapGeneration,
					this.publicProject(refreshedProject, orderedSessions, true),
				);
			}
			return orderedSessions;
		})();
		context.sessionListPromises.set(project.id, request);
		try {
			return await request;
		} catch (error) {
			if (cached) cached.dirty = true;
			throw error;
		} finally {
			if (context.sessionListPromises.get(project.id) === request) context.sessionListPromises.delete(project.id);
		}
	}

	private publicProject(
		project: WebProject,
		sessions: SessionSummary[],
		sessionsLoaded = true,
		sessionsError?: string,
		results: Record<string, SessionResultState> = this.workspace.readResults().results,
	): WebProjectResponse {
		return {
			id: project.id,
			name: project.name,
			path: project.cwd,
			...(project.pinned ? { pinned: true } : {}),
			...(project.color ? { color: project.color } : {}),
			...(project.archived ? { archived: true } : {}),
			sessions: sessions.map((session) =>
				publicSessionSummary(session, project.pinnedSessionIds, results[session.id]),
			),
			sessionsLoaded,
			...(sessionsError === undefined ? {} : { sessionsError }),
		};
	}

	private refreshBootstrapProjects(context: BrowserContext, projects: WebProject[]): void {
		let state = this.bootstrapProjectRefreshes.get(context);
		if (!state) {
			state = { activeWorkers: 0, jobs: [] };
			this.bootstrapProjectRefreshes.set(context, state);
		}
		state.jobs = state.jobs.filter(
			(job) => job.sessionListGeneration === this.projectSessionListGeneration(context, job.project.id),
		);
		const queuedProjectIds = new Set(state.jobs.map((job) => job.project.id));
		for (const project of projects) {
			if (queuedProjectIds.has(project.id)) continue;
			state.jobs.push({ sessionListGeneration: this.projectSessionListGeneration(context, project.id), project });
			queuedProjectIds.add(project.id);
		}
		this.pumpBootstrapProjectRefresh(context, state);
	}

	private pumpBootstrapProjectRefresh(context: BrowserContext, state: BootstrapProjectRefreshState): void {
		while (!this.closed && state.activeWorkers < BOOTSTRAP_PROJECT_REFRESH_CONCURRENCY && state.jobs.length > 0) {
			const job = state.jobs.shift()!;
			if (this.projectSessionListGeneration(context, job.project.id) !== job.sessionListGeneration) continue;
			state.activeWorkers += 1;
			void this.listProjectSessions(context, job.project)
				.then(() => {
					if (this.projectSessionListGeneration(context, job.project.id) !== job.sessionListGeneration) return;
					const currentProject = this.registry.get(job.project.id);
					if (
						!currentProject ||
						context.sessionListCache.get(job.project.id)?.generation !== job.sessionListGeneration
					)
						return;
					this.synchronizeWorkspace();
				})
				.catch((error: unknown) => {
					if (
						this.projectSessionListGeneration(context, job.project.id) !== job.sessionListGeneration ||
						context.sessionListCache.get(job.project.id)?.generation === job.sessionListGeneration
					)
						return;
					const currentProject = this.registry.get(job.project.id);
					if (!currentProject) return;
					const message = error instanceof Error ? error.message : String(error);
					const response = this.publicProject(currentProject, currentProject.recentSessions ?? [], false, message);
					this.updateBootstrapProject(context, context.bootstrapGeneration, response);
					this.emitProjectUpdate(context, context.bootstrapGeneration, response);
				})
				.finally(() => {
					context.staleProjects.delete(job.project.id);
					state.activeWorkers -= 1;
					this.pumpBootstrapProjectRefresh(context, state);
				});
		}
		if (
			state.activeWorkers === 0 &&
			state.jobs.length === 0 &&
			!this.closed &&
			!context.bootstrapPromise &&
			context.sockets.size > 0 &&
			context.bootstrapCache &&
			context.bootstrapCache.generation !== context.bootstrapGeneration
		)
			void this.pushBootstrap(context);
	}

	private updateBootstrapProject(context: BrowserContext, generation: number, project: WebProjectResponse): void {
		if (context.bootstrapGeneration !== generation) return;
		const cached = context.bootstrapCache;
		if (!cached || cached.generation !== generation) return;
		const index = cached.value.projects.findIndex((candidate) => candidate.id === project.id);
		if (index >= 0) cached.value.projects[index] = project;
	}

	private updateSessionListSummary(
		context: BrowserContext,
		sessionId: string,
		update: Partial<Pick<SessionSummary, "name" | "activity" | "updatedAt" | "writeAccess" | "operationUpdatedAt">>,
	): void {
		const ref = this.sessions.get(sessionId);
		if (!ref) return;
		const { writeAccess: _writeAccess, ...sharedUpdate } = update;
		void this.registry.updateSessionSummary(ref.projectId, sessionId, sharedUpdate).catch((error: unknown) => {
			logGatewayConnection("workspace_summary_write_failed", {
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		});
		const cached = context.sessionListCache.get(ref.projectId);
		if (cached?.generation !== this.projectSessionListGeneration(context, ref.projectId)) return;
		const index = cached.value.findIndex((session) => session.id === sessionId);
		if (index < 0) return;
		const previous = cached.value[index];
		cached.value[index] = {
			...previous,
			...update,
			updatedAt: Math.max(previous.updatedAt, update.updatedAt ?? previous.updatedAt),
		};
		const project = context.bootstrapCache?.value.projects.find((project) => project.id === ref.projectId);
		const sessionIndex = project?.sessions.findIndex((session) => session.id === sessionId) ?? -1;
		if (!project || sessionIndex < 0) return;
		project.sessions[sessionIndex] = publicSessionSummary(
			cached.value[index],
			project.sessions[sessionIndex].pinned ? [sessionId] : undefined,
			this.sessionResults.get(sessionId),
		);
	}

	private emitProjectUpdate(context: BrowserContext, generation: number, project: WebProjectResponse): void {
		if (context.bootstrapGeneration !== generation) return;
		const event = { type: "project_updated", project, workspaceRevision: this.workspace.revision };
		if (context.sockets.size > 0) {
			this.broadcast(context, event);
			this.recordDeliveredProject(context, project);
		} else context.pendingProjectUpdates.set(project.id, { generation, project });
	}

	/** 记录已广播的项目快照，避免重连差量重复下发同一项目；版本号不变，客户端不因项目事件推进工作区版本。 */
	private recordDeliveredProject(context: BrowserContext, project: WebProjectResponse): void {
		const delivered = context.deliveredWorkspace;
		if (!delivered) return;
		const index = delivered.projects.findIndex((candidate) => candidate.id === project.id);
		if (index < 0) return;
		delivered.projects[index] = project;
	}

	private async resolveSession(context: BrowserContext, sessionId: string): Promise<SessionRef> {
		const cached = this.sessions.get(sessionId);
		if (cached) return cached;
		const projects = this.registry.list();
		for (const project of projects) {
			const recent = project.recentSessions?.find(
				(session) => session.id === sessionId && session.cwd === project.cwd,
			);
			if (!recent) continue;
			try {
				if (!(await stat(recent.path)).isFile()) continue;
			} catch {
				continue;
			}
			const resolved = { id: recent.id, path: recent.path, projectId: project.id, cwd: recent.cwd };
			this.sessions.set(sessionId, resolved);
			this.sessionIdsByPath.set(recent.path, sessionId);
			return resolved;
		}
		for (const project of projects) {
			const sessions = await this.listProjectSessions(context, project);
			const session = sessions.find((candidate) => candidate.id === sessionId);
			if (session) return this.sessions.get(session.id)!;
		}
		throw new HttpError(404, "session_not_found", "未找到会话");
	}

	private project(id: string): WebProject {
		const project = this.registry.get(id);
		if (!project) throw new HttpError(404, "project_not_found", "未找到项目");
		return project;
	}

	private projectPath(project: WebProject, input: string | undefined): string {
		const value = input?.trim() ?? "";
		if (!value) return project.cwd;
		if (value.includes("\0") || isAbsolute(value))
			throw new HttpError(400, "invalid_project_path", "项目路径必须是相对路径");
		const candidate = resolve(project.cwd, value);
		if (!isInside(project.cwd, candidate))
			throw new HttpError(403, "project_path_escape", "目标路径不在当前项目范围内");
		return candidate;
	}

	private async deleteSessions(context: BrowserContext, sessionIds: string[]): Promise<SessionDeleteResult> {
		const client = await this.getClient(context);
		const resolved = await Promise.all(
			sessionIds.map(async (sessionId) => {
				try {
					return { sessionId, session: await this.resolveSession(context, sessionId) };
				} catch (error) {
					const value = toError(error);
					return {
						sessionId,
						failure: { sessionId, status: value.status, code: value.code, message: value.message },
					};
				}
			}),
		);
		const items = resolved.flatMap((entry) =>
			entry.session ? [{ cwd: entry.session.cwd, sessionPath: entry.session.path }] : [],
		);
		const runtimeResult =
			items.length > 0
				? await client.request<{
						deletedPaths: string[];
						failures: Array<{ sessionPath: string; code: string; message: string; retryable?: boolean }>;
					}>({
						command: "delete_sessions",
						items,
						clientInstanceId: context.id,
						clientRequestId: randomUUID(),
					})
				: { deletedPaths: [], failures: [] };
		const sessionIdByPath = new Map(
			resolved.flatMap((entry) => (entry.session ? [[entry.session.path, entry.sessionId] as const] : [])),
		);
		const deletedIds = runtimeResult.deletedPaths.flatMap((path) => {
			const sessionId = sessionIdByPath.get(path);
			if (!sessionId) return [];
			context.leases.delete(sessionId);
			context.leasesToRestore.delete(sessionId);
			this.sessions.delete(sessionId);
			if (this.sessionIdsByPath.get(path) === sessionId) this.sessionIdsByPath.delete(path);
			return [sessionId];
		});
		const failures: SessionDeleteFailure[] = [
			...resolved.flatMap((entry) => (entry.failure ? [entry.failure] : [])),
			...runtimeResult.failures.flatMap((failure) => {
				const sessionId = sessionIdByPath.get(failure.sessionPath);
				if (!sessionId) return [];
				return [
					{
						sessionId,
						status: failure.code === "not_found" ? 404 : failure.retryable ? 409 : 500,
						code: failure.code,
						message: failure.message,
					},
				];
			}),
		];
		if (deletedIds.length > 0) this.invalidateBootstrap(context);
		return { deletedIds, failures };
	}

	/**
	 * 返回该浏览器上下文可用的会话租约；本地没有租约时向 Runtime 获取一个。
	 * Runtime 允许同一会话存在多个客户端租约，命令由 Runtime 串行执行。
	 */
	private async ensureSessionLease(
		context: BrowserContext,
		sessionId: string,
		options: { refresh?: boolean } = {},
	): Promise<SessionLease> {
		if (!options.refresh) {
			const cached = context.leases.get(sessionId);
			if (cached) return { ...cached, clientInstanceId: context.id };
		}
		const session = await this.resolveSession(context, sessionId);
		const client = await this.getClient(context);
		const result = await client.request<{ lease: ContextLease }>({
			command: "acquire_session",
			sessionPath: session.path,
			clientInstanceId: context.id,
		});
		context.leases.set(sessionId, result.lease);
		context.leasesToRestore.delete(sessionId);
		context.bootstrapCache = undefined;
		const payload = JSON.stringify({ type: "session_lease", sessionId, lease: publicLease(result.lease) });
		for (const socket of context.sockets) {
			if (this.subscriptionsFor(socket).has(sessionId)) this.sendWebSocket(socket, payload);
		}
		return { ...result.lease, clientInstanceId: context.id };
	}

	/**
	 * 会话命令统一入口：先取得租约，租约失效时重新获取并重试一次，
	 * 避免 Runtime 重启或租约回收把控制权状态暴露给页面。
	 */
	private async requestSession<T>(
		context: BrowserContext,
		sessionId: string,
		build: (lease: SessionLease) => Command,
		options?: RequestOptions,
	): Promise<T> {
		const client = await this.getClient(context);
		const lease = await this.ensureSessionLease(context, sessionId);
		try {
			return await client.request<T>(build(lease), options);
		} catch (error) {
			if (errorCodeOf(error) !== "invalid_session_lease") throw error;
			context.leases.delete(sessionId);
			const refreshed = await this.ensureSessionLease(context, sessionId, { refresh: true });
			return await client.request<T>(build(refreshed), options);
		}
	}

	private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const requestId = randomUUID();
		const startedAt = performance.now();
		const path = request.url?.split("?")[0] ?? "/";
		const sessionId = /^\/api\/sessions\/([^/]+)/u.exec(path)?.[1];
		let recorded = false;
		requestByResponse.set(response, request);
		const record = (outcome: "finished" | "connection_closed") => {
			if (recorded) return;
			recorded = true;
			logGatewayConnection("http_request", {
				requestId,
				method: request.method,
				path,
				...(sessionId ? { sessionId } : {}),
				statusCode: outcome === "finished" ? response.statusCode : 499,
				outcome,
				elapsedMs: Math.round(performance.now() - startedAt),
			});
		};
		response.once("finish", () => record("finished"));
		response.once("close", () => record("connection_closed"));
		await withGatewayRequest(requestId, async () => {
			setSecurityHeaders(response);
			response.setHeader("Vary", "Origin");
			try {
				const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
				if (request.method === "OPTIONS") {
					response.writeHead(204, {
						"Access-Control-Allow-Headers": "Authorization, Content-Type, X-LYStar-Client-Id, X-LYStar-File-Name",
						"Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
					});
					response.end();
					return;
				}
				if (url.pathname === "/healthz") {
					await this.handleHealth(response);
					return;
				}
				if (url.pathname === "/api/branding" && request.method === "GET") {
					await this.handleBranding(request, response);
					return;
				}
				if (url.pathname.startsWith("/api/")) {
					this.assertToken(request);
					const context = this.contextFor(request, response);
					context.activeRequests += 1;
					try {
						await this.handleApi(request, response, url, context);
					} finally {
						context.activeRequests -= 1;
						this.scheduleContextCleanup(context);
					}
					return;
				}
				await this.handleStatic(request, response, url.pathname);
			} catch (error) {
				if (response.destroyed) return;
				logGatewayConnection("http_request_error", {
					requestId,
					path,
					...(error instanceof HttpError ? { errorCode: error.code } : {}),
					error: error instanceof Error ? error.message : String(error),
				});
				if (!response.headersSent) sendError(response, error);
				else response.destroy();
			}
		});
	}

	private async collectDiagnostics(context: BrowserContext, projectId?: string): Promise<Record<string, unknown>> {
		const project = projectId ? this.project(projectId) : undefined;
		const client = await this.getClient(context);
		const [runtimeDiagnostics, runtimeStatus, runtimeConnection] = await Promise.all([
			client.request<JsonValue>({
				command: "get_diagnostics",
				...(project ? { cwd: project.cwd } : {}),
			}),
			getRuntimeServiceStatus(
				this.config.runtimeEndpoint,
				this.config.serviceProfile,
				undefined,
				this.config.agentDir,
			),
			client.request<RuntimeConnectionStatus>({ command: "get_connection_status" }).catch(() => undefined),
		]);
		const currentCpuSnapshot = readCpuSnapshot();
		const cpuUsagePercent = calculateCpuUsage(this.previousCpuSnapshot, currentCpuSnapshot);
		this.previousCpuSnapshot = currentCpuSnapshot;
		const memory = hostMemory();
		const disk = await diskUsage(this.config.agentDir);
		const gatewayMemory = process.memoryUsage();
		const runtimeMemory = runtimeConnection?.processMemory;
		const processes = [
			{
				name: "Web Gateway",
				role: "gateway",
				pid: process.pid,
				rssBytes: gatewayMemory.rss,
			},
			...(runtimeConnection?.pid && runtimeMemory
				? [
						{
							name: "Web Runtime",
							role: "runtime",
							pid: runtimeConnection.pid,
							rssBytes: runtimeMemory.rssBytes,
						},
					]
				: []),
		];
		const runtimeObject = {
			status: runtimeStatus.reachable ? "running" : "unavailable",
			...runtimeStatus,
			...(runtimeConnection?.pid ? { pid: runtimeConnection.pid } : {}),
			...(runtimeMemory ? { processMemory: runtimeMemory } : {}),
		};
		const existing = object(runtimeDiagnostics) ?? {};
		const existingChecks = Array.isArray(existing.checks) ? existing.checks : [];
		return {
			...existing,
			generatedAt: Date.now(),
			web: {
				port: this.config.frontendPort ?? this.config.port,
				ipAddresses: webAccessAddresses(),
			},
			gateway: {
				status: "running",
				pid: process.pid,
				host: this.config.host,
				port: this.config.port,
				uptimeSeconds: Math.floor(process.uptime()),
				rssBytes: gatewayMemory.rss,
			},
			runtime: runtimeObject,
			cpu: hostCpu(cpuUsagePercent),
			memory,
			disk,
			host: {
				platform: process.platform,
				arch: process.arch,
				uptimeSeconds: hostUptimeSeconds(),
			},
			processMemory: {
				totalRssBytes: processes.reduce((sum, processInfo) => sum + processInfo.rssBytes, 0),
				processes,
			},
			checks: [
				...existingChecks,
				{ id: "web-gateway", status: "ok", message: `Web Gateway 运行中，端口 ${this.config.port}` },
				{
					id: "web-runtime",
					status: runtimeStatus.reachable ? "ok" : "error",
					message: runtimeStatus.reachable ? "Web Runtime 已连接" : "Web Runtime 不可用",
				},
				{
					id: "disk",
					status: disk.available ? "ok" : "warning",
					message: disk.available ? `磁盘 ${disk.usedPercent}% 已使用` : "磁盘信息不可用",
				},
			],
		};
	}

	private async handleHealth(response: ServerResponse): Promise<void> {
		let host: "connected" | "unavailable" = "unavailable";
		const activeContext = [...this.contexts.values()].find((context) =>
			Boolean(context.client?.getSnapshot().connected || context.connectPromise),
		);
		if (activeContext) {
			try {
				const client = activeContext.client ?? (await activeContext.connectPromise!);
				host = client.getSnapshot().connected ? "connected" : "unavailable";
			} catch {}
		} else {
			try {
				const context = this.createContext(`health-${randomUUID()}`);
				const client = await this.getClient(context);
				host = client.getSnapshot().connected ? "connected" : "unavailable";
				await client.close().catch(() => {});
			} catch {}
		}
		sendJson(response, host === "connected" ? 200 : 503, { ok: host === "connected", gateway: "ok", host });
	}

	private async handleStatic(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<void> {
		const relativeName = pathname === "/" || pathname === "" ? "index.html" : pathname.replace(/^\/+/, "");
		const candidate = resolve(this.config.staticDir, relativeName);
		if (!isInside(resolve(this.config.staticDir), candidate))
			throw new HttpError(403, "static_path_escape", "无效的静态资源路径");
		let file = candidate;
		let fileInfo: Stats;
		try {
			fileInfo = await stat(file);
			if (!fileInfo.isFile()) throw new Error("not a file");
		} catch {
			const acceptsHtml = String(request.headers.accept ?? "").includes("text/html");
			const looksLikeAsset = /(?:^|\/)[^/]+\.[A-Za-z\d]+$/u.test(relativeName);
			if (request.method !== "GET" || !acceptsHtml || looksLikeAsset) {
				throw new HttpError(404, "static_not_found", "静态资源不存在");
			}
			file = join(this.config.staticDir, "index.html");
			fileInfo = await stat(file);
			if (!fileInfo.isFile()) throw new Error("静态入口不是文件");
		}
		const body = await readFile(file);
		const extension = file.split(".").at(-1)?.toLowerCase();
		const types: Record<string, string> = {
			html: "text/html; charset=utf-8",
			js: "text/javascript; charset=utf-8",
			mjs: "text/javascript; charset=utf-8",
			wasm: "application/wasm",
			css: "text/css; charset=utf-8",
			json: "application/json; charset=utf-8",
			svg: "image/svg+xml",
			png: "image/png",
			jpg: "image/jpeg",
			jpeg: "image/jpeg",
			ico: "image/x-icon",
			webp: "image/webp",
		};
		const compressible = COMPRESSIBLE_STATIC_EXTENSIONS.has(extension ?? "");
		let responseBody: Buffer = body;
		if (compressible && body.byteLength >= STATIC_GZIP_MIN_BYTES && acceptsGzip(request.headers["accept-encoding"])) {
			try {
				responseBody = await this.gzipStaticAsset(file, fileInfo, body);
			} catch {
				responseBody = body;
			}
		}
		response.writeHead(200, {
			"Content-Type": types[extension ?? ""] ?? "application/octet-stream",
			"Cache-Control": file.endsWith("index.html")
				? "no-store"
				: file.endsWith("sw.js")
					? "no-cache"
					: "public, max-age=31536000, immutable",
			...(compressible ? { Vary: "Accept-Encoding" } : {}),
			...(responseBody === body ? {} : { "Content-Encoding": "gzip" }),
			"Content-Length": responseBody.byteLength,
		});
		response.end(responseBody);
	}

	private async gzipStaticAsset(file: string, fileInfo: Stats, body: Buffer): Promise<Buffer> {
		const cached = this.staticGzipCache.get(file);
		if (
			cached &&
			cached.size === fileInfo.size &&
			cached.mtimeMs === fileInfo.mtimeMs &&
			cached.inode === fileInfo.ino
		) {
			this.staticGzipCache.delete(file);
			this.staticGzipCache.set(file, cached);
			return cached.body;
		}
		if (cached) {
			this.staticGzipCache.delete(file);
			this.staticGzipCacheBytes -= cached.body.byteLength;
		}
		const compressed = await new Promise<Buffer>((resolve, reject) => {
			gzip(body, { level: 1 }, (error, value) => {
				if (error) reject(error);
				else resolve(value);
			});
		});
		const concurrent = this.staticGzipCache.get(file);
		if (
			concurrent &&
			concurrent.size === fileInfo.size &&
			concurrent.mtimeMs === fileInfo.mtimeMs &&
			concurrent.inode === fileInfo.ino
		)
			return concurrent.body;
		if (compressed.byteLength >= body.byteLength || compressed.byteLength > STATIC_GZIP_CACHE_LIMIT_BYTES)
			return body;
		if (concurrent) {
			this.staticGzipCache.delete(file);
			this.staticGzipCacheBytes -= concurrent.body.byteLength;
		}
		this.staticGzipCache.set(file, {
			size: fileInfo.size,
			mtimeMs: fileInfo.mtimeMs,
			inode: fileInfo.ino,
			body: compressed,
		});
		this.staticGzipCacheBytes += compressed.byteLength;
		while (this.staticGzipCacheBytes > STATIC_GZIP_CACHE_LIMIT_BYTES) {
			const oldest = this.staticGzipCache.keys().next().value;
			if (oldest === undefined) break;
			const removed = this.staticGzipCache.get(oldest);
			if (removed) this.staticGzipCacheBytes -= removed.body.byteLength;
			this.staticGzipCache.delete(oldest);
		}
		return compressed;
	}

	private async handleApi(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		context: BrowserContext,
	): Promise<void> {
		const parts = parsePathParts(url.pathname);
		if (parts.length === 2 && parts[1] === "push") {
			if (request.method === "GET") {
				sendJson(response, 200, { publicKey: this.pushNotifications.publicKey });
				return;
			}
			const body = await parseJsonBody(request);
			if (request.method === "POST") {
				let subscription: ReturnType<typeof parsePushSubscription>;
				try {
					subscription = parsePushSubscription(body.subscription);
				} catch (error) {
					throw new HttpError(
						400,
						"invalid_push_subscription",
						error instanceof Error ? error.message : String(error),
					);
				}
				await this.pushNotifications.subscribe(subscription);
				this.ensurePushConnection();
				sendJson(response, 200, { subscribed: true });
				return;
			}
			if (request.method === "DELETE") {
				const endpoint = stringValue(body.endpoint);
				if (!endpoint) throw new HttpError(400, "invalid_push_subscription", "缺少推送订阅地址");
				await this.pushNotifications.unsubscribe(endpoint);
				if (this.pushContext && !this.pushNotifications.hasSubscriptions)
					this.scheduleContextCleanup(this.pushContext);
				sendJson(response, 200, { subscribed: false });
				return;
			}
			throw new HttpError(405, "method_not_allowed", "不支持的请求方法");
		}
		if (parts.length === 2 && parts[1] === "branding") {
			await this.handleBranding(request, response);
			return;
		}
		if (parts.length === 2 && parts[1] === "session-name-settings") {
			await this.handleSessionNameSettings(request, response);
			return;
		}
		if (parts.length === 2 && parts[1] === "tool-recovery-settings") {
			await this.handleToolRecoverySettings(request, response);
			return;
		}
		if (parts.length === 2 && parts[1] === "security-settings") {
			await this.handleGatewaySecuritySettings(request, response);
			return;
		}
		if (parts[1] === "product-update") {
			await this.handleProductUpdate(request, response, context, parts);
			return;
		}
		if (parts[1] === "bootstrap" && request.method === "GET") {
			sendJson(response, 200, await this.buildBootstrap(context));
			return;
		}
		if (parts.length === 3 && parts[1] === "resources" && parts[2] === "external" && request.method === "GET") {
			const path = url.searchParams.get("path")?.trim();
			if (!path) throw new HttpError(400, "resource_path_required", "资源路径不能为空");
			const client = await this.getClient(context);
			const resource = await client.request<ProjectResource>({
				command: "resolve_external_resource",
				target: path,
			});
			const bytes = await readChunks(
				(offset) =>
					client.request<ContentChunk>({
						command: "read_external_resource",
						path: resource.path,
						accessToken: resource.accessToken ?? "",
						offset,
						limit: 1024 * 1024,
					}),
				resource.kind === "text" ? MAX_TEXT_PREVIEW_BYTES : MAX_BINARY_PREVIEW_BYTES,
			);
			const truncated = bytes.byteLength < resource.byteLength;
			sendJson(response, 200, {
				kind: resource.kind,
				path: resource.displayPath,
				mimeType: resource.mimeType,
				byteLength: resource.byteLength,
				previewByteLength: bytes.byteLength,
				truncated,
				...(resource.kind === "text"
					? { content: Buffer.from(bytes).toString("utf8") }
					: truncated
						? {}
						: { data: Buffer.from(bytes).toString("base64") }),
			});
			return;
		}
		if (parts.length === 3 && parts[1] === "uploads" && parts[2] === "file" && request.method === "POST") {
			await this.handleFileUpload(request, response);
			return;
		}
		if (parts[1] === "project-groups") {
			await this.handleProjectGroups(request, response, parts);
			return;
		}
		if (parts[1] === "projects") {
			await this.handleProjects(request, response, url, context, parts);
			return;
		}
		if (parts[1] === "directories" && request.method === "GET") {
			const client = await this.getClient(context);
			const listing = await client.request<HostDirectoryListing>({
				command: "list_directories",
				...(url.searchParams.get("path") ? { path: url.searchParams.get("path")! } : {}),
			});
			sendJson(response, 200, {
				path: listing.path,
				...(listing.parent ? { parent: listing.parent } : {}),
				home: listing.home,
				...(listing.drives?.length ? { drives: listing.drives } : {}),
				entries: listing.entries,
			});
			return;
		}
		if (parts[1] === "sessions") {
			await this.handleSessions(request, response, url, context, parts);
			return;
		}
		if (parts[1] === "operations") {
			await this.handleOperations(request, response, url, context, parts);
			return;
		}
		if (parts.length === 2 && parts[1] === "model-provider-visibility") {
			const body = await parseJsonBody(request);
			if (request.method === "PATCH") {
				const provider = stringValue(body.provider);
				if (!provider || typeof body.visible !== "boolean")
					throw new HttpError(400, "model_provider_visibility_invalid", "Provider 和显示状态不能为空");
				if (await this.modelProviderVisibility.set(provider, body.visible)) this.invalidateModelCatalog();
				sendJson(response, 200, { providerVisibility: this.modelProviderVisibility.read() });
				return;
			}
			if (request.method === "POST") {
				const overrides = object(body.overrides);
				if (
					!overrides ||
					Object.entries(overrides).some(([provider, visible]) => !provider.trim() || typeof visible !== "boolean")
				)
					throw new HttpError(400, "model_provider_visibility_invalid", "模型 Provider 显示设置无效");
				const imported = await this.modelProviderVisibility.importOnce(overrides as Record<string, boolean>);
				if (imported) this.invalidateModelCatalog();
				sendJson(response, 200, { imported });
				return;
			}
			throw new HttpError(405, "method_not_allowed", "该接口不支持当前方法");
		}
		if (parts[1] === "model-options" && request.method === "GET") {
			const includeProviders = url.searchParams
				.getAll("includeProvider")
				.map((provider) => provider.trim())
				.filter(Boolean);
			const options = await this.modelOptions(context, includeProviders);
			const providerVisibility = this.modelProviderVisibility.read();
			sendJson(response, 200, {
				revision: this.modelCatalogRevision,
				providerVisibility,
				models: options.models.filter((model) => providerVisibility[model.provider] !== false),
				providers: options.providers.filter((provider) => providerVisibility[provider.id] !== false),
			});
			return;
		}
		if (parts[1] === "image-model" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const providers = body.providers;
			if (!providers || typeof providers !== "object" || Array.isArray(providers))
				throw new HttpError(400, "image_model_providers_required", "生图模型 Provider 映射不能为空");
			const normalizedProviders: Record<string, string> = {};
			for (const [model, provider] of Object.entries(providers)) {
				if (!model || typeof provider !== "string" || !provider) {
					throw new HttpError(400, "image_model_provider_invalid", "生图模型 Provider 映射无效");
				}
				normalizedProviders[model] = provider;
			}
			let profiles: Partial<Record<"fast" | "standard" | "precision", string[]>> | undefined;
			if (body.profiles !== undefined) {
				const source = object(body.profiles);
				if (!source) throw new HttpError(400, "image_profiles_invalid", "生图策略无效");
				profiles = {};
				for (const name of ["fast", "standard", "precision"] as const) {
					const order = source[name];
					if (order === undefined) continue;
					if (
						!Array.isArray(order) ||
						!order.length ||
						order.some((id) => typeof id !== "string" || !id.trim() || id === "auto") ||
						new Set(order).size !== order.length
					)
						throw new HttpError(400, "image_profiles_invalid", "生图候选模型无效或重复");
					profiles[name] = order;
				}
			}
			const result = await (await this.getClient(context)).request<{ imageModelProviders: ImageModelSettings }>({
				command: "set_image_model_settings",
				providers: normalizedProviders,
				...(profiles ? { profiles } : {}),
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			});
			this.invalidateModelCatalog();
			sendJson(response, 200, result);
			return;
		}
		if (parts[1] === "model-providers") {
			const client = await this.getClient(context);
			if (parts.length === 3 && parts[2] === "test" && request.method === "POST") {
				const body = await parseJsonBody(request);
				const provider = stringValue(body.provider);
				const baseUrl = stringValue(body.baseUrl);
				const api = stringValue(body.api);
				if (!provider || !baseUrl || !api)
					throw new HttpError(400, "model_provider_fields_required", "Provider、Base URL 和 API 类型不能为空");
				const apiKey = stringValue(body.apiKey);
				const apiKeyError = apiKey ? apiKeyCharacterError(apiKey) : undefined;
				if (apiKeyError) throw new HttpError(400, "api_key_invalid", apiKeyError);
				const result = await client.request<JsonValue>({
					command: "test_model_provider",
					provider,
					baseUrl,
					api,
					...(apiKey ? { apiKey } : {}),
					clientInstanceId: context.id,
					clientRequestId: randomUUID(),
				});
				sendJson(response, 200, result);
				return;
			}
			if (parts.length === 3 && request.method === "DELETE") {
				const provider = stringValue(parts[2]);
				if (!provider) throw new HttpError(400, "model_provider_required", "Provider 不能为空");
				const result = await client.request<ModelProviderSummary[]>({
					command: "remove_model_provider",
					provider,
					clientInstanceId: context.id,
					clientRequestId: randomUUID(),
				});
				if (
					!result.some((candidate) => candidate.id === provider) &&
					(await this.modelProviderVisibility.remove(provider))
				)
					this.invalidateModelCatalog();
				sendJson(response, 200, { providers: result });
				return;
			}
			if (parts.length === 2 && request.method === "POST") {
				const body = await parseJsonBody(request);
				const provider = stringValue(body.provider);
				const baseUrl = stringValue(body.baseUrl);
				const api = stringValue(body.api);
				if (!provider || !baseUrl || !api)
					throw new HttpError(400, "model_provider_fields_required", "Provider、Base URL 和 API 类型不能为空");
				const apiKey = stringValue(body.apiKey);
				const apiKeyError = apiKey ? apiKeyCharacterError(apiKey) : undefined;
				if (apiKeyError) throw new HttpError(400, "api_key_invalid", apiKeyError);
				const result = await client.request<ModelProviderSummary[]>({
					command: "add_model_provider",
					provider,
					name: stringValue(body.name),
					baseUrl,
					api,
					...(apiKey ? { apiKey } : {}),
					...(stringValue(body.catalogProvider) ? { catalogProvider: stringValue(body.catalogProvider) } : {}),
					...(body.clearCatalogProvider === true ? { clearCatalogProvider: true } : {}),
					...(body.nativeSteering === "auto" || body.nativeSteering === "off" || body.nativeSteering === "on"
						? { nativeSteering: body.nativeSteering }
						: {}),
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, { providers: result });
				return;
			}
			if (parts.length === 4 && parts[3] === "models" && request.method === "POST") {
				const body = await parseJsonBody(request);
				const provider = stringValue(parts[2]);
				const id = stringValue(body.id);
				const input = Array.isArray(body.input)
					? body.input.filter((value): value is "text" | "image" => value === "text" || value === "image")
					: [];
				if (!provider || !id || input.length === 0)
					throw new HttpError(400, "model_fields_required", "模型 ID 和输入类型不能为空");
				const thinkingLevelMap = object(body.thinkingLevelMap);
				const result = await client.request<ModelSummary[]>({
					command: "add_provider_model",
					provider,
					id,
					...(stringValue(body.previousId) ? { previousId: stringValue(body.previousId) } : {}),
					name: stringValue(body.name),
					api: stringValue(body.api),
					baseUrl: stringValue(body.baseUrl),
					reasoning: body.reasoning === true,
					...(typeof body.fastModeSupported === "boolean" ? { fastModeSupported: body.fastModeSupported } : {}),
					...(body.nativeSteering === "auto" ||
					body.nativeSteering === "off" ||
					body.nativeSteering === "on" ||
					body.nativeSteering === "inherit"
						? { nativeSteering: body.nativeSteering }
						: {}),
					input,
					...(thinkingLevelMap
						? { thinkingLevelMap: jsonValue(thinkingLevelMap) as Record<string, string | null> }
						: {}),
					...(body.resetOverride === true ? { resetOverride: true } : {}),
					...(Array.isArray(body.contextWindows) ? { contextWindows: body.contextWindows } : {}),
					...(Number.isInteger(body.contextWindow) && Number(body.contextWindow) > 0
						? { contextWindow: Number(body.contextWindow) }
						: {}),
					...(Number.isInteger(body.maxTokens) && Number(body.maxTokens) > 0
						? { maxTokens: Number(body.maxTokens) }
						: {}),
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, { models: result });
				return;
			}
			if (parts.length === 5 && parts[3] === "models" && parts[4] === "enabled" && request.method === "POST") {
				const body = await parseJsonBody(request);
				const provider = stringValue(parts[2]);
				const id = stringValue(body.id);
				if (!provider || !id) throw new HttpError(400, "model_provider_required", "Provider 和模型 ID 不能为空");
				const result = await client.request<ModelSummary[]>({
					command: "set_provider_model_enabled",
					provider,
					id,
					enabled: body.enabled !== false,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, { models: result });
				return;
			}
			if (parts.length === 4 && parts[3] === "sync" && request.method === "POST") {
				const provider = stringValue(parts[2]);
				if (!provider) throw new HttpError(400, "model_provider_required", "Provider 不能为空");
				const result = await client.request<ModelSummary[]>({
					command: "sync_model_provider",
					provider,
					clientInstanceId: context.id,
					clientRequestId: stringValue((await parseJsonBody(request)).clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, { models: result });
				return;
			}
			throw new HttpError(404, "model_provider_not_found", "未找到模型 Provider 接口");
		}
		if (parts[1] === "models" && request.method === "GET") {
			const settings = await this.modelSettings(context);
			sendJson(response, 200, {
				revision: this.modelCatalogRevision,
				...settings,
				providerVisibility: this.modelProviderVisibility.read(),
			});
			return;
		}
		if (parts[1] === "about" && request.method === "GET") {
			sendJson(response, 200, await (await this.getClient(context)).request<JsonValue>({ command: "get_about" }));
			return;
		}
		if (parts.length === 3 && parts[1] === "diagnostics" && parts[2] === "actions" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const action = stringValue(body.action);
			if (action === "restart-runtime") {
				if (!this.config.manageRuntime) {
					throw new HttpError(409, "runtime_not_managed", "当前 Gateway 不管理 Runtime 生命周期");
				}
				const profile = this.config.serviceProfile;
				const currentStatus = await getRuntimeServiceStatus(
					this.config.runtimeEndpoint,
					profile,
					undefined,
					this.config.agentDir,
				);
				if (!currentStatus.installed) {
					await stopRuntimeService(this.config.runtimeEndpoint, false, profile, undefined, this.config.agentDir);
				}
				const status = currentStatus.installed
					? await restartRuntimeService(this.config.runtimeEndpoint, profile, undefined, this.config.agentDir)
					: await ensurePersistentRuntime({ ...this.config, manageRuntime: true });
				sendJson(response, 200, { accepted: true, service: "runtime", status });
				return;
			}
			if (action === "restart-gateway") {
				if (!this.restartHandler)
					throw new HttpError(503, "gateway_restart_unavailable", "当前 Gateway 不支持自重启");
				this.restartAfterResponse(response);
				sendJson(response, 202, { accepted: true, service: "gateway" }, { Connection: "close" });
				return;
			}
			throw new HttpError(400, "diagnostics_action_invalid", "不支持的诊断操作");
		}
		if (parts[1] === "diagnostics" && request.method === "GET") {
			const projectId = url.searchParams.get("projectId") ?? undefined;
			sendJson(response, 200, await this.collectDiagnostics(context, projectId));
			return;
		}
		if (parts[1] === "settings") {
			await this.handleSettings(request, response, url, context, parts);
			return;
		}
		if (parts[1] === "ui-requests" && parts.length === 3 && request.method === "POST") {
			const body = await parseJsonBody(request);
			const client = await this.getClient(context);
			await client.respondToUi(parts[2], {
				...(body.value === undefined ? {} : { value: jsonValue(body.value) }),
				...(typeof body.confirmed === "boolean" ? { confirmed: body.confirmed } : {}),
				...(typeof body.cancelled === "boolean" ? { cancelled: body.cancelled } : {}),
			});
			this.invalidateBootstrap(context);
			sendJson(response, 200, { accepted: true });
			return;
		}
		throw new HttpError(404, "not_found", "未找到请求接口");
	}

	private async handleProjectGroups(
		request: IncomingMessage,
		response: ServerResponse,
		parts: string[],
	): Promise<void> {
		if (parts.length === 2 && request.method === "GET") {
			sendJson(response, 200, { groups: this.projectGroups.list() });
			return;
		}
		if (parts.length === 2 && request.method === "POST") {
			const body = await parseJsonBody(request);
			const group = await this.projectGroups.create(stringValue(body.name) ?? "");
			this.invalidateAllBootstraps();
			sendJson(response, 201, { group, groups: this.projectGroups.list() });
			return;
		}
		if (parts.length === 2 && request.method === "PATCH") {
			const body = await parseJsonBody(request);
			if (!Array.isArray(body.groupIds) || body.groupIds.some((id) => typeof id !== "string"))
				throw new HttpError(400, "project_group_order_invalid", "项目组顺序数据无效");
			await this.projectGroups.reorder(body.groupIds);
			this.invalidateAllBootstraps();
			sendJson(response, 200, { groups: this.projectGroups.list() });
			return;
		}
		if (parts.length !== 3) throw new HttpError(404, "project_group_not_found", "未找到项目组接口");
		const groupId = parts[2];
		if (request.method === "PATCH") {
			const body = await parseJsonBody(request);
			const group = await this.projectGroups.update(
				groupId,
				stringValue(body.name) ?? "",
				stringValue(body.expectedName),
			);
			this.invalidateAllBootstraps();
			sendJson(response, 200, { group, groups: this.projectGroups.list() });
			return;
		}
		if (request.method === "DELETE") {
			await this.projectGroups.remove(groupId);
			this.invalidateAllBootstraps();
			sendJson(response, 200, { groups: this.projectGroups.list() });
			return;
		}
		throw new HttpError(405, "method_not_allowed", "该接口不支持当前方法");
	}

	private async handleProjects(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		context: BrowserContext,
		parts: string[],
	): Promise<void> {
		if (parts.length === 2 && request.method === "GET") {
			const projects = await Promise.all(
				this.registry
					.list()
					.map(async (project) => this.publicProject(project, await this.listProjectSessions(context, project))),
			);
			sendJson(response, 200, { projects });
			return;
		}
		if (parts.length === 2 && request.method === "POST") {
			const body = await parseJsonBody(request);
			const cwd = stringValue(body.cwd);
			if (!cwd) throw new HttpError(400, "project_directory_required", "项目目录不能为空");
			const client = await this.getClient(context);
			const listing = await client.request<HostDirectoryListing>({ command: "list_directories", path: cwd });
			const project = await this.registry.add({ id: randomUUID(), cwd: listing.path, name: stringValue(body.name) });
			this.invalidateAllBootstraps(project.id);
			const sessions = await this.listProjectSessions(context, project);
			sendJson(response, 201, { project: this.publicProject(project, sessions) });
			return;
		}
		if (parts.length === 3 && parts[2] === "order" && request.method === "PATCH") {
			const body = await parseJsonBody(request);
			if (!Array.isArray(body.projectIds) || body.projectIds.some((id) => typeof id !== "string"))
				throw new HttpError(400, "project_order_invalid", "项目顺序数据无效");
			await this.registry.reorderProjects(body.projectIds);
			this.invalidateAllBootstraps();
			sendJson(response, 200, { orderedProjectIds: this.registry.list().map((candidate) => candidate.id) });
			return;
		}
		if (parts.length < 3) throw new HttpError(404, "project_not_found", "未找到项目");
		const projectId = parts[2];
		const project = this.project(projectId);
		if (parts.length === 3 && request.method === "PATCH") {
			const body = await parseJsonBody(request);
			const update = await this.registry.update(
				projectId,
				{
					...(Object.hasOwn(body, "name") ? { name: stringValue(body.name) ?? "" } : {}),
					...(Object.hasOwn(body, "pinned") ? { pinned: body.pinned === true } : {}),
					...(Object.hasOwn(body, "color")
						? {
								color: ["red", "orange", "green", "blue", "purple", "gray"].includes(String(body.color))
									? (body.color as WebProject["color"])
									: undefined,
							}
						: {}),
					...(Object.hasOwn(body, "archived") ? { archived: body.archived === true } : {}),
				},
				body.expected && typeof body.expected === "object" && !Array.isArray(body.expected)
					? (body.expected as Record<string, unknown>)
					: undefined,
			);
			this.invalidateAllBootstraps(projectId);
			sendJson(response, 200, {
				project: this.publicProject(update, await this.listProjectSessions(context, update)),
			});
			return;
		}
		if (parts.length === 4 && parts[3] === "group" && request.method === "PATCH") {
			const body = await parseJsonBody(request);
			await this.projectGroups.assignProject(projectId, stringValue(body.groupId));
			this.invalidateAllBootstraps();
			sendJson(response, 200, { groups: this.projectGroups.list() });
			return;
		}
		if (parts.length === 3 && request.method === "DELETE") {
			for (const browser of this.contexts.values()) {
				for (const socket of browser.sockets) this.projectSubscriptionsFor(socket).delete(projectId);
				await this.syncProjectWatcher(browser, projectId);
			}
			await this.registry.remove(projectId);
			this.roomMembershipGeneration.set(project.cwd, (this.roomMembershipGeneration.get(project.cwd) ?? 0) + 1);
			this.roomMembershipCache.delete(project.cwd);
			this.roomMembershipRequests.delete(project.cwd);
			await this.projectGroups.assignProject(projectId);
			this.invalidateAllBootstraps();
			sendJson(response, 200, { removed: true });
			return;
		}
		if (parts.length === 5 && parts[3] === "sessions" && parts[4] === "order" && request.method === "PATCH") {
			const body = await parseJsonBody(request);
			if (!Array.isArray(body.sessionIds) || body.sessionIds.some((id) => typeof id !== "string"))
				throw new HttpError(400, "session_order_invalid", "会话顺序数据无效");
			const sessions = await this.listProjectSessions(context, project);
			const sessionIds = body.sessionIds;
			const knownSessionIds = new Set(sessions.map((session) => session.id));
			if (
				new Set(sessionIds).size !== sessionIds.length ||
				sessionIds.length !== sessions.length ||
				sessionIds.some((sessionId) => !knownSessionIds.has(sessionId))
			)
				throw new HttpError(400, "session_order_invalid", "会话顺序必须包含当前项目的全部会话");
			await this.registry.setSessionOrder(projectId, sessionIds);
			this.invalidateAllBootstraps(projectId);
			const orderedSessions = orderSessionSummaries(sessions, sessionIds);
			sendJson(response, 200, {
				sessions: orderedSessions.map((session) =>
					publicSessionSummary(session, project.pinnedSessionIds, this.sessionResults.get(session.id)),
				),
			});
			return;
		}
		if (parts.length === 6 && parts[3] === "sessions" && parts[5] === "pin" && request.method === "PATCH") {
			const sessionId = parts[4];
			const sessions = await this.listProjectSessions(context, project);
			if (!sessions.some((session) => session.id === sessionId))
				throw new HttpError(404, "session_not_found", "未找到项目中的会话");
			const body = await parseJsonBody(request);
			const updated = await this.registry.setSessionPinned(projectId, sessionId, body.pinned === true);
			this.invalidateAllBootstraps(projectId);
			sendJson(response, 200, {
				project: this.publicProject(updated, sessions),
			});
			return;
		}
		if (parts.length === 4 && parts[3] === "sessions" && request.method === "GET") {
			const sessions = await this.listProjectSessions(context, project);
			sendJson(response, 200, {
				sessions: sessions.map((session) =>
					publicSessionSummary(session, project.pinnedSessionIds, this.sessionResults.get(session.id)),
				),
			});
			return;
		}
		if (parts.length === 4 && parts[3] === "rooms") {
			const client = await this.getClient(context);
			if (request.method === "GET") {
				sendJson(
					response,
					200,
					await client.request<JsonValue>({ command: "room_project_list", cwd: project.cwd }),
				);
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				const sessionId = stringValue(body.sessionId);
				if (!sessionId) throw new HttpError(400, "room_session_required", "创建智能体协作需要指定会话");
				const session = await this.resolveSession(context, sessionId);
				if (session.projectId !== project.id)
					throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
				sendJson(
					response,
					201,
					await client.request<JsonValue>({
						command: "room_create",
						cwd: project.cwd,
						ownerSessionId: sessionId,
						...(stringValue(body.title) ? { title: stringValue(body.title)! } : {}),
						...(body.mode === "direct" || body.mode === "group" ? { mode: body.mode } : {}),
					}),
				);
				return;
			}
		}
		if (parts.length === 6 && parts[3] === "rooms" && parts[5] === "join" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const sessionId = stringValue(body.sessionId);
			if (!sessionId) throw new HttpError(400, "room_session_required", "加入智能体协作需要指定会话");
			const session = await this.resolveSession(context, sessionId);
			if (session.projectId !== project.id) throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
			const roomId = parts[4];
			const joined = await (await this.getClient(context)).request<JsonValue>({
				command: "room_join",
				cwd: project.cwd,
				roomId,
				sessionId,
				...(stringValue(body.nickname) ? { nickname: stringValue(body.nickname)! } : {}),
				...(stringValue(body.profileId) ? { profileId: stringValue(body.profileId)! } : {}),
				...(stringValue(body.profileName) ? { profileName: stringValue(body.profileName)! } : {}),
				...(stringValue(body.profileIcon) ? { profileIcon: stringValue(body.profileIcon)! } : {}),
			});
			this.invalidateBootstrap(context, projectId);
			sendJson(response, 200, joined);
			return;
		}
		if (parts.length === 6 && parts[3] === "rooms" && parts[5] === "leave" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const sessionId = stringValue(body.sessionId);
			if (!sessionId) throw new HttpError(400, "room_session_required", "退出智能体协作需要指定会话");
			const session = await this.resolveSession(context, sessionId);
			if (session.projectId !== project.id) throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
			const left = await (await this.getClient(context)).request<JsonValue>({
				command: "room_leave",
				cwd: project.cwd,
				roomId: parts[4],
				sessionId,
			});
			this.invalidateBootstrap(context, projectId);
			sendJson(response, 200, left);
			return;
		}
		if (parts.length === 6 && parts[3] === "rooms" && parts[5] === "rename-member" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const sessionId = stringValue(body.sessionId);
			const nickname = stringValue(body.nickname);
			if (!sessionId) throw new HttpError(400, "room_session_required", "修改昵称需要指定会话");
			if (!nickname) throw new HttpError(400, "room_nickname_required", "昵称不能为空");
			const session = await this.resolveSession(context, sessionId);
			if (session.projectId !== project.id) throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
			const renamed = await (await this.getClient(context)).request<JsonValue>({
				command: "room_member_rename",
				cwd: project.cwd,
				roomId: parts[4],
				sessionId,
				nickname,
			});
			this.invalidateBootstrap(context, projectId);
			sendJson(response, 200, renamed);
			return;
		}
		if (parts.length === 6 && parts[3] === "rooms" && parts[5] === "messages") {
			const roomId = parts[4];
			const client = await this.getClient(context);
			if (request.method === "GET") {
				const sessionId = stringValue(url.searchParams.get("sessionId"));
				if (!sessionId) throw new HttpError(400, "room_session_required", "读取智能体协作消息需要指定会话");
				const session = await this.resolveSession(context, sessionId);
				if (session.projectId !== project.id)
					throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
				const afterSeqValue = url.searchParams.get("afterSeq");
				const limitValue = url.searchParams.get("limit");
				const afterSeq = afterSeqValue === null ? undefined : Number(afterSeqValue);
				const limit = limitValue === null ? undefined : Number(limitValue);
				if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0))
					throw new HttpError(400, "room_after_seq_invalid", "智能体协作消息游标无效");
				if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100))
					throw new HttpError(400, "room_limit_invalid", "智能体协作消息数量无效");
				sendJson(
					response,
					200,
					await client.request<JsonValue>({
						command: "room_read",
						cwd: project.cwd,
						roomId,
						sessionId,
						...(afterSeq !== undefined ? { afterSeq } : {}),
						...(limit !== undefined ? { limit } : {}),
					}),
				);
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				const senderSessionId = stringValue(body.senderSessionId);
				if (!senderSessionId) throw new HttpError(400, "room_sender_required", "发送智能体协作消息需要指定会话");
				const session = await this.resolveSession(context, senderSessionId);
				if (session.projectId !== project.id)
					throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
				const route = body.route;
				if (route !== "direct" && route !== "broadcast" && route !== "one_of_us")
					throw new HttpError(400, "room_route_invalid", "智能体协作消息路由无效");
				const senderType = body.senderType === "user" || body.senderType === "agent" ? body.senderType : "agent";
				const attachments = await this.persistUploadedFiles(session.path, body.attachments);
				const bodyText = stringValue(body.body) ?? (attachments.length ? "发送了附件" : undefined);
				if (!bodyText) throw new HttpError(400, "room_message_required", "智能体协作消息不能为空");
				const kind = (["task", "message", "question", "answer", "status", "result", "system"] as const).find(
					(candidate) => candidate === body.kind,
				);
				sendJson(
					response,
					200,
					await client.request<JsonValue>({
						command: "room_send",
						cwd: project.cwd,
						roomId,
						senderSessionId,
						senderType,
						route,
						...(Array.isArray(body.targetSessionIds) ? { targetSessionIds: body.targetSessionIds } : {}),
						...(kind ? { kind } : {}),
						body: bodyText,
						...(attachments.length
							? {
									attachments: attachments.map(({ path, filename, mimeType }) => ({
										path,
										filename,
										mimeType,
									})),
								}
							: {}),
						...(stringValue(body.taskId) ? { taskId: stringValue(body.taskId)! } : {}),
						...(stringValue(body.replyToMessageId)
							? { replyToMessageId: stringValue(body.replyToMessageId)! }
							: {}),
						...(Number.isSafeInteger(body.basedOnSeq) ? { basedOnSeq: body.basedOnSeq as number } : {}),
						idempotencyKey: stringValue(body.idempotencyKey) ?? randomUUID(),
					}),
				);
				return;
			}
		}
		if (parts.length === 4 && parts[3] === "session-workspaces" && request.method === "POST") {
			const body = await parseJsonBody(request);
			if (body.action !== "preview" && body.action !== "cleanup") {
				throw new HttpError(400, "session_workspace_action_invalid", "工作区操作无效");
			}
			let sessionIds: string[] | undefined;
			if (body.sessionIds !== undefined) {
				if (
					!Array.isArray(body.sessionIds) ||
					!body.sessionIds.every((value) => typeof value === "string" && value.trim())
				) {
					throw new HttpError(400, "session_workspace_ids_invalid", "会话编号无效");
				}
				sessionIds = [...new Set(body.sessionIds as string[])];
			}
			const command = {
				command: "session_workspaces",
				cwd: project.cwd,
				action: body.action,
				...(sessionIds ? { sessionIds } : {}),
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			} as unknown as Command;
			const result = await (await this.getClient(context)).request<JsonValue>(command);
			if (body.action === "cleanup") this.invalidateBootstrap(context);
			sendJson(response, 200, result);
			return;
		}
		if (parts.length === 6 && parts[3] === "rooms" && parts[5] === "tasks") {
			const roomId = parts[4];
			const client = await this.getClient(context);
			if (request.method === "GET") {
				const sessionId = stringValue(url.searchParams.get("sessionId"));
				if (!sessionId) throw new HttpError(400, "room_session_required", "读取任务需要指定会话");
				const session = await this.resolveSession(context, sessionId);
				if (session.projectId !== project.id)
					throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
				sendJson(
					response,
					200,
					await client.request<JsonValue>({
						command: "room_task_list",
						cwd: project.cwd,
						roomId,
						sessionId,
					}),
				);
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				const sessionId = stringValue(body.sessionId);
				if (!sessionId) throw new HttpError(400, "room_session_required", "创建任务需要指定会话");
				const session = await this.resolveSession(context, sessionId);
				if (session.projectId !== project.id)
					throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
				const title = stringValue(body.title)?.trim();
				const workspaceMode = body.workspaceMode;
				if (
					workspaceMode !== undefined &&
					workspaceMode !== "direct" &&
					workspaceMode !== "shared" &&
					workspaceMode !== "worktree" &&
					workspaceMode !== "patch"
				) {
					throw new HttpError(400, "room_task_workspace_mode_invalid", "工作区模式无效");
				}
				if (
					!title ||
					title.length > 200 ||
					(body.description !== undefined &&
						(typeof body.description !== "string" || body.description.length > 8000))
				) {
					throw new HttpError(400, "room_task_content_invalid", "任务标题或内容长度无效");
				}
				const command = {
					command: "room_task_create",
					cwd: project.cwd,
					roomId,
					sessionId,
					title,
					...(typeof body.description === "string" ? { description: body.description } : {}),
					...(workspaceMode ? { workspaceMode } : {}),
				} as Command;
				sendJson(response, 201, await client.request<JsonValue>(command));
				return;
			}
		}
		if (
			parts.length >= 7 &&
			parts[3] === "rooms" &&
			parts[5] === "tasks" &&
			(request.method === "PATCH" || request.method === "POST")
		) {
			const isComment = parts.length === 8 && parts[7] === "comments" && request.method === "POST";
			if (!isComment && (parts.length !== 7 || request.method !== "PATCH"))
				throw new HttpError(405, "method_not_allowed", "不支持的任务操作");
			const body = await parseJsonBody(request);
			const sessionId = stringValue(body.sessionId);
			if (!sessionId) throw new HttpError(400, "room_session_required", "更新任务需要指定会话");
			const session = await this.resolveSession(context, sessionId);
			if (session.projectId !== project.id) throw new HttpError(400, "room_project_mismatch", "会话不属于当前项目");
			let command: Command;
			if (isComment) {
				if (typeof body.body !== "string" || !body.body.trim() || body.body.length > 8000)
					throw new HttpError(400, "room_task_comment_invalid", "评论内容长度无效");
				command = {
					command: "room_task_comment",
					cwd: project.cwd,
					roomId: parts[4],
					taskId: parts[6],
					sessionId,
					body: body.body,
				};
			} else if (body.status !== undefined) {
				const status = body.status;
				if (status !== "todo" && status !== "doing" && status !== "blocked" && status !== "done")
					throw new HttpError(400, "room_task_status_invalid", "任务状态无效");
				if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 8000))
					throw new HttpError(400, "room_task_note_invalid", "任务进展超过长度限制");
				command = {
					command: "room_task_update",
					cwd: project.cwd,
					roomId: parts[4],
					taskId: parts[6],
					sessionId,
					status,
					...(typeof body.note === "string" ? { note: body.note } : {}),
				};
			} else {
				const title = body.title;
				const description = body.description;
				const assigneeSessionId = body.assigneeSessionId;
				if (
					(title === undefined && description === undefined && assigneeSessionId === undefined) ||
					(title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 200)) ||
					(description !== undefined && (typeof description !== "string" || description.length > 8000)) ||
					(assigneeSessionId !== undefined && assigneeSessionId !== null && !stringValue(assigneeSessionId))
				)
					throw new HttpError(400, "room_task_content_invalid", "任务标题、内容或负责人无效");
				if (typeof assigneeSessionId === "string") {
					const assignee = await this.resolveSession(context, assigneeSessionId);
					if (assignee.projectId !== project.id)
						throw new HttpError(400, "room_project_mismatch", "负责人不属于当前项目");
				}
				command = {
					command: "room_task_edit",
					cwd: project.cwd,
					roomId: parts[4],
					taskId: parts[6],
					sessionId,
					...(typeof title === "string" ? { title } : {}),
					...(typeof description === "string" ? { description } : {}),
					...(assigneeSessionId !== undefined ? { assigneeSessionId: assigneeSessionId as string | null } : {}),
				};
			}
			sendJson(response, 200, await (await this.getClient(context)).request<JsonValue>(command));
			return;
		}
		if (parts.length === 4 && parts[3] === "completions" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const text = typeof body.text === "string" ? body.text : "";
			const cursor = Number(body.cursor);
			if (!Number.isInteger(cursor) || cursor < 0 || cursor > text.length)
				throw new HttpError(400, "completion_cursor_invalid", "输入建议光标位置无效");
			const sessionId = stringValue(body.sessionId);
			const session = sessionId ? await this.resolveSession(context, sessionId) : undefined;
			if (session && session.projectId !== project.id)
				throw new HttpError(400, "completion_project_mismatch", "会话不属于当前项目");
			const result = await (await this.getClient(context)).request<CompletionResult>({
				command: "get_completions",
				cwd: project.cwd,
				...(session ? { sessionPath: session.path } : {}),
				text,
				cursor,
			});
			sendJson(response, 200, result);
			return;
		}
		if (parts.length >= 4 && parts[3] === "tree" && request.method === "GET") {
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request({
					command: "list_project_files",
					cwd: project.cwd,
					path: url.searchParams.get("path") ?? "",
				}),
			);
			return;
		}
		if (parts.length === 4 && parts[3] === "upload" && request.method === "POST") {
			const directoryPath = url.searchParams.get("path")?.trim() ?? "";
			const name = url.searchParams.get("name")?.trim();
			if (!name) throw new HttpError(400, "file_name_required", "文件名不能为空");
			if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
				throw new HttpError(400, "file_name_invalid", "文件名不能包含路径分隔符");
			}
			sendJson(
				response,
				200,
				await uploadProjectFile(await this.getClient(context), request, project.cwd, directoryPath, name),
			);
			return;
		}
		if (parts.length === 4 && parts[3] === "archive" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const name = stringValue(body.name);
			if (
				!name ||
				!name.toLowerCase().endsWith(".zip") ||
				name.includes("/") ||
				name.includes("\\") ||
				name.includes("\0")
			) {
				throw new HttpError(400, "archive_name_invalid", "ZIP 文件名必须以 .zip 结尾且不能包含路径分隔符");
			}
			if (
				!Array.isArray(body.paths) ||
				body.paths.length === 0 ||
				body.paths.length > 1000 ||
				body.paths.some((path) => typeof path !== "string" || !path.trim())
			) {
				throw new HttpError(400, "archive_paths_invalid", "请选择 1 至 1000 个文件或目录");
			}
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request(
					{ command: "archive_project_files", cwd: project.cwd, paths: body.paths as string[], name },
					{ timeoutMs: 0 },
				),
			);
			return;
		}
		if (parts.length === 4 && parts[3] === "file") {
			if (request.method === "GET" && url.searchParams.get("download") === "true") {
				const path = url.searchParams.get("path")?.trim();
				if (!path) throw new HttpError(400, "file_path_required", "文件路径不能为空");
				await downloadProjectFile(await this.getClient(context), response, project.cwd, path);
				return;
			}
			if (request.method === "PATCH") {
				const body = await parseJsonBody(request);
				const path = stringValue(body.path);
				const name = stringValue(body.name);
				if (!path) throw new HttpError(400, "file_path_required", "文件路径不能为空");
				if (!name) throw new HttpError(400, "file_name_required", "文件名不能为空");
				if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
					throw new HttpError(400, "file_name_invalid", "文件名不能包含路径分隔符");
				}
				sendJson(
					response,
					200,
					await (await this.getClient(context)).request({
						command: "rename_project_file",
						cwd: project.cwd,
						path,
						name,
					}),
				);
				return;
			}
			if (request.method === "DELETE") {
				const body = await parseJsonBody(request);
				if (
					!Array.isArray(body.paths) ||
					body.paths.length === 0 ||
					body.paths.length > 1000 ||
					body.paths.some((path) => typeof path !== "string" || !path.trim())
				) {
					throw new HttpError(400, "delete_paths_invalid", "请选择 1 至 1000 个文件或目录");
				}
				sendJson(
					response,
					200,
					await (await this.getClient(context)).request({
						command: "delete_project_files",
						cwd: project.cwd,
						paths: body.paths as string[],
					}),
				);
				return;
			}
			const client = await this.getClient(context);
			if (request.method === "GET") {
				const path = url.searchParams.get("path")?.trim();
				if (!path) throw new HttpError(400, "file_path_required", "文件路径不能为空");
				if (url.searchParams.get("metadata") === "true") {
					const resource = await client.request<ProjectResource>({
						command: "resolve_project_resource",
						cwd: project.cwd,
						target: path,
					});
					sendJson(response, 200, {
						kind: resource.kind,
						path: resource.displayPath,
						mimeType: resource.mimeType,
						byteLength: resource.byteLength,
						...(resource.contentVersion ? { contentVersion: resource.contentVersion } : {}),
					});
					return;
				}
				const preview = await client.request<ProjectResourcePreview>({
					command: "read_project_resource_preview",
					cwd: project.cwd,
					target: path,
					textLimit: MAX_TEXT_PREVIEW_BYTES,
					binaryLimit: MAX_BINARY_PREVIEW_BYTES,
					ifNoneMatch: request.headers["if-none-match"],
				});
				const { resource } = preview;
				const etag = resource.contentVersion ? `W/"${resource.contentVersion}"` : undefined;
				const headers = etag ? { ETag: etag } : undefined;
				if (preview.notModified) {
					response.writeHead(304, { "Cache-Control": "no-store", ...headers });
					response.end();
					return;
				}
				const bytes = Buffer.from(preview.data, "base64");
				const truncated = bytes.byteLength < resource.byteLength;
				if (resource.kind === "image") {
					sendJson(
						response,
						200,
						{
							kind: resource.kind,
							path: resource.displayPath,
							mimeType: resource.mimeType,
							byteLength: resource.byteLength,
							previewByteLength: bytes.byteLength,
							truncated,
							...(resource.contentVersion ? { contentVersion: resource.contentVersion } : {}),
							...(truncated ? {} : { data: Buffer.from(bytes).toString("base64") }),
						},
						headers,
					);
				} else if (resource.kind === "binary") {
					sendJson(
						response,
						200,
						{
							kind: resource.kind,
							path: resource.displayPath,
							mimeType: resource.mimeType,
							byteLength: resource.byteLength,
							previewByteLength: bytes.byteLength,
							truncated,
							...(resource.contentVersion ? { contentVersion: resource.contentVersion } : {}),
							...(truncated ? {} : { data: Buffer.from(bytes).toString("base64") }),
						},
						headers,
					);
				} else {
					sendJson(
						response,
						200,
						{
							kind: resource.kind,
							path: resource.displayPath,
							mimeType: resource.mimeType,
							byteLength: resource.byteLength,
							previewByteLength: bytes.byteLength,
							truncated,
							...(resource.contentVersion ? { contentVersion: resource.contentVersion } : {}),
							contentHash: contentHash(bytes),
							content: Buffer.from(bytes).toString("utf8"),
						},
						headers,
					);
				}
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				const path = stringValue(body.path);
				const expectedHash = stringValue(body.expectedHash);
				if (!path) throw new HttpError(400, "file_path_required", "文件路径不能为空");
				if (typeof body.content !== "string") {
					throw new HttpError(400, "file_content_invalid", "文件内容必须是文本");
				}
				if (!expectedHash) throw new HttpError(400, "file_version_required", "保存文件需要原始内容版本");
				const sessionId = stringValue(body.sessionId);
				const session = sessionId ? await this.resolveSession(context, sessionId) : undefined;
				if (session && session.projectId !== project.id) {
					throw new HttpError(400, "file_project_mismatch", "会话不属于当前文件所在项目");
				}
				const lease = sessionId ? await this.ensureSessionLease(context, sessionId) : undefined;
				const saved = await client.request<ProjectFileSaveResult>({
					command: "save_project_file",
					...(session && lease ? { sessionPath: session.path, leaseId: lease.leaseId } : {}),
					cwd: project.cwd,
					path,
					content: body.content,
					expectedHash,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, {
					kind: "text",
					path: saved.path,
					mimeType: saved.mimeType,
					byteLength: saved.byteLength,
					previewByteLength: saved.byteLength,
					truncated: false,
					content: body.content,
					contentHash: saved.contentHash,
					contentVersion: saved.contentVersion,
				});
				return;
			}
			throw new HttpError(405, "method_not_allowed", "文件接口不支持当前方法");
		}
		if (parts.length === 5 && parts[3] === "git" && parts[4] === "status" && request.method === "GET") {
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request<GitStatus>({
					command: "get_git_status",
					cwd: project.cwd,
					...(url.searchParams.get("discover") === "true" ? { refreshRepositories: true } : {}),
				}),
			);
			return;
		}
		if (parts.length === 5 && parts[3] === "git" && parts[4] === "diff" && request.method === "GET") {
			const repositoryPath = url.searchParams.get("repositoryPath")?.trim();
			if (repositoryPath) this.projectPath(project, repositoryPath);
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request<GitDiff>({
					command: "get_git_diff",
					cwd: project.cwd,
					...(url.searchParams.get("path") ? { path: url.searchParams.get("path")! } : {}),
					...(repositoryPath ? { repositoryPath } : {}),
					staged: url.searchParams.get("staged") === "true",
				}),
			);
			return;
		}
		if (parts.length === 5 && parts[3] === "git" && parts[4] === "stats" && request.method === "GET") {
			const repositoryPath = url.searchParams.get("repositoryPath")?.trim();
			if (repositoryPath) this.projectPath(project, repositoryPath);
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request<GitStats>({
					command: "get_git_stats",
					cwd: project.cwd,
					...(repositoryPath ? { repositoryPath } : {}),
				}),
			);
			return;
		}
		if (parts.length === 5 && parts[3] === "git" && parts[4] === "branches" && request.method === "GET") {
			const repositoryPath = url.searchParams.get("repositoryPath")?.trim();
			if (repositoryPath) this.projectPath(project, repositoryPath);
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request<GitBranches>({
					command: "get_git_branches",
					cwd: project.cwd,
					...(repositoryPath ? { repositoryPath } : {}),
				}),
			);
			return;
		}
		if (parts.length === 5 && parts[3] === "git" && parts[4] === "history" && request.method === "GET") {
			const repositoryPath = url.searchParams.get("repositoryPath")?.trim();
			if (repositoryPath) this.projectPath(project, repositoryPath);
			const offset = Number(url.searchParams.get("offset") ?? "0");
			const limit = Number(url.searchParams.get("limit") ?? "50");
			if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
				throw new HttpError(400, "git_history_page_invalid", "Git 历史分页参数无效");
			}
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request<GitHistory>({
					command: "get_git_history",
					cwd: project.cwd,
					...(repositoryPath ? { repositoryPath } : {}),
					offset,
					limit,
				}),
			);
			return;
		}
		if (parts.length === 5 && parts[3] === "git" && parts[4] === "commit" && request.method === "GET") {
			const repositoryPath = url.searchParams.get("repositoryPath")?.trim();
			if (repositoryPath) this.projectPath(project, repositoryPath);
			const revision = url.searchParams.get("revision")?.trim();
			if (!revision) throw new HttpError(400, "git_revision_required", "Git 提交版本不能为空");
			const path = url.searchParams.get("path")?.trim();
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request<GitCommit>({
					command: "get_git_commit",
					cwd: project.cwd,
					...(repositoryPath ? { repositoryPath } : {}),
					revision,
					...(path ? { path } : {}),
				}),
			);
			return;
		}
		if (parts.length === 5 && parts[3] === "git" && parts[4] === "mutate" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const repositoryPath = stringValue(body.repositoryPath);
			if (!isGitMutation(body.mutation)) {
				throw new HttpError(400, "git_mutation_invalid", "Git 操作参数无效");
			}
			sendJson(
				response,
				200,
				await (await this.getClient(context)).request<GitMutationResult>({
					command: "mutate_git",
					cwd: project.cwd,
					...(repositoryPath ? { repositoryPath } : {}),
					mutation: body.mutation,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				}),
			);
			return;
		}
		if (parts.length === 4 && parts[3] === "trust") {
			const client = await this.getClient(context);
			if (request.method === "GET") {
				sendJson(
					response,
					200,
					await client.request<ProjectTrust>({ command: "get_project_trust", cwd: project.cwd }),
				);
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				if (typeof body.sessionId !== "string")
					throw new HttpError(400, "session_required", "写入项目信任状态需要当前会话");
				if (!(body.trusted === null || typeof body.trusted === "boolean"))
					throw new HttpError(400, "project_trust_value_invalid", "项目信任值无效");
				if (body.inheritCollaboration !== undefined && typeof body.inheritCollaboration !== "boolean")
					throw new HttpError(400, "project_trust_inheritance_invalid", "协作信任继承值无效");
				const session = await this.resolveSession(context, body.sessionId);
				const trusted = body.trusted;
				const inheritCollaboration = body.inheritCollaboration;
				sendJson(
					response,
					200,
					await this.requestSession<ProjectTrust>(context, body.sessionId, (lease) => ({
						command: "set_project_trust",
						cwd: project.cwd,
						trusted,
						...(typeof inheritCollaboration === "boolean" ? { inheritCollaboration } : {}),
						sessionPath: session.path,
						leaseId: lease.leaseId,
						clientInstanceId: context.id,
						clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
					})),
				);
				return;
			}
		}
		if (parts.length === 4 && parts[3] === "skills") {
			const client = await this.getClient(context);
			if (request.method === "GET") {
				sendJson(response, 200, await client.request<JsonValue>({ command: "list_skills", cwd: project.cwd }));
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				await client.request<JsonValue>({
					command: "set_skill_enabled",
					cwd: project.cwd,
					path: stringValue(body.path) ?? "",
					scope: body.scope === "user" ? "user" : "project",
					enabled: body.enabled === true,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, await client.request<JsonValue>({ command: "list_skills", cwd: project.cwd }));
				return;
			}
		}
		throw new HttpError(404, "not_found", "未找到项目接口");
	}

	private async handleSessions(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		context: BrowserContext,
		parts: string[],
	): Promise<void> {
		if (parts.length === 2 && request.method === "POST") {
			const body = await parseJsonBody(request);
			const project = this.project(stringValue(body.projectId) ?? "");
			const client = await this.getClient(context);
			const result = await client.request<{
				lease: {
					leaseId: string;
					leaseGeneration: number;
					sessionPath: string;
					clientInstanceId: string;
					createdAt: number;
					updatedAt: number;
				};
				snapshot: SessionStateSnapshot;
			}>({
				command: "create_session",
				cwd: project.cwd,
				...(body.deferActivation === true ? { deferActivation: true } : {}),
				...(typeof body.profileId === "string" ? { profileId: body.profileId } : {}),
				...(body.roomAgent === true ? { roomAgent: true } : {}),
				...(body.suppressInfoNotifications === true ? { suppressInfoNotifications: true } : {}),
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			});
			const sessionId = result.snapshot.id;
			this.sessions.set(sessionId, {
				id: sessionId,
				path: result.snapshot.path,
				projectId: project.id,
				cwd: result.snapshot.cwd,
			});
			this.sessionIdsByPath.set(result.snapshot.path, sessionId);
			context.leases.set(sessionId, result.lease);
			this.invalidateBootstrap(context, project.id);
			sendJson(response, 201, { session: publicSessionSnapshot(result.snapshot), lease: publicLease(result.lease) });
			return;
		}
		if (parts.length === 2 && request.method === "DELETE") {
			const body = await parseJsonBody(request);
			const sessionIds = Array.isArray(body.sessionIds)
				? [...new Set(body.sessionIds.filter((value): value is string => Boolean(stringValue(value))))]
				: [];
			if (sessionIds.length === 0) {
				throw new HttpError(400, "session_ids_required", "至少选择一个会话");
			}
			const result = await this.deleteSessions(context, sessionIds);
			sendJson(response, 200, {
				deletedIds: result.deletedIds,
				failures: result.failures.map(({ sessionId, code, message }) => ({ sessionId, code, message })),
			});
			return;
		}
		if (parts.length < 3) throw new HttpError(404, "session_not_found", "未找到会话");
		const sessionId = parts[2];
		const session = await this.resolveSession(context, sessionId);
		const client = await this.getClient(context);
		if (parts.length === 4 && parts[3] === "read" && request.method === "POST") {
			const body = await parseJsonBody(request);
			if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision))
				throw new HttpError(400, "session_result_revision_invalid", "会话结果版本无效");
			const result = await this.sessionResults.markRead(sessionId, body.revision);
			sendJson(response, 200, { result });
			return;
		}
		if (parts.length === 4 && parts[3] === "accept-result") {
			if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "不支持的会话操作");
			const body = await parseJsonBody(request);
			const command = {
				command: "session_accept_result",
				cwd: this.project(session.projectId).cwd,
				sessionId,
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			} as unknown as Command;
			const result = await client.request<JsonValue>(command);
			this.invalidateBootstrap(context);
			sendJson(response, 200, result);
			return;
		}
		if (parts.length === 3 && request.method === "GET") {
			const inspected = publicSessionSnapshot(
				await client.request<SessionStateSnapshot>({ command: "inspect_session", sessionPath: session.path }),
			);
			sendJson(response, 200, { session: inspected, projectId: session.projectId });
			return;
		}
		if (parts.length === 4 && parts[3] === "usage" && request.method === "GET") {
			const info = await this.requestSession<SessionInfoResult>(context, sessionId, (lease) => ({
				command: "get_session_info",
				sessionPath: session.path,
				leaseId: lease.leaseId,
			}));
			sendJson(response, 200, { tokens: info.tokens });
			return;
		}
		if (parts.length === 3 && request.method === "DELETE") {
			const result = await this.deleteSessions(context, [sessionId]);
			const failure = result.failures[0];
			if (failure) throw new HttpError(failure.status, failure.code, failure.message);
			sendJson(response, 200, { removed: true });
			return;
		}
		if (parts.length === 4 && parts[3] === "control") {
			if (request.method === "POST") {
				const result = await client.request<{
					lease: {
						leaseId: string;
						leaseGeneration: number;
						sessionPath: string;
						clientInstanceId: string;
						createdAt: number;
						updatedAt: number;
					};
					snapshot: SessionStateSnapshot;
				}>(
					{
						command: "acquire_session",
						sessionPath: session.path,
						clientInstanceId: context.id,
						deferActivation: true,
					},
					{
						onResult: (value) => {
							const live = object(object(value)?.liveMessage);
							if (!live) return;
							if (typeof live.text !== "string" || typeof live.thinking !== "string")
								throw new Error("Web Runtime 生成内容快照无效");
							this.flushPendingProgress(context);
							this.recordSessionDetail(context, sessionId, {
								type: "session_stream",
								sessionId,
								text: live.text,
								thinking: live.thinking,
								blocks: live.blocks,
								...(typeof live.stepId === "string" ? { stepId: live.stepId } : {}),
							});
						},
					},
				);
				context.leasesToRestore.delete(sessionId);
				context.leases.set(sessionId, result.lease);
				context.bootstrapCache = undefined;
				sendJson(response, 200, {
					owned: true,
					lease: publicLease(result.lease),
					snapshot: publicSessionSnapshot(result.snapshot),
				});
				return;
			}
			if (request.method === "DELETE") {
				context.leasesToRestore.delete(sessionId);
				const lease = context.leases.get(sessionId);
				if (lease) {
					try {
						await client.request({
							command: "release_session",
							sessionPath: session.path,
							leaseId: lease.leaseId,
						});
					} catch (error) {
						// 租约在 Runtime 侧已失效时，本地记录同样不再可用，按已释放处理。
						if (errorCodeOf(error) !== "invalid_session_lease") throw error;
					}
					context.leases.delete(sessionId);
					context.bootstrapCache = undefined;
				}
				sendJson(response, 200, { released: true });
				return;
			}
		}
		if (parts.length === 4 && parts[3] === "subagents" && request.method === "GET") {
			const subagents = await client.request<SubagentSnapshot[]>({
				command: "list_subagents",
				sessionPath: session.path,
			});
			sendJson(response, 200, { subagents });
			return;
		}
		if (parts.length === 5 && parts[3] === "subagents" && request.method === "GET") {
			const details = await client.request<{ transcript?: SubagentSnapshot; live?: SubagentSnapshot }>({
				command: "read_subagent",
				sessionPath: session.path,
				agentId: parts[4],
			});
			if (!details.transcript && !details.live)
				throw new HttpError(404, "subagent_not_found", "未找到属于当前会话的 Subagent");
			sendJson(response, 200, details);
			return;
		}
		if (parts.length === 6 && parts[3] === "subagents" && parts[5] === "transcript" && request.method === "GET") {
			const details = await client.request<{ transcript?: SubagentSnapshot; live?: SubagentSnapshot }>({
				command: "read_subagent",
				sessionPath: session.path,
				agentId: parts[4],
			});
			const childSession = details.transcript?.session ?? details.live?.session;
			if (!childSession?.sessionFile)
				throw new HttpError(404, "subagent_transcript_not_found", "Subagent 会话记录不可读取");
			if (childSession.parentSessionFile && childSession.parentSessionFile !== session.path)
				throw new HttpError(404, "subagent_not_found", "Subagent 不属于当前会话");
			const limitValue = Number(url.searchParams.get("limit") ?? "120");
			const limit = Number.isInteger(limitValue) ? Math.min(MAX_TRANSCRIPT_PAGE_SIZE, Math.max(1, limitValue)) : 120;
			const query = url.searchParams.get("search")?.trim();
			if (query) {
				sendJson(
					response,
					200,
					await client.request<JsonValue>({
						command: "search_transcript",
						sessionPath: childSession.sessionFile,
						query,
						...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
						limit: Math.min(100, limit),
					}),
				);
			} else {
				const page = await readTranscriptForResponse(client, response, {
					command: "read_transcript",
					sessionPath: childSession.sessionFile,
					...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
					limit,
				});
				sendJson(response, 200, { ...page, items: page.items.map(publicTranscriptItem) });
			}
			return;
		}
		if (parts.length === 4 && parts[3] === "transcript" && request.method === "GET") {
			const limitValue = Number(url.searchParams.get("limit") ?? "120");
			const limit = Number.isInteger(limitValue) ? Math.min(MAX_TRANSCRIPT_PAGE_SIZE, Math.max(1, limitValue)) : 120;
			const query = url.searchParams.get("search")?.trim();
			if (query) {
				sendJson(
					response,
					200,
					await client.request<JsonValue>({
						command: "search_transcript",
						sessionPath: session.path,
						query,
						...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
						limit: Math.min(100, limit),
					}),
				);
			} else {
				await this.sessionResults.observe([]);
				const resultRevision = this.sessionResults.get(sessionId)?.revision;
				const page = await readTranscriptForResponse(client, response, {
					command: "read_transcript",
					sessionPath: session.path,
					...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
					limit,
				});
				sendJson(response, 200, { ...page, items: page.items.map(publicTranscriptItem), resultRevision });
			}
			return;
		}
		if (parts.length === 6 && parts[3] === "subagents" && parts[5] === "abort" && request.method === "POST") {
			const result = await this.requestSession<JsonValue>(context, sessionId, (lease) => ({
				command: "abort_subagent",
				sessionPath: session.path,
				agentId: parts[4],
				leaseId: lease.leaseId,
				clientInstanceId: context.id,
				clientRequestId: randomUUID(),
			}));
			sendJson(response, 200, result);
			return;
		}
		if (parts.length === 6 && parts[3] === "subagents" && parts[5] === "continue" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const text = stringValue(body.text);
			if (!text) throw new HttpError(400, "subagent_text_required", "继续 Subagent 需要输入内容");
			const result = await this.requestSession<JsonValue>(context, sessionId, (lease) => ({
				command: "continue_subagent",
				sessionPath: session.path,
				agentId: parts[4],
				text,
				leaseId: lease.leaseId,
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			}));
			sendJson(response, 200, result);
			return;
		}
		if (parts.length === 5 && parts[3] === "content" && request.method === "GET") {
			const offset = Number(url.searchParams.get("offset") ?? 0);
			if (!Number.isSafeInteger(offset) || offset < 0)
				throw new HttpError(400, "content_offset_invalid", "内容偏移无效");
			const content = await client.request<JsonValue>({
				command: "read_content",
				sessionPath: session.path,
				contentRef: parts[4],
				offset,
				limit: 256 * 1024,
			});
			sendJson(response, 200, content);
			return;
		}
		if (parts.length === 6 && parts[3] === "content" && parts[5] === "image" && request.method === "GET") {
			const image = await client.request<ReadImageContentResult>({
				command: "read_image_content",
				sessionPath: session.path,
				contentRef: parts[4],
			});
			sendJson(response, 200, image);
			return;
		}
		if (parts.length === 4 && parts[3] === "operations" && request.method === "GET") {
			const operations = await client.request<OperationSnapshot[]>({
				command: "list_operations",
				sessionPath: session.path,
			});
			sendJson(response, 200, { operations: operations.map((operation) => publicOperation(operation, sessionId)) });
			return;
		}
		if (parts.length === 4 && parts[3] === "tree" && request.method === "GET") {
			sendJson(response, 200, {
				tree: await client.request<SessionTreeNode[]>({ command: "get_session_tree", sessionPath: session.path }),
			});
			return;
		}
		if (parts.length === 5 && parts[3] === "tree" && parts[4] === "navigate" && request.method === "POST") {
			const body = await parseJsonBody(request);
			sendJson(
				response,
				200,
				await this.requestSession<JsonValue>(context, sessionId, (lease) => ({
					command: "navigate_session_tree",
					sessionPath: session.path,
					leaseId: lease.leaseId,
					entryId: stringValue(body.entryId) ?? "",
					summarize: body.summarize === true,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				})),
			);
			return;
		}
		if (parts.length === 4 && parts[3] === "prompt") {
			await this.handlePromptLike(request, response, context, sessionId, session, "prompt");
			return;
		}
		if (parts.length === 4 && parts[3] === "steer") {
			await this.handlePromptLike(request, response, context, sessionId, session, "steer");
			return;
		}
		if (parts.length === 4 && parts[3] === "follow-up") {
			await this.handlePromptLike(request, response, context, sessionId, session, "follow_up");
			return;
		}
		if (parts.length === 4 && parts[3] === "queue-action") {
			await this.handleQueueAction(request, response, context, sessionId, session);
			return;
		}
		if (parts.length === 4 && parts[3] === "abort" && request.method === "POST") {
			await this.ensureSessionLease(context, sessionId);
			const result = await client.request<{ stopped: boolean }>({ command: "stop_session", sessionId });
			const snapshot = await client.request<SessionStateSnapshot>({
				command: "inspect_session",
				sessionPath: session.path,
			});
			sendJson(response, 200, { stopped: result.stopped, session: publicSessionSnapshot(snapshot) });
			return;
		}
		if (parts.length === 4 && parts[3] === "reload" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const snapshot = await this.requestSession<SessionStateSnapshot>(
				context,
				sessionId,
				(lease) => ({
					command: "reload_resources",
					sessionPath: session.path,
					leaseId: lease.leaseId,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				}),
				{ timeoutMs: 0 },
			);
			sendJson(response, 200, { session: publicSessionSnapshot(snapshot) });
			return;
		}
		if (parts.length === 4 && parts[3] === "compact" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const result = await this.requestSession<{ operation: OperationSnapshot }>(context, sessionId, (lease) => ({
				command: "compact",
				sessionPath: session.path,
				leaseId: lease.leaseId,
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				...(stringValue(body.customInstructions) ? { customInstructions: body.customInstructions as string } : {}),
			}));
			sendJson(response, 202, { operation: publicOperation(result.operation, sessionId) });
			return;
		}
		if (parts.length === 4 && parts[3] === "fork" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const result = await this.requestSession<{
				lease: {
					leaseId: string;
					leaseGeneration: number;
					sessionPath: string;
					clientInstanceId: string;
					createdAt: number;
					updatedAt: number;
				};
				snapshot: SessionStateSnapshot;
				selectedText?: string;
			}>(context, sessionId, (lease) => ({
				command: "fork_session",
				sessionPath: session.path,
				leaseId: lease.leaseId,
				entryId: stringValue(body.entryId) ?? "",
				...(body.position === "before" || body.position === "at" ? { position: body.position } : {}),
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			}));
			context.leases.delete(sessionId);
			const newSessionId = result.snapshot.id;
			this.sessions.set(newSessionId, {
				id: newSessionId,
				path: result.snapshot.path,
				projectId: session.projectId,
				cwd: result.snapshot.cwd,
			});
			this.sessionIdsByPath.set(result.snapshot.path, newSessionId);
			context.leases.set(newSessionId, result.lease);
			this.invalidateBootstrap(context, session.projectId);
			sendJson(response, 201, {
				session: publicSessionSnapshot(result.snapshot),
				lease: publicLease(result.lease),
				...(result.selectedText ? { selectedText: result.selectedText } : {}),
			});
			return;
		}
		if (parts.length === 4 && parts[3] === "rename" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const snapshot = await this.requestSession<SessionStateSnapshot>(context, sessionId, (lease) => ({
				command: "rename_session",
				sessionPath: session.path,
				leaseId: lease.leaseId,
				name: String(body.name ?? "").trim(),
				clientInstanceId: context.id,
				clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			}));
			sendJson(response, 200, { session: publicSessionSnapshot(snapshot) });
			return;
		}
		if (parts.length === 4 && parts[3] === "export" && request.method === "POST") {
			const body = await parseJsonBody(request);
			sendJson(
				response,
				200,
				await this.requestSession<JsonValue>(context, sessionId, (lease) => ({
					command: "export_session",
					sessionPath: session.path,
					leaseId: lease.leaseId,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
					...(stringValue(body.outputPath) ? { outputPath: body.outputPath as string } : {}),
				})),
			);
			return;
		}
		if (parts.length === 4 && parts[3] === "model" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const contextWindow = object(body.model)?.contextWindow;
			if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || Number(contextWindow) < 1))
				throw new HttpError(400, "invalid_context_window", "上下文窗口无效");
			sendJson(response, 200, {
				session: publicSessionSnapshot(
					await this.requestSession<SessionStateSnapshot>(context, sessionId, (lease) => ({
						command: "set_session_model",
						sessionPath: session.path,
						leaseId: lease.leaseId,
						model: {
							provider: stringValue(object(body.model)?.provider) ?? "",
							id: stringValue(object(body.model)?.id) ?? "",
							...(contextWindow === undefined ? {} : { contextWindow: Number(contextWindow) }),
						},
						clientInstanceId: context.id,
						clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
					})),
				),
			});
			return;
		}
		if (parts.length === 4 && parts[3] === "thinking" && request.method === "POST") {
			const body = await parseJsonBody(request);
			const levels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
			const level = stringValue(body.level);
			if (!level || !levels.has(level))
				throw new HttpError(400, "invalid_thinking_level", "不支持的 Thinking Level");
			sendJson(response, 200, {
				session: publicSessionSnapshot(
					await this.requestSession<SessionStateSnapshot>(context, sessionId, (lease) => ({
						command: "set_session_thinking",
						sessionPath: session.path,
						leaseId: lease.leaseId,
						level: level as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra",
						clientInstanceId: context.id,
						clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
					})),
				),
			});
			return;
		}
		if (parts.length === 4 && parts[3] === "fast-mode" && request.method === "POST") {
			const body = await parseJsonBody(request);
			if (typeof body.enabled !== "boolean") throw new HttpError(400, "invalid_fast_mode", "快速模式参数无效");
			const enabled = body.enabled;
			sendJson(response, 200, {
				session: publicSessionSnapshot(
					await this.requestSession<SessionStateSnapshot>(context, sessionId, (lease) => ({
						command: "set_session_fast_mode",
						sessionPath: session.path,
						leaseId: lease.leaseId,
						enabled,
						clientInstanceId: context.id,
						clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
					})),
				),
			});
			return;
		}
		throw new HttpError(404, "not_found", "未找到会话接口");
	}

	private async removeStaleUploads(): Promise<void> {
		const directory = join(this.config.agentDir, "cache", "web-uploads");
		const cutoff = Date.now() - UPLOAD_TTL_MS;
		for await (const file of await opendir(directory)) {
			if (!file.isFile() || !/^lystar-web-upload-([0-9]+)-[a-f0-9-]{36}(?:\.[a-zA-Z0-9]+)?$/u.test(file.name))
				continue;
			const owner = Number(file.name.split("-")[3]);
			try {
				process.kill(owner, 0);
				continue;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
			}
			const path = join(directory, file.name);
			const info = await stat(path).catch(() => undefined);
			if (info && info.mtimeMs < cutoff) await unlink(path).catch(() => {});
		}
	}

	private async handleFileUpload(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const directory = join(this.config.agentDir, "cache", "web-uploads");
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const disk = await diskUsage(directory);
		const size = Math.min(Number(request.headers["content-length"]) || MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES);
		let used = this.uploadReservedBytes;
		for (const upload of this.uploadedFiles.values()) used += upload.byteLength;
		if (this.activeUploads >= 4 || used + size > 2 * MAX_UPLOAD_BYTES)
			throw new HttpError(429, "upload_busy", "临时上传空间或并发已达上限，请稍后重试");
		if (disk.freeBytes !== undefined && disk.freeBytes - this.uploadReservedBytes - size < 10 * 1024 ** 3)
			throw new HttpError(507, "upload_storage_low", "上传后磁盘剩余空间将不足 10 GiB");
		this.uploadReservedBytes += size;
		this.activeUploads++;
		try {
			await this.receiveUpload(request, response, directory);
		} finally {
			this.uploadReservedBytes -= size;
			this.activeUploads--;
		}
	}

	private async receiveUpload(request: IncomingMessage, response: ServerResponse, directory: string): Promise<void> {
		const contentType = String(request.headers["content-type"] ?? "")
			.split(";", 1)[0]
			.trim()
			.toLowerCase();
		if (contentType === "application/json" || contentType === "") {
			const body = await parseJsonBody(request);
			const filename = stringValue(body.filename);
			const mimeType = stringValue(body.mimeType)?.trim() || "application/octet-stream";
			const encoded = stringValue(body.data);
			if (!encoded) throw new HttpError(400, "file_data_required", "文件内容不能为空");
			const comma = encoded.startsWith("data:") ? encoded.indexOf(",") : -1;
			const base64 = comma >= 0 ? encoded.slice(comma + 1) : encoded;
			if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64) || base64.length % 4 === 1)
				throw new HttpError(400, "file_data_invalid", "文件内容不是有效的 Base64 数据");
			const bytes = Buffer.from(base64, "base64");
			if (bytes.length === 0) throw new HttpError(400, "file_data_invalid", "文件内容不能为空");
			if (bytes.length > MAX_UPLOAD_BYTES) throw new HttpError(413, "file_too_large", "单个文件不能超过 1 GB");
			const path = join(
				directory,
				`lystar-web-upload-${process.pid}-${randomUUID()}${uploadExtension(filename, mimeType)}`,
			);
			await writeFile(path, bytes, { mode: 0o600 }).catch(async (error) => {
				await unlink(path).catch(() => {});
				throw error;
			});
			this.uploadedFiles.set(path, {
				contentHash: contentHash(bytes),
				mimeType,
				...(filename ? { filename } : {}),
				byteLength: bytes.byteLength,
				expiresAt: Date.now() + UPLOAD_TTL_MS,
			});
			sendJson(response, 201, { path, mimeType, byteLength: bytes.byteLength });
			return;
		}

		const encodedFilename = request.headers["x-lystar-file-name"];
		let filename: string | undefined;
		if (typeof encodedFilename === "string" && encodedFilename.length > 0) {
			try {
				filename = decodeURIComponent(encodedFilename).trim() || undefined;
			} catch {
				throw new HttpError(400, "file_name_invalid", "文件名无效");
			}
		}
		const mimeType = contentType || "application/octet-stream";
		const path = join(
			directory,
			`lystar-web-upload-${process.pid}-${randomUUID()}${uploadExtension(filename, mimeType)}`,
		);
		let byteLength = 0;
		const hash = createHash("sha256");
		const limiter = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				byteLength += chunk.byteLength;
				if (byteLength > MAX_UPLOAD_BYTES) {
					callback(new HttpError(413, "file_too_large", "单个文件不能超过 1 GB"));
					return;
				}
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		try {
			await pipeline(request, limiter, createWriteStream(path, { flags: "wx", mode: 0o600 }));
		} catch (error) {
			await unlink(path).catch(() => {});
			throw error;
		}
		if (byteLength === 0) {
			await unlink(path).catch(() => {});
			throw new HttpError(400, "file_data_invalid", "文件内容不能为空");
		}
		this.uploadedFiles.set(path, {
			contentHash: hash.digest("hex"),
			mimeType,
			...(filename ? { filename } : {}),
			byteLength,
			expiresAt: Date.now() + UPLOAD_TTL_MS,
		});
		sendJson(response, 201, { path, mimeType, byteLength });
	}

	private async cleanupUploadedFiles(force = false): Promise<void> {
		const now = Date.now();
		for (const [path, upload] of this.uploadedFiles) {
			if (!force && upload.expiresAt > now) continue;
			this.uploadedFiles.delete(path);
			await unlink(path).catch(() => {});
		}
	}

	private async persistUploadedFiles(sessionPath: string, value: unknown): Promise<PersistedUpload[]> {
		if (value === undefined) return [];
		if (!Array.isArray(value)) throw new HttpError(400, "file_attachments_invalid", "文件附件数据无效");
		const persisted: PersistedUpload[] = [];
		const seen = new Set<string>();
		for (const item of value) {
			const attachment = object(item);
			const sourcePath = stringValue(attachment?.path);
			if (!sourcePath) throw new HttpError(400, "file_attachment_path_required", "文件附件路径不能为空");
			if (seen.has(sourcePath)) continue;
			seen.add(sourcePath);
			const upload = this.uploadedFiles.get(sourcePath);
			if (!upload || upload.expiresAt <= Date.now()) {
				throw new HttpError(400, "file_attachment_expired", "文件附件已过期，请重新上传");
			}
			upload.expiresAt = Date.now() + UPLOAD_TTL_MS;
			let path = upload.persistedPath;
			if (path) {
				const file = await stat(path).catch(() => undefined);
				if (!file?.isFile()) path = undefined;
			}
			if (!path) {
				const file = await stat(sourcePath).catch(() => undefined);
				if (!file?.isFile()) throw new HttpError(400, "file_attachment_missing", "文件附件不存在，请重新上传");
				const artifact = await persistSessionAttachment(sessionPath, {
					sourcePath,
					contentHash: upload.contentHash,
					filename: upload.filename,
					mimeType: upload.mimeType,
				});
				path = artifact.path;
				upload.persistedPath = path;
			}
			if (!path) throw new Error("Persisted attachment path is missing");
			persisted.push({
				sourcePath,
				path,
				filename: upload.filename ?? `attachment${uploadExtension(undefined, upload.mimeType)}`,
				mimeType: upload.mimeType,
				byteLength: upload.byteLength,
			});
		}
		return persisted;
	}

	private async handleQueueAction(
		request: IncomingMessage,
		response: ServerResponse,
		context: BrowserContext,
		sessionId: string,
		session: SessionRef,
	): Promise<void> {
		if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "该接口只支持 POST");
		const body = await parseJsonBody(request);
		const queueId = stringValue(body.queueId);
		const action = body.action === "remove" || body.action === "steer" ? body.action : undefined;
		if (!queueId) throw new HttpError(400, "queue_message_required", "排队消息标识不能为空");
		if (!action) throw new HttpError(400, "queue_action_invalid", "排队消息操作无效");
		const result = await this.requestSession<{ operation?: OperationSnapshot }>(context, sessionId, (lease) => ({
			command: "queue_action",
			sessionPath: session.path,
			leaseId: lease.leaseId,
			clientInstanceId: context.id,
			clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			queueId,
			action,
		}));
		sendJson(
			response,
			result.operation ? 202 : 200,
			result.operation ? { operation: publicOperation(result.operation, sessionId) } : { accepted: true },
		);
	}

	private async handlePromptLike(
		request: IncomingMessage,
		response: ServerResponse,
		context: BrowserContext,
		sessionId: string,
		session: SessionRef,
		kind: "prompt" | "steer" | "follow_up",
	): Promise<void> {
		if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "该接口只支持 POST");
		const body = await parseJsonBody(request);
		const text = typeof body.text === "string" ? body.text : "";
		if (!text.trim()) throw new HttpError(400, "prompt_required", "消息内容不能为空");
		if (Array.isArray(body.images) && body.images.length > 0) {
			throw new HttpError(400, "inline_images_unsupported", "图片必须先通过文件上传接口提交");
		}
		const uploadedFiles = await this.persistUploadedFiles(session.path, body.attachments);
		let persistedText = text;
		for (const upload of uploadedFiles) {
			const rewritten = replacePromptFilePath(persistedText, upload.sourcePath, upload.path);
			persistedText = rewritten === persistedText ? `${persistedText}\n${promptFileTag(upload)}`.trim() : rewritten;
		}
		const command = kind === "prompt" ? "prompt" : kind === "steer" ? "steer" : "follow_up";
		const queueId = kind === "prompt" ? undefined : stringValue(body.queueId);
		const result = await this.requestSession<{ operation?: OperationSnapshot }>(context, sessionId, (lease) => ({
			command,
			sessionPath: session.path,
			leaseId: lease.leaseId,
			clientInstanceId: context.id,
			clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
			text: persistedText,
			...(queueId ? { queueId } : {}),
		}));
		sendJson(
			response,
			result.operation ? 202 : 200,
			result.operation ? { operation: publicOperation(result.operation, sessionId) } : { accepted: true },
		);
	}

	private async handleOperations(
		request: IncomingMessage,
		response: ServerResponse,
		_url: URL,
		context: BrowserContext,
		parts: string[],
	): Promise<void> {
		const client = await this.getClient(context);
		if (parts.length === 3 && request.method === "GET") {
			const operation = await client.request<OperationSnapshot>({ command: "get_operation", operationId: parts[2] });
			sendJson(response, 200, {
				operation: publicOperation(operation, this.sessionIdsByPath.get(operation.sessionPath)),
			});
			return;
		}
		if (parts.length === 4 && parts[3] === "abort" && request.method === "POST") {
			const operationId = parts[2];
			const operation = await client.request<OperationSnapshot>({ command: "get_operation", operationId });
			const sessionId = this.sessionIdsByPath.get(operation.sessionPath);
			if (!sessionId) throw new HttpError(404, "session_not_found", "未找到任务所属会话");
			sendJson(
				response,
				200,
				await this.requestSession<JsonValue>(context, sessionId, (lease) => ({
					command: "abort_operation",
					operationId,
					leaseId: lease.leaseId,
				})),
			);
			return;
		}
		throw new HttpError(404, "operation_not_found", "未找到任务接口");
	}

	private async currentProductVersion(context: BrowserContext): Promise<string> {
		const about = object(await (await this.getClient(context)).request<JsonValue>({ command: "get_about" }));
		const version = stringValue(about?.productVersion);
		if (!version) throw new HttpError(502, "product_version_invalid", "Runtime 没有返回有效的应用版本");
		return version;
	}

	private async handleProductUpdate(
		request: IncomingMessage,
		response: ServerResponse,
		context: BrowserContext,
		parts: string[],
	): Promise<void> {
		let currentVersion: string;
		try {
			currentVersion = await this.currentProductVersion(context);
		} catch (error) {
			if (parts.length !== 2 || request.method !== "GET") throw error;
			// Runtime 切换期间仍需读取后台任务，未知版本不能作为更新完成的依据。
			currentVersion = "unknown";
		}
		const job = await this.productUpdate.status(currentVersion);
		if (parts.length === 2 && request.method === "GET") {
			sendJson(response, 200, { currentVersion, ...(job ? { job } : {}) });
			return;
		}

		const client = await this.getClient(context);
		if (parts.length === 3 && parts[2] === "check" && request.method === "GET") {
			try {
				const check = object(await client.request<JsonValue>({ command: "check_for_updates" }));
				if (!check) throw new Error("Runtime 返回的版本检查结果无效");
				const repository = stringValue(check.repository);
				const availability = await this.productUpdate.availability(repository);
				sendJson(response, 200, {
					...check,
					currentVersion,
					repository: repository ?? null,
					installEnabled: availability.enabled,
					installBlockedReason: availability.reason,
					...(job ? { job } : {}),
				});
			} catch (error) {
				sendJson(response, 200, {
					currentVersion,
					checkedAt: Date.now(),
					repository: null,
					installEnabled: false,
					installBlockedReason: "版本检查失败",
					status: "unavailable",
					latestVersion: null,
					note: error instanceof Error ? error.message : String(error),
					...(job ? { job } : {}),
				});
			}
			return;
		}

		if (parts.length === 2 && request.method === "POST") {
			const body = await parseJsonBody(request);
			const targetVersion = stringValue(body.targetVersion);
			if (!targetVersion) throw new HttpError(400, "product_update_version_required", "目标版本不能为空");
			const check = object(await client.request<JsonValue>({ command: "check_for_updates" }));
			const latestVersion = stringValue(check?.latestVersion);
			const repairingServices =
				job?.status === "failed" &&
				job.targetVersion === targetVersion &&
				currentVersion === targetVersion &&
				check?.status === "current";
			if (!repairingServices && (check?.status !== "available" || !latestVersion)) {
				throw new HttpError(409, "product_update_not_available", "当前没有可安装的新版本");
			}
			if (!repairingServices && targetVersion !== latestVersion) {
				throw new HttpError(409, "product_update_version_changed", `最新版本已变为 v${latestVersion}，请重新确认`);
			}
			const availability = await this.productUpdate.availability(stringValue(check?.repository));
			if (!availability.enabled) {
				throw new HttpError(409, "product_update_unavailable", availability.reason);
			}
			const started = await this.productUpdate.start(currentVersion, targetVersion);
			sendJson(response, 202, { currentVersion, job: started });
			return;
		}

		throw new HttpError(405, "method_not_allowed", "更新接口不支持当前方法");
	}

	private async handleBranding(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method === "GET") {
			sendJson(response, 200, await loadProductBranding(this.config.agentDir));
			return;
		}
		if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "该接口只支持 GET 或 POST");
		const body = await parseJsonBody(request);
		try {
			sendJson(
				response,
				200,
				await saveProductBranding(this.config.agentDir, {
					name: body.name,
					...(Object.hasOwn(body, "logo") ? { logo: body.logo } : {}),
				}),
			);
		} catch (error) {
			throw new HttpError(400, "branding_invalid", error instanceof Error ? error.message : String(error));
		}
	}

	private async handleSessionNameSettings(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method === "GET") {
			sendJson(response, 200, await loadSessionNameSettings(this.config.agentDir));
			return;
		}
		if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "该接口只支持 GET 或 POST");
		const body = await parseJsonBody(request);
		try {
			sendJson(
				response,
				200,
				await saveSessionNameSettings(this.config.agentDir, {
					model: body.model,
					thinkingLevel: body.thinkingLevel,
				}),
			);
		} catch (error) {
			throw new HttpError(
				400,
				"session_name_settings_invalid",
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	private async handleToolRecoverySettings(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method === "GET") {
			sendJson(response, 200, await loadToolRecoverySettings(this.config.agentDir));
			return;
		}
		if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "该接口只支持 GET 或 POST");
		const body = await parseJsonBody(request);
		try {
			sendJson(
				response,
				200,
				await saveToolRecoverySettings(this.config.agentDir, {
					model: body.model,
					thinkingLevel: body.thinkingLevel,
				}),
			);
		} catch (error) {
			throw new HttpError(
				400,
				"tool_recovery_settings_invalid",
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	private gatewaySecuritySettingsEditable(): GatewaySecuritySettingsResponse["editable"] {
		return {
			host: false,
			port: !process.env.PI_WEB_PORT?.trim(),
			runtimePort: this.config.manageRuntime && !process.env.PI_WEB_RUNTIME_PORT?.trim(),
			password: !process.env.PI_WEB_TOKEN?.trim(),
		};
	}

	private async gatewaySecuritySettings(): Promise<GatewaySecuritySettingsResponse> {
		const persisted = await new WebConfigStore(this.config.agentDir, this.config.configPath).loadOrMigrate();
		return {
			host: DEFAULT_WEB_HOST,
			ipAddresses: webAccessAddresses(),
			accessPort: this.config.frontendPort ?? this.config.port,
			port: persisted?.port ?? this.config.port,
			runtimePort: this.config.manageRuntime
				? (persisted?.runtimePort ?? this.config.runtimePort ?? DEFAULT_RUNTIME_PORT)
				: (this.config.runtimePort ?? DEFAULT_RUNTIME_PORT),
			passwordConfigured: Boolean(persisted?.password ?? this.config.token),
			editable: this.gatewaySecuritySettingsEditable(),
		};
	}

	private async handleGatewaySecuritySettings(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (request.method === "GET") {
			sendJson(response, 200, await this.gatewaySecuritySettings());
			return;
		}
		if (request.method !== "POST") throw new HttpError(405, "method_not_allowed", "该接口不支持当前方法");
		if (!this.restartHandler)
			throw new HttpError(503, "gateway_restart_unavailable", "当前 Gateway 不支持应用安全与访问设置");

		const body = await parseJsonBody(request);
		const store = new WebConfigStore(this.config.agentDir, this.config.configPath);
		const persisted = await store.loadOrMigrate();
		const current = {
			host: persisted?.host ?? this.config.host,
			port: persisted?.port ?? this.config.port,
			runtimePort: this.config.manageRuntime
				? (persisted?.runtimePort ?? this.config.runtimePort ?? DEFAULT_RUNTIME_PORT)
				: (this.config.runtimePort ?? DEFAULT_RUNTIME_PORT),
			password: persisted?.password ?? this.config.token,
		};
		const editable = this.gatewaySecuritySettingsEditable();
		if (body.host !== undefined && body.host !== DEFAULT_WEB_HOST)
			throw new HttpError(409, "gateway_host_fixed", "监听地址不可修改");
		if (!editable.port && body.port !== undefined && Number(body.port) !== current.port)
			throw new HttpError(409, "gateway_port_managed_by_environment", "服务端口由启动环境变量管理");
		if (!editable.runtimePort && body.runtimePort !== undefined && Number(body.runtimePort) !== current.runtimePort)
			throw new HttpError(409, "gateway_runtime_port_managed_by_environment", "Runtime 端口由启动环境变量管理");
		if (!editable.password && body.password !== undefined && body.password !== "")
			throw new HttpError(409, "gateway_password_managed_by_environment", "访问密码由启动环境变量管理");
		let port: number;
		let runtimePort: number;
		try {
			port = parseGatewayPort(body.port ?? current.port);
			runtimePort = parseGatewayPort(body.runtimePort ?? current.runtimePort);
		} catch (error) {
			throw new HttpError(
				400,
				"gateway_network_settings_invalid",
				error instanceof Error ? error.message : String(error),
			);
		}
		if (port === runtimePort || (this.config.manageRuntime && port === this.config.runtimePort))
			throw new HttpError(400, "gateway_ports_conflict", "Web 端口和 Runtime 端口不能相同");
		const changedPorts = [
			...(port !== this.config.port ? [{ port, host: DEFAULT_WEB_HOST }] : []),
			...(this.config.manageRuntime && runtimePort !== (this.config.runtimePort ?? DEFAULT_RUNTIME_PORT)
				? [{ port: runtimePort, host: DEFAULT_RUNTIME_HOST }]
				: []),
		];
		for (const target of changedPorts) {
			await new Promise<void>((resolve, reject) => {
				const probe = createTcpServer();
				probe.once("error", (error: NodeJS.ErrnoException) => {
					reject(new HttpError(409, "gateway_port_unavailable", `端口 ${target.port} 不可用：${error.message}`));
				});
				probe.listen(target.port, target.host, () => probe.close((error) => (error ? reject(error) : resolve())));
			});
		}
		let password = current.password;
		let passwordChanged = false;
		if (body.password !== undefined) {
			if (typeof body.password !== "string")
				throw new HttpError(400, "gateway_password_invalid", "连接密钥必须是文本");
			if (body.password.trim()) {
				try {
					password = validateWebPassword(body.password);
					passwordChanged = true;
				} catch (error) {
					throw new HttpError(
						400,
						"gateway_password_invalid",
						error instanceof Error ? error.message : String(error),
					);
				}
			}
		}

		const saved = await store.save({ port, runtimePort, password });
		const result: GatewaySecuritySettingsSaveResponse = {
			host: saved.host,
			ipAddresses: webAccessAddresses(),
			accessPort: this.config.frontendPort ?? saved.port,
			port: saved.port,
			runtimePort: saved.runtimePort,
			passwordConfigured: true,
			editable,
			accepted: true,
			passwordChanged,
			restartPending: true,
			runtimePreserved: true,
		};
		this.restartAfterResponse(response);
		sendJson(response, 202, result, { Connection: "close" });
	}

	private async handleSettings(
		request: IncomingMessage,
		response: ServerResponse,
		url: URL,
		context: BrowserContext,
		parts: string[],
	): Promise<void> {
		if (parts.length === 3 && parts[2] === "imports") {
			const projectId = stringValue(url.searchParams.get("projectId"));
			if (!projectId) throw new HttpError(400, "project_required", "导入资源需要当前项目");
			const project = this.project(projectId);
			const client = await this.getClient(context);
			if (request.method === "GET") {
				sendJson(
					response,
					200,
					await client.request<JsonValue>({ command: "list_harness_imports", cwd: project.cwd }),
				);
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				const itemIds = Array.isArray(body.itemIds)
					? body.itemIds.filter((value): value is string => typeof value === "string" && value.length > 0)
					: [];
				if (itemIds.length === 0) throw new HttpError(400, "import_items_required", "没有可迁移的资源");
				sendJson(
					response,
					200,
					await client.request<JsonValue>({
						command: "import_harness_resources",
						cwd: project.cwd,
						itemIds,
						clientInstanceId: context.id,
						clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
					}),
				);
				return;
			}
			throw new HttpError(405, "method_not_allowed", "该接口不支持当前方法");
		}

		if (parts.length === 3 && parts[2] === "subagents") {
			const projectId = stringValue(url.searchParams.get("projectId"));
			if (!projectId) throw new HttpError(400, "project_required", "智能体配置需要当前项目");
			const project = this.project(projectId);
			const client = await this.getClient(context);
			if (request.method === "GET") {
				sendJson(
					response,
					200,
					await client.request<{
						subagents: SubagentConfig[];
						tools: Array<{ name: string; description: string }>;
					}>({
						command: "list_subagent_configs",
						cwd: project.cwd,
					}),
				);
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				const scope = body.scope === "user" || body.scope === "project" ? body.scope : undefined;
				if (!scope) throw new HttpError(400, "subagent_scope_invalid", "智能体范围无效");
				const name = stringValue(body.name);
				const description = stringValue(body.description);
				if (!name) throw new HttpError(400, "subagent_name_invalid", "智能体名称不能为空");
				if (!description) throw new HttpError(400, "subagent_description_invalid", "智能体描述不能为空");
				if (typeof body.content !== "string")
					throw new HttpError(400, "subagent_content_invalid", "智能体内容必须是文本");
				const tools = Array.isArray(body.tools)
					? body.tools.filter((value): value is string => typeof value === "string" && value.length > 0)
					: undefined;
				const excludeTools = Array.isArray(body.excludeTools)
					? body.excludeTools.filter((value): value is string => typeof value === "string" && value.length > 0)
					: undefined;
				const skills = Array.isArray(body.skills)
					? body.skills.filter((value): value is string => typeof value === "string" && value.length > 0)
					: undefined;
				const tags = Array.isArray(body.tags)
					? [
							...new Set(
								body.tags
									.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
									.map((value) => value.trim()),
							),
						]
					: undefined;
				const icon = stringValue(body.icon);
				const thinkingLevels: ThinkingLevel[] = [
					"off",
					"minimal",
					"low",
					"medium",
					"high",
					"xhigh",
					"max",
					"ultra",
				];
				const thinkingLevel = thinkingLevels.find((value) => value === body.thinkingLevel);
				const workspaceMode = body.workspaceMode;
				if (
					workspaceMode !== undefined &&
					workspaceMode !== "direct" &&
					workspaceMode !== "shared" &&
					workspaceMode !== "worktree" &&
					workspaceMode !== "patch"
				)
					throw new HttpError(400, "subagent_workspace_mode_invalid", "工作区模式无效");
				const subagents = await client.request<SubagentConfig[]>({
					command: "save_subagent_config",
					cwd: project.cwd,
					scope,
					...(typeof body.id === "string" ? { id: body.id } : {}),
					name,
					description,
					...(icon ? { icon } : {}),
					...(typeof body.provider === "string" ? { provider: body.provider } : {}),
					...(typeof body.model === "string" ? { model: body.model } : {}),
					...(thinkingLevel ? { thinkingLevel } : {}),
					...(workspaceMode ? { workspaceMode } : {}),
					...(tools ? { tools } : {}),
					...(excludeTools ? { excludeTools } : {}),
					...(skills ? { skills } : {}),
					...(tags ? { tags } : {}),
					content: body.content,
					...(typeof body.expectedHash === "string" ? { expectedHash: body.expectedHash } : {}),
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, { subagents });
				return;
			}
			if (request.method === "DELETE") {
				const body = await parseJsonBody(request);
				const scope = body.scope === "user" || body.scope === "project" ? body.scope : undefined;
				if (!scope) throw new HttpError(400, "subagent_scope_invalid", "智能体范围无效");
				const id = stringValue(body.id);
				const expectedHash = stringValue(body.expectedHash);
				if (!id || !expectedHash)
					throw new HttpError(400, "subagent_delete_invalid", "缺少智能体或配置版本，请刷新后重试");
				const subagents = await client.request<SubagentConfig[]>({
					command: "delete_subagent_config",
					cwd: project.cwd,
					scope,
					id,
					expectedHash,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, { subagents });
				return;
			}
			throw new HttpError(405, "method_not_allowed", "该接口不支持当前方法");
		}

		if (parts.length === 3 && parts[2] === "host-instructions") {
			const client = await this.getClient(context);
			if (request.method === "GET") {
				sendJson(response, 200, {
					instructions: await client.request<ProjectInstruction[]>({ command: "list_host_instructions" }),
				});
				return;
			}
			if (request.method === "POST") {
				const body = await parseJsonBody(request);
				if (body.fileName !== "AGENTS.md")
					throw new HttpError(400, "instruction_file_invalid", "Web 端只支持管理全局 AGENTS.md");
				if (typeof body.content !== "string")
					throw new HttpError(400, "instruction_content_invalid", "全局 AGENTS.md 内容必须是文本");
				const instructions = await client.request<ProjectInstruction[]>({
					command: "save_host_instruction",
					fileName: "AGENTS.md",
					content: body.content,
					...(typeof body.expectedHash === "string" ? { expectedHash: body.expectedHash } : {}),
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
				});
				sendJson(response, 200, { instructions });
				return;
			}
			throw new HttpError(405, "method_not_allowed", "该接口不支持当前方法");
		}

		const sessionId = url.searchParams.get("sessionId")?.trim();
		if (!sessionId) throw new HttpError(400, "session_required", "设置接口需要当前会话");
		const session = await this.resolveSession(context, sessionId);
		const client = await this.getClient(context);
		if (request.method === "GET") {
			sendJson(response, 200, {
				settings: await client.request<SettingSummary[]>({ command: "list_settings", sessionPath: session.path }),
			});
			return;
		}
		if (request.method === "POST") {
			const body = await parseJsonBody(request);
			sendJson(
				response,
				200,
				await this.requestSession<JsonValue>(context, sessionId, (lease) => ({
					command: "set_setting",
					sessionPath: session.path,
					leaseId: lease.leaseId,
					clientInstanceId: context.id,
					clientRequestId: stringValue(body.clientRequestId) ?? randomUUID(),
					id: stringValue(body.id) ?? "",
					value: jsonValue(body.value) as boolean | number | string,
				})),
			);
			return;
		}
		throw new HttpError(405, "method_not_allowed", "该接口不支持当前方法");
	}

	/** 补齐浏览器离线期间变化的项目会话列表；只重建这一部分，不重扫全部项目。 */
	private refreshStaleProjects(context: BrowserContext): void {
		if (context.staleProjects.size === 0) return;
		this.refreshBootstrapProjects(
			context,
			this.registry.list().filter((project) => context.staleProjects.has(project.id)),
		);
	}

	private async refreshSubscribedProject(context: BrowserContext, projectId: string): Promise<void> {
		if (this.closed || context.connectionState === "disconnected") return;
		if (!context.client?.getSnapshot().connected) return;
		const project = this.registry.get(projectId);
		if (!project) return;
		const cached = context.sessionListCache.get(projectId);
		if (cached && !cached.dirty && cached.generation === this.projectSessionListGeneration(context, projectId))
			return;
		try {
			await this.listProjectSessions(context, project);
		} catch (error) {
			logGatewayConnection("project_sessions_refresh_failed", {
				clientInstanceId: context.id,
				projectId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private sendBootstrap(context: BrowserContext, bootstrap: BootstrapResponse, socket?: WebSocket): void {
		const snapshot = this.workspace.snapshot();
		// 索引可能在异步初始化期间推进；先发送当前完整基线，再允许该连接接收增量。
		if (bootstrap.workspaceRevision !== snapshot.revision)
			bootstrap = {
				...bootstrap,
				workspaceRevision: snapshot.revision,
				projects: snapshot.projects.map((project) =>
					this.publicProject(
						project,
						project.recentSessions ?? [],
						project.sessionsIndexed === true,
						undefined,
						snapshot.results,
					),
				),
				projectGroups: snapshot.groups,
			};
		const payload = JSON.stringify({ type: "bootstrap", data: bootstrap });
		for (const target of socket ? [socket] : context.sockets) {
			this.sendWebSocket(target, payload);
			this.workspaceReadySockets.add(target);
		}
		context.deliveredWorkspace = { revision: bootstrap.workspaceRevision, projects: bootstrap.projects };
	}

	private async pushBootstrap(context: BrowserContext): Promise<void> {
		if (context.bootstrapPushPromise) return context.bootstrapPushPromise;
		const promise = (async () => {
			try {
				let generation: number;
				let bootstrap: BootstrapResponse;
				do {
					generation = context.bootstrapGeneration;
					bootstrap = await this.buildBootstrap(context);
				} while (generation !== context.bootstrapGeneration);
				if (context.bootstrapRetryTimer) clearTimeout(context.bootstrapRetryTimer);
				context.bootstrapRetryTimer = undefined;
				context.bootstrapRetryAttempt = 0;
				this.sendBootstrap(context, bootstrap);
			} catch {
				this.broadcast(context, {
					type: "connection_state",
					connected: false,
					message: "Web Host 恢复后读取工作区失败",
				});
				if (
					this.closed ||
					context.sockets.size === 0 ||
					!context.client?.getSnapshot().connected ||
					context.bootstrapRetryTimer
				)
					return;
				const delay = Math.min(5_000, 250 * 2 ** Math.min(context.bootstrapRetryAttempt, 5));
				context.bootstrapRetryAttempt += 1;
				logGatewayConnection("bootstrap_retry_scheduled", { clientInstanceId: context.id, delayMs: delay });
				context.bootstrapRetryTimer = setTimeout(() => {
					context.bootstrapRetryTimer = undefined;
					if (context.sockets.size === 0) {
						this.scheduleContextCleanup(context);
						return;
					}
					void this.pushBootstrap(context);
				}, delay);
				context.bootstrapRetryTimer.unref?.();
			}
		})();
		context.bootstrapPushPromise = promise;
		try {
			await promise;
		} finally {
			if (context.bootstrapPushPromise === promise) context.bootstrapPushPromise = undefined;
		}
	}

	private handleHostEvent(context: BrowserContext, event: ServerEvent): void {
		if (event.type === "project_files_changed") {
			for (const project of this.registry.list()) {
				if (project.cwd === event.cwd)
					this.broadcastProject(context, project.id, {
						type: "project_files_changed",
						projectId: project.id,
						paths: event.paths,
					});
			}
			return;
		}
		if (
			event.type === "operation_updated" &&
			isSessionResultOperation(event.operation) &&
			isSessionResultActivity(event.operation.status)
		) {
			const sessionId = this.sessionIdsByPath.get(event.operation.sessionPath);
			if (sessionId) {
				void this.sessionResults
					.observe([
						{
							id: sessionId,
							activity: event.operation.status,
							operationUpdatedAt: event.operation.updatedAt,
							updatedAt: event.operation.updatedAt,
						},
					])
					.catch((error: unknown) => console.error("保存会话结果失败", error));
			}
		}
		if (event.type === "room_updated") {
			if (event.membersChanged) {
				this.roomMembershipGeneration.set(event.cwd, (this.roomMembershipGeneration.get(event.cwd) ?? 0) + 1);
				this.roomMembershipCache.delete(event.cwd);
				this.roomMembershipRequests.delete(event.cwd);
				const projectId = this.registry.list().find((project) => project.cwd === event.cwd)?.id;
				this.invalidateBootstrap(context, projectId);
			}
			const projected = this.projectEvent(event);
			if (projected && context.sockets.size > 0) this.broadcast(context, projected);
			return;
		}
		if (event.type === "turn_settled") {
			if (context === this.pushContext && event.outcome !== "aborted")
				void this.sendTurnPush(event).catch((error: unknown) => console.warn("回合推送失败", error));
			// turn_settled 同时是页面事件：广播给订阅该会话的页面，用于确认回合结束关系。
			const projected = this.projectEvent(event);
			if (projected && context.sockets.size > 0) this.broadcast(context, projected);
			return;
		}
		if (event.type === "model_catalog_changed") {
			const hello = context.client?.getSnapshot().hello;
			const eventKey = `${hello?.serverInstanceId ?? "runtime"}:${event.revision}`;
			if (this.lastRuntimeModelCatalogEvent !== eventKey) {
				this.lastRuntimeModelCatalogEvent = eventKey;
				this.invalidateModelCatalog();
			}
			return;
		}
		const changesSessionList = event.type === "sessions_changed" || event.type === "session_removed";
		if (changesSessionList) {
			const cwd =
				event.type === "sessions_changed"
					? event.cwd
					: this.sessions.get(this.sessionIdsByPath.get(event.sessionPath) ?? "")?.cwd;
			const projectId = this.registry.list().find((project) => project.cwd === cwd)?.id;
			this.invalidateBootstrap(context, projectId);
		} else if (event.type !== "session_progress" && event.type !== "subagent_updated") {
			// 会话事件已通过增量发送；只让下次工作区读取更新动态状态，不重扫全部项目。
			context.bootstrapCache = undefined;
		}
		if (event.type === "session_snapshot") {
			this.updateSessionListSummary(context, event.snapshot.id, {
				name: event.snapshot.name,
				activity: event.snapshot.activity,
				updatedAt: event.snapshot.updatedAt,
				writeAccess: event.snapshot.writeAccess,
			});
		}
		if (event.type === "transcript_changed" || event.type === "transcript_committed") {
			const sessionId = this.sessionIdsByPath.get(event.sessionPath);
			const ref = sessionId ? this.sessions.get(sessionId) : undefined;
			const cached = ref ? context.sessionListCache.get(ref.projectId) : undefined;
			// 历史提交后按需重读摘要，保留当前列表，避免把提交事件放大为全量刷新。
			if (cached) cached.dirty = true;
		}
		const projected = this.projectEvent(event);
		if (context.sockets.size === 0) {
			if (projected?.type === "session_progress" || projected?.type === "subagent_updated") {
				const sessionId = stringValue(projected.sessionId);
				if (sessionId && context.resumeSessionIds.has(sessionId)) {
					if (projected.type === "session_progress")
						this.broadcastSessionProgress(context, projected as WebSessionProgressEvent);
					else this.recordSessionDetail(context, sessionId, projected);
				}
				return;
			}
			if (!changesSessionList) this.invalidateSessionDetails(context);
			return;
		}
		if (!projected) return;
		if (projected.type === "session_progress") {
			this.enqueueProgress(context, projected as WebSessionProgressEvent);
			return;
		}
		this.flushPendingProgress(context);
		if (projected.type === "session_snapshot") {
			this.broadcastSessionSnapshot(
				context,
				projected as {
					type: "session_snapshot";
					sessionId: string;
					snapshot: WebSessionSnapshot;
				},
			);
			return;
		}
		if (projected.type === "session_removed") {
			const sessionId = typeof projected.sessionId === "string" ? projected.sessionId : undefined;
			if (sessionId) {
				context.leases.delete(sessionId);
				context.leasesToRestore.delete(sessionId);
				context.sessionSummaryState.delete(sessionId);
				context.sessionSnapshotState.delete(sessionId);
				context.sessionDetailState.delete(sessionId);
				for (const socket of context.sockets) this.subscriptionsFor(socket).delete(sessionId);
			}
			this.broadcast(context, projected);
			return;
		}
		if (
			projected.type === "transcript_changed" ||
			projected.type === "transcript_committed" ||
			projected.type === "subagent_updated"
		) {
			const sessionId = typeof projected.sessionId === "string" ? projected.sessionId : undefined;
			if (sessionId) this.recordSessionDetail(context, sessionId, projected);
			return;
		}
		if (projected.type === "operation_updated") {
			this.broadcastSessionOperation(
				context,
				projected as {
					type: "operation_updated";
					operation: WebOperation;
				},
			);
			return;
		}
		this.broadcast(context, projected);
	}

	private ensurePushConnection(): void {
		if (!this.listening || !this.pushNotifications.hasSubscriptions || this.closed) return;
		if (!this.pushContext) {
			const context = this.createContext(scopedRuntimeClientId(this.config.serviceProfile, "web-push-listener"));
			this.pushContext = context;
			this.contexts.set(context.id, context);
		}
		this.touchContext(this.pushContext);
		void this.getClient(this.pushContext).catch((error: unknown) => console.warn("Web Push 连接失败", error));
	}

	private async sendTurnPush(event: Extract<ServerEvent, { type: "turn_settled" }>): Promise<void> {
		const ref = this.sessions.get(event.sessionId);
		const project = ref
			? this.registry.get(ref.projectId)
			: this.registry
					.list()
					.find(
						(candidate) =>
							candidate.cwd === event.cwd ||
							candidate.recentSessions?.some((session) => session.id === event.sessionId),
					);
		if (!project) return;
		const sessionName =
			event.sessionName ??
			project.recentSessions?.find((session) => session.id === event.sessionId)?.name ??
			"未命名会话";
		const excerpt = Array.from(event.text.replace(/\s+/gu, " ").trim()).slice(0, 120).join("");
		await this.pushNotifications.notify({
			turnId: event.turnId,
			sessionId: event.sessionId,
			projectName: project.name,
			sessionName,
			text: event.outcome === "failed" ? "本轮处理失败" : excerpt || "回复已完成",
			outcome: event.outcome === "failed" ? "failed" : "completed",
		});
		if (!this.pushNotifications.hasSubscriptions && this.pushContext) this.scheduleContextCleanup(this.pushContext);
	}

	private projectEvent(event: ServerEvent): Record<string, unknown> | undefined {
		if (event.type === "session_snapshot") {
			const ref = this.sessions.get(event.snapshot.id);
			if (ref) {
				if (ref.path !== event.snapshot.path && this.sessionIdsByPath.get(ref.path) === event.snapshot.id)
					this.sessionIdsByPath.delete(ref.path);
				this.sessionIdsByPath.set(event.snapshot.path, event.snapshot.id);
				this.sessions.set(event.snapshot.id, { ...ref, path: event.snapshot.path, cwd: event.snapshot.cwd });
				return {
					type: "session_snapshot",
					sessionId: event.snapshot.id,
					snapshot: publicSessionSnapshot(event.snapshot),
				};
			}
			this.sessionIdsByPath.set(event.snapshot.path, event.snapshot.id);
			return {
				type: "session_snapshot",
				sessionId: event.snapshot.id,
				snapshot: publicSessionSnapshot(event.snapshot),
			};
		}
		if (event.type === "session_removed") {
			const sessionId = this.sessionIdsByPath.get(event.sessionPath);
			if (!sessionId) return { type: "sessions_changed" };
			this.sessions.delete(sessionId);
			this.sessionIdsByPath.delete(event.sessionPath);
			return { type: "session_removed", sessionId };
		}
		if (event.type === "sessions_changed") {
			const projectId = this.registry.list().find((project) => project.cwd === event.cwd)?.id;
			return {
				type: "sessions_changed",
				...(projectId ? { projectId } : {}),
				...(event.addedSessionIds ? { addedSessionIds: event.addedSessionIds } : {}),
			};
		}
		if (event.type === "room_updated") {
			const projectId = this.registry.list().find((project) => project.cwd === event.cwd)?.id;
			return projectId
				? {
						type: "room_updated",
						projectId,
						roomId: event.roomId,
						latestSeq: event.latestSeq,
						messagesChanged: event.messagesChanged,
						tasksChanged: event.tasksChanged,
						membersChanged: event.membersChanged,
					}
				: undefined;
		}
		if (event.type === "transcript_changed") {
			const sessionId = this.sessionIdsByPath.get(event.sessionPath);
			return sessionId ? { type: "transcript_changed", sessionId } : undefined;
		}
		if (event.type === "transcript_committed") {
			const sessionId = this.sessionIdsByPath.get(event.sessionPath);
			return sessionId
				? {
						type: "transcript_committed",
						sessionId,
						transcriptGeneration: event.transcriptGeneration,
						fromRevision: event.fromRevision,
						toRevision: event.toRevision,
						items: event.items.map(publicTranscriptItem),
						...(event.agentSteps?.length ? { agentSteps: event.agentSteps } : {}),
						...(event.blockMappings?.length ? { blockMappings: event.blockMappings } : {}),
					}
				: undefined;
		}
		if (event.type === "session_progress") {
			const sessionId = this.sessionIdsByPath.get(event.sessionPath);
			return sessionId ? { type: "session_progress", sessionId, progress: event.progress } : undefined;
		}
		if (event.type === "subagent_updated") {
			const sessionId = this.sessionIdsByPath.get(event.sessionPath);
			if (!sessionId) return undefined;
			const projected: WebSubagentUpdatedEvent = {
				type: "subagent_updated",
				sessionId,
				snapshot: event.snapshot,
				...(event.progress?.length ? { progress: event.progress } : {}),
			};
			return projected;
		}
		if (event.type === "operation_updated") {
			const sessionId = this.sessionIdsByPath.get(event.operation.sessionPath);
			return {
				type: "operation_updated",
				operation: publicOperation(event.operation, sessionId),
			};
		}
		if (event.type === "turn_settled") {
			const sessionId = this.sessionIdsByPath.get(event.sessionPath);
			return sessionId
				? {
						type: "turn_settled",
						sessionId,
						turnId: event.turnId,
						outcome: event.outcome,
						text: event.text,
					}
				: undefined;
		}
		if (event.type === "ui_request")
			return {
				type: "ui_request",
				id: event.id,
				operationId: event.operationId,
				kind: event.kind,
				title: event.title,
				payload: event.payload,
				...(event.timeoutMs ? { timeoutMs: event.timeoutMs } : {}),
			};
		return undefined;
	}

	private sendWebSocket(socket: WebSocket, payload: string, replacementKey?: string): void {
		let writer = this.socketWriters.get(socket);
		if (!writer) {
			writer = new WebSocketWriter(
				socket,
				MAX_WEBSOCKET_BUFFER_BYTES,
				(fields) =>
					logGatewayConnection("websocket_backpressure", { socketId: this.socketIds.get(socket), ...fields }),
				(error) =>
					logGatewayConnection("websocket_send_failed", {
						socketId: this.socketIds.get(socket),
						error: error.message,
					}),
			);
			this.socketWriters.set(socket, writer);
		}
		writer.send(payload, replacementKey);
	}

	private subscriptionsFor(socket: WebSocket): Set<string> {
		let subscriptions = this.detailSubscriptions.get(socket);
		if (!subscriptions) {
			subscriptions = new Set();
			this.detailSubscriptions.set(socket, subscriptions);
		}
		return subscriptions;
	}

	private projectSubscriptionsFor(socket: WebSocket): Set<string> {
		let subscriptions = this.projectSubscriptions.get(socket);
		if (!subscriptions) {
			subscriptions = new Set();
			this.projectSubscriptions.set(socket, subscriptions);
		}
		return subscriptions;
	}

	private invalidateSessionDetails(context: BrowserContext): void {
		for (const state of context.sessionDetailState?.values() ?? []) {
			state.nextSeq += 1;
			state.events.length = 0;
			state.bytes = 0;
		}
	}

	private detailStateFor(context: BrowserContext, sessionId: string): SessionDetailState {
		let state = context.sessionDetailState.get(sessionId);
		if (!state) {
			state = { nextSeq: 0, events: [], bytes: 0 };
			context.sessionDetailState.set(sessionId, state);
		}
		return state;
	}

	private recordSessionDetail(context: BrowserContext, sessionId: string, value: unknown): void {
		const state = this.detailStateFor(context, sessionId);
		const event = object(value) ?? {};
		const progress = event.type === "session_progress" ? (event.progress as SessionProgress) : undefined;
		const replacementKey =
			event.type === "session_snapshot"
				? `snapshot:${sessionId}`
				: progress?.type === "tool_state"
					? `tool:${sessionId}:${progress.activity.activityEpoch}:${progress.activity.toolCallId}`
					: undefined;
		const seq = state.nextSeq + 1;
		state.nextSeq = seq;
		const payload = JSON.stringify({ ...event, seq });
		const bytes = Buffer.byteLength(payload);
		if (bytes <= MAX_SESSION_DETAIL_BYTES) {
			while (
				state.events.length >= MAX_SESSION_DETAIL_EVENTS ||
				(state.events.length > 0 && state.bytes + bytes > MAX_SESSION_DETAIL_BYTES)
			) {
				const removed = state.events.shift();
				if (removed) state.bytes -= removed.bytes;
			}
			state.events.push({ seq, payload, bytes });
			state.bytes += bytes;
		} else {
			// 无法保留的事件必须截断回放基线，后续订阅才能识别断档。
			state.events.length = 0;
			state.bytes = 0;
		}
		for (const socket of context.sockets) {
			if (this.subscriptionsFor(socket).has(sessionId)) this.sendWebSocket(socket, payload, replacementKey);
		}
	}

	private subscribeSession(context: BrowserContext, socket: WebSocket, sessionId: string, lastSeq?: number): void {
		this.subscriptionsFor(socket).add(sessionId);
		if (context.client && context.leasesToRestore.has(sessionId)) this.scheduleLeaseRestore(context, context.client);
		const lease = context.leases.get(sessionId);
		if (lease) {
			this.sendWebSocket(socket, JSON.stringify({ type: "session_lease", sessionId, lease: publicLease(lease) }));
		}
		const state = context.sessionDetailState.get(sessionId);
		const currentSeq = state?.nextSeq ?? 0;
		this.detailStateFor(context, sessionId);
		if (lastSeq !== undefined) {
			const oldestSeq = state?.events[0]?.seq;
			const replay = (state?.events ?? []).filter((event) => event.seq > lastSeq);
			const acknowledgement = { type: "session_subscription", sessionId, seq: currentSeq, gap: false };
			const replayBytes = replay.reduce((bytes, event) => bytes + event.bytes, 0);
			const gap =
				!state ||
				lastSeq > currentSeq ||
				(currentSeq > lastSeq && oldestSeq === undefined) ||
				(oldestSeq !== undefined && lastSeq < oldestSeq - 1) ||
				(this.socketWriters.get(socket)?.bufferedBytes ?? socket.bufferedAmount) +
					replayBytes +
					Buffer.byteLength(JSON.stringify(acknowledgement)) >
					MAX_WEBSOCKET_BUFFER_BYTES;
			if (!gap) {
				for (const event of replay) this.sendWebSocket(socket, event.payload);
			}
			this.sendWebSocket(socket, JSON.stringify({ ...acknowledgement, gap }));
			logGatewayConnection("session_subscription_sent", {
				clientInstanceId: context.id,
				socketId: this.socketIds.get(socket),
				sessionId,
				seq: currentSeq,
				gap,
			});
			return;
		}
		this.sendWebSocket(
			socket,
			JSON.stringify({ type: "session_subscription", sessionId, seq: currentSeq, gap: false }),
		);
		logGatewayConnection("session_subscription_sent", {
			clientInstanceId: context.id,
			socketId: this.socketIds.get(socket),
			sessionId,
			seq: currentSeq,
			gap: false,
		});
	}

	private sendToSessionUnsubscribers(context: BrowserContext, sessionId: string, value: unknown): void {
		const payload = JSON.stringify(value);
		for (const socket of context.sockets) {
			if (!this.subscriptionsFor(socket).has(sessionId)) this.sendWebSocket(socket, payload);
		}
	}

	private broadcastSessionProgress(context: BrowserContext, event: WebSessionProgressEvent): void {
		const activity = sessionActivityFromProgress(event.progress);
		if (activity) this.broadcastSessionActivity(context, event.sessionId, activity);
		this.recordSessionDetail(context, event.sessionId, event);
	}

	private broadcastSessionActivity(
		context: BrowserContext,
		sessionId: string,
		activity: SessionActivity,
		operationUpdatedAt?: number,
	): void {
		const previous = context.sessionSummaryState.get(sessionId);
		if (
			previous?.activity === activity &&
			(operationUpdatedAt === undefined || previous.operationUpdatedAt === operationUpdatedAt)
		)
			return;
		this.updateSessionListSummary(context, sessionId, {
			activity,
			...(operationUpdatedAt === undefined ? {} : { operationUpdatedAt, updatedAt: operationUpdatedAt }),
		});
		if (previous?.activity === activity) {
			if (operationUpdatedAt !== undefined && previous.operationUpdatedAt !== operationUpdatedAt) {
				context.sessionSummaryState.set(sessionId, { ...previous, operationUpdatedAt });
			}
			return;
		}
		context.sessionSummaryState.set(sessionId, {
			name: previous?.name,
			activity,
			...(operationUpdatedAt === undefined ? {} : { operationUpdatedAt }),
		});
		this.sendToSessionUnsubscribers(context, sessionId, {
			type: "session_summary",
			sessionId,
			activity,
			...(operationUpdatedAt === undefined ? {} : { operationUpdatedAt }),
		});
	}

	private broadcastSessionSnapshot(
		context: BrowserContext,
		event: { type: "session_snapshot"; sessionId: string; snapshot: WebSessionSnapshot },
	): void {
		const previousSnapshot = context.sessionSnapshotState.get(event.sessionId);
		context.sessionSnapshotState.set(event.sessionId, event.snapshot);
		const previous = context.sessionSummaryState.get(event.sessionId);
		const changed = previous?.activity !== event.snapshot.activity || previous?.name !== event.snapshot.name;
		context.sessionSummaryState.set(event.sessionId, {
			name: event.snapshot.name,
			activity: event.snapshot.activity,
			...(previous?.operationUpdatedAt === undefined ? {} : { operationUpdatedAt: previous.operationUpdatedAt }),
		});
		if (changed) {
			this.sendToSessionUnsubscribers(context, event.sessionId, {
				type: "session_summary",
				sessionId: event.sessionId,
				activity: event.snapshot.activity,
				...(event.snapshot.name === undefined ? {} : { name: event.snapshot.name }),
			});
		}
		if (previousSnapshot && sameSessionSnapshot(previousSnapshot, event.snapshot)) return;
		this.recordSessionDetail(context, event.sessionId, event);
	}

	private broadcastSessionOperation(
		context: BrowserContext,
		event: { type: "operation_updated"; operation: WebOperation },
	): void {
		const sessionId = event.operation.sessionId;
		if (!sessionId) {
			this.broadcast(context, event);
			return;
		}
		const activity = sessionActivityFromOperation(event.operation.status);
		if (activity && isSessionResultOperation(event.operation))
			this.broadcastSessionActivity(context, sessionId, activity, event.operation.updatedAt);
		this.recordSessionDetail(context, sessionId, event);
	}

	private broadcastProject(context: BrowserContext, projectId: string, value: unknown): void {
		const payload = JSON.stringify(value);
		for (const socket of context.sockets) {
			if (this.projectSubscriptionsFor(socket).has(projectId)) this.sendWebSocket(socket, payload);
		}
	}

	private flushPendingProjectUpdates(context: BrowserContext, socket: WebSocket): void {
		for (const [projectId, update] of context.pendingProjectUpdates) {
			if (update.generation === context.bootstrapGeneration)
				this.sendWebSocket(socket, JSON.stringify({ type: "project_updated", project: update.project }));
			context.pendingProjectUpdates.delete(projectId);
		}
	}

	private broadcast(context: BrowserContext, value: unknown): void {
		const payload = JSON.stringify(value);
		for (const socket of context.sockets) this.sendWebSocket(socket, payload);
	}

	private checkWebSocketLiveness(): void {
		for (const context of this.contexts.values()) {
			for (const socket of context.sockets) {
				if (socket.readyState !== WebSocket.OPEN) continue;
				const missedPongs = this.socketLiveness.get(socket) ?? 0;
				if (missedPongs >= WEBSOCKET_MAX_MISSED_PONGS) {
					logGatewayConnection("websocket_heartbeat_timeout", {
						socketId: this.socketIds.get(socket),
						clientInstanceId: context.id,
					});
					socket.terminate();
					continue;
				}
				this.socketLiveness.set(socket, missedPongs + 1);
				socket.ping();
			}
		}
	}

	private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		let context: BrowserContext | undefined;
		try {
			const url = new URL(request.url ?? "/ws", `http://${request.headers.host ?? "localhost"}`);
			if (url.pathname !== "/ws") throw new HttpError(404, "not_found", "未找到 WebSocket 接口");
			this.assertToken(request, true, url);
			context = this.contextFor(request, undefined, url);
			this.webSockets.handleUpgrade(request, socket, head, (webSocket) =>
				this.webSockets.emit("connection", webSocket, request),
			);
		} catch (error) {
			logGatewayConnection("websocket_upgrade_failed", {
				errorCode: error instanceof HttpError ? error.code : "upgrade_failed",
			});
			if (context) this.scheduleContextCleanup(context);
			socket.destroy();
		}
	}

	private async handleWebSocket(socket: WebSocket, request: IncomingMessage): Promise<void> {
		const context = this.contextFor(
			request,
			undefined,
			new URL(request.url ?? "/ws", `http://${request.headers.host ?? "localhost"}`),
		);
		const resumeGeneration = context.sockets.size === 0 ? context.resumeGeneration : undefined;
		context.resumeGeneration = undefined;
		context.sockets.add(socket);
		this.touchContext(context);
		const socketId = randomUUID();
		this.socketIds.set(socket, socketId);
		const url = new URL(request.url ?? "/ws", `http://${request.headers.host ?? "localhost"}`);
		const browserClientId = url.searchParams.get("clientId") ?? undefined;
		logGatewayConnection("websocket_open", {
			clientInstanceId: context.id,
			socketId,
			...(isValidClientId(browserClientId) ? { browserClientId } : {}),
		});
		this.socketLiveness.set(socket, 0);
		const subscriptions = this.subscriptionsFor(socket);
		const projectSubscriptions = this.projectSubscriptionsFor(socket);
		socket.on("message", (raw) => {
			try {
				const message = object(JSON.parse(String(raw)));
				if (message?.type === "subscribe_project" || message?.type === "unsubscribe_project") {
					const projectId = stringValue(message.projectId);
					if (!projectId) return;
					if (message.type === "subscribe_project") projectSubscriptions.add(projectId);
					else projectSubscriptions.delete(projectId);
					void this.syncProjectWatcher(context, projectId);
					if (message.type === "subscribe_project") void this.refreshSubscribedProject(context, projectId);
					return;
				}
				const sessionId = stringValue(message?.sessionId);
				if (!sessionId) return;
				if (message?.type === "subscribe_session") {
					const candidate = message.lastSeq;
					const lastSeq =
						typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0
							? candidate
							: undefined;
					this.subscribeSession(context, socket, sessionId, lastSeq);
				} else if (message?.type === "unsubscribe_session") subscriptions.delete(sessionId);
			} catch {
				// 忽略无法识别的客户端订阅消息，避免影响现有连接。
			}
		});
		socket.on("pong", () => {
			this.socketLiveness.set(socket, 0);
		});
		let removed = false;
		const removeSocket = () => {
			if (removed) return;
			removed = true;
			context.sockets.delete(socket);
			for (const projectId of projectSubscriptions) void this.syncProjectWatcher(context, projectId);
			if (context.sockets.size === 0) {
				this.flushPendingProgress(context);
				context.resumeGeneration = context.bootstrapGeneration;
				context.resumeSessionIds = new Set(subscriptions);
			}
			this.scheduleContextCleanup(context);
		};
		socket.on("close", (code: number) => {
			logGatewayConnection("websocket_close", { clientInstanceId: context.id, socketId, code });
			removeSocket();
		});
		socket.on("error", (error: Error) => {
			logGatewayConnection("websocket_error", { clientInstanceId: context.id, socketId, error: error.message });
			removeSocket();
		});
		try {
			const cached = context.bootstrapCache;
			if (
				cached &&
				cached.value.workspaceRevision === this.workspace.revision &&
				context.connectionState !== "disconnected" &&
				(cached.generation === context.bootstrapGeneration || resumeGeneration === context.bootstrapGeneration)
			) {
				this.workspaceReadySockets.add(socket);
				this.sendWebSocket(
					socket,
					JSON.stringify({ type: "connection_state", connected: cached.value.connection.connected, message: "" }),
				);
				this.refreshStaleProjects(context);
				this.flushPendingProjectUpdates(context, socket);
				return;
			}
			// 客户端声明它已有的工作区版本时只补差量，避免手机每次回到页面都重传整个项目与会话清单。
			const stateRevision = workspaceRevisionFromUrl(url);
			if (
				stateRevision !== undefined &&
				context.deliveredWorkspace?.revision === stateRevision &&
				context.connectionState !== "disconnected"
			) {
				this.workspaceReadySockets.add(socket);
				this.sendWebSocket(socket, JSON.stringify({ type: "connection_state", connected: true, message: "" }));
				if (stateRevision !== this.workspace.revision) {
					const update = this.buildWorkspaceDelta(context);
					if (update) this.deliverWorkspaceUpdate(context, update);
				}
				this.refreshStaleProjects(context);
				this.flushPendingProjectUpdates(context, socket);
				return;
			}
			const runtimeRecovery = context.connectionState === "disconnected";
			if (!context.client?.getSnapshot().connected) {
				await this.getClient(context);
				if (runtimeRecovery) return;
			}
			if (socket.readyState !== WebSocket.OPEN) return;
			this.sendWebSocket(socket, JSON.stringify({ type: "connection_state", connected: true, message: "" }));
			const bootstrap = await this.buildBootstrap(context);
			this.sendBootstrap(context, bootstrap, socket);
			this.flushPendingProjectUpdates(context, socket);
		} catch (error) {
			logGatewayConnection("websocket_bootstrap_failed", {
				clientInstanceId: context.id,
				socketId,
				error: error instanceof Error ? error.message : String(error),
			});
			if (socket.readyState === WebSocket.OPEN) socket.close(1011, toError(error).message.slice(0, 120));
		}
	}
}

function workspaceRevisionFromUrl(url: URL): number | undefined {
	const raw = url.searchParams.get("stateRevision");
	if (raw === null || !/^\d{1,15}$/u.test(raw)) return undefined;
	const revision = Number(raw);
	return Number.isSafeInteger(revision) ? revision : undefined;
}

export async function createWebGatewayServer(): Promise<WebGatewayServer> {
	return new WebGatewayServer(await loadWebGatewayConfig());
}
