// The active task's child counts; no control operation is exposed by this component.
import { type Component, type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth } from "@earendil-works/pi-tui";
import type { ChildSummary } from "../../../core/durable/manager.ts";
import { theme } from "../theme/theme.ts";

/** An empty task has no row; only successful latest requests contribute to the done count. */
export function subagentStatusLine(children: readonly ChildSummary[]): string {
	if (!children.length) return "";
	const working = children.filter((child) => child.state === "working").length;
	if (working) return `${working} subagent(s) working`;
	return `${children.filter((child) => child.state === "answered").length}/${children.length} subagent(s) done`;
}

/** A click opens a navigation-only selector; it cannot mutate any child. */
export class SubagentStatus implements Component {
	private children: readonly ChildSummary[] = [];
	private readonly open: () => void;
	constructor(open: () => void) {
		this.open = open;
	}
	setChildren(children: readonly ChildSummary[]): void {
		this.children = children;
	}
	invalidate(): void {}
	render(width: number): string[] {
		const line = subagentStatusLine(this.children);
		if (!line) return [];
		const done = this.children.every((child) => child.state === "answered");
		return [truncateToWidth(theme.fg(done ? "success" : "muted", line), width)];
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.children.length && event.type === "click" && event.button === "left") {
			this.open();
			return { handled: true };
		}
		return undefined;
	}
}
