// Local file tools and systemd shells must agree on the physical path behind a session's /tmp.
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "../../config.ts";
import type { ExtensionContext } from "../extensions/types.ts";

export const systemdTools =
	process.platform === "linux" &&
	process.env.LYSTAR_WEB_SERVICE_CHILD === "1" &&
	process.env.INVOCATION_ID !== undefined &&
	existsSync("/run/systemd/system") &&
	existsSync("/usr/bin/systemd-run");

export const isolatedTmp = systemdTools && existsSync("/usr/bin/bwrap");

export function toolWorkspace(owner: string): string {
	const key = createHash("sha256").update(owner).digest("hex");
	return join(getAgentDir(), "cache", "web-tools", `workspace-${key}`);
}

export function sessionFilePath(path: string, ctx?: ExtensionContext): string {
	if (!isolatedTmp || !ctx || !path.startsWith("/tmp/")) return path;
	if (path === ctx.cwd || path.startsWith(`${ctx.cwd}/`)) return path;
	const relative = path.slice(5);
	const top = relative.split("/", 1)[0];
	if (top === ".X11-unix" || top === "lystar-code-ipc") return path;
	const shared = join(toolWorkspace(ctx.sessionManager.getSessionId()), "tmp");
	// Keep existing host inputs accessible unless the shell has already created its own copy.
	if (existsSync(join("/tmp", top)) && !existsSync(join(shared, top))) return path;
	return join(shared, relative);
}

// File operations have no systemd unit. The sweeper checks the owning PID after a crash.
export async function holdFileWorkspace(
	path: string,
	ctx?: ExtensionContext,
): Promise<(() => Promise<void>) | undefined> {
	if (!isolatedTmp || !ctx || !path.includes("/cache/web-tools/workspace-")) return;
	const workspace = toolWorkspace(ctx.sessionManager.getSessionId());
	if (!path.startsWith(`${workspace}/tmp/`)) return;
	await mkdir(workspace, { recursive: true, mode: 0o700 });
	const marker = join(workspace, `file-${process.pid}-${randomUUID()}`);
	await writeFile(marker, "", { flag: "wx", mode: 0o600 });
	const release = async () => {
		await unlink(marker).catch((error: unknown) => console.error("释放文件工作目录失败", error));
	};
	if (existsSync(`${workspace}.reaping`)) {
		await release();
		throw new Error("临时工作目录正在回收，请重试");
	}
	return release;
}
