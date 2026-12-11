import { createHash } from "node:crypto";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { renderStartupScene } from "../src/modes/interactive/components/startup-scene.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const BRAILLE_OR_SPACE = /^[\u2800-\u28ff ]+$/;

describe("renderStartupScene", () => {
	it("returns the requested number of rows and cells", () => {
		const lines = renderStartupScene(80, 12, 0);
		expect(lines).toHaveLength(12);
		for (const line of lines) expect(line).toHaveLength(80);
	});

	it("draws only braille glyphs and spaces", () => {
		for (const line of renderStartupScene(60, 10, 250)) expect(line).toMatch(BRAILLE_OR_SPACE);
	});

	it("is deterministic for the same size and time", () => {
		expect(renderStartupScene(80, 12, 500)).toEqual(renderStartupScene(80, 12, 500));
	});

	it("changes over time", () => {
		expect(renderStartupScene(80, 12, 0)).not.toEqual(renderStartupScene(80, 12, 1000));
	});

	it("keeps a short wide header band sparse", () => {
		const columns = 78;
		const rows = 5;
		const ink = renderStartupScene(columns, rows, 0)
			.join("")
			.split("")
			.filter((char) => char !== " ").length;
		expect(ink / (columns * rows * 8)).toBeLessThan(0.25);
	});

	it("does not throw for degenerate sizes", () => {
		expect(renderStartupScene(5, 3, 0)).toHaveLength(3);
	});

	it("keeps grid output identical to the pre-sunset capture", () => {
		const hash = (lines: string[]) => createHash("sha256").update(JSON.stringify(lines)).digest("hex");
		expect(hash(renderStartupScene(40, 6, 0))).toBe(
			"f8d357030e8cab8520a34da0c8b560581e496da1aa69b19178a23285dbcb3aba",
		);
		expect(hash(renderStartupScene(80, 10, 1234))).toBe(
			"bf8a78024da99933c83ef16edac9095fc8b29fcd4739aaf562403d5167e78a6d",
		);
		expect(renderStartupScene(40, 6, 0)).toEqual(renderStartupScene(40, 6, 0, "grid"));
	});
});

describe("renderStartupScene sunset theme", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("returns colored lines matching the requested size", () => {
		const lines = renderStartupScene(80, 12, 0, "sunset");
		expect(lines).toHaveLength(12);
		for (const line of lines) {
			expect(visibleWidth(line)).toBe(80);
			expect(line).toContain("\x1b[");
		}
	});

	it("is deterministic and changes over time", () => {
		expect(renderStartupScene(80, 12, 500, "sunset")).toEqual(renderStartupScene(80, 12, 500, "sunset"));
		expect(renderStartupScene(80, 12, 0, "sunset")).not.toEqual(renderStartupScene(80, 12, 5000, "sunset"));
	});

	it("differs from the grid scene and tolerates degenerate sizes", () => {
		expect(renderStartupScene(80, 12, 0, "sunset")).not.toEqual(renderStartupScene(80, 12, 0, "grid"));
		expect(renderStartupScene(5, 3, 0, "sunset")).toHaveLength(3);
		for (const line of renderStartupScene(5, 3, 0, "sunset")) expect(visibleWidth(line)).toBeLessThanOrEqual(5);
	});
});
