// Presentation-only child views, shared by the extension and Durable engines; carries no execution capability.

import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";

/** Lifecycle of one child view, normalized from either engine's own outcome type. */
export type SubagentViewState = "pending" | "working" | "answered" | "failed" | "aborted";

/** Which engine produced a view; Durable children keep their own execution and recovery authority. */
export type SubagentViewSourceId = "durable" | "extension";

/** The list row of one child: identity and outcome only, never transcript state. */
export type SubagentViewSummary = {
	/** Opaque identity, unique across sources, repeated names, slots and invocations. */
	id: string;
	source: SubagentViewSourceId;
	/** Display grouping shared by one invocation or one Durable group. */
	group: string;
	name: string;
	cwd: string;
	/** Only an independent working directory is displayed in the transcript. */
	followsCwd?: boolean;
	model?: string;
	state: SubagentViewState;
	/** Failure, stop or pending reason shown next to the state. */
	detail?: string;
};

export type SubagentViewMessage = {
	role: string;
	text: string;
	/** The original message when the source can provide it. */
	message?: UserMessage | AssistantMessage;
};

export type SubagentViewTool = {
	callId: string;
	name: string;
	status: string;
	output?: string;
	args?: unknown;
	result?: {
		content: readonly { type: string; text?: string; data?: string; mimeType?: string }[];
		isError: boolean;
		details?: unknown;
		durationMs?: number;
	};
	started?: boolean;
	/** Index of the transcript message that issued the call, when known. */
	messageIndex?: number;
};

/** One child's read-only transcript and in-flight progress; the summary lives in the list row. */
export type SubagentViewSnapshot = {
	messages: readonly SubagentViewMessage[];
	/** In-flight assistant text, which the engine resets when it commits the message. */
	live?: string;
	liveMessage?: AssistantMessage;
	tools: readonly SubagentViewTool[];
};

export type SubagentViewObserver = {
	advance(snapshot: SubagentViewSnapshot): void;
	end(): void;
};

/** A snapshot at attachment plus the way to stop watching; `detach()` is idempotent. */
export type SubagentViewObservation = {
	readonly value: SubagentViewSnapshot;
	detach(): void;
};

/** What the UI may do with a source: list children, watch for changes and look at one. Never control one. */
export type ReadonlySubagentSource = {
	readonly id: SubagentViewSourceId;
	list(): Promise<readonly SubagentViewSummary[]>;
	subscribe(listener: () => void): () => void;
	observe(id: string, observer: SubagentViewObserver): Promise<SubagentViewObservation>;
};

/** What an extension supplies when it publishes one child slot. */
export type SubagentViewMetadata = {
	/** Stable per-slot key inside one invocation, such as `<toolCallId>#<slot>`. */
	key: string;
	group: string;
	name: string;
	cwd: string;
	followsCwd?: boolean;
	model?: string;
};

export type SubagentViewUpdate = {
	state: SubagentViewState;
	detail?: string;
	messages?: readonly SubagentViewMessage[];
	live?: string;
	liveMessage?: AssistantMessage;
	tools?: readonly SubagentViewTool[];
};

/** An extension's handle on one published child; inert once the owning task settles or the session reloads. */
export type SubagentViewPublisher = {
	update(update: SubagentViewUpdate): void;
	dispose(): void;
};

type Entry = {
	summary: SubagentViewSummary;
	messages: readonly SubagentViewMessage[];
	live?: string;
	liveMessage?: AssistantMessage;
	tools: readonly SubagentViewTool[];
	/** The branch leaf the view was published on, so navigation hides rather than moves it. */
	branch: string | null;
};

/** The id prefix every extension view carries, so no extension can address a Durable child. */
const EXTENSION_ID = "extension";

/** The owning session's branch, as the registry needs it: where to pin a view, and what is still reachable. */
export type SubagentViewsBranch = {
	/** The branch leaf a published view is pinned to. */
	leafId(): string | null;
	/** Whether an entry is still on the branch, so a fork hides the views it dropped instead of moving them. */
	onBranch(entryId: string): boolean;
};

/**
 * The extension engine's presentation registry, one per AgentSession. Views live until the owning task's
 * successful terminal answer, a reload or disposal; the UI only ever receives {@link source}.
 */
export class SubagentViews {
	private readonly branch: SubagentViewsBranch;
	private readonly entries = new Map<string, Entry>();
	private readonly watchers = new Map<string, Set<SubagentViewObserver>>();
	private readonly listeners = new Set<() => void>();
	/** Bumped on every expiry, so publishers from an earlier task can never recreate a view. */
	private epoch = 0;
	readonly source: ReadonlySubagentSource;

	constructor(branch: SubagentViewsBranch) {
		this.branch = branch;
		this.source = {
			id: EXTENSION_ID,
			list: async () => this.list(),
			subscribe: (listener) => {
				this.listeners.add(listener);
				return () => {
					this.listeners.delete(listener);
				};
			},
			observe: async (id, observer) => this.observe(id, observer),
		};
	}

	/** Publishes one child slot for the extension that owns it; the returned handle is task-scoped. */
	publish(owner: string, metadata: SubagentViewMetadata): SubagentViewPublisher {
		const epoch = this.epoch;
		const id = `${EXTENSION_ID}/${owner}/${epoch}/${metadata.key}`;
		const entry: Entry = {
			summary: {
				id,
				source: EXTENSION_ID,
				group: metadata.group,
				name: metadata.name,
				cwd: metadata.cwd,
				followsCwd: metadata.followsCwd,
				model: metadata.model,
				state: "pending",
			},
			messages: [],
			tools: [],
			branch: this.branch.leafId(),
		};
		this.entries.set(id, entry);
		this.notify();
		return {
			update: (update) => {
				if (this.epoch !== epoch) return;
				entry.summary.state = update.state;
				entry.summary.detail = update.detail;
				if (update.messages) entry.messages = update.messages;
				entry.live = update.live;
				entry.liveMessage = update.liveMessage;
				if (update.tools) entry.tools = update.tools;
				this.advance(id);
			},
			dispose: () => {
				if (this.epoch !== epoch || !this.entries.delete(id)) return;
				this.endWatchers(id);
				this.notify();
			},
		};
	}

	/** Drops every view of the current task; late publisher updates and observers cannot resurrect one. */
	expire(): void {
		this.epoch++;
		for (const set of this.watchers.values()) for (const observer of [...set]) observer.end();
		this.watchers.clear();
		this.entries.clear();
		this.notify();
	}

	/** Tells observers the current branch changed, so lists refilter without publishing anything. */
	notify(): void {
		for (const listener of [...this.listeners]) listener();
	}

	private list(): readonly SubagentViewSummary[] {
		return [...this.entries.values()]
			.filter((entry) => entry.branch === null || this.branch.onBranch(entry.branch))
			.map((entry) => ({ ...entry.summary }));
	}

	private async observe(id: string, observer: SubagentViewObserver): Promise<SubagentViewObservation> {
		const entry = this.entries.get(id);
		if (!entry || (entry.branch !== null && !this.branch.onBranch(entry.branch)))
			throw new Error("Child view is not available");
		let set = this.watchers.get(id);
		if (!set) {
			set = new Set();
			this.watchers.set(id, set);
		}
		set.add(observer);
		let detached = false;
		return {
			value: snapshot(entry),
			detach: () => {
				if (detached) return;
				detached = true;
				set.delete(observer);
				if (!set.size) this.watchers.delete(id);
			},
		};
	}

	private advance(id: string): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		const value = snapshot(entry);
		for (const observer of [...(this.watchers.get(id) ?? [])]) observer.advance(value);
		this.notify();
	}

	private endWatchers(id: string): void {
		const set = this.watchers.get(id);
		if (!set) return;
		this.watchers.delete(id);
		for (const observer of [...set]) observer.end();
	}
}

function snapshot(entry: Entry): SubagentViewSnapshot {
	return { messages: entry.messages, live: entry.live, liveMessage: entry.liveMessage, tools: entry.tools };
}
