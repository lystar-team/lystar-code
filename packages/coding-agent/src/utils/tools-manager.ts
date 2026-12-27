import { formatUserAgent } from "@earendil-works/pi-ai";
import chalk from "chalk";
import { type SpawnSyncReturns, spawnSync } from "child_process";
import { createHash } from "crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	createWriteStream,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "fs";
import { arch, platform } from "os";
import { delimiter, join, resolve } from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream as NodeReadableStream } from "stream/web";
import { setTimeout as delay } from "timers/promises";
import { getBinDir, VERSION } from "../config.ts";
import { fetchWithRetry } from "./management-http.ts";
import { findExecutableOnWindowsPath } from "./windows-executable-path.ts";

const TOOLS_DIR = getBinDir();
const MANAGED_MINGIT_DIR = join(TOOLS_DIR, "mingit");
const MINGIT_VERSION = "2.55.0.3";
const MINGIT_ASSET = `MinGit-${MINGIT_VERSION}-64-bit.zip`;
const MINGIT_SHA256 = "f48e2d2dc74a24454adc6d8fd0ac25bf9c2386f19cfb06202b9465aaad4f9f05";
const MINGIT_URLS = [
	`https://registry.npmmirror.com/-/binary/git-for-windows/v2.55.0.windows.3/${MINGIT_ASSET}`,
	`https://github.com/git-for-windows/git/releases/download/v2.55.0.windows.3/${MINGIT_ASSET}`,
];
const MINGIT_LOCK_PATH = join(TOOLS_DIR, "mingit.install.lock");
const MINGIT_LOCK_TIMEOUT_MS = 6 * 60_000;
const MINGIT_STALE_LOCK_MS = 5 * 60_000;
const NETWORK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
let managedWindowsBashPromise: Promise<string | undefined> | undefined;

function isOfflineModeEnabled(): boolean {
	const value = process.env.PI_OFFLINE;
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

interface ToolConfig {
	name: string;
	repo: string; // GitHub repo (e.g., "sharkdp/fd")
	binaryName: string; // Name of the binary inside the archive
	systemBinaryNames?: string[]; // Alternative system command names to try before downloading
	tagPrefix: string; // Prefix for tags (e.g., "v" for v1.0.0, "" for 1.0.0)
	getAssetName: (version: string, target: string) => string;
}

// Map Node's platform/arch to the release target suffix shared by fd and ripgrep.
// Only x64 and arm64 are mapped. Other architectures (e.g. ARM32 `arm`, `ia32`)
// must not fall back to x86-64 binaries (#11209).
function getReleaseTarget(plat: string, architecture: string): string | undefined {
	const archStr = architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined;
	if (!archStr) return undefined;
	if (plat === "darwin") return `${archStr}-apple-darwin.tar.gz`;
	if (plat === "linux") return `${archStr}-unknown-linux-musl.tar.gz`;
	if (plat === "win32") return `${archStr}-pc-windows-msvc.zip`;
	return undefined;
}

const TOOLS: Record<string, ToolConfig> = {
	fd: {
		name: "fd",
		repo: "sharkdp/fd",
		binaryName: "fd",
		systemBinaryNames: ["fd", "fdfind"],
		tagPrefix: "v",
		getAssetName: (version, target) => `fd-v${version}-${target}`,
	},
	rg: {
		name: "ripgrep",
		repo: "BurntSushi/ripgrep",
		binaryName: "rg",
		tagPrefix: "",
		getAssetName: (version, target) => `ripgrep-${version}-${target}`,
	},
};

// Check if a command exists in PATH by trying to run it
function commandExists(cmd: string): boolean {
	try {
		const result = spawnSync(cmd, ["--version"], { stdio: "pipe" });
		// Check for ENOENT error (command not found)
		return result.error === undefined || result.error === null;
	} catch {
		return false;
	}
}

// Get the path to a tool (system-wide or in our tools dir).
// Reads the agent dir: do not call it while modules load, before main() has applied --agent-dir.
export function getToolPath(tool: "fd" | "rg"): string | null {
	const config = TOOLS[tool];
	if (!config) return null;

	// Check our tools directory first
	const localPath = join(getBinDir(), config.binaryName + (platform() === "win32" ? ".exe" : ""));
	if (existsSync(localPath)) {
		return localPath;
	}

	// Check system PATH - if found, just return the command name (it's in PATH)
	const systemBinaryNames = config.systemBinaryNames ?? [config.binaryName];
	for (const systemBinaryName of systemBinaryNames) {
		if (commandExists(systemBinaryName)) {
			return systemBinaryName;
		}
	}

	return null;
}

// Resolve the latest release version from the release page redirect.
// The api.github.com releases endpoint counts against the anonymous API
// quota (60 requests/hour per IP), which is permanently exhausted behind
// shared egress IPs such as corporate proxies and CI runners. The web
// endpoint answers with a redirect to the tagged release at no quota cost
// and lives on the same origin as the binary download itself.
export async function getLatestVersion(repo: string): Promise<string> {
	const response = await fetchWithRetry(
		`https://github.com/${repo}/releases/latest`,
		{
			// GitHub gets pi's version and platform, not the client token only pi.dev requests carry.
			headers: { "User-Agent": formatUserAgent({ userAgent: "detailed", version: VERSION, client: "" }) },
			redirect: "manual",
		},
		{ timeoutMs: NETWORK_TIMEOUT_MS },
	);

	// Only the status and headers matter here. Discard the body so the
	// connection can be reused.
	try {
		await response.body?.cancel();
	} catch {
		// Discarding the body is best-effort.
	}

	const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
	if (!location) {
		throw new Error(`Failed to resolve latest ${repo} release: HTTP ${response.status} without redirect`);
	}

	const tag = new URL(location, "https://github.com").pathname.split("/").pop();
	if (!tag || !location.includes("/releases/tag/")) {
		throw new Error(`Failed to resolve latest ${repo} release: unexpected redirect to ${location}`);
	}
	return decodeURIComponent(tag).replace(/^v/, "");
}

function formatMegabytes(bytes: number): string {
	return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

// Download a file from URL
async function downloadFile(
	url: string,
	dest: string,
	onProgress?: (downloadedBytes: number, sizeBytes: number | undefined, completed: boolean) => void,
): Promise<void> {
	const response = await fetchWithRetry(url, undefined, { timeoutMs: DOWNLOAD_TIMEOUT_MS });

	if (!response.ok) {
		throw new Error(`Download failed with HTTP ${response.status}: ${url}`);
	}

	if (!response.body) {
		throw new Error("No response body");
	}

	const contentLength = Number(response.headers.get("content-length"));
	const sizeBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
	const fileStream = createWriteStream(dest);
	const input = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>);
	if (!onProgress) {
		await pipeline(input, fileStream);
		return;
	}
	let downloadedBytes = 0;
	onProgress(0, sizeBytes, false);
	const progressStream = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			downloadedBytes += chunk.length;
			onProgress(downloadedBytes, sizeBytes, false);
			callback(null, chunk);
		},
	});
	await pipeline(input, progressStream, fileStream);
	onProgress(downloadedBytes, sizeBytes, true);
}

function calculateFileSha256(filePath: string): string {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function findBinaryRecursively(rootDir: string, binaryFileName: string): string | null {
	const stack: string[] = [rootDir];

	while (stack.length > 0) {
		const currentDir = stack.pop();
		if (!currentDir) continue;

		const entries = readdirSync(currentDir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = join(currentDir, entry.name);
			if (entry.isFile() && entry.name === binaryFileName) {
				return fullPath;
			}
			if (entry.isDirectory()) {
				stack.push(fullPath);
			}
		}
	}

	return null;
}

function formatSpawnFailure(result: SpawnSyncReturns<string | Buffer>): string {
	if (result.error?.message) {
		return result.error.message;
	}
	const stderr = result.stderr?.toString().trim();
	if (stderr) {
		return stderr;
	}
	const stdout = result.stdout?.toString().trim();
	if (stdout) {
		return stdout;
	}
	return `exit status ${result.status ?? "unknown"}`;
}

function runExtractionCommand(command: string, args: string[]): string | null {
	const result = spawnSync(command, args, { stdio: "pipe" });
	if (!result.error && result.status === 0) {
		return null;
	}
	return `${command}: ${formatSpawnFailure(result)}`;
}

function extractTarGzArchive(archivePath: string, extractDir: string, assetName: string): void {
	const failure = runExtractionCommand("tar", ["xzf", archivePath, "-C", extractDir]);
	if (failure) {
		throw new Error(`Failed to extract ${assetName}: ${failure}`);
	}
}

function getWindowsTarCommand(): string {
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		const systemTar = join(systemRoot, "System32", "tar.exe");
		if (existsSync(systemTar)) {
			return systemTar;
		}
	}
	return "tar.exe";
}

function extractZipArchive(archivePath: string, extractDir: string, assetName: string): void {
	const failures: string[] = [];

	if (platform() === "win32") {
		// Windows ships bsdtar as tar.exe, which supports zip files. Prefer the
		// System32 binary over Git Bash's GNU tar, which does not handle zip archives.
		const tarFailure = runExtractionCommand(getWindowsTarCommand(), ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		failures.push(tarFailure);

		const script =
			"& { param($archive, $destination) $ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $archive -DestinationPath $destination -Force }";
		const powershellFailure = runExtractionCommand("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			script,
			archivePath,
			extractDir,
		]);
		if (!powershellFailure) return;
		failures.push(powershellFailure);
	} else {
		const unzipFailure = runExtractionCommand("unzip", ["-q", archivePath, "-d", extractDir]);
		if (!unzipFailure) return;
		failures.push(unzipFailure);

		const tarFailure = runExtractionCommand("tar", ["xf", archivePath, "-C", extractDir]);
		if (!tarFailure) return;
		failures.push(tarFailure);
	}

	throw new Error(`Failed to extract ${assetName}: ${failures.join("; ")}`);
}

function getManagedWindowsBashCandidate(rootDir: string): string {
	return join(rootDir, "usr", "bin", "bash.exe");
}

function getManagedMinGitPathEntries(rootDir: string): string[] {
	return [join(rootDir, "cmd"), join(rootDir, "mingw64", "bin"), join(rootDir, "usr", "bin")];
}

function getManagedMinGitEnv(rootDir: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const pathKey = Object.keys(baseEnv).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const currentPath = baseEnv[pathKey] ?? "";
	const currentEntries = currentPath.split(delimiter).filter(Boolean);
	const missingEntries = getManagedMinGitPathEntries(rootDir).filter(
		(candidate) => !currentEntries.some((entry) => entry.toLowerCase() === candidate.toLowerCase()),
	);
	return {
		...baseEnv,
		[pathKey]: [...missingEntries, currentPath].filter(Boolean).join(delimiter),
	};
}

export function getManagedWindowsEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return platform() === "win32" && getManagedWindowsBashPath()
		? getManagedMinGitEnv(MANAGED_MINGIT_DIR, baseEnv)
		: { ...baseEnv };
}

export function getManagedWindowsGitPath(): string | null {
	if (!getManagedWindowsBashPath()) return null;
	const gitPath = join(MANAGED_MINGIT_DIR, "cmd", "git.exe");
	return existsSync(gitPath) ? gitPath : null;
}

function addManagedMinGitToPath(rootDir: string): void {
	const env = getManagedMinGitEnv(rootDir);
	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	process.env[pathKey] = env[pathKey];
}

function isProcessRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readManagedMinGitLock(): { pid?: number; token?: string } {
	try {
		const raw = readFileSync(MINGIT_LOCK_PATH, "utf8").trim();
		if (raw.startsWith("{")) return JSON.parse(raw) as { pid?: number; token?: string };
		const pid = Number.parseInt(raw, 10);
		return Number.isFinite(pid) ? { pid } : {};
	} catch {
		return {};
	}
}

async function acquireManagedMinGitLock(): Promise<() => void> {
	mkdirSync(TOOLS_DIR, { recursive: true });
	const deadline = Date.now() + MINGIT_LOCK_TIMEOUT_MS;
	while (Date.now() < deadline) {
		try {
			const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const fd = openSync(MINGIT_LOCK_PATH, "wx");
			writeFileSync(
				fd,
				`${JSON.stringify({ pid: process.pid, startedAt: Date.now(), version: MINGIT_VERSION, token })}\n`,
			);
			closeSync(fd);
			const heartbeat = setInterval(() => {
				try {
					const now = new Date();
					utimesSync(MINGIT_LOCK_PATH, now, now);
				} catch {}
			}, 30_000);
			heartbeat.unref();
			return () => {
				clearInterval(heartbeat);
				if (readManagedMinGitLock().token === token) rmSync(MINGIT_LOCK_PATH, { force: true });
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				const lock = readManagedMinGitLock();
				if (
					Date.now() - statSync(MINGIT_LOCK_PATH).mtimeMs > MINGIT_STALE_LOCK_MS &&
					(!lock.pid || !isProcessRunning(lock.pid))
				) {
					unlinkSync(MINGIT_LOCK_PATH);
					continue;
				}
			} catch (statError) {
				if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw statError;
			}
			await delay(250);
		}
	}
	throw new Error("等待另一个 LYStar 进程安装 MinGit Bash 超时");
}

export function getManagedWindowsBashPath(): string | null {
	if (platform() !== "win32") return null;
	const bashPath = getManagedWindowsBashCandidate(MANAGED_MINGIT_DIR);
	const versionPath = join(MANAGED_MINGIT_DIR, ".lystar-version");
	if (!existsSync(bashPath) || !existsSync(versionPath)) return null;
	return readFileSync(versionPath, "utf8").trim() === MINGIT_VERSION ? bashPath : null;
}

function validateManagedWindowsBash(bashPath: string, rootDir: string): void {
	const env = getManagedMinGitEnv(rootDir);
	// Resolve PATH in-process instead of reading `where.exe` output. `where.exe`
	// writes the console code page, so the pipe text is unusable for non-ASCII
	// paths such as a Chinese user profile, and the comparison below would fail
	// even though the managed Git is first on PATH.
	const firstGit = findExecutableOnWindowsPath("git.exe", env);
	const expectedGit = join(rootDir, "cmd", "git.exe");
	const resolvedFirstGit = firstGit && existsSync(firstGit) ? realpathSync.native(firstGit).toLowerCase() : "";
	const resolvedExpectedGit = existsSync(expectedGit) ? realpathSync.native(expectedGit).toLowerCase() : "";
	if (!firstGit || resolvedFirstGit !== resolvedExpectedGit) {
		throw new Error(`Managed MinGit validation failed: expected ${expectedGit}, resolved ${firstGit ?? "nothing"}`);
	}

	const result = spawnSync(
		bashPath,
		["--noprofile", "--norc", "-c", '[[ -n "$BASH_VERSION" ]] && git --version >/dev/null && ls / >/dev/null'],
		{ cwd: rootDir, encoding: "utf8", env, stdio: "pipe", windowsHide: true },
	);
	if (result.error || result.status !== 0) {
		throw new Error(`MinGit Bash validation failed: ${formatSpawnFailure(result)}`);
	}
}

async function downloadManagedWindowsBash(silent: boolean, localArchivePath?: string): Promise<string> {
	if (platform() !== "win32" || arch() !== "x64") {
		throw new Error(`Unsupported managed MinGit platform: ${platform()}/${arch()}`);
	}

	mkdirSync(TOOLS_DIR, { recursive: true });
	const stagingRoot = join(TOOLS_DIR, `mingit_tmp_${process.pid}_${Date.now()}`);
	const extractDir = join(stagingRoot, "extract");
	const archivePath = join(stagingRoot, MINGIT_ASSET);
	mkdirSync(extractDir, { recursive: true });

	try {
		if (localArchivePath) {
			const resolvedArchivePath = resolve(localArchivePath);
			if (!existsSync(resolvedArchivePath)) throw new Error(`MinGit 离线包不存在：${resolvedArchivePath}`);
			copyFileSync(resolvedArchivePath, archivePath);
			if (!silent) console.log(chalk.dim(`正在使用 MinGit 离线包：${resolvedArchivePath}`));
		} else {
			if (isOfflineModeEnabled()) throw new Error("离线模式缺少 --archive 指定的 MinGit 安装包");
			const failures: string[] = [];
			let downloaded = false;
			const mirror = process.env.LYSTAR_GITHUB_MIRROR || "https://ghfast.top";
			const urls = MINGIT_URLS.flatMap((url) =>
				url.startsWith("https://github.com/") && mirror !== "direct"
					? [`${mirror.replace(/\/+$/, "")}/${url}`, url]
					: [url],
			);
			if (!silent) console.log(chalk.dim("下载 MinGit Bash"));
			for (const url of urls) {
				let progressWidth = 0;
				let lastProgress = 0;
				try {
					rmSync(archivePath, { force: true });
					await downloadFile(
						url,
						archivePath,
						silent || !process.stdout.isTTY
							? undefined
							: (bytes, total, completed) => {
									const now = Date.now();
									if (progressWidth > 0 && !completed && now - lastProgress < 100) return;
									const percent = completed
										? 100
										: total
											? Math.min(99, Math.floor((bytes * 100) / total))
											: 0;
									const filled = Math.floor(percent / 5);
									const bar = "=".repeat(filled) + "-".repeat(20 - filled);
									const label = total || completed || bytes === 0 ? `${percent}%`.padStart(4) : " --%";
									const size = completed ? bytes : total;
									const line = `  [${bar}] ${label} (${formatMegabytes(bytes)}/${size ? formatMegabytes(size) : "? MB"})`;
									process.stdout.write(`\r${line.padEnd(progressWidth)}`);
									progressWidth = line.length;
									lastProgress = now;
									if (completed) {
										process.stdout.write("\n");
										progressWidth = 0;
									}
								},
					);
					if (!silent) console.log(chalk.dim("已下载 MinGit Bash"));
					downloaded = true;
					break;
				} catch (error) {
					if (progressWidth > 0) process.stdout.write("\n");
					failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
					if (!silent && url !== urls[urls.length - 1]) console.log(chalk.dim("下载失败，切换下载地址。"));
				}
			}
			if (!downloaded) throw new Error(`MinGit 下载失败：${failures.join("; ")}`);
		}
		const actualSha256 = calculateFileSha256(archivePath);
		if (actualSha256 !== MINGIT_SHA256) {
			throw new Error(`MinGit SHA-256 校验失败：期望 ${MINGIT_SHA256}，实际 ${actualSha256}`);
		}

		extractZipArchive(archivePath, extractDir, MINGIT_ASSET);
		const shPath = join(extractDir, "usr", "bin", "sh.exe");
		const bashPath = getManagedWindowsBashCandidate(extractDir);
		if (!existsSync(shPath)) throw new Error(`${MINGIT_ASSET} 缺少 usr/bin/sh.exe`);
		copyFileSync(shPath, bashPath);
		writeFileSync(join(extractDir, ".lystar-version"), `${MINGIT_VERSION}\n`);
		validateManagedWindowsBash(bashPath, extractDir);

		const backupDir = `${MANAGED_MINGIT_DIR}.previous`;
		rmSync(backupDir, { recursive: true, force: true });
		if (existsSync(MANAGED_MINGIT_DIR)) renameSync(MANAGED_MINGIT_DIR, backupDir);
		try {
			renameSync(extractDir, MANAGED_MINGIT_DIR);
			rmSync(backupDir, { recursive: true, force: true });
		} catch (error) {
			if (existsSync(backupDir) && !existsSync(MANAGED_MINGIT_DIR)) renameSync(backupDir, MANAGED_MINGIT_DIR);
			throw error;
		}

		const installedBash = getManagedWindowsBashPath();
		if (!installedBash) throw new Error("MinGit Bash 安装后未找到 bash.exe");
		return installedBash;
	} finally {
		rmSync(stagingRoot, { recursive: true, force: true });
	}
}

async function provisionManagedWindowsBash(silent: boolean, archivePath?: string): Promise<string> {
	const releaseLock = await acquireManagedMinGitLock();
	try {
		const existing = getManagedWindowsBashPath();
		if (existing) {
			try {
				validateManagedWindowsBash(existing, MANAGED_MINGIT_DIR);
				addManagedMinGitToPath(MANAGED_MINGIT_DIR);
				return existing;
			} catch {
				// 锁内重新检查后仍损坏，继续安装。
			}
		}
		const installed = await downloadManagedWindowsBash(silent, archivePath);
		addManagedMinGitToPath(MANAGED_MINGIT_DIR);
		return installed;
	} finally {
		releaseLock();
	}
}

export async function ensureManagedWindowsBash(
	options: boolean | { silent?: boolean; archivePath?: string } = false,
): Promise<string | undefined> {
	if (platform() !== "win32") return undefined;
	const { silent = false, archivePath } = typeof options === "boolean" ? { silent: options } : options;
	const existing = getManagedWindowsBashPath();
	if (existing) {
		try {
			validateManagedWindowsBash(existing, MANAGED_MINGIT_DIR);
			addManagedMinGitToPath(MANAGED_MINGIT_DIR);
			return existing;
		} catch {
			// 损坏或不完整的托管环境会在下面重新安装。
		}
	}

	managedWindowsBashPromise ??= provisionManagedWindowsBash(silent, archivePath)
		.then((bashPath) => {
			if (!silent) console.log(chalk.dim(`MinGit Bash 已安装到 ${bashPath}`));
			return bashPath;
		})
		.catch((error) => {
			if (!silent)
				console.log(chalk.yellow(`MinGit Bash 安装失败：${error instanceof Error ? error.message : error}`));
			return undefined;
		})
		.finally(() => {
			managedWindowsBashPromise = undefined;
		});
	return managedWindowsBashPromise;
}

// Download and install a tool
async function downloadTool(tool: "fd" | "rg"): Promise<string> {
	const config = TOOLS[tool];
	if (!config) throw new Error(`Unknown tool: ${tool}`);

	const plat = platform();
	const architecture = arch();
	const target = getReleaseTarget(plat, architecture);
	if (!target) {
		throw new Error(`Unsupported platform: ${plat}/${architecture}`);
	}

	// fd is pinned on darwin/x64, so skip the version lookup there.
	const version =
		tool === "fd" && plat === "darwin" && architecture === "x64" ? "10.3.0" : await getLatestVersion(config.repo);
	const assetName = config.getAssetName(version, target);

	const toolsDir = getBinDir();
	mkdirSync(toolsDir, { recursive: true });

	const downloadUrl = `https://github.com/${config.repo}/releases/download/${config.tagPrefix}${version}/${assetName}`;
	const archivePath = join(toolsDir, assetName);
	const binaryExt = plat === "win32" ? ".exe" : "";
	const binaryPath = join(toolsDir, config.binaryName + binaryExt);

	// Download
	await downloadFile(downloadUrl, archivePath);

	// Extract into a unique temp directory. fd and rg downloads can run concurrently
	// during startup, so sharing a fixed directory causes races.
	const extractDir = join(
		toolsDir,
		`extract_tmp_${config.binaryName}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
	);
	mkdirSync(extractDir, { recursive: true });

	try {
		if (assetName.endsWith(".tar.gz")) {
			extractTarGzArchive(archivePath, extractDir, assetName);
		} else if (assetName.endsWith(".zip")) {
			extractZipArchive(archivePath, extractDir, assetName);
		} else {
			throw new Error(`Unsupported archive format: ${assetName}`);
		}

		// Find the binary in extracted files. Some archives contain files directly
		// at root, others nest under a versioned subdirectory.
		const binaryFileName = config.binaryName + binaryExt;
		const extractedDir = join(extractDir, assetName.replace(/\.(tar\.gz|zip)$/, ""));
		const extractedBinaryCandidates = [join(extractedDir, binaryFileName), join(extractDir, binaryFileName)];
		let extractedBinary = extractedBinaryCandidates.find((candidate) => existsSync(candidate));

		if (!extractedBinary) {
			extractedBinary = findBinaryRecursively(extractDir, binaryFileName) ?? undefined;
		}

		if (extractedBinary) {
			renameSync(extractedBinary, binaryPath);
		} else {
			throw new Error(`Binary not found in archive: expected ${binaryFileName} under ${extractDir}`);
		}

		// Make executable (Unix only)
		if (plat !== "win32") {
			chmodSync(binaryPath, 0o755);
		}
	} finally {
		// Cleanup
		rmSync(archivePath, { force: true });
		rmSync(extractDir, { recursive: true, force: true });
	}

	return binaryPath;
}

// Termux package names for tools
const TERMUX_PACKAGES: Record<string, string> = {
	fd: "fd",
	rg: "ripgrep",
};

export interface ToolStatus {
	type: "info" | "warning";
	message: string;
}

/**
 * Ensure a tool is available, downloading if necessary.
 * Reports progress through `onStatus`; status messages are otherwise silent.
 * Returns the tool path, or undefined if unavailable.
 * Reads the agent dir: do not call it while modules load, before main() has applied --agent-dir.
 */
export async function ensureTool(
	tool: "fd" | "rg",
	onStatus?: (status: ToolStatus) => void,
): Promise<string | undefined> {
	const existingPath = getToolPath(tool);
	if (existingPath) {
		return existingPath;
	}

	const config = TOOLS[tool];
	if (!config) return undefined;

	if (isOfflineModeEnabled()) {
		onStatus?.({ type: "warning", message: `${config.name} not found. Offline mode enabled, skipping download.` });
		return undefined;
	}

	// On Android/Termux, Linux binaries don't work due to Bionic libc incompatibility.
	// Users must install via pkg.
	if (platform() === "android") {
		const pkgName = TERMUX_PACKAGES[tool] ?? tool;
		onStatus?.({ type: "warning", message: `${config.name} not found. Install with: pkg install ${pkgName}` });
		return undefined;
	}

	// Prebuilt downloads only exist for the targets mapped in getReleaseTarget.
	if (!getReleaseTarget(platform(), arch())) {
		onStatus?.({
			type: "warning",
			message: `${config.name} not found. Automatic download is not supported on ${platform()}/${arch()}. Install ${config.name} with your system package manager.`,
		});
		return undefined;
	}

	// Tool not found - download it
	onStatus?.({ type: "info", message: `${config.name} not found. Downloading...` });

	try {
		const path = await downloadTool(tool);
		onStatus?.({ type: "info", message: `${config.name} installed to ${path}` });
		return path;
	} catch (e) {
		// Include the error cause chain: fetch failures surface as a bare
		// "fetch failed" TypeError with the actionable detail (DNS, TLS,
		// timeout) hidden in the cause. Depth-capped to guard against
		// circular cause chains.
		const messages: string[] = [];
		for (
			let current: unknown = e, depth = 0;
			current instanceof Error && depth < 5;
			current = current.cause, depth++
		) {
			if (!messages.includes(current.message)) messages.push(current.message);
		}
		onStatus?.({
			type: "warning",
			message: `Failed to download ${config.name}: ${messages.length > 0 ? messages.join(": ") : String(e)}`,
		});
		return undefined;
	}
}
