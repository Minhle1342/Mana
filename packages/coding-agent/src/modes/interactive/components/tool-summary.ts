import {
	type Component,
	sliceByColumn,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

/** A count of top-level calls sharing one tool name. */
export interface ToolSummaryCount {
	name: string;
	count: number;
}

/** One physical transcript line with cell-based click targets for each tool group. */
export class ToolSummaryComponent implements Component {
	private counts: readonly ToolSummaryCount[] = [];
	private columns: { start: number; end: number; name: string }[] = [];
	private outputPad: number;
	private onToggle: (name: string) => void;
	private shown = true;
	private getExpandedTool?: () => string | undefined;

	constructor(onToggle: (name: string) => void, outputPad = 1, getExpandedTool?: () => string | undefined) {
		this.onToggle = onToggle;
		this.outputPad = outputPad;
		this.getExpandedTool = getExpandedTool;
	}

	setCounts(counts: readonly ToolSummaryCount[]): void {
		this.counts = counts;
		this.columns = [];
	}

	setVisible(shown: boolean): void {
		this.shown = shown;
		this.columns = [];
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.columns = [];
	}

	invalidate(): void {
		this.columns = [];
	}

	render(width: number): string[] {
		this.columns = [];
		if (!this.shown || this.counts.length === 0 || width <= this.outputPad * 2) return [];
		let text = "";
		const expandedTool = this.getExpandedTool?.();
		for (const { name, count } of this.counts) {
			if (expandedTool !== undefined && name !== expandedTool) continue;
			if (text) text += ", ";
			const start = visibleWidth(text);
			let label: string;
			if (expandedTool !== undefined) label = "Click again to contract!";
			else
				switch (name) {
					case "read":
						label = count === 1 ? "read a file" : `read ${count} files`;
						break;
					case "bash":
						label = count === 1 ? "ran a command" : `ran ${count} commands`;
						break;
					case "edit":
						label = count === 1 ? "edited a file" : `edited ${count} files`;
						break;
					case "write":
						label = count === 1 ? "wrote a file" : `wrote ${count} files`;
						break;
					default:
						label = count === 1 ? `used ${name}` : `used ${name} ${count} times`;
				}
			text += label;
			this.columns.push({ start: start + this.outputPad, end: visibleWidth(text) + this.outputPad, name });
		}
		const available = width - this.outputPad * 2;
		const clipped = visibleWidth(text) > available;
		const shownText = truncateToWidth(text, available, "…");
		const contentWidth = clipped
			? visibleWidth(sliceByColumn(shownText, 0, Math.max(0, available - 1), true))
			: visibleWidth(shownText);
		const end = this.outputPad + contentWidth;
		this.columns = this.columns
			.filter((column) => column.start < end)
			.map((column) => ({ ...column, end: Math.min(column.end, end) }));
		return [" ".repeat(this.outputPad) + theme.fg("accent", shownText)];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
		const hit = this.columns.find(({ start, end }) => event.x >= start && event.x < end);
		if (!hit) return undefined;
		this.onToggle(hit.name);
		return { handled: true };
	}
}
