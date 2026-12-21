import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createFindTool } from "../src/core/tools/find.ts";
import { createGrepTool } from "../src/core/tools/grep.ts";

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "search output-"));
	writeFileSync(join(cwd, "a file.ts"), "before\nneedle: 1\nafter\nneedle: 2\n");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

it("groups grep matches by file, retaining context but not notices as data", async () => {
	const grep = createGrepTool(cwd);
	const result = await grep.execute("grep", { pattern: "needle", context: 1, limit: 1 });
	expect(result.structuredContent).toEqual({
		files: [
			{
				path: "a file.ts",
				lines: [
					{ line: 1, text: "before", match: false },
					{ line: 2, text: "needle: 1", match: true },
					{ line: 3, text: "after", match: false },
				],
			},
		],
		truncated: true,
	});
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("a file.ts:2: needle: 1") });
	expect((await grep.execute("empty", { pattern: "missing" })).structuredContent).toEqual({
		files: [],
		truncated: false,
	});
});

it("returns relative paths and reports find limits for local and custom backends", async () => {
	const find = createFindTool(cwd);
	expect((await find.execute("find", { pattern: "*.ts" })).structuredContent).toEqual({
		paths: ["a file.ts"],
		truncated: false,
	});
	expect((await find.execute("empty", { pattern: "*.js" })).structuredContent).toEqual({
		paths: [],
		truncated: false,
	});
	const custom = createFindTool(cwd, { operations: { exists: () => true, glob: () => [join(cwd, "a.ts"), "b.ts"] } });
	expect((await custom.execute("limit", { pattern: "*.ts", limit: 1 })).structuredContent).toEqual({
		paths: ["a.ts"],
		truncated: true,
	});
});
