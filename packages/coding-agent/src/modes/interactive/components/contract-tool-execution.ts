import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "./tool-execution.ts";
import type { ToolSummaryComponent } from "./tool-summary.ts";

/** Hides a tool card without replacing its live renderer or execution state. */
export class ContractToolExecutionComponent extends ToolExecutionComponent {
	private contractHidden = false;
	private summary?: ToolSummaryComponent;
	private cardRows = 0;

	setSummary(summary?: ToolSummaryComponent): void {
		this.summary = summary;
	}

	setContractHidden(hidden: boolean): void {
		this.contractHidden = hidden;
	}

	override render(width: number): readonly string[] {
		if (this.contractHidden) return [];
		const lines = super.render(width);
		this.cardRows = lines.length;
		return this.summary ? [...lines, ...this.summary.render(width, true)] : lines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<ToolExecutionComponent["handleMouse"]> {
		if (!this.contractHidden && event.y === this.cardRows && this.summary) {
			const result = this.summary.handleMouse({ ...event, y: 0 }, true);
			if (!result?.handled) return undefined;
			return {
				handled: true,
				target: {
					component: this,
					originX: event.screenX - event.x,
					originY: event.screenY - event.y,
					width: event.width,
					height: event.height,
				},
			};
		}
		return this.contractHidden ? undefined : super.handleMouse(event);
	}
}
