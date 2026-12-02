import type { Container } from "@earendil-works/pi-tui";
import type { ContractToolExecutionComponent } from "./contract-tool-execution.ts";
import { ToolSummaryComponent } from "./tool-summary.ts";

/** Owns the contract view of the tools currently attached to one transcript. */
export class ToolContract {
	private calls = new Map<string, { name: string; turn: string; component: ContractToolExecutionComponent }>();
	private counts = new Map<string, number>();
	private turn = "";
	private openGroups = new Map<string, Set<string>>();
	private summaries: ToolSummaryComponent[] = [];
	private container: Container;
	private changed: () => void;
	private contract: boolean;
	private expanded: boolean;
	private outputPad: number;

	constructor(container: Container, changed: () => void, contract: boolean, expanded: boolean, outputPad: number) {
		this.container = container;
		this.changed = changed;
		this.contract = contract;
		this.expanded = expanded;
		this.outputPad = outputPad;
	}

	get(id: string): ContractToolExecutionComponent | undefined {
		return this.calls.get(id)?.component;
	}

	/**
	 * Consume the calls since the previous summary, for the next assistant turn to render above its first
	 * thinking block. Undefined while nothing new has run, so the turn shows no empty line.
	 */
	summary(): ToolSummaryComponent | undefined {
		if (this.counts.size === 0) return undefined;
		const turn = this.turn;
		const summary = new ToolSummaryComponent(
			(name) => this.toggleGroup(turn, name),
			this.outputPad,
			() => this.openGroups.get(turn)?.values().next().value,
		);
		summary.setCounts([...this.counts].map(([name, count]) => ({ name, count })));
		this.resetCounts();
		summary.setVisible(this.contract && !this.expanded);
		this.summaries.push(summary);
		return summary;
	}

	add(id: string, name: string, component: ContractToolExecutionComponent): void {
		// The first call identifies this summary's group across transcript rebuilds.
		if (this.counts.size === 0) this.turn = id;
		this.calls.set(id, { name, turn: this.turn, component });
		this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
		this.container.addChild(component);
		this.apply(this.turn, name, component);
	}

	setView(contract: boolean, expanded: boolean): void {
		this.contract = contract;
		this.expanded = expanded;
		for (const summary of this.summaries) summary.setVisible(contract && !expanded);
		for (const { turn, name, component } of this.calls.values()) this.apply(turn, name, component);
		this.changed();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		for (const summary of this.summaries) summary.setOutputPad(outputPad);
	}

	/** Release the old transcript while retaining its group choices for a rebuild. */
	clear(): void {
		this.calls.clear();
		this.counts.clear();
		this.turn = "";
		this.summaries = [];
	}

	/** A new user turn counts its own tools from zero; used on replay too, so summaries stay per task. */
	resetCounts(): void {
		this.counts.clear();
		this.turn = "";
	}

	/** A live user turn also closes every group, collapsing cards opened by the previous task. */
	startUserTurn(): void {
		this.resetCounts();
		this.openGroups.clear();
		for (const { turn, name, component } of this.calls.values()) this.apply(turn, name, component);
		this.changed();
	}

	/** Session, tab and branch changes start with every group closed. */
	resetGroups(): void {
		this.openGroups.clear();
	}

	/** Run only after a complete replay, since compaction can append history in two batches. */
	pruneGroups(): void {
		const calls = [...this.calls.values()];
		for (const [turn, names] of this.openGroups) {
			for (const name of names) {
				if (!calls.some((call) => call.turn === turn && call.name === name)) names.delete(name);
			}
			if (names.size === 0) this.openGroups.delete(turn);
		}
	}

	private toggleGroup(turn: string, name: string): void {
		let names = this.openGroups.get(turn);
		if (!names) {
			names = new Set();
			this.openGroups.set(turn, names);
		}
		if (names.has(name)) names.delete(name);
		else names.add(name);
		for (const call of this.calls.values()) {
			if (call.turn === turn && call.name === name) this.apply(turn, name, call.component);
		}
		this.changed();
	}

	private apply(turn: string, name: string, component: ContractToolExecutionComponent): void {
		const open = this.expanded || (this.contract && (this.openGroups.get(turn)?.has(name) ?? false));
		component.setContractHidden(this.contract && !open);
		component.setExpanded(open);
	}
}
