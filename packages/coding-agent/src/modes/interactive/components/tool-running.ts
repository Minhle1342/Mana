import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { type ToolSummaryCount, toolLabel } from "./tool-summary.ts";

/** A transient transcript line for tools that are still running. */
export class ToolRunningComponent implements Component {
	private counts: readonly ToolSummaryCount[] = [];
	private outputPad: number;

	constructor(outputPad = 1) {
		this.outputPad = outputPad;
	}

	setCounts(counts: readonly ToolSummaryCount[]): void {
		this.counts = counts;
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const available = width - this.outputPad * 2;
		if (!this.counts.length || available <= 0) return [];
		const labels = this.counts.map(({ name, count }) => toolLabel(name, count, true)).join(", ");
		const text = `${labels.charAt(0).toUpperCase()}${labels.slice(1)}...`;
		return [" ".repeat(this.outputPad) + theme.fg("accent", truncateToWidth(text, available, "…"))];
	}
}
