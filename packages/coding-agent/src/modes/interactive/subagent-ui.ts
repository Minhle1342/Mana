// A parent-scoped navigation adapter over read-only child sources; no source exposes child mutation.
import type { Component } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";
import type {
	ReadonlySubagentSource,
	SubagentViewObservation,
	SubagentViewSummary,
} from "../../core/subagent-views.ts";
import { SubagentConversation, type SubagentConversationContext } from "./components/subagent-conversation.ts";
import { SubagentSelector } from "./components/subagent-selector.ts";

export type SubagentUiOptions = {
	/** Every engine's views; each summary names the source that owns it. */
	sources: readonly ReadonlySubagentSource[];
	show: ExtensionUIContext["custom"];
	renderContext: () => Omit<SubagentConversationContext, "tui" | "theme">;
	onStatus: (children: readonly SubagentViewSummary[]) => void;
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
	private children: readonly SubagentViewSummary[] = [];
	private selector?: SubagentSelector;
	private observation?: SubagentViewObservation;
	private dismiss?: () => void;
	private selectedId?: string;
	private render?: () => void;

	constructor(options: SubagentUiOptions) {
		this.options = options;
		const unsubscribes = options.sources.map((source) => source.subscribe(() => void this.refresh()));
		this.unsubscribe = () => {
			for (const stop of unsubscribes) stop();
		};
		void this.refresh();
	}

	private async refresh(): Promise<void> {
		const revision = ++this.revision;
		try {
			const lists = await Promise.all(this.options.sources.map((source) => source.list()));
			if (this.disposed || revision !== this.revision) return;
			const children = lists.flat();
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
				(tui, theme, _keys, done) => {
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
						const source = this.options.sources.find((candidate) => candidate.id === child.source);
						if (!source) return;
						const revision = ++this.viewRevision;
						let received = false;
						try {
							const screen = new SubagentConversation(child, close, () => tui.terminal.rows, {
								...this.options.renderContext(),
								tui,
								theme,
							});
							const observation = await source.observe(id, {
								advance: (snapshot) => {
									if (!this.disposed && revision === this.viewRevision) {
										received = true;
										screen.setView(snapshot);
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
