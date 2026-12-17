import {
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { TOOL_CONTRACT_HINT, type ToolSummaryCount, toolLabel } from "./tool-summary.ts";

type RunningToolTarget = { name: string; toggle: () => void; isExpanded: () => boolean };

/** A transient transcript line for tools that are still running. */
export class ToolRunningComponent implements Component {
	private counts: readonly ToolSummaryCount[] = [];
	private outputPad: number;
	private target?: RunningToolTarget;
	private columns?: { start: number; end: number };

	constructor(outputPad = 1, target?: RunningToolTarget) {
		this.outputPad = outputPad;
		this.target = target;
	}

	setCounts(counts: readonly ToolSummaryCount[]): void {
		this.counts = counts;
		this.invalidate();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.invalidate();
	}

	invalidate(): void {
		this.columns = undefined;
	}

	render(width: number): string[] {
		this.columns = undefined;
		const available = width - this.outputPad * 2;
		if (!this.counts.length || available <= 0) return [];
		const labels = this.counts.map(({ name, count }) => toolLabel(name, count, true));
		const index = this.counts.findIndex(({ name }) => name === this.target?.name);
		if (index >= 0 && this.target?.isExpanded()) labels[index] = TOOL_CONTRACT_HINT;
		const joined = labels.join(", ");
		const suffix = labels.at(-1) === TOOL_CONTRACT_HINT ? "" : "...";
		const text = `${joined.charAt(0).toUpperCase()}${joined.slice(1)}${suffix}`;
		const shown = truncateToWidth(text, available, "…");
		if (index >= 0) {
			const start = this.outputPad + (index ? visibleWidth(labels.slice(0, index).join(", ") + ", ") : 0);
			const shownLabelWidth = visibleWidth(shown) - (visibleWidth(text) > available ? 1 : 0);
			const end = Math.min(start + visibleWidth(labels[index]), this.outputPad + shownLabelWidth);
			if (end > start) this.columns = { start, end };
		}
		return [" ".repeat(this.outputPad) + theme.fg("accent", shown)];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const columns = this.columns;
		if (!columns || event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
		if (event.x < columns.start || event.x >= columns.end) return undefined;
		this.target?.toggle();
		return { handled: true };
	}
}
