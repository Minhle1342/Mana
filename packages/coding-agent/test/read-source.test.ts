import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReadTool } from "../src/core/tools/read.ts";

const source = `export const answer = () => 42;
class A {
  run() {
    return "}"; // not the end
  }
}
class B { run() { return false; } }`;

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "read source-"));
	writeFileSync(join(cwd, "example.ts"), source);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe("read source", () => {
	it("returns exact declarations and qualified members with original line ranges", async () => {
		const read = createReadTool(cwd);
		const result = await read.execute("read", { path: "example.ts", symbols: ["answer", "A.run"] });
		expect(result.structuredContent).toBe(
			`[answer, lines 1-1]\nexport const answer = () => 42;\n\n[A.run, lines 3-5]\nrun() {\n    return "}"; // not the end\n  }`,
		);
		const both = await read.execute("read", { path: "example.ts", symbol: "run" });
		expect(both.structuredContent).toContain("B.run, lines 7-7");
		expect(both.structuredContent).toContain("A.run, lines 3-5");
	});

	it("reports missing names and incompatible selectors instead of returning unrelated content", async () => {
		const read = createReadTool(cwd);
		const path = "example.ts";
		await expect(read.execute("read", { path, symbols: ["A", "missing"] })).rejects.toThrow("missing");
		await expect(read.execute("read", { path, symbol: "A", offset: 1 })).rejects.toThrow("offset");
		await expect(read.execute("read", { path, symbol: "A", symbols: ["B"] })).rejects.toThrow("either");
	});

	it("reads a deleted file at a revision from a subdirectory without touching the working tree", async () => {
		const git = (...args: string[]) => execFileSync("git", args, { cwd });
		git("init", "-q");
		git("add", "example.ts");
		git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "fixture");
		rmSync(join(cwd, "example.ts"));
		mkdirSync(join(cwd, "subdir"));
		const read = createReadTool(join(cwd, "subdir"));
		const args = { path: "../example.ts", ref: "HEAD" };
		const result = await read.execute("read", { ...args, symbol: "answer" });
		expect(result.structuredContent).toContain("=> 42;");
		expect((await read.execute("read", { ...args, offset: 7 })).structuredContent).toBe(
			"class B { run() { return false; } }",
		);
		await expect(read.execute("read", { ...args, ref: "--help" })).rejects.toThrow("Invalid Git ref");
		await expect(read.execute("read", { path: args.path })).rejects.toThrow(/ENOENT/);
	});

	it("does not use local Git behind a remote read adapter", async () => {
		const read = createReadTool(cwd, {
			operations: { access: async () => {}, readFile: async () => Buffer.from(source) },
		});
		await expect(read.execute("read", { path: "example.ts", ref: "HEAD" })).rejects.toThrow("local read backend");
	});
});
