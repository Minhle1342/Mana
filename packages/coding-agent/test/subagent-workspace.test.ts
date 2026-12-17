import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createSubagentWorkspace,
	subagentWorkspaceEnv,
	validateSubagentOwnership,
	verifySubagentWorkspace,
} from "../src/core/subagent-workspace.ts";

let directory: string;
let repo: string;

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], {
		cwd,
		env: subagentWorkspaceEnv(),
		encoding: "utf8",
	}).trim();
}

beforeEach(() => {
	directory = realpathSync(mkdtempSync(join(tmpdir(), "pi workspace tests ")));
	for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, directory);
	repo = join(directory, "source checkout");
	mkdirSync(join(repo, "nested"), { recursive: true });
	git(repo, "init", "-q");
	git(repo, "config", "core.hooksPath", join(directory, "no-hooks"));
	writeFileSync(join(repo, "nested", "tracked.txt"), "base");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

describe("subagent ownership", () => {
	it.each([
		"",
		".",
		"..",
		"a/../b",
		"./a",
		"/root",
		"C:drive",
		"a\\b",
		"a//b",
		"a/",
		"a.",
		"a ",
		"NUL.txt",
		"NUL .txt",
		"CONOUT$",
		"NUL .txt",
		"CONOUT$",
		"LPT²",
		"a/.Git/config",
		"GIT~1/config",
		"a\nb",
	])("rejects %j", (file) => {
		expect(() => validateSubagentOwnership([{ ownedFiles: [file] }])).toThrow("Invalid owned file");
	});

	it("rejects empty declarations, duplicates and ancestor conflicts across peers", () => {
		expect(() => validateSubagentOwnership([{ ownedFiles: [] }])).toThrow("at least one");
		expect(() => validateSubagentOwnership([{ ownedFiles: ["a", "A"] }])).toThrow("Overlapping");
		expect(() => validateSubagentOwnership([{ ownedFiles: ["a/b"] }, { ownedFiles: ["A"] }])).toThrow("Overlapping");
		expect(() => validateSubagentOwnership([{ ownedFiles: ["a/b"] }, {}, { ownedFiles: ["a/c"] }])).not.toThrow();
	});

	it("pins committed HEAD, keeps nested cwd and ignores parent Git redirects", async () => {
		const nested = join(repo, "nested");
		writeFileSync(join(nested, "tracked.txt"), "dirty index");
		git(repo, "add", ".");
		writeFileSync(join(nested, "tracked.txt"), "dirty working tree");
		writeFileSync(join(repo, "parent-only.txt"), "untracked");
		const status = git(repo, "status", "--porcelain");
		vi.stubEnv("GIT_DIR", join(repo, ".git"));
		vi.stubEnv("GIT_WORK_TREE", repo);
		vi.stubEnv("GIT_INDEX_FILE", join(repo, ".git", "index"));
		const [a, b] = await Promise.all([
			createSubagentWorkspace(nested, ["nested/tracked.txt"]),
			createSubagentWorkspace(nested, ["nested/tracked.txt"]),
		]);
		expect(a.root).not.toBe(b.root);
		expect(a.cwd).toBe(join(a.root, "nested"));
		expect(a.baseCommit).toBe(git(repo, "rev-parse", "HEAD"));
		expect(readFileSync(join(a.cwd, "tracked.txt"), "utf8")).toBe("base");
		expect(existsSync(join(a.root, "parent-only.txt"))).toBe(false);
		writeFileSync(join(a.cwd, "tracked.txt"), "child commit");
		git(a.root, "commit", "-qam", "child changes");
		writeFileSync(join(a.root, "untracked.txt"), "keep");
		await verifySubagentWorkspace(a);
		expect(git(repo, "status", "--porcelain")).toBe(status);
		expect(git(a.root, "log", "-1", "--format=%s")).toBe("child changes");
		expect(readFileSync(join(a.root, "untracked.txt"), "utf8")).toBe("keep");
		renameSync(a.root, `${a.root}-moved`);
		mkdirSync(a.cwd, { recursive: true });
		await expect(verifySubagentWorkspace(a)).rejects.toThrow("missing or replaced");
	});

	it("suppresses post-index-change hooks during workspace setup", async () => {
		const hooks = join(directory, "hooks");
		mkdirSync(hooks);
		git(repo, "config", "core.hooksPath", hooks);
		const marker = "hook-ran";
		writeFileSync(join(hooks, "post-index-change"), "#!/bin/sh\necho ran > hook-ran\n", { mode: 0o755 });
		git(repo, "read-tree", "-m", "-u", "HEAD");
		expect(existsSync(join(repo, marker))).toBe(true);

		const workspace = await createSubagentWorkspace(repo, ["nested/tracked.txt"]);
		expect(existsSync(join(workspace.root, marker))).toBe(false);
	});

	it("retains the registered worktree when a checkout filter fails", async () => {
		writeFileSync(join(repo, ".gitattributes"), "nested/tracked.txt filter=fixture\n");
		git(repo, "add", ".gitattributes");
		git(repo, "commit", "-qm", "attributes");
		git(repo, "config", "filter.fixture.smudge", "false");
		git(repo, "config", "filter.fixture.required", "true");
		await expect(createSubagentWorkspace(repo, ["nested/tracked.txt"])).rejects.toThrow(
			/allocation retained[\s\S]*smudge/,
		);
		expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
	});

	it("reports and retains an allocation when a parent-only cwd is absent from HEAD", async () => {
		const untracked = join(repo, "parent-only");
		mkdirSync(untracked);
		await expect(createSubagentWorkspace(untracked, ["nested/tracked.txt"])).rejects.toThrow(
			"allocation retained at",
		);
		expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
	});
});
