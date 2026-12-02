// The transcript-wide contract line: one clickable label per tool name, counted over the synced items.
import { Container, MouseRegion, Text } from "@earendil-works/pi-tui";
import { type ToolSummary, usedTool } from "../../runtime/tool-summary.ts";
import type { MessageContext } from "./messages.ts";

export type ToolSummaryCount = { readonly name: string; readonly count: number };

/** One line summarizing tool calls; clicking a label opens that tool's cards. */
export class ToolSummaryComponent extends Container {
	private readonly ctx: MessageContext;
	private readonly summaries: ReadonlyMap<string, ToolSummary>;
	private readonly counts: readonly ToolSummaryCount[];
	private readonly onOpen: (name: string) => void;
	private themeVersion: number;
	private columns: { start: number; end: number; name: string }[] = [];

	constructor(
		ctx: MessageContext,
		counts: readonly ToolSummaryCount[],
		summaries: ReadonlyMap<string, ToolSummary>,
		onOpen: (name: string) => void,
	) {
		super();
		this.ctx = ctx;
		this.counts = counts;
		this.summaries = summaries;
		this.onOpen = onOpen;
		this.themeVersion = ctx.theme.version;
		this.build();
	}

	override render(width: number): readonly string[] {
		if (this.themeVersion !== this.ctx.theme.version) {
			this.themeVersion = this.ctx.theme.version;
			this.build();
		}
		return super.render(width);
	}

	private build(): void {
		this.clear();
		this.columns = [];
		const theme = this.ctx.theme.current;
		const pad = this.ctx.outputPad ?? 1;
		const parts: string[] = [];
		let column = 0;
		this.counts.forEach(({ name, count }, index) => {
			if (index > 0) {
				parts.push(theme.fg("muted", ", "));
				column += 2;
			}
			const label = (this.summaries.get(name) ?? usedTool(name))(count);
			const start = column;
			parts.push(theme.fg("accent", label));
			column += label.length;
			this.columns.push({ start, end: column, name });
		});
		const line = new Text(parts.join(""), pad, 0);
		this.addChild(
			new MouseRegion(line, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				const at = event.x - pad;
				const hit = this.columns.find(({ start, end }) => at >= start && at < end);
				if (!hit) return undefined;
				this.onOpen(hit.name);
				this.ctx.requestRender();
				return { handled: true };
			}),
		);
	}
}
