// Service-owned output files must outlive a command, unlike disposable build scratch.
import { execFile } from "node:child_process";
import { mkdir, opendir, readdir, rename, rm, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const OUTPUT_TTL = 24 * 60 * 60_000;
const OUTPUT_BUDGET = 2 * 1024 ** 3;
const exec = promisify(execFile);
const WORKSPACE_IDLE_MS = 60 * 60_000;
const WORKSPACE_BUDGET = 2 * 1024 ** 3;
const DISK_RESERVE = 10 * 1024 ** 3;

export async function startToolStorage(agentDir: string): Promise<() => void> {
	const root = join(agentDir, "cache", "web-tools");
	const output = join(root, "output");
	await mkdir(output, { recursive: true, mode: 0o700 });
	const previous = process.env.LYSTAR_WEB_OUTPUT_DIR;
	process.env.LYSTAR_WEB_OUTPUT_DIR = output;
	let sweeping = false;
	const sweep = () => {
		if (sweeping) return;
		sweeping = true;
		void reclaim(root, output)
			.catch((error: unknown) => {
				console.error("清理工具临时文件失败", error);
			})
			.finally(() => {
				sweeping = false;
			});
	};
	sweep();
	const timer = setInterval(sweep, 5 * 60_000);
	timer.unref();
	return () => {
		clearInterval(timer);
		if (previous === undefined) delete process.env.LYSTAR_WEB_OUTPUT_DIR;
		else process.env.LYSTAR_WEB_OUTPUT_DIR = previous;
	};
}

async function reclaim(root: string, output: string): Promise<void> {
	if (process.platform === "linux") {
		await reclaimWorkspaces(root).catch((error: unknown) => console.error("清理工具工作目录失败", error));
	}
	let bytes = 0;
	const candidates: { path: string; size: number; time: number }[] = [];
	const now = Date.now();
	for await (const entry of await opendir(output)) {
		if (entry.isDirectory()) {
			const match = /^lystar-history-content-(\d+)-\d+$/u.exec(entry.name);
			if (!match) continue;
			try {
				process.kill(Number(match[1]), 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH")
					await rm(join(output, entry.name), { recursive: true, force: true });
			}
			continue;
		}
		if (!entry.isFile() || !/-[a-f0-9]{16}\.[a-z0-9]+$/iu.test(entry.name)) continue;
		const path = join(output, entry.name);
		const info = await stat(path).catch(() => undefined);
		if (!info) continue;
		bytes += info.size;
		if (now - info.mtimeMs > 60 * 60_000) candidates.push({ path, size: info.size, time: info.mtimeMs });
	}
	for (const file of candidates.sort((a, b) => a.time - b.time)) {
		if (bytes <= OUTPUT_BUDGET && now - file.time < OUTPUT_TTL) break;
		const latest = await stat(file.path).catch(() => undefined);
		if (latest?.mtimeMs !== file.time) continue;
		await unlink(file.path).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		});
		bytes -= file.size;
	}
}

// Only the directory owner writes lease files, outside the shell's /tmp mount. A service can
// outlive its creating Runtime, so its systemd unit, not the Runtime PID, determines liveness.
async function reclaimWorkspaces(root: string): Promise<void> {
	const entries = await readdir(root, { withFileTypes: true });
	const names: string[] = [];
	for (const entry of entries) {
		if (entry.isDirectory() && /^workspace-[a-f0-9]{64}$/u.test(entry.name)) names.push(entry.name);
		else if (/^workspace-[a-f0-9]{64}\.(?:retired|reaping)$/u.test(entry.name)) {
			const path = join(root, entry.name);
			const info = await stat(path).catch(() => undefined);
			if (info && Date.now() - info.mtimeMs > WORKSPACE_IDLE_MS) await rm(path, { recursive: true, force: true });
		}
	}
	if (!names.length) return;
	const disk = await statfs(root);
	const free = disk.bavail * disk.bsize;
	const { stdout } = await exec("/usr/bin/du", ["-sxB1", ...names], { cwd: root, timeout: 10_000 });
	const workspaces: { path: string; time: number; size: number }[] = [];
	let bytes = 0;
	for (const line of stdout.split("\n")) {
		const [amount, name] = line.split("\t");
		if (!name || !/^workspace-[a-f0-9]{64}$/u.test(name)) continue;
		const path = join(root, name);
		const info = await stat(path).catch(() => undefined);
		if (!info) continue;
		const size = Number(amount);
		bytes += size;
		workspaces.push({ path, time: info.mtimeMs, size });
	}
	let deficit = Math.max(bytes - WORKSPACE_BUDGET, DISK_RESERVE - free);
	for (const { path, time, size } of workspaces.sort((a, b) => a.time - b.time)) {
		const age = Date.now() - time;
		if (age < 5 * 60_000 || (deficit <= 0 && age < WORKSPACE_IDLE_MS)) break;
		const guard = `${path}.reaping`;
		try {
			await writeFile(guard, "", { flag: "wx" });
		} catch {
			continue;
		}
		try {
			if ((await stat(path).catch(() => undefined))?.mtimeMs !== time) continue;
			const files = await readdir(path);
			const fileBusy = files.some((name) => {
				const marker = /^file-(\d+)-[a-f0-9-]{36}$/u.exec(name);
				if (!marker) return false;
				try {
					process.kill(Number(marker[1]), 0);
					return true;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code !== "ESRCH";
				}
			});
			if (fileBusy) continue;
			const units = files.filter((name) => /^lystar-(?:dev|task)-[a-f0-9-]{36}\.(?:service|scope)$/u.test(name));
			if (units.length) {
				const { stdout: live } = await exec(
					"/usr/bin/systemctl",
					["--user", "list-units", "--all", "--no-legend", "--plain", ...units],
					{ timeout: 3000 },
				);
				if (live.trim()) continue;
				// A shell may still be between reservation and systemd-run.
				const leases = await Promise.all(units.map((name) => stat(join(path, name)).catch(() => undefined)));
				if (leases.some((lease) => !lease || Date.now() - lease.mtimeMs < 60_000)) continue;
			}
			if ((await stat(path).catch(() => undefined))?.mtimeMs !== time) continue;
			const retired = `${path}.retired`;
			await rename(path, retired);
			await rm(retired, { recursive: true, force: true });
			deficit -= size;
		} finally {
			await rm(guard, { force: true });
		}
	}
}
