// A parent-scoped navigation adapter; its host capability contains no child mutation methods.
import type { ConversationView, Observation } from "@earendil-works/pi-durable";
import type { Component } from "@earendil-works/pi-tui";
import type { ChildSummary, DurableAgentManager } from "../../core/durable/manager.ts";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import { SubagentConversation } from "./components/subagent-conversation.ts";
import { SubagentSelector } from "./components/subagent-selector.ts";

type ReadonlyChildHost = Pick<DurableAgentManager, "list" | "subscribe" | "observe">;

export type SubagentUiOptions = {
	host: ReadonlyChildHost;
	show: ExtensionUIContext["custom"];
	onStatus: (children: readonly ChildSummary[]) => void;
	onError: (message: string) => void;
};

/** Owns one temporary view and releases it before another parent tab acquires the UI. */
export class SubagentUi {
	private readonly options: SubagentUiOptions;
	private readonly unsubscribe: () => void;
	private disposed = false;
	private opening = false;
	private revision = 0;
	private viewRevision = 0;
	private children: readonly ChildSummary[] = [];
	private selector?: SubagentSelector;
	private observation?: Observation<ConversationView>;
	private dismiss?: () => void;
	private selectedId?: string;
	private render?: () => void;

	constructor(options: SubagentUiOptions) {
		this.options = options;
		this.unsubscribe = options.host.subscribe(() => {
			void this.refresh();
		});
		void this.refresh();
	}

	private async refresh(): Promise<void> {
		const revision = ++this.revision;
		try {
			const children = await this.options.host.list();
			if (this.disposed || revision !== this.revision) return;
			this.children = children;
			this.options.onStatus(children);
			this.selector?.setChildren(children);
			if (!children.length || (this.selectedId && !children.some((child) => child.id === this.selectedId)))
				this.dismiss?.();
			this.render?.();
		} catch (error) {
			if (!this.disposed) {
				this.dismiss?.();
				this.options.onError(error instanceof Error ? error.message : String(error));
			}
		}
	}

	/** Opens a selector without touching the parent editor draft or starting a model session. */
	async open(): Promise<void> {
		if (this.disposed || this.opening) return;
		this.opening = true;
		try {
			await this.refresh();
			if (this.disposed || !this.children.length) return;
			await this.options.show<void>(
				(tui, _theme, _keys, done) => {
					let component: Component;
					const close = () => {
						this.viewRevision++;
						this.observation?.detach();
						this.observation = undefined;
						done();
					};
					this.dismiss = close;
					this.render = () => tui.requestRender();
					const select = async (id: string) => {
						const child = this.children.find((candidate) => candidate.id === id);
						if (!child || this.disposed) return;
						const revision = ++this.viewRevision;
						const screen = new SubagentConversation(child, close, () => tui.terminal.rows);
						let received = false;
						try {
							const observation = await this.options.host.observe(id, {
								advance: (call) => {
									if (!this.disposed && revision === this.viewRevision && call.kind === "value") {
										received = true;
										screen.setView(call.value);
										tui.requestRender();
									}
								},
								end: () => {
									if (revision === this.viewRevision) close();
								},
							});
							if (this.disposed || revision !== this.viewRevision) {
								observation.detach();
								return;
							}
							this.observation?.detach();
							this.observation = observation;
							this.selectedId = id;
							if (!received) screen.setView(observation.value);
							component = screen;
							tui.requestRender();
						} catch (error) {
							if (!this.disposed) {
								close();
								this.options.onError(error instanceof Error ? error.message : String(error));
							}
						}
					};
					this.selector = new SubagentSelector(
						(id) => {
							void select(id);
						},
						close,
						() => tui.terminal.rows,
					);
					this.selector.setChildren(this.children);
					component = this.selector;
					return {
						render: (width) => component.render(width),
						handleInput: (data) => {
							component.handleInput?.(data);
							tui.requestRender();
						},
						invalidate: () => component.invalidate(),
					};
				},
				{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center" } },
			);
		} catch (error) {
			if (!this.disposed) this.options.onError(error instanceof Error ? error.message : String(error));
		} finally {
			this.observation?.detach();
			this.observation = undefined;
			this.dismiss = undefined;
			this.selector = undefined;
			this.selectedId = undefined;
			this.render = undefined;
			this.opening = false;
		}
	}

	/** Finalization and tab/session switches cannot leave a stale input handler, observer or focus target. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribe();
		this.dismiss?.();
		this.observation?.detach();
		this.observation = undefined;
		this.options.onStatus([]);
	}
}
