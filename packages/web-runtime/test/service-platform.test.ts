import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ensureWebService,
	getWebServiceStatus,
	installWebService,
	stopWebService,
	type WebServiceSpec,
} from "../src/service-manager.ts";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", () => ({
	existsSync: (path: string) => files.has(path),
	mkdirSync: vi.fn(),
	readFileSync: (path: string) => {
		if (!files.has(path)) throw new Error("missing");
		return files.get(path);
	},
	writeFileSync: vi.fn((path: string, content: string) => {
		files.set(path, content);
	}),
	renameSync: (source: string, target: string) => {
		files.set(target, files.get(source)!);
		files.delete(source);
	},
	rmSync: (path: string) => files.delete(path),
	copyFileSync: (source: string, target: string) => {
		files.set(target, files.get(source)!);
	},
}));
vi.mock("node:child_process", () => ({ spawnSync: vi.fn(), spawn: vi.fn(() => ({ unref: vi.fn() })) }));
const originalPlatform = process.platform;
const success = (stdout = "") => ({ status: 0, stdout, stderr: "", pid: 1, output: [], signal: null });
const failure = (stdout: string) => ({ ...success(stdout), status: 1 });
const spec: WebServiceSpec = {
	kind: "gateway",
	agentDir: "/test/user space/agent",
	invocation: { program: "/test/user space/bin/lc.cmd", args: ["web", "--foreground"], cwd: "/test/user space/agent" },
	environment: { LYSTAR_WEB_SERVICE_VERSION: "0.85.1-lystar.5" },
};

const runtimeSpec: WebServiceSpec = {
	...spec,
	kind: "runtime",
	invocation: {
		program: "/test/user space/bin/lc.cmd",
		args: ["web-runtime", "serve"],
		cwd: "/test/user space/agent",
	},
};

beforeEach(() => {
	files.clear();
	vi.mocked(spawnSync).mockReset();
	vi.mocked(spawnSync).mockReturnValue(success());
});
afterEach(() => {
	Object.defineProperty(process, "platform", { value: originalPlatform });
	vi.restoreAllMocks();
});

describe("platform service lifecycle", () => {
	it("queues a systemd stop before force-killing and waits for the unit to stop", () => {
		Object.defineProperty(process, "platform", { value: "linux" });
		files.set(getWebServiceStatus(spec).servicePath!, "unit");
		let stopRequested = false;
		let killed = false;
		let stopped = false;
		vi.mocked(spawnSync).mockImplementation((command, args) => {
			if (command !== "systemctl") return success();
			if (args?.includes("is-active")) return stopped ? failure("inactive") : success("active");
			if (args?.[1] === "stop" && args.includes("--no-block")) {
				stopRequested = true;
				return success();
			}
			if (args?.[1] === "kill") {
				expect(stopRequested).toBe(true);
				killed = true;
				return success();
			}
			if (args?.[1] === "stop") {
				expect(killed).toBe(true);
				stopped = true;
			}
			return success();
		});

		expect(stopWebService(spec, true).running).toBe(false);
		expect(stopped).toBe(true);
	});

	it("accepts a systemd unit that stops before the force-kill request", () => {
		Object.defineProperty(process, "platform", { value: "linux" });
		files.set(getWebServiceStatus(spec).servicePath!, "unit");
		let stopped = false;
		vi.mocked(spawnSync).mockImplementation((command, args) => {
			if (command === "systemctl" && args?.includes("is-active"))
				return stopped ? failure("inactive") : success("active");
			if (command === "systemctl" && args?.[1] === "stop") stopped = true;
			if (command === "systemctl" && args?.[1] === "kill") return failure("unit has no processes");
			return success();
		});

		expect(stopWebService(spec, true).running).toBe(false);
	});

	it("lets Gateway update helpers outlive a systemd restart without weakening Runtime cleanup", () => {
		Object.defineProperty(process, "platform", { value: "linux" });
		installWebService(spec);
		installWebService(runtimeSpec);

		expect(files.get(getWebServiceStatus(spec).servicePath!)).toContain("KillMode=process");
		expect(files.get(getWebServiceStatus(runtimeSpec).servicePath!)).toContain("KillMode=mixed");
	});

	it("does not mark a loaded macOS LaunchAgent without a PID as running", () => {
		Object.defineProperty(process, "platform", { value: "darwin" });
		const status = getWebServiceStatus(spec);
		expect(status.running).toBe(false);
		expect(status.persistent).toBe(true);
	});

	it("kickstarts an installed but exited macOS LaunchAgent instead of bootstrapping it again", () => {
		Object.defineProperty(process, "platform", { value: "darwin" });
		const path = getWebServiceStatus(spec).servicePath!;
		files.set(path, "plist");
		ensureWebService(spec);
		expect(spawnSync).toHaveBeenCalledWith(
			"/bin/launchctl",
			expect.arrayContaining(["kickstart", expect.stringMatching(/^gui\/\d+\//u)]),
			expect.anything(),
		);
		expect(vi.mocked(spawnSync).mock.calls.some(([, args]) => args?.includes("bootstrap"))).toBe(false);
	});

	it("force-stops a macOS LaunchAgent process before unloading it", () => {
		Object.defineProperty(process, "platform", { value: "darwin" });
		files.set(getWebServiceStatus(runtimeSpec).servicePath!, "plist");
		vi.mocked(spawnSync).mockImplementation((command, args) =>
			command === "launchctl" && args?.[0] === "print" ? success("pid = 4321") : success(),
		);
		const kill = vi.spyOn(process, "kill").mockReturnValue(true);

		stopWebService(runtimeSpec, true);

		expect(kill).toHaveBeenCalledWith(4321, "SIGKILL");
		expect(spawnSync).toHaveBeenCalledWith(
			"/bin/launchctl",
			expect.arrayContaining(["bootout", expect.stringMatching(/^gui\/\d+\//u)]),
			expect.anything(),
		);
	});

	it("installs the macOS Runtime as a user LaunchAgent", () => {
		Object.defineProperty(process, "platform", { value: "darwin" });
		const serviceChild = process.env.LYSTAR_WEB_SERVICE_CHILD;
		delete process.env.LYSTAR_WEB_SERVICE_CHILD;
		try {
			installWebService(runtimeSpec);
			const status = getWebServiceStatus(runtimeSpec);
			expect(status.manager).toBe("launch-agent");
			expect(status.servicePath).toContain("/Library/LaunchAgents/com.lystar.web-runtime");
			const plist = files.get(status.servicePath!);
			expect(plist).not.toContain("<key>UserName</key>");
			expect(plist).not.toContain("<key>AbandonProcessGroup</key>");
			const restartScript = vi
				.mocked(spawnSync)
				.mock.calls.filter(([command]) => command === "/bin/sh")
				.at(-1)?.[1]?.[1];
			expect(restartScript).toContain("bootstrap 'gui/");
			expect(restartScript).toContain(status.servicePath);
		} finally {
			if (serviceChild === undefined) delete process.env.LYSTAR_WEB_SERVICE_CHILD;
			else process.env.LYSTAR_WEB_SERVICE_CHILD = serviceChild;
		}
	});

	it("waits for Windows STOPPED and keeps the current service host when the app service rolls back", () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		files.set("/test/user space/current", "0.85.2-lystar.1\n");
		files.set("/test/user space/versions/0.85.2-lystar.1/lystar-web-service.exe", "new-host");
		files.set("/test/user space/versions/0.85.1-lystar.5/lystar-web-service.exe", "old-version-host");
		files.set("/test/user space/agent/web/services/lystar-web-service.exe", "old-host");
		let stopped = false;
		let queriesAfterStop = 0;
		vi.mocked(spawnSync).mockImplementation((_command, args) => {
			if (args?.[0] === "stop") stopped = true;
			if (args?.[0] === "query") {
				if (!stopped) return success("STATE : 4 RUNNING");
				queriesAfterStop++;
				return success(queriesAfterStop === 1 ? "STATE : 3 STOP_PENDING" : "STATE : 1 STOPPED");
			}
			if (args?.[0] === "config") expect(queriesAfterStop).toBeGreaterThanOrEqual(2);
			return success();
		});
		installWebService(spec);
		expect(files.get("/test/user space/agent/web/services/lystar-web-service-0.85.2-lystar.1.exe")).toBe("new-host");
		expect(files.get("/test/user space/agent/web/services/lystar-web-service.exe")).toBe("old-host");
		expect(files.get(getWebServiceStatus(spec).servicePath!)).toContain("allowChildBreakaway=true");
	});

	it("force-stops the Windows Gateway host without terminating its detached children", () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		let killed = false;
		vi.mocked(spawnSync).mockImplementation((command, args) => {
			if (command === "sc.exe" && args?.[0] === "query")
				return success(killed ? "STATE : 1 STOPPED" : "STATE : 4 RUNNING");
			if (command === "sc.exe" && args?.[0] === "queryex") return success("PID : 4321");
			if (command === "taskkill") killed = true;
			return success();
		});

		stopWebService(spec, true);

		expect(spawnSync).toHaveBeenCalledWith("taskkill", ["/PID", "4321", "/F"], expect.anything());
		expect(killed).toBe(true);
	});

	it("quotes the complete elevated Windows argument string", () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		files.set("/test/user space/versions/0.85.1-lystar.5/lystar-web-service.exe", "host");
		vi.mocked(spawnSync).mockImplementation((command, args) => {
			if (command === "sc.exe" && args?.[0] === "query") return failure("1060");
			if (command === "sc.exe" && args?.[0] === "create") return failure("Access is denied");
			return success();
		});
		installWebService(spec);
		const script = vi
			.mocked(writeFileSync)
			.mock.calls.map(([, value]) => String(value))
			.find((value) => value.includes("Start-Process"));
		expect(script).toContain('create "LYStar Web Gateway"');
		expect(script).not.toContain("$arguments = @(");
	});
});
