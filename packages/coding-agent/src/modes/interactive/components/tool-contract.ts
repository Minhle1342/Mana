import type { Container } from "@earendil-works/pi-tui";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { ContractToolExecutionComponent } from "./contract-tool-execution.ts";
import { ToolRunningComponent } from "./tool-running.ts";
import { ToolSummaryComponent } from "./tool-summary.ts";

/** Owns the contract view of the tools currently attached to one transcript. */
export class ToolContract {
	private calls = new Map<string, { name: string; turn: string; component: ContractToolExecutionComponent }>();
	private counts = new Map<string, number>();
	private runningCalls = new Map<string, string>();
	private runningComponent?: ToolRunningComponent;
	private turn = "";
	private openGroups = new Map<string, Set<string>>();
	private summaries = new Map<string, { component: ToolSummaryComponent; card?: ContractToolExecutionComponent }>();
	private lastSummary?: { component: ToolSummaryComponent; counts: Map<string, number>; turn: string; index: number };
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
	 * Consume new calls, merging into the previous summary when no visible message separates them.
	 * Only a new summary is returned, so merged calls do not add another transcript line.
	 */
	summary(): ToolSummaryComponent | undefined {
		// The transient row must not interrupt merging adjacent summaries.
		this.clearRunning();
		if (this.counts.size === 0) return undefined;
		const previous = this.lastSummary;
		if (
			previous &&
			this.container.children[previous.index] instanceof AssistantMessageComponent &&
			this.container.children
				.slice(previous.index)
				.every((child) =>
					child instanceof AssistantMessageComponent
						? !child.hasVisibleContent()
						: child instanceof ContractToolExecutionComponent,
				)
		) {
			for (const [name, count] of this.counts) {
				previous.counts.set(name, (previous.counts.get(name) ?? 0) + count);
			}
			for (const call of this.calls.values()) {
				if (call.turn !== this.turn) continue;
				call.turn = previous.turn;
				this.apply(call.turn, call.name, call.component);
			}
			previous.component.setCounts([...previous.counts].map(([name, count]) => ({ name, count })));
			this.placeSummary(previous.turn);
			this.resetCounts();
			previous.index = this.container.children.length;
			this.lastSummary = previous;
			return undefined;
		}
		const turn = this.turn;
		const summary = new ToolSummaryComponent(
			(name) => this.toggleGroup(turn, name),
			this.outputPad,
			() => this.openGroups.get(turn)?.values().next().value,
		);
		summary.setCounts([...this.counts].map(([name, count]) => ({ name, count })));
		const counts = new Map(this.counts);
		this.resetCounts();
		summary.setVisible(this.contract && !this.expanded);
		this.summaries.set(turn, { component: summary });
		this.placeSummary(turn);
		this.lastSummary = { component: summary, counts, turn, index: this.container.children.length };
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

	startRunning(id: string, name: string): void {
		// Calls can start while the live line is hidden and still be running when it returns.
		this.runningCalls.set(id, name);
		if (this.updateRunning()) this.changed();
	}

	/** Restore live state on a card already rebuilt from the transcript. */
	resumeRunning(id: string): void {
		const call = this.calls.get(id);
		if (!call) return;
		call.component.markExecutionStarted();
		this.startRunning(id, call.name);
	}

	endRunning(id: string): void {
		if (this.runningCalls.delete(id) && this.updateRunning()) this.changed();
	}

	clearRunning(): void {
		this.runningCalls.clear();
		if (this.updateRunning()) this.changed();
	}

	setView(contract: boolean, expanded: boolean): void {
		this.contract = contract;
		this.expanded = expanded;
		for (const { component } of this.summaries.values()) component.setVisible(contract && !expanded);
		for (const { turn, name, component } of this.calls.values()) this.apply(turn, name, component);
		this.updateRunning();
		this.changed();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.runningComponent?.setOutputPad(outputPad);
		for (const { component } of this.summaries.values()) component.setOutputPad(outputPad);
	}

	/** Release the old transcript while retaining its group choices for a rebuild. */
	clear(): void {
		this.clearRunning();
		this.calls.clear();
		this.counts.clear();
		this.turn = "";
		this.summaries.clear();
		this.lastSummary = undefined;
	}

	/** A new user turn counts its own tools from zero; used on replay too, so summaries stay per task. */
	resetCounts(): void {
		this.counts.clear();
		this.turn = "";
		this.lastSummary = undefined;
	}

	/** A live user turn also closes every group, collapsing cards opened by the previous task. */
	startUserTurn(): void {
		this.resetCounts();
		this.resetGroups();
		for (const { turn, name, component } of this.calls.values()) this.apply(turn, name, component);
		this.changed();
	}

	/** Session, tab and branch changes start with every group closed. */
	resetGroups(): void {
		this.openGroups.clear();
		for (const turn of this.summaries.keys()) this.placeSummary(turn);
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

	private updateRunning(): boolean {
		if (!this.contract || this.expanded || this.runningCalls.size === 0) {
			if (!this.runningComponent) return false;
			this.container.removeChild(this.runningComponent);
			this.runningComponent = undefined;
			return true;
		}
		const counts = new Map<string, number>();
		for (const name of this.runningCalls.values()) {
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
		if (!this.runningComponent) {
			this.runningComponent = new ToolRunningComponent(this.outputPad, {
				name: "subagent",
				toggle: () => this.toggleGroup(this.turn, "subagent"),
				isExpanded: () => this.openGroups.get(this.turn)?.has("subagent") ?? false,
			});
			this.container.addChild(this.runningComponent);
		}
		this.runningComponent.setCounts([...counts].map(([name, count]) => ({ name, count })));
		return true;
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
		this.placeSummary(turn);
		this.changed();
	}

	private placeSummary(turn: string): void {
		const summary = this.summaries.get(turn);
		if (!summary) return;
		const name = this.openGroups.get(turn)?.values().next().value;
		const cards =
			name === undefined ? [] : [...this.calls.values()].filter((call) => call.turn === turn && call.name === name);
		const card = cards.length > 1 ? cards.at(-1)?.component : undefined;
		summary.card?.setSummary(undefined);
		summary.card = card;
		summary.component.setBelowCard(card !== undefined);
		card?.setSummary(summary.component);
	}

	private apply(turn: string, name: string, component: ContractToolExecutionComponent): void {
		const open = this.expanded || (this.contract && (this.openGroups.get(turn)?.has(name) ?? false));
		component.setContractHidden(this.contract && !open);
		component.setExpanded(open);
	}
}
