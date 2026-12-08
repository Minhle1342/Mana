import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { ToolRunningComponent } from "../src/modes/interactive/components/tool-running.ts";
import { toolLabel } from "../src/modes/interactive/components/tool-summary.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("running tools", () => {
	beforeAll(() => initTheme("dark"));

	it("renders no line without calls", () => {
		expect(new ToolRunningComponent().render(120)).toEqual([]);
	});

	it.each([1, 2])("renders %i running bash calls", (count) => {
		const running = new ToolRunningComponent();
		running.setCounts([{ name: "bash", count }]);
		expect(running.render(120).map(stripAnsi)).toEqual([
			count === 1 ? " Running a command..." : " Running 2 commands...",
		]);
	});

	it("combines tool names on one line and truncates to fit", () => {
		const running = new ToolRunningComponent();
		running.setCounts([
			{ name: "read", count: 1 },
			{ name: "bash", count: 1 },
		]);
		expect(running.render(120).map(stripAnsi)).toEqual([" Reading a file, running a command..."]);
		const [line] = running.render(10);
		expect(stripAnsi(line)).toMatch(/…$/);
		expect(visibleWidth(line)).toBeLessThanOrEqual(10);
		expect(running.render(2)).toEqual([]);
	});

	it.each([
		["read", 1, "read a file"],
		["bash", 2, "ran 2 commands"],
		["edit", 1, "edited a file"],
		["write", 2, "wrote 2 files"],
		["custom", 2, "used custom 2 times"],
	])("preserves the completed label for %s × %i", (name, count, label) => {
		expect(toolLabel(name, count, false)).toBe(label);
	});
});
