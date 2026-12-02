import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "./tool-execution.ts";

/** Hides a tool card without replacing its live renderer or execution state. */
export class ContractToolExecutionComponent extends ToolExecutionComponent {
	private contractHidden = false;

	setContractHidden(hidden: boolean): void {
		this.contractHidden = hidden;
	}

	override render(width: number): readonly string[] {
		return this.contractHidden ? [] : super.render(width);
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<ToolExecutionComponent["handleMouse"]> {
		return this.contractHidden ? undefined : super.handleMouse(event);
	}
}
