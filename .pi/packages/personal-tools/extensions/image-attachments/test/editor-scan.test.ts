import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { extractImagePaths } from "../editor-scan.ts";

const CWD = String.raw`C:\repo`;

describe("extractImagePaths", () => {
	test("detects a plain clipboard temp path", () => {
		const raw = String.raw`C:\Users\x\AppData\Local\Temp\pi-clipboard-abc.png`;
		const found = extractImagePaths(`please see ${raw} thanks`, CWD);
		assert.equal(found.length, 1);
		assert.equal(found[0]!.raw, raw);
		assert.equal(found[0]!.filePath, raw);
	});

	test("detects a double-quoted path with spaces", () => {
		const found = extractImagePaths(String.raw`look at "C:\My Photos\a b.png" now`, CWD);
		assert.equal(found.length, 1);
		assert.equal(found[0]!.filePath, String.raw`C:\My Photos\a b.png`);
	});

	test("detects a backslash-escaped space path", () => {
		const found = extractImagePaths(String.raw`C:\My\ Photos\a.png`, CWD);
		assert.equal(found.length, 1);
		assert.equal(found[0]!.filePath, String.raw`C:\My Photos\a.png`);
	});

	test("resolves relative paths against cwd", () => {
		const found = extractImagePaths("shots/a.png", CWD);
		assert.equal(found.length, 1);
		assert.equal(found[0]!.filePath, String.raw`C:\repo\shots\a.png`);
	});

	test("ignores non-images and records both positions without consuming punctuation", () => {
		const found = extractImagePaths("notes.txt shots/a.png, shots/a.png.", CWD);
		assert.deepEqual(found.map(({ start, raw }) => [start, raw]), [
			[10, "shots/a.png"],
			[23, "shots/a.png"],
		]);
	});
});
