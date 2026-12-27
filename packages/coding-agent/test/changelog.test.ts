import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	type ChangelogEntry,
	compareVersions,
	getFullChangelogMarkdown,
	getNewEntries,
	normalizeChangelogLinks,
	parseChangelog,
} from "../src/utils/changelog.ts";

const cleanups: string[] = [];

afterEach(() => {
	for (const directory of cleanups.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const entry: ChangelogEntry = {
	major: 0,
	minor: 79,
	patch: 0,
	content: "",
};

describe("normalizeChangelogLinks", () => {
	test("loads every packaged entry and pins its relative links", () => {
		const directory = mkdtempSync(join(tmpdir(), "lystar-changelog-"));
		cleanups.push(directory);
		const changelogPath = join(directory, "CHANGELOG.md");
		writeFileSync(changelogPath, "# Changelog\n\n## [1.2.3]\n\n[Docs](docs/test.md)\n\n## 1.2.2\n\nOlder entry\n");

		const markdown = getFullChangelogMarkdown(changelogPath);
		expect(markdown).toContain("https://github.com/earendil-works/pi/blob/v1.2.3/packages/coding-agent/docs/test.md");
		expect(markdown).toContain("## 1.2.2");
		expect(getFullChangelogMarkdown(join(directory, "missing.md"))).toBe("没有更新记录。");
	});

	test("rewrites package-relative changelog links to tag-pinned GitHub source links", () => {
		const markdown = [
			"[Project Trust](README.md#project-trust)",
			"[Extensions](docs/extensions.md#project_trust)",
			"[Examples](examples/extensions/)",
			"[Root README](../../README.md#supply-chain-hardening)",
		].join("\n");

		expect(normalizeChangelogLinks(markdown, entry)).toBe(
			[
				"[Project Trust](https://github.com/earendil-works/pi/blob/v0.79.0/packages/coding-agent/README.md#project-trust)",
				"[Extensions](https://github.com/earendil-works/pi/blob/v0.79.0/packages/coding-agent/docs/extensions.md#project_trust)",
				"[Examples](https://github.com/earendil-works/pi/tree/v0.79.0/packages/coding-agent/examples/extensions/)",
				"[Root README](https://github.com/earendil-works/pi/blob/v0.79.0/README.md#supply-chain-hardening)",
			].join("\n"),
		);
	});

	test("canonicalizes old repository URLs without changing external links", () => {
		const markdown = [
			"[#5167](https://github.com/earendil-works/pi-mono/pull/5167)",
			"[#4163](https://github.com/badlogic/pi-mono/issues/4163)",
			"[Agent README](https://github.com/badlogic/pi-mono/blob/main/packages/agent/README.md)",
			"[External](https://example.com/docs)",
			"[Local anchor](#settings)",
		].join("\n");

		expect(normalizeChangelogLinks(markdown, "0.79.0")).toBe(
			[
				"[#5167](https://github.com/earendil-works/pi/pull/5167)",
				"[#4163](https://github.com/earendil-works/pi/issues/4163)",
				"[Agent README](https://github.com/earendil-works/pi/blob/v0.79.0/packages/agent/README.md)",
				"[External](https://example.com/docs)",
				"[Local anchor](#settings)",
			].join("\n"),
		);
	});

	test("parses and compares LYStar product revisions after the upstream version", () => {
		const directory = mkdtempSync(join(tmpdir(), "lystar-changelog-"));
		cleanups.push(directory);
		const changelogPath = join(directory, "CHANGELOG.md");
		writeFileSync(
			changelogPath,
			[
				"# Changelog",
				"",
				"## [0.84.2-lystar.2] - 2026-08-24",
				"",
				"Second product revision",
				"",
				"## [0.84.2-lystar.1] - 2026-08-23",
				"",
				"First product revision",
				"",
				"## [0.84.2] - 2026-08-14",
				"",
				"Upstream release",
			].join("\n"),
		);

		const entries = parseChangelog(changelogPath);
		expect(entries[0]).toMatchObject({ major: 0, minor: 84, patch: 2, qualifier: "lystar.2" });
		expect(compareVersions(entries[0], entries[1])).toBeGreaterThan(0);
		expect(compareVersions(entries[1], entries[2])).toBeGreaterThan(0);
		expect(getNewEntries(entries, "0.84.2-lystar.1")).toEqual([entries[0]]);
	});
});

describe("getNewEntries", () => {
	const entries: ChangelogEntry[] = [
		{ major: 0, minor: 1, patch: 5, content: "0.1.5" },
		{ major: 0, minor: 1, patch: 4, content: "0.1.4" },
	];
	const newContent = (lastVersion: string) => getNewEntries(entries, lastVersion)?.map((e) => e.content);

	// #11703
	test("ignores prerelease and build suffixes of the last seen version", () => {
		expect(newContent("0.1.5-20261020.7")).toEqual([]);
		expect(newContent("0.1.5+build.3")).toEqual([]);
		expect(newContent("0.1.4-beta.1")).toEqual(["0.1.5"]);
	});

	test("compares release versions numerically", () => {
		expect(newContent("0.1.5")).toEqual([]);
		expect(newContent("0.1.3")).toEqual(["0.1.5", "0.1.4"]);
		expect(getNewEntries([{ major: 0, minor: 10, patch: 0, content: "0.10.0" }], "0.9.0")?.length).toBe(1);
	});

	test("returns undefined for a last seen version without major.minor.patch", () => {
		expect(newContent("latest")).toBeUndefined();
		expect(newContent("0.1")).toBeUndefined();
		expect(newContent("")).toBeUndefined();
	});
});

describe("parseChangelog", () => {
	// Runs in the TUI (startup notes, /changelog), where a direct write draws over the screen (#11264).
	test("returns no entries for an unreadable changelog without printing", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-changelog-"));
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// A directory exists but cannot be read as a file (EISDIR).
			expect(parseChangelog(dir)).toEqual([]);
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
