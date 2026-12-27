// Limit burst allocations across browser connections, without queuing stop, release or UI responses.
import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";

const GiB = 1024 ** 3;
const capacity = totalmem();
const low = Math.min(4 * GiB, capacity / 10);
const tight = Math.min(8 * GiB, capacity / 5);
const cautious = Math.min(12 * GiB, capacity / 4);

type Pressure = "normal" | "conserve" | "pause" | "critical";

/** A saturated lane holds only bounded closures, not another agent or subprocess. */
export class ResourceLane {
	private tail: Promise<void> = Promise.resolve();
	private count = 0;

	get busy(): boolean {
		return this.count > 0;
	}

	run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (this.count >= 32) return Promise.reject(resourceBusy());
		this.count++;
		const result = this.tail.then(() => {
			signal?.throwIfAborted();
			return work();
		});
		this.tail = result.then(
			() => {
				this.count--;
			},
			() => {
				this.count--;
			},
		);
		return result;
	}
}

function resourceBusy(): Error {
	return Object.assign(new Error("运行资源紧张，请稍后重试"), { code: "runtime_busy", retryable: true });
}

async function samplePressure(): Promise<Pressure> {
	let available = freemem();
	if (process.platform === "linux") {
		// MemFree excludes reclaimable page cache. MemAvailable is a better admission signal.
		const info = await readFile("/proc/meminfo", "utf8").catch(() => "");
		const match = /^MemAvailable:\s+(\d+)/mu.exec(info);
		if (match) available = Number(match[1]) * 1024;
	}
	const rss = process.memoryUsage.rss();
	if (available < low || rss >= 3.5 * GiB) return "critical";
	if (available < tight || rss >= 3 * GiB) return "pause";
	if (available < cautious || rss >= 2 * GiB) return "conserve";
	return "normal";
}

export class RuntimeBudget {
	private readonly agents = new ResourceLane();
	private readonly stats = new ResourceLane();
	private readonly releaseCaches: () => void;
	private sample?: Promise<Pressure>;
	private expires = 0;
	private nextTrim = 0;
	private closed = false;

	constructor(releaseCaches: () => void) {
		this.releaseCaches = releaseCaches;
	}

	private pressure(): Promise<Pressure> {
		if (!this.sample || performance.now() >= this.expires) {
			this.expires = performance.now() + 1000;
			this.sample = samplePressure().then((pressure) => {
				if (!this.closed && pressure !== "normal" && performance.now() >= this.nextTrim) {
					this.nextTrim = performance.now() + 30_000;
					this.releaseCaches();
				}
				return pressure;
			});
		}
		return this.sample;
	}

	async maintain(): Promise<boolean> {
		return (await this.pressure()) !== "normal";
	}

	async allowWarmup(): Promise<boolean> {
		return !this.closed && !this.agents.busy && (await this.pressure()) === "normal";
	}

	async allowBackground(): Promise<boolean> {
		const pressure = await this.pressure();
		return !this.closed && (pressure === "normal" || pressure === "conserve");
	}

	open<T>(work: () => Promise<T>): Promise<T> {
		return this.agents.run(async () => {
			if ((await this.pressure()) === "critical" || this.closed) throw resourceBusy();
			try {
				return await work();
			} finally {
				// Restoration can allocate hundreds of MiB within one sample interval.
				this.expires = 0;
			}
		});
	}

	git<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
		return this.stats.run(async () => {
			if (!(await this.allowBackground())) throw resourceBusy();
			signal.throwIfAborted();
			return work();
		}, signal);
	}

	close(): void {
		this.closed = true;
	}
}
