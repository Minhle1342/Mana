import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ToolSummaryComponent } from "../src/modes/interactive/components/tool-summary.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function click(x: number, button: TuiMouseEvent["button"] = "left"): TuiMouseEvent {
	return {
		type: "click",
		button,
		x,
		y: 0,
		screenX: x,
		screenY: 0,
		width: 100,
		height: 1,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

describe("tool summary", () => {
	beforeAll(() => initTheme("dark"));

	it("renders zero or one line with separate labels and fallback names", () => {
		const summary = new ToolSummaryComponent(() => {});
		expect(summary.render(120)).toEqual([]);
		summary.setCounts([
			{ name: "read", count: 2 },
			{ name: "edit", count: 1 },
			{ name: "write", count: 3 },
			{ name: "custom", count: 2 },
		]);
		expect(stripAnsi(summary.render(120).join("\n"))).toBe(
			" read 2 files, edited a file, wrote 3 files, used custom 2 times",
		);
		summary.setVisible(false);
		expect(summary.render(120)).toEqual([]);
	});

	it("maps click columns using terminal cells and ignores padding and separators", () => {
		const toggle = vi.fn();
		const summary = new ToolSummaryComponent(toggle, 1);
		summary.setCounts([
			{ name: "工具", count: 1 },
			{ name: "bash", count: 1 },
		]);
		summary.render(120);
		summary.handleMouse(click(0));
		summary.handleMouse(click(10));
		summary.handleMouse(click(11));
		expect(toggle).not.toHaveBeenCalled();
		summary.handleMouse(click(7));
		summary.handleMouse(click(12));
		expect(toggle.mock.calls.flat()).toEqual(["工具", "bash"]);
		summary.handleMouse(click(12, "right"));
		expect(toggle).toHaveBeenCalledTimes(2);
	});

	it("replaces the summary with a clickable hint for the expanded tool and restores counts on contract", () => {
		let expandedTool: string | undefined;
		const toggle = vi.fn((name: string) => {
			expandedTool = expandedTool === name ? undefined : name;
		});
		const summary = new ToolSummaryComponent(toggle, 1, () => expandedTool);
		summary.setCounts([
			{ name: "read", count: 2 },
			{ name: "bash", count: 1 },
		]);
		expect(stripAnsi(summary.render(120)[0])).toBe(" read 2 files, ran a command");
		summary.handleMouse(click(16));
		expect(stripAnsi(summary.render(120)[0])).toBe(" Click again to contract!");
		summary.handleMouse(click(22));
		expect(toggle.mock.calls.flat()).toEqual(["bash", "bash"]);
		expect(stripAnsi(summary.render(120)[0])).toBe(" read 2 files, ran a command");
		summary.handleMouse(click(2));
		summary.render(10);
		summary.handleMouse(click(8));
		expect(toggle).toHaveBeenCalledTimes(3);
		expect(expandedTool).toBe("read");
	});

	it("never makes the clipped ellipsis a click target and updates on resize/padding/theme", () => {
		const toggle = vi.fn();
		const summary = new ToolSummaryComponent(toggle);
		summary.setCounts([
			{ name: "read", count: 2 },
			{ name: "bash", count: 2 },
		]);
		const line = summary.render(10)[0];
		expect(visibleWidth(line)).toBeLessThanOrEqual(10);
		summary.handleMouse(click(8));
		expect(toggle).not.toHaveBeenCalled();
		summary.setOutputPad(0);
		initTheme("light");
		summary.invalidate();
		expect(stripAnsi(summary.render(120)[0])).toBe("read 2 files, ran 2 commands");
		summary.handleMouse(click(14));
		expect(toggle).toHaveBeenCalledWith("bash");
		initTheme("dark");
	});
});
