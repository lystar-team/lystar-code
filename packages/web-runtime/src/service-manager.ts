import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { flushServiceEventLog, logWebServiceEvent } from "./service-event-log.ts";

export type WebServiceKind = "frontend" | "gateway" | "runtime";
export type WebServiceManager = "systemd-user" | "launch-agent" | "windows-service" | "scheduled-task" | "detached";

export interface WebServiceInvocation {
	program: string;
	args: string[];
	cwd: string;
}

export interface WebServiceSpec {
	kind: WebServiceKind;
	profile?: string;
	agentDir: string;
	invocation: WebServiceInvocation;
	environment?: Record<string, string | undefined>;
	logPath?: string;
}

export interface WebServiceStatus {
	kind: WebServiceKind;
	profile?: string;
	serviceName: string;
	installed: boolean;
	running: boolean;
	persistent: boolean;
	manager: WebServiceManager;
	pid?: number;
	servicePath?: string;
	message?: string;
	remedy?: string;
}

interface CommandResult {
	ok: boolean;
	status: number | null;
	stdout: string;
	stderr: string;
}

function run(command: string, args: string[]): CommandResult {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	return {
		ok: !result.error && result.status === 0,
		status: result.status,
		stdout: result.stdout?.trim() ?? "",
		stderr: result.error?.message ?? result.stderr?.trim() ?? "",
	};
}

function isAccessDenied(result: CommandResult): boolean {
	return result.status === 5 || /access is denied|拒绝访问/iu.test(`${result.stdout}\n${result.stderr}`);
}

function powershellString(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function runElevatedWindows(command: string, args: string[]): CommandResult {
	const scriptPath = join(tmpdir(), `lystar-web-service-${process.pid}-${randomUUID()}.ps1`);
	const script = [
		"$ErrorActionPreference = 'Stop'",
		`$arguments = ${powershellString(args.map(commandLineArgument).join(" "))}`,
		`$process = Start-Process -FilePath ${powershellString(command)} -ArgumentList $arguments -Verb RunAs -Wait -PassThru`,
		"exit $process.ExitCode",
		"",
	].join("\n");
	try {
		writeFileSync(scriptPath, `\uFEFF${script}`, { encoding: "utf8", mode: 0o600 });
		return run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath]);
	} finally {
		rmSync(scriptPath, { force: true });
	}
}

function runWindowsServiceCommand(args: string[]): CommandResult {
	const direct = run("sc.exe", args);
	if (direct.ok || !isAccessDenied(direct)) return direct;
	return runElevatedWindows("sc.exe", args);
}

function runWindowsTaskCommand(args: string[]): CommandResult {
	const direct = run("schtasks.exe", args);
	if (direct.ok || !isAccessDenied(direct)) return direct;
	return runElevatedWindows("schtasks.exe", args);
}

function macosUserUid(): number {
	return process.getuid?.() ?? userInfo().uid;
}

function profileSuffix(profile: string | undefined): string {
	if (!profile || profile === "default") return "";
	const normalized = profile.replace(/[^A-Za-z0-9_.-]+/gu, "-").replace(/^-+|-+$/gu, "");
	return normalized ? `-${normalized}` : "";
}

export function webServiceUnitName(kind: WebServiceKind, profile?: string): string {
	return `lystar-web-${kind}${profileSuffix(profile)}`;
}

function serviceKindLabel(kind: WebServiceKind): string {
	if (kind === "frontend") return "Frontend";
	return kind === "gateway" ? "Gateway" : "Runtime";
}

export function webServiceWindowsName(kind: WebServiceKind, profile?: string): string {
	const suffix = profileSuffix(profile);
	return `LYStar Web ${serviceKindLabel(kind)}${suffix ? ` ${suffix.slice(1)}` : ""}`;
}

function launchdLabel(kind: WebServiceKind, profile?: string): string {
	const uid = process.getuid?.() ?? 0;
	const suffix = profileSuffix(profile).replace(/^-/u, ".");
	return `com.lystar.web-${kind}${suffix}.${uid}`;
}

function systemdUnitPath(spec: WebServiceSpec): string {
	return join(homedir(), ".config", "systemd", "user", `${webServiceUnitName(spec.kind, spec.profile)}.service`);
}

function launchAgentPath(spec: WebServiceSpec): string {
	return join(homedir(), "Library", "LaunchAgents", `${launchdLabel(spec.kind, spec.profile)}.plist`);
}

function launchdDomain(): string {
	return `gui/${macosUserUid()}`;
}

function launchdTarget(spec: WebServiceSpec): string {
	return `${launchdDomain()}/${launchdLabel(spec.kind, spec.profile)}`;
}

/** 旧版本把 macOS 服务装成 root LaunchDaemon；只做只读探测，迁移需要用户显式执行一次 sudo。 */
function legacyLaunchDaemon(spec: WebServiceSpec): { path: string; target: string } {
	return {
		path: join("/Library", "LaunchDaemons", `${launchdLabel(spec.kind, spec.profile)}.plist`),
		target: `system/${launchdLabel(spec.kind, spec.profile)}`,
	};
}

function windowsServiceConfigPath(spec: WebServiceSpec): string {
	return join(spec.agentDir, "web", "services", `${webServiceUnitName(spec.kind, spec.profile)}.ini`);
}

function defaultLogPath(spec: WebServiceSpec): string {
	return spec.logPath ?? join(spec.agentDir, "web", `${spec.kind}.service.log`);
}

function macosKeychainCredentialHelper(): string | undefined {
	const execPath = run("git", ["--exec-path"]);
	if (!execPath.ok) return undefined;
	return existsSync(join(execPath.stdout, "git-credential-osxkeychain")) ? "osxkeychain" : undefined;
}

function serviceEnvironment(spec: WebServiceSpec): Record<string, string> {
	const values: Record<string, string> = {};
	for (const [key, value] of Object.entries(spec.environment ?? {})) {
		if (value !== undefined) values[key] = value;
	}
	if (process.platform === "darwin") {
		// LaunchAgent 默认 PATH 只有系统目录，沿用安装时的 PATH 才能找到 Homebrew 工具。
		values.PATH = values.PATH ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
		values.GIT_TERMINAL_PROMPT = "0";
		values.GIT_ASKPASS = "/usr/bin/false";
		values.SSH_ASKPASS = "/usr/bin/false";
		// 后台服务拿不到终端输入，HTTPS 凭据统一走系统钥匙串；钥匙串弹窗由 macOS 自己处理。
		const credentialHelper = macosKeychainCredentialHelper();
		if (credentialHelper) {
			values.GIT_CONFIG_COUNT = "1";
			values.GIT_CONFIG_KEY_0 = "credential.helper";
			values.GIT_CONFIG_VALUE_0 = credentialHelper;
		}
	}
	values.LYSTAR_WEB_SERVICE_CHILD = "1";
	return values;
}

function systemdEscape(value: string): string {
	value = value.replaceAll("%", "%%");
	return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;
}

function commandLineArgument(value: string): string {
	if (value.length === 0) return '""';
	if (!/[\s"\\]/u.test(value)) return value;
	let result = '"';
	let backslashes = 0;
	for (const character of value) {
		if (character === "\\") {
			backslashes++;
			continue;
		}
		if (character === '"') {
			result += "\\".repeat(backslashes * 2 + 1);
			result += '"';
			backslashes = 0;
			continue;
		}
		result += "\\".repeat(backslashes);
		backslashes = 0;
		result += character;
	}
	result += "\\".repeat(backslashes * 2);
	return `${result}"`;
}

function xml(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function plistArguments(spec: WebServiceSpec): string {
	return [spec.invocation.program, ...spec.invocation.args]
		.map((argument) => `<string>${xml(argument)}</string>`)
		.join("");
}

function serviceDescription(spec: WebServiceSpec): string {
	return `LYStar Code Web ${serviceKindLabel(spec.kind)}${profileSuffix(spec.profile)}`;
}

function makeSystemdUnit(spec: WebServiceSpec): string {
	const environment = Object.entries(serviceEnvironment(spec))
		.map(([key, value]) => `Environment=${systemdEscape(`${key}=${value}`)}`)
		.join("\n");
	return [
		"[Unit]",
		`Description=${serviceDescription(spec)}`,
		"After=network-online.target",
		"Wants=network-online.target",
		"StartLimitIntervalSec=60",
		"StartLimitBurst=5",
		"",
		"[Service]",
		"Type=simple",
		`WorkingDirectory=${spec.invocation.cwd.replaceAll("%", "%%")}`,
		`ExecStart=${[spec.invocation.program, ...spec.invocation.args].map((value) => systemdEscape(value.replaceAll("$", "$$"))).join(" ")}`,
		environment,
		...(spec.kind === "frontend"
			? []
			: [
					spec.kind === "runtime" ? "MemoryHigh=2G" : "MemoryHigh=768M",
					spec.kind === "runtime" ? "MemoryMax=4G" : "MemoryMax=1G",
					spec.kind === "runtime" ? "TasksMax=512" : "TasksMax=256",
					"OOMPolicy=stop",
				]),
		"Restart=on-failure",
		"RestartSec=2",
		spec.kind === "gateway" ? "KillMode=process" : "KillMode=mixed",
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	]
		.filter((line) => line !== "")
		.join("\n");
}

function makeLaunchAgent(spec: WebServiceSpec): string {
	const environment = Object.entries(serviceEnvironment(spec))
		.map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`)
		.join("");
	const processGroupPolicy = spec.kind === "gateway" ? "<key>AbandonProcessGroup</key><true/>" : "";
	const logPath = defaultLogPath(spec);
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0"><dict>',
		`<key>Label</key><string>${xml(launchdLabel(spec.kind, spec.profile))}</string>`,
		processGroupPolicy,
		`<key>ProgramArguments</key><array>${plistArguments(spec)}</array>`,
		`<key>WorkingDirectory</key><string>${xml(spec.invocation.cwd)}</string>`,
		`<key>EnvironmentVariables</key><dict>${environment}</dict>`,
		"<key>RunAtLoad</key><true/>",
		"<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
		"<key>ThrottleInterval</key><integer>2</integer>",
		"<key>ProcessType</key><string>Background</string>",
		`<key>StandardOutPath</key><string>${xml(logPath)}</string>`,
		`<key>StandardErrorPath</key><string>${xml(`${logPath}.error`)}</string>`,
		"</dict></plist>",
		"",
	].join("\n");
}

const WINDOWS_LAUNCHER_SCRIPTS = new Set(["lc.cmd", "lystar.cmd"]);

function launcherCurrentVersion(launcherDirectory: string): string | undefined {
	try {
		return readFileSync(join(launcherDirectory, "..", "current"), "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

// 直接启动 Gateway，使它留在服务 Job 内；通过 cmd.exe 启动时，它会作为孙进程脱离 Job。
// 版本选择与 lc.cmd 一致，无法解析安装布局时保留传入的启动程序。
function windowsServiceProgram(spec: WebServiceSpec): string {
	const program = spec.invocation.program;
	if (!WINDOWS_LAUNCHER_SCRIPTS.has(basename(program).toLowerCase())) return program;
	const launcherDirectory = dirname(program);
	const version = spec.environment?.LYSTAR_WEB_SERVICE_VERSION?.trim() || launcherCurrentVersion(launcherDirectory);
	if (!version || !/^[A-Za-z0-9._-]+$/u.test(version)) return program;
	for (const name of ["lc.exe", "la.exe"]) {
		const candidate = join(dirname(launcherDirectory), "versions", version, name);
		if (existsSync(candidate)) return candidate;
	}
	return program;
}

function makeWindowsServiceConfig(spec: WebServiceSpec): string {
	const environment = Object.entries(serviceEnvironment(spec))
		.map(([key, value]) => `${key}=${value}`)
		.join("\n");
	return [
		"[service]",
		`program=${windowsServiceProgram(spec)}`,
		`workingDirectory=${spec.invocation.cwd}`,
		`arguments=${spec.invocation.args.map(commandLineArgument).join(" ")}`,
		`logPath=${defaultLogPath(spec)}`,
		`allowChildBreakaway=${spec.kind === "gateway" ? "true" : "false"}`,
		"",
		"[environment]",
		environment,
		"",
	].join("\n");
}

function windowsServiceHostPath(spec: WebServiceSpec): string {
	const configuredVersion = spec.environment?.LYSTAR_WEB_SERVICE_VERSION;
	const launcherDirectory = dirname(spec.invocation.program);
	const currentVersion = launcherCurrentVersion(launcherDirectory);
	const versionedCandidates = [
		...new Set([currentVersion, configuredVersion].filter((value): value is string => Boolean(value))),
	].map((version) => ({
		version,
		path: join(launcherDirectory, "..", "versions", version, "lystar-web-service.exe"),
	}));
	const preferredVersion = versionedCandidates[0]?.version;
	const preferredStableHost = join(
		spec.agentDir,
		"web",
		"services",
		preferredVersion ? `lystar-web-service-${preferredVersion}.exe` : "lystar-web-service.exe",
	);
	if (existsSync(preferredStableHost)) return preferredStableHost;
	const versionedSource = versionedCandidates.find(({ path }) => existsSync(path));
	const fallbackCandidates = [
		join(launcherDirectory, "lystar-web-service.exe"),
		join(dirname(process.execPath), "lystar-web-service.exe"),
	];
	const source = versionedSource?.path ?? fallbackCandidates.find((candidate) => existsSync(candidate));
	const candidates = [...versionedCandidates.map(({ path }) => path), ...fallbackCandidates];
	if (!source) {
		throw new Error(
			`Windows Service Host 不存在。请使用包含 lystar-web-service.exe 的 LYStar Code 发行包，或重新运行安装器。查找路径：${candidates.join("、")}`,
		);
	}
	const hostVersion = versionedSource?.version ?? preferredVersion;
	const stableHost = join(
		spec.agentDir,
		"web",
		"services",
		hostVersion ? `lystar-web-service-${hostVersion}.exe` : "lystar-web-service.exe",
	);
	if (existsSync(stableHost)) return stableHost;
	mkdirSync(dirname(stableHost), { recursive: true, mode: 0o700 });
	copyFileSync(source, stableHost);
	return stableHost;
}

function writeAtomic(path: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporaryPath, content, { encoding: "utf8", mode });
		renameSync(temporaryPath, path);
	} finally {
		rmSync(temporaryPath, { force: true });
	}
}

function systemdUnitMatchesSpec(path: string, spec: WebServiceSpec): boolean {
	try {
		const lines = readFileSync(path, "utf8").split("\n");
		const workingDirectory = lines.find((line) => line.startsWith("WorkingDirectory="));
		if (workingDirectory && workingDirectory !== `WorkingDirectory=${spec.invocation.cwd.replaceAll("%", "%%")}`) {
			return false;
		}
		const environment = serviceEnvironment(spec);
		for (const key of ["PI_CODING_AGENT_DIR", "PI_WEB_RUNTIME_ENDPOINT", "PI_WEB_SERVICE_PROFILE"]) {
			const configured = lines.find((line) => line.startsWith(`Environment="${key}=`));
			const value = environment[key];
			if (configured && value !== undefined && configured !== `Environment=${systemdEscape(`${key}=${value}`)}`) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

function parsePid(value: string): number | undefined {
	const pid = Number.parseInt(value, 10);
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function servicePid(spec: WebServiceSpec): number | undefined {
	if (process.platform === "linux") {
		const result = run("systemctl", [
			"--user",
			"show",
			webServiceUnitName(spec.kind, spec.profile),
			"--property=MainPID",
			"--value",
		]);
		return result.ok ? parsePid(result.stdout) : undefined;
	}
	if (process.platform === "darwin") {
		const result = run("launchctl", ["print", launchdTarget(spec)]);
		const match = /\bpid\s*=\s*(\d+)/u.exec(result.stdout);
		return match ? parsePid(match[1]!) : undefined;
	}
	const result = run("sc.exe", ["queryex", webServiceWindowsName(spec.kind, spec.profile)]);
	const match = /\bPID\s*:\s*(\d+)/iu.exec(result.stdout);
	return match ? parsePid(match[1]!) : undefined;
}

function legacyWindowsTaskName(spec: WebServiceSpec): string | undefined {
	return spec.kind === "runtime" && !profileSuffix(spec.profile) ? "LYStar Web Runtime" : undefined;
}

function queryLegacyWindowsTask(spec: WebServiceSpec): CommandResult | undefined {
	const name = legacyWindowsTaskName(spec);
	return name ? run("schtasks.exe", ["/Query", "/TN", name, "/FO", "LIST"]) : undefined;
}

export function getWebServiceStatus(spec: WebServiceSpec): WebServiceStatus {
	const serviceName =
		process.platform === "win32"
			? webServiceWindowsName(spec.kind, spec.profile)
			: webServiceUnitName(spec.kind, spec.profile);
	if (process.platform === "linux") {
		const path = systemdUnitPath(spec);
		const installed = existsSync(path) && systemdUnitMatchesSpec(path, spec);
		const active =
			installed &&
			run("systemctl", ["--user", "is-active", "--quiet", webServiceUnitName(spec.kind, spec.profile)]).ok;
		const user = process.env.USER ?? process.env.LOGNAME ?? "";
		const lingerEnabled = user !== "" && existsSync(join("/var/lib/systemd/linger", user));
		const pid = installed ? servicePid(spec) : undefined;
		return {
			kind: spec.kind,
			...(spec.profile ? { profile: spec.profile } : {}),
			serviceName,
			installed,
			running: active,
			persistent: active && lingerEnabled && run("systemctl", ["--user", "is-enabled", "--quiet", serviceName]).ok,
			manager: installed ? "systemd-user" : "detached",
			...(pid !== undefined ? { pid } : {}),
			servicePath: path,
			...(installed && !lingerEnabled && user
				? {
						message: "用户 lingering 尚未启用，退出登录后服务可能停止",
						remedy: `sudo loginctl enable-linger ${user}`,
					}
				: {}),
		};
	}
	if (process.platform === "darwin") {
		const path = launchAgentPath(spec);
		const loaded = run("launchctl", ["print", launchdTarget(spec)]).ok;
		const pid = servicePid(spec);
		const legacy = legacyLaunchDaemon(spec);
		const legacyLoaded = run("launchctl", ["print", legacy.target]).ok;
		return {
			kind: spec.kind,
			...(spec.profile ? { profile: spec.profile } : {}),
			serviceName,
			installed: existsSync(path),
			running: loaded && pid !== undefined,
			persistent: loaded,
			manager: existsSync(path) ? "launch-agent" : "detached",
			...(pid !== undefined ? { pid } : {}),
			servicePath: path,
			...(legacyLoaded
				? {
						message: "旧版系统级后台服务仍在运行，可能与新服务抢占端口",
						remedy: `sudo /bin/launchctl bootout ${legacy.target} && sudo /bin/rm -f ${legacy.path}`,
					}
				: !existsSync(path)
					? { message: "macOS 后台服务尚未安装", remedy: "运行 lc web service install" }
					: !loaded
						? { message: "macOS 用户会话服务未运行", remedy: "登录 macOS 用户会话后运行 lc web service start" }
						: {}),
		};
	}
	const service = run("sc.exe", ["query", serviceName]);
	if (service.ok) {
		return {
			kind: spec.kind,
			...(spec.profile ? { profile: spec.profile } : {}),
			serviceName,
			installed: true,
			running: /STATE\s*:\s*4\b|RUNNING/iu.test(service.stdout),
			persistent: true,
			manager: "windows-service",
			...(servicePid(spec) ? { pid: servicePid(spec) } : {}),
			servicePath: windowsServiceConfigPath(spec),
		};
	}
	const legacyTask = queryLegacyWindowsTask(spec);
	if (legacyTask?.ok) {
		return {
			kind: spec.kind,
			...(spec.profile ? { profile: spec.profile } : {}),
			serviceName,
			installed: true,
			running: /Running|正在运行/iu.test(legacyTask.stdout),
			persistent: true,
			manager: "scheduled-task",
			servicePath: legacyWindowsTaskName(spec),
		};
	}
	return {
		kind: spec.kind,
		...(spec.profile ? { profile: spec.profile } : {}),
		serviceName,
		installed: false,
		running: false,
		persistent: false,
		manager: "detached",
		servicePath: windowsServiceConfigPath(spec),
	};
}

// Separate new slices so reloading units never lowers the limit of an occupied legacy slice.
function toolSliceUnit(description: string, high: string, max: string): string {
	return [
		"[Unit]",
		`Description=${description}`,
		"",
		"[Slice]",
		`MemoryHigh=${high}`,
		`MemoryMax=${max}`,
		"TasksMax=1024",
		"CPUQuota=400%",
		"IOWeight=50",
		"CPUWeight=50",
		"",
	].join("\n");
}

const toolSlices = new Map([
	["lystarjobs.slice", toolSliceUnit("LYStar foreground jobs", "4G", "6G")],
	["lystardaemons.slice", toolSliceUnit("LYStar development services", "6G", "8G")],
]);

function installLinux(spec: WebServiceSpec): void {
	const unitPath = systemdUnitPath(spec);
	if (spec.kind === "runtime") {
		for (const [name, contents] of toolSlices) writeAtomic(join(dirname(unitPath), name), contents);
	}
	writeAtomic(unitPath, makeSystemdUnit(spec));
	const reload = run("systemctl", ["--user", "daemon-reload"]);
	if (!reload.ok) throw new Error(`无法刷新 systemd 用户服务：${reload.stderr || reload.stdout}`);
	const startup = spec.profile === "development" ? "disable" : "enable";
	const enable = run("systemctl", ["--user", startup, webServiceUnitName(spec.kind, spec.profile)]);
	if (!enable.ok) throw new Error(`无法设置 systemd 用户服务启动方式：${enable.stderr || enable.stdout}`);
	const restart = run("systemctl", ["--user", "restart", webServiceUnitName(spec.kind, spec.profile)]);
	if (!restart.ok) throw new Error(`无法启动 systemd 用户服务：${restart.stderr || restart.stdout}`);
}

function installMac(spec: WebServiceSpec): void {
	const targetPath = launchAgentPath(spec);
	writeAtomic(targetPath, makeLaunchAgent(spec), 0o600);
	const script = `/bin/launchctl bootout '${launchdTarget(spec)}' >/dev/null 2>&1; /bin/launchctl bootstrap '${launchdDomain()}' '${targetPath}'`;
	// 调用者本身属于该 Job 时，直接 bootout 会把它自己一起终止，服务可能停在未加载状态。
	// 交给会话外的短命进程执行，保证重启一定完成。
	if (process.env.LYSTAR_WEB_SERVICE_CHILD === "1") {
		spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" }).unref();
		return;
	}
	const result = run("/bin/sh", ["-c", script]);
	if (!result.ok)
		throw new Error(
			`无法启动 macOS LaunchAgent：${result.stderr || result.stdout}。请在已登录的 macOS 图形会话中运行 lc web service install。`,
		);
}

function waitForWindowsServiceStopped(name: string): void {
	const deadline = Date.now() + 15_000;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	while (Date.now() < deadline) {
		const result = run("sc.exe", ["query", name]);
		if (result.ok && /STATE\s*:\s*1\b|STOPPED/iu.test(result.stdout)) return;
		if (!result.ok) throw new Error(`无法查询 Windows Service：${result.stderr || result.stdout}`);
		Atomics.wait(wait, 0, 0, 100);
	}
	throw new Error(`Windows Service 停止超时：${name}`);
}

function installWindows(spec: WebServiceSpec): void {
	const name = webServiceWindowsName(spec.kind, spec.profile);
	const configPath = windowsServiceConfigPath(spec);
	const hostPath = windowsServiceHostPath(spec);
	writeAtomic(configPath, makeWindowsServiceConfig(spec));
	const legacyTask = queryLegacyWindowsTask(spec);
	if (legacyTask?.ok) {
		const taskName = legacyWindowsTaskName(spec);
		if (taskName) {
			runWindowsTaskCommand(["/End", "/TN", taskName]);
			runWindowsTaskCommand(["/Delete", "/TN", taskName, "/F"]);
		}
	}
	const binPath = `${commandLineArgument(hostPath)} --service-name ${commandLineArgument(name)} --config ${commandLineArgument(configPath)}`;
	const existing = run("sc.exe", ["query", name]).ok;
	if (existing) {
		const stop = runWindowsServiceCommand(["stop", name]);
		if (!stop.ok && !/1062|not started|未启动/iu.test(`${stop.stdout}\n${stop.stderr}`)) {
			throw new Error(`无法停止旧 Windows Service：${stop.stderr || stop.stdout}`);
		}
		waitForWindowsServiceStopped(name);
	}
	const configure = runWindowsServiceCommand(
		existing
			? [
					"config",
					name,
					"binPath=",
					binPath,
					"start=",
					"auto",
					"obj=",
					"LocalSystem",
					"DisplayName=",
					serviceDescription(spec),
				]
			: [
					"create",
					name,
					"binPath=",
					binPath,
					"start=",
					"auto",
					"obj=",
					"LocalSystem",
					"DisplayName=",
					serviceDescription(spec),
				],
	);
	if (!configure.ok) throw new Error(`无法配置 Windows Service：${configure.stderr || configure.stdout}`);
	const failure = runWindowsServiceCommand([
		"failure",
		name,
		"reset=",
		"86400",
		"actions=",
		"restart/2000/restart/5000/restart/15000",
	]);
	if (!failure.ok) throw new Error(`无法配置 Windows Service 自动重启：${failure.stderr || failure.stdout}`);
	const failureFlag = runWindowsServiceCommand(["failureflag", name, "1"]);
	if (!failureFlag.ok)
		throw new Error(`无法启用 Windows Service 失败动作：${failureFlag.stderr || failureFlag.stdout}`);
	const start = runWindowsServiceCommand(["start", name]);
	if (!start.ok && !/already been started|已启动/iu.test(`${start.stdout}\n${start.stderr}`)) {
		throw new Error(`无法启动 Windows Service：${start.stderr || start.stdout}`);
	}
}

export function installWebService(spec: WebServiceSpec): WebServiceStatus {
	logWebServiceEvent("service", "service_install_requested", { kind: spec.kind, profile: spec.profile ?? "default" });
	try {
		mkdirSync(spec.invocation.cwd, { recursive: true, mode: 0o700 });
		mkdirSync(dirname(defaultLogPath(spec)), { recursive: true, mode: 0o700 });
		if (process.platform === "linux") installLinux(spec);
		else if (process.platform === "darwin") installMac(spec);
		else if (process.platform === "win32") installWindows(spec);
		else throw new Error(`不支持的后台托管平台：${process.platform}`);
		const status = getWebServiceStatus(spec);
		logWebServiceEvent("service", "service_installed", {
			kind: spec.kind,
			profile: spec.profile ?? "default",
			running: status.running,
			pid: status.pid,
		});
		return status;
	} catch (error) {
		logWebServiceEvent("service", "service_install_failed", {
			kind: spec.kind,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}

export function ensureWebService(spec: WebServiceSpec): WebServiceStatus {
	const status = getWebServiceStatus(spec);
	if (!status.installed || status.manager === "scheduled-task") return installWebService(spec);
	if (status.running) return status;
	logWebServiceEvent("service", "service_start_requested", { kind: spec.kind, profile: spec.profile ?? "default" });
	if (process.platform === "linux") {
		const result = run("systemctl", ["--user", "start", webServiceUnitName(spec.kind, spec.profile)]);
		if (!result.ok) throw new Error(`无法启动 Web Service：${result.stderr || result.stdout}`);
	} else if (process.platform === "darwin") {
		const target = launchdTarget(spec);
		const loaded = run("/bin/launchctl", ["print", target]).ok;
		const result = run("/bin/launchctl", [
			loaded ? "kickstart" : "bootstrap",
			...(loaded ? [target] : [launchdDomain(), launchAgentPath(spec)]),
		]);
		if (!result.ok) throw new Error(`无法启动 macOS LaunchAgent：${result.stderr || result.stdout}`);
	} else {
		const result = runWindowsServiceCommand(["start", webServiceWindowsName(spec.kind, spec.profile)]);
		if (!result.ok && !/already been started|已启动/iu.test(`${result.stdout}\n${result.stderr}`))
			throw new Error(`无法启动 Windows Service：${result.stderr || result.stdout}`);
	}
	const started = getWebServiceStatus(spec);
	logWebServiceEvent("service", "service_start_completed", {
		kind: spec.kind,
		running: started.running,
		pid: started.pid,
	});
	return started;
}

function stopDetachedProcess(pid: number, force: boolean): void {
	if (process.platform === "win32") {
		const result = run("taskkill.exe", ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])]);
		if (
			!result.ok &&
			!/not found|no running instance|does not exist|找不到|不存在|没有运行/iu.test(
				`${result.stdout}\n${result.stderr}`,
			)
		) {
			throw new Error(`无法停止 detached Web 服务：${result.stderr || result.stdout}`);
		}
		return;
	}
	try {
		process.kill(pid, force ? "SIGKILL" : "SIGTERM");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

function windowsProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function killWindowsProcess(pid: number, tree: boolean): CommandResult {
	const args = ["/PID", String(pid), ...(tree ? ["/T"] : []), "/F"];
	const direct = run("taskkill", args);
	return direct.ok || !isAccessDenied(direct) ? direct : runElevatedWindows("taskkill", args);
}

export function stopWebService(
	spec: WebServiceSpec,
	force = false,
	options: { detachedPid?: number } = {},
): WebServiceStatus {
	const status = getWebServiceStatus(spec);
	logWebServiceEvent("service", "service_stop_requested", {
		kind: spec.kind,
		profile: spec.profile ?? "default",
		force,
		running: status.running,
		pid: status.pid,
		parentPid: process.ppid,
	});
	flushServiceEventLog();
	const finished = (): WebServiceStatus => {
		const stopped = getWebServiceStatus(spec);
		logWebServiceEvent("service", "service_stop_dispatched", {
			kind: spec.kind,
			force,
			running: stopped.running,
			pid: stopped.pid,
		});
		return stopped;
	};
	if (!status.installed || status.manager === "detached") {
		if (options.detachedPid) stopDetachedProcess(options.detachedPid, force);
		return finished();
	}
	if (status.manager === "scheduled-task") {
		const taskName = legacyWindowsTaskName(spec);
		if (taskName) {
			runWindowsTaskCommand(["/End", "/TN", taskName]);
			if (force) runWindowsTaskCommand(["/Delete", "/TN", taskName, "/F"]);
		}
		return finished();
	}
	if (process.platform === "linux") {
		const unit = webServiceUnitName(spec.kind, spec.profile);
		const result = run("systemctl", ["--user", "stop", "--no-block", unit]);
		if (!result.ok && status.running) throw new Error(`无法停止 systemd 用户服务：${result.stderr || result.stdout}`);
		if (force) {
			// 先提交停止任务，再杀进程，避免 Restart=on-failure 抢先重启服务。
			const kill = run("systemctl", ["--user", "kill", "--kill-whom=all", "--signal=SIGKILL", unit]);
			if (!kill.ok && getWebServiceStatus(spec).running)
				throw new Error(`无法强制停止 systemd 用户服务：${kill.stderr || kill.stdout}`);
			const stopped = run("systemctl", ["--user", "stop", unit]);
			if (!stopped.ok && getWebServiceStatus(spec).running)
				throw new Error(`无法停止 systemd 用户服务：${stopped.stderr || stopped.stdout}`);
		}
	} else if (process.platform === "darwin") {
		if (force && status.pid) {
			try {
				process.kill(status.pid, "SIGKILL");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
		const result = run("/bin/launchctl", ["bootout", launchdTarget(spec)]);
		if (!result.ok && status.running)
			throw new Error(`无法停止 macOS LaunchAgent：${result.stderr || result.stdout}`);
	} else {
		const name = webServiceWindowsName(spec.kind, spec.profile);
		const result = runWindowsServiceCommand(["stop", name]);
		if (!result.ok && status.running && !/1062|not started|未启动/iu.test(`${result.stdout}\n${result.stderr}`))
			throw new Error(`无法停止 Windows Service：${result.stderr || result.stdout}`);
		if (force && status.pid) {
			// Gateway 子进程可脱离 Job，不能用 /T 连同 Runtime 和更新助手一起结束。
			const killed = killWindowsProcess(status.pid, spec.kind !== "gateway");
			if (!killed.ok && getWebServiceStatus(spec).running)
				throw new Error(`无法强制停止 Windows Service：${killed.stderr || killed.stdout}`);
		}
		// 服务停止只覆盖 Job 内进程。Gateway 真正进程可能已脱离 Job，按 Gateway 锁文件 PID 结束它。
		if (
			force &&
			spec.kind === "gateway" &&
			options.detachedPid !== undefined &&
			options.detachedPid !== status.pid &&
			windowsProcessAlive(options.detachedPid)
		) {
			const killed = killWindowsProcess(options.detachedPid, false);
			if (!killed.ok && windowsProcessAlive(options.detachedPid)) {
				throw new Error(`无法强制停止 Web Gateway 进程 ${options.detachedPid}：${killed.stderr || killed.stdout}`);
			}
		}
		waitForWindowsServiceStopped(name);
	}
	return finished();
}

export function removeWebService(spec: WebServiceSpec): void {
	logWebServiceEvent("service", "service_remove_requested", { kind: spec.kind, profile: spec.profile ?? "default" });
	const removed = () =>
		logWebServiceEvent("service", "service_removed", { kind: spec.kind, profile: spec.profile ?? "default" });
	if (process.platform === "linux") {
		run("systemctl", ["--user", "disable", "--now", webServiceUnitName(spec.kind, spec.profile)]);
		const unitPath = systemdUnitPath(spec);
		rmSync(unitPath, { force: true });
		if (spec.kind === "runtime" && existsSync(dirname(unitPath))) {
			const remaining = readdirSync(dirname(unitPath)).some((name) =>
				/^lystar-web-runtime(?:-.*)?\.service$/.test(name),
			);
			if (!remaining) {
				for (const [name, contents] of toolSlices) {
					const slicePath = join(dirname(unitPath), name);
					if (existsSync(slicePath) && readFileSync(slicePath, "utf8") === contents)
						rmSync(slicePath, { force: true });
				}
			}
		}
		run("systemctl", ["--user", "daemon-reload"]);
		removed();
		return;
	}
	if (process.platform === "darwin") {
		const targetPath = launchAgentPath(spec);
		const target = launchdTarget(spec);
		if (existsSync(targetPath) || run("/bin/launchctl", ["print", target]).ok) {
			const bootout = run("/bin/launchctl", ["bootout", target]);
			if (
				!bootout.ok &&
				!/could not find service|找不到服务|no such process/iu.test(`${bootout.stdout}\n${bootout.stderr}`)
			) {
				throw new Error(`无法停止 macOS LaunchAgent：${bootout.stderr || bootout.stdout}`);
			}
			rmSync(targetPath, { force: true });
		}
		const legacy = legacyLaunchDaemon(spec);
		if (run("/bin/launchctl", ["print", legacy.target]).ok || existsSync(legacy.path)) {
			logWebServiceEvent("service", "legacy_launch_daemon_remaining", {
				kind: spec.kind,
				profile: spec.profile ?? "default",
				path: legacy.path,
				remedy: `sudo /bin/launchctl bootout ${legacy.target} && sudo /bin/rm -f ${legacy.path}`,
			});
		}
		removed();
		return;
	}
	const name = webServiceWindowsName(spec.kind, spec.profile);
	const stop = runWindowsServiceCommand(["stop", name]);
	if (!stop.ok && !/not started|未启动|does not exist|不存在|1060|1062/iu.test(`${stop.stdout}\n${stop.stderr}`)) {
		throw new Error(`无法停止 Windows Service：${stop.stderr || stop.stdout}`);
	}
	const remove = runWindowsServiceCommand(["delete", name]);
	if (!remove.ok && !/does not exist|不存在|1060/iu.test(`${remove.stdout}\n${remove.stderr}`)) {
		throw new Error(`无法删除 Windows Service：${remove.stderr || remove.stdout}`);
	}
	const taskName = legacyWindowsTaskName(spec);
	if (taskName) runWindowsTaskCommand(["/Delete", "/TN", taskName, "/F"]);
	rmSync(windowsServiceConfigPath(spec), { force: true });
	removed();
}

export function webServiceDiagnostic(spec: WebServiceSpec): string {
	if (process.platform === "linux") {
		const result = run("systemctl", ["--user", "cat", webServiceUnitName(spec.kind, spec.profile)]);
		return result.ok
			? result.stdout
			: readIfExists(systemdUnitPath(spec), `后台服务尚未安装：${systemdUnitPath(spec)}`);
	}
	if (process.platform === "darwin") {
		const result = run("/bin/launchctl", ["print", launchdTarget(spec)]);
		return result.ok
			? result.stdout
			: readIfExists(launchAgentPath(spec), `后台服务尚未安装：${launchAgentPath(spec)}`);
	}
	const result = run("sc.exe", ["qc", webServiceWindowsName(spec.kind, spec.profile)]);
	return result.ok ? result.stdout : readIfExists(windowsServiceConfigPath(spec), "Windows Service 尚未安装");
}

function readIfExists(path: string, fallback: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return fallback;
	}
}

export function currentProcessInvocation(): WebServiceInvocation {
	const entry = process.argv[1];
	if (entry && existsSync(entry) && basename(process.execPath).startsWith("node")) {
		return { program: process.execPath, args: [entry], cwd: process.cwd() };
	}
	return { program: process.execPath, args: [], cwd: process.cwd() };
}
