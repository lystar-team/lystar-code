// Managed shells share intermediate files within a session, never the host's tmpfs.
import { execFile } from "node:child_process";

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, statfs, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { getAgentDir } from "../../config.ts";
import { isolatedTmp, toolWorkspace } from "./tool-workspace.ts";

const GiB = 1024 ** 3;
const TASK_BYTES = GiB / 2;
const RESERVE_BYTES = 10 * GiB;
const exec = promisify(execFile);
let managerGroup: Promise<string | undefined> | undefined;

// Avoid a systemctl subprocess on the common path where --collect already removed the scope.
async function scopeEmpty(unit: string): Promise<boolean> {
	managerGroup ??= readFile("/proc/self/cgroup", "utf8")
		.then((value) => /^0::(\/.*\/user@\d+\.service)\//mu.exec(value)?.[1])
		.catch(() => undefined);
	const group = await managerGroup;
	if (!group) return false;
	const directory = join("/sys/fs/cgroup", group, "lystarjobs.slice");
	try {
		const events = await readFile(join(directory, unit, "cgroup.events"), "utf8");
		return /^populated 0$/mu.test(events);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" && existsSync(directory);
	}
}

const heavyCommand =
	/(?:^|[;&|\n])\s*(?:(?:[A-Za-z_][A-Za-z_0-9]*=\S+|env|exec|time|nice|timeout\s+\d+[smh]?)\s+)*(?:[.\w/-]+\/)?(?:npm|pnpm|yarn|bun|npx|vitest|vite|tsgo|tsc|cargo|mvnw?|gradlew?|make|cmake|docker|podman|playwright|chromium|agent-browser|go\s+(?:test|build)|unzip|7z|tar\s+-?[cx]\w*)(?=\s|$)/u;

/** A transient scope may outlive the process that started it, even on a successful exit. */
export async function stopToolUnit(unit: string): Promise<boolean> {
	if (unit.endsWith(".scope") && (await scopeEmpty(unit))) return true;
	try {
		await exec("/usr/bin/systemctl", ["--user", "stop", unit], {
			timeout: 6000,
			env: { ...process.env, LC_ALL: "C" },
		});
		return true;
	} catch (error) {
		// --collect removes an empty scope before systemctl can observe it.
		if (error instanceof Error && /not loaded|not found/u.test(error.message)) return true;
		console.error(`无法确认工具进程组已停止：${unit}`, error);
		return false;
	}
}

async function admissionPressure(): Promise<string | undefined> {
	const [memory, stalls, cpu] = await Promise.all([
		readFile("/proc/meminfo", "utf8"),
		readFile("/proc/pressure/memory", "utf8").catch(() => ""),
		readFile("/proc/pressure/cpu", "utf8").catch(() => ""),
	]);
	const available = /^MemAvailable:\s+(\d+)/mu.exec(memory);
	if (available && Number(available[1]) * 1024 < 4 * GiB) return "可用内存不足 4 GiB";
	if (Number(/^full avg10=([\d.]+)/mu.exec(stalls)?.[1]) >= 1) return "系统正在等待内存回收";
	if (Number(/^some avg10=([\d.]+)/mu.exec(cpu)?.[1]) >= 90) return "系统 CPU 持续繁忙";
	return undefined;
}

// Wait without reserving a workspace or spawning a shell. Only the lock holder samples
// host pressure, even when several Runtimes have builds waiting on the same disk.
async function reserveBuild(root: string, signal: AbortSignal | undefined, compromised: () => void) {
	const deadline = performance.now() + 30_000;
	let interval = 100;
	for (;;) {
		signal?.throwIfAborted();
		let reason = "已有高负载任务正在执行";
		const release = await lockfile
			.lock(join(root, "foreground-build"), {
				realpath: false,
				stale: 120_000,
				onCompromised: compromised,
			})
			.catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
				return undefined;
			});
		if (release) {
			try {
				const pressure = await admissionPressure();
				signal?.throwIfAborted();
				if (!pressure) return release;
				reason = pressure;
			} catch (error) {
				await release();
				throw error;
			}
			await release();
		}
		const remaining = deadline - performance.now();
		if (remaining <= 0) throw new Error(`${reason}，构建排队超时`);
		await delay(Math.min(interval, remaining), undefined, { signal });
		interval = Math.min(interval * 2, 1000);
	}
}

/** Classify scheduling separately from workspace ownership. */
export async function prepareShellResources(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	unit: string,
	signal?: AbortSignal,
) {
	const root = join(getAgentDir(), "cache", "web-tools");
	const background = unit.endsWith(".service");
	const heavy = heavyCommand.test(command);
	const owner = background ? unit : (env.PI_SESSION_ID ?? env.PI_SESSION_FILE ?? cwd);
	const workspace = toolWorkspace(owner);
	const shared = join(workspace, "tmp");
	const lease = join(workspace, unit);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const disk = await statfs(root);
	if (disk.type === 0x01021994) throw new Error("工具工作目录位于 tmpfs，请改用磁盘目录");
	if (heavy || background) {
		if (background) {
			const pressure = await admissionPressure();
			if (pressure) throw new Error(pressure);
		}
		if (disk.bavail * disk.bsize < RESERVE_BYTES + TASK_BYTES)
			throw new Error("临时目录所在磁盘空间不足，暂停启动高负载命令");
	}

	let release: (() => Promise<void>) | undefined;
	let scratch: string | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let closed = false;
	let checking = false;
	let lostLock = false;
	let leased = false;
	async function close(stopped = true) {
		closed = true;
		if (timer) clearInterval(timer);
		try {
			if (stopped && scratch) await rm(scratch, { recursive: true, force: true });
			if (stopped && leased) await unlink(lease);
		} finally {
			await release?.();
		}
	}
	try {
		if (heavy && !background) {
			release = await reserveBuild(root, signal, () => {
				lostLock = true;
			});
			const current = await statfs(root);
			if (current.bavail * current.bsize < RESERVE_BYTES + TASK_BYTES) throw new Error("排队后磁盘剩余空间不足");
		}
		signal?.throwIfAborted();
		await mkdir(shared, { recursive: true, mode: 0o700 });
		await writeFile(lease, "", { flag: "wx", mode: 0o600 });
		leased = true;
		if (existsSync(`${workspace}.reaping`)) throw new Error("临时工作目录正在回收，请重试");
		if (release) {
			scratch = await mkdtemp(join(workspace, "build-"));
		}
		env.TMPDIR = env.TEMP = env.TMP = scratch ?? shared;
		const prefix: string[] = [];
		if (isolatedTmp) {
			if (!scratch) env.TMPDIR = env.TEMP = env.TMP = "/tmp";
			prefix.push("/usr/bin/bwrap", "--dev-bind", "/", "/", "--bind", shared, "/tmp");
			// Keep the project accessible when the user explicitly opened a project below /tmp.
			if (cwd.startsWith("/tmp/")) prefix.push("--bind", cwd, cwd);
			prefix.push(
				"--bind-try",
				"/tmp/.X11-unix",
				"/tmp/.X11-unix",
				"--bind-try",
				"/tmp/lystar-code-ipc",
				"/tmp/lystar-code-ipc",
				"--chdir",
				cwd,
				"--",
			);
		} else if (command.includes("/tmp/")) {
			throw new Error("当前主机缺少 bwrap，无法隔离绝对 /tmp 路径。请使用 $TMPDIR");
		}
		return {
			prefix,
			close,
			watch(stop: (message: string) => void) {
				if (background) return;
				timer = setInterval(() => {
					if (closed || checking) return;
					checking = true;
					void (async () => {
						if (lostLock) return stop("构建调度锁已失效");
						const stats = await statfs(root);
						if (closed) return;
						if (stats.bavail * stats.bsize < RESERVE_BYTES) {
							if (heavy || stats.bavail < disk.bavail) stop("磁盘剩余空间不足 10 GiB");
							return;
						}
						const { stdout } = await exec("/usr/bin/du", ["-sxB1", workspace], { timeout: 2500 });
						if (!closed && Number.parseInt(stdout, 10) > TASK_BYTES)
							stop("会话临时文件超过 512 MiB，请将大型产物写入项目目录");
					})()
						.catch(() => {})
						.finally(() => {
							checking = false;
						});
				}, 3000);
				timer.unref();
			},
		};
	} catch (error) {
		await close();
		if (signal?.aborted) throw new Error("aborted");
		throw error;
	}
}
