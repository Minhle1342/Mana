// One parent's task-scoped child host; a finalized task can only finish cleanup, never resume generation.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type AgentChange,
	type Conversation,
	type ConversationView,
	configure,
	createGroup,
	type Harness,
	LiveDoc,
	type Observation,
	type Observer,
} from "@earendil-works/pi-durable";
import lockfile from "proper-lockfile";
import type { SessionManager } from "../session-manager.ts";
import { type AgentGroupRun, type RunAgentGroupOptions, runAgentGroup } from "./group.ts";
import { openDurableAgentHarness } from "./harness.ts";
import { AgentScopes, type AgentTaskScope, type ChildReport, type RegisteredChild } from "./registry.ts";
import { durableStorePath, openDurableStore } from "./store.ts";
import { ChildAnchor, ChildReporter, PersistentAgentTasks } from "./tasks.ts";

export type ChildRequest = {
	name: string;
	task: string;
	agent?: AgentChange;
	tools?: readonly string[];
};

export type ChildSummary = RegisteredChild & { state: "working" | "answered" | "idle" };

export type DurableAgentManagerOptions = {
	models: Models;
	sessionManager: SessionManager;
	agentDir: string;
	profile: () => AgentChange & { cwd: string };
};

/** Hosts child requests within an owning task and rejects every view or command after finalization. */
export class DurableAgentManager {
	private readonly options: DurableAgentManagerOptions;
	private host?: Promise<{ harness: Harness; root: Conversation }>;
	private release?: () => Promise<void>;
	private closed = false;
	private finalizing = false;
	private activeId?: string;
	private readonly listeners = new Set<() => void>();
	private readonly observations = new Set<Observation<ConversationView>>();
	private readonly requests = new Map<string, Promise<unknown>>();
	private closePromise?: Promise<void>;

	constructor(options: DurableAgentManagerOptions) {
		this.options = options;
	}

	/** Subscribes to registry/run changes without granting any mutation capability to the view. */
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Refreshes subscribers after child changes or navigation to another parent branch. */
	changed(): void {
		for (const listener of this.listeners) listener();
	}

	private open(): Promise<{ harness: Harness; root: Conversation }> {
		if (this.closed) throw new Error("Child host is closed");
		if (!this.host) {
			this.host = (async () => {
				const path = durableStorePath(this.options.sessionManager, this.options.agentDir);
				mkdirSync(dirname(path), { recursive: true });
				try {
					// proper-lockfile keys its process registry by target, so two stores in one directory must lock
					// distinct targets; `lockfilePath` only picks the marker, the registry entry is shared.
					this.release = await lockfile.lock(path, {
						realpath: false,
						lockfilePath: `${path}.host.lock`,
					});
					const storage = await openDurableStore(this.options.sessionManager, this.options.agentDir);
					return await openDurableAgentHarness(storage, {
						models: this.options.models,
						cwd: this.options.profile().cwd,
						extensions: [PersistentAgentTasks],
						settings: { afterFailedRun: "withdraw" },
						scheduling: "paused",
					});
				} catch (error) {
					await this.release?.();
					this.release = undefined;
					this.host = undefined;
					throw error;
				}
			})();
		}
		return this.host;
	}

	/** Reopens only existing storage; finished scopes never regain presentation or request admission. */
	async restore(): Promise<void> {
		if (!existsSync(durableStorePath(this.options.sessionManager, this.options.agentDir))) return;
		await this.open();
		const scope = await this.scope();
		if (scope && (scope.phase === "finalizing" || this.finalizingMarked(scope.id))) await this.finalize();
		else if (scope?.phase === "active") {
			this.activeId = scope.id;
			const { harness } = await this.open();
			for (const child of Object.values(scope.children)) this.follow(harness, child);
		}
	}

	/** Restart finalizes rather than resumes when either durable step of finalize() reached the transcript. */
	private finalizingMarked(id: string): boolean {
		return this.options.sessionManager
			.getEntries()
			.some((entry) => entry.type === "custom" && entry.customType === `agents-task-finalizing:${id}`);
	}

	private async scope(): Promise<Readonly<AgentTaskScope> | null> {
		if (!this.host) return null;
		const { harness, root } = await this.open();
		return (await harness.snapshot(AgentScopes, root.id, BACKGROUND_CONTEXT))?.current ?? null;
	}

	/** Resolves the active owner without reopening a finished task. */
	async activeTask(): Promise<{ id: string; branchId: string } | undefined> {
		if (this.closed || this.finalizing) return undefined;
		const scope = await this.scope();
		return scope?.phase === "active" ? { id: scope.id, branchId: scope.branchId } : undefined;
	}

	/** A synchronous fence for callbacks that have already awaited a registry read. */
	isTaskActive(id: string): boolean {
		return !this.closed && !this.finalizing && this.activeId === id;
	}

	private async profiles(requests: readonly ChildRequest[]): Promise<ChildRequest[]> {
		if (!requests.length || requests.length > 8) throw new Error("A group requires between one and eight agents");
		const names = new Set<string>();
		for (const request of requests) {
			if (!request.name.trim() || !request.task.trim() || names.has(request.name))
				throw new Error("Agent names and tasks must be nonempty; names must be unique");
			names.add(request.name);
		}
		const profile = this.options.profile();
		const { root } = await this.open();
		const available = (await root.agent(BACKGROUND_CONTEXT)).tools;
		return requests.map((request) => {
			const tools = request.tools?.map((name) => {
				const tool = available.find((tool) => tool.name === name);
				if (!tool) throw new Error(`Unknown Durable tool: ${name}`);
				return tool;
			});
			return {
				...request,
				agent: {
					...profile,
					...request.agent,
					...(tools === undefined ? {} : { tools }),
					cwd: resolve(profile.cwd, request.agent?.cwd ?? profile.cwd),
				},
			};
		});
	}

	/** Foreground calls share the same leased host and current profile as background children. */
	async run(
		commandId: string,
		requests: readonly ChildRequest[],
		signal: AbortSignal | undefined,
		onProgress: RunAgentGroupOptions["onProgress"],
	): Promise<AgentGroupRun> {
		const agents = await this.profiles(requests);
		const { harness, root } = await this.open();
		return runAgentGroup({ harness, root, groupId: commandId, agents, signal, onProgress });
	}

	/** Starts a group atomically; the command receipt reuses the original children on replay. */
	async spawn(
		scopeId: string,
		branchId: string,
		commandId: string,
		requests: readonly ChildRequest[],
	): Promise<readonly string[]> {
		if (this.closed) throw new Error("The owning task has ended");
		const profile = this.options.profile();
		const agents = await this.profiles(requests);
		const { harness, root } = await this.open();
		const children = await root.commit(async (tx) => {
			const registry = await tx.doc(AgentScopes, root.id);
			if (registry.retired[scopeId]) throw new Error("The owning task has ended");
			if (this.finalizing && registry.current && registry.current.phase !== "finalized")
				throw new Error("The owning task has ended");
			if (registry.current?.id === scopeId && registry.current.phase !== "active")
				throw new Error("The owning task has ended");
			if (registry.current && registry.current.id !== scopeId && registry.current.phase !== "finalized")
				throw new Error("Another task still owns the children");
			if (registry.current?.id !== scopeId)
				registry.current = { id: scopeId, branchId, phase: "active", children: {}, commands: {}, reports: {} };
			const scope = registry.current;
			const previous = scope.commands[commandId];
			// Drafts cannot escape a commit; the receipt returns plain values to the host.
			if (previous) return previous.map((id) => ({ ...scope.children[id] }));
			for (const request of requests)
				if (Object.values(scope.children).some((child) => child.name === request.name))
					throw new Error(`Agent ${request.name} already exists`);
			const anchor = await tx.createTask(ChildAnchor, null, {
				ownership: { kind: "conversation" },
				background: true,
			});
			const group = await createGroup(tx, { groupId: commandId, ownerTaskId: anchor, agents });
			const result: RegisteredChild[] = [];
			for (const [index, slot] of group.agents.entries()) {
				const id = `${scopeId}:${slot.conversationId}`;
				const reporterId = await tx.createTask(
					ChildReporter,
					{ scopeId, childId: id, conversationId: slot.conversationId, message: slot.task, followUp: false },
					{ ownership: { kind: "conversation" }, background: true },
				);
				const child: RegisteredChild = {
					id,
					name: slot.name,
					groupId: commandId,
					conversationId: slot.conversationId,
					archived: false,
					requestId: `${reporterId}`,
					reporterId,
					reporters: [reporterId],
					cwd: resolve(profile.cwd, requests[index].agent?.cwd ?? profile.cwd),
					followsCwd: requests[index].agent?.cwd === undefined,
				};
				scope.children[id] = child;
				result.push(child);
			}
			scope.commands[commandId] = result.map((child) => child.id);
			return result;
		}, BACKGROUND_CONTEXT);
		this.finalizing = false;
		this.activeId = scopeId;
		for (const child of children) this.follow(harness, child);
		this.changed();
		return children.map((child) => child.id);
	}

	private follow(harness: Harness, child: RegisteredChild): void {
		const key = `${child.reporterId}`;
		if (this.requests.has(key)) return;
		const wait = harness.waitForTask(child.reporterId, BACKGROUND_CONTEXT).then(() => this.changed());
		this.requests.set(key, wait);
		void wait.catch(() => {
			if (!this.closed) this.changed();
		});
	}

	private async activeChild(id: string): Promise<RegisteredChild> {
		const scope = await this.scope();
		if (this.finalizing || scope?.phase !== "active") throw new Error("The owning task has ended");
		if (scope.branchId && !this.options.sessionManager.getBranch().some((entry) => entry.id === scope.branchId))
			throw new Error("Children belong to another parent branch");
		const child = scope.children[id];
		if (!child) throw new Error("Child does not belong to this task");
		return child;
	}

	/** Admits an Agent tool message into the existing child; the UI never calls this operation. */
	async send(id: string, commandId: string, message: string, followUp: boolean): Promise<void> {
		if (!message.trim()) throw new Error("A message is required");
		const child = await this.activeChild(id);
		const { harness, root } = await this.open();
		const profile = this.options.profile();
		const reporter = await root.commit(async (tx) => {
			const scope = (await tx.doc(AgentScopes, root.id)).current;
			if (scope?.phase !== "active" || this.finalizing) throw new Error("The owning task has ended");
			if (scope.commands[commandId]) return { ...scope.children[id] };
			const target = scope.children[id];
			if (target.followsCwd && !(await tx.doc(LiveDoc, target.conversationId)).run) {
				await configure(tx, target.conversationId, { cwd: profile.cwd });
				target.cwd = profile.cwd;
			}
			const reporterId = await tx.createTask(
				ChildReporter,
				{ scopeId: scope.id, childId: id, conversationId: child.conversationId, message, followUp },
				{ ownership: { kind: "conversation" }, background: true },
			);
			target.reporterId = reporterId;
			target.reporters.push(reporterId);
			target.requestId = `${reporterId}`;
			target.archived = false;
			delete target.outcome;
			scope.commands[commandId] = [id];
			return { ...target };
		}, BACKGROUND_CONTEXT);
		this.follow(harness, reporter);
		this.changed();
	}

	private async cancel(id: string, commandId: string, action: "stop" | "archive"): Promise<void> {
		const child = await this.activeChild(id);
		if ((await this.scope())?.commands[commandId]) return;
		const { harness, root } = await this.open();
		await Promise.all(child.reporters.map((id) => harness.abortTask(id, BACKGROUND_CONTEXT)));
		await Promise.all(child.reporters.map((id) => harness.waitForTask(id, BACKGROUND_CONTEXT)));
		await (await harness.conversation(child.conversationId, BACKGROUND_CONTEXT))?.abort(BACKGROUND_CONTEXT, {
			background: true,
		});
		await root.commit(async (tx) => {
			const scope = (await tx.doc(AgentScopes, root.id)).current;
			if (scope?.phase === "active" && scope.children[id]) {
				scope.children[id].outcome = { status: "aborted" };
				if (action === "archive") scope.children[id].archived = true;
				scope.commands[commandId] = [id];
			}
		}, BACKGROUND_CONTEXT);
		this.changed();
	}

	/** Cancels one child without cancelling siblings; replay cannot stop a later request. */
	async stop(id: string, commandId: string): Promise<void> {
		await this.cancel(id, commandId, "stop");
	}

	/** Stops and hides one child for an Agent-issued archive action. */
	async archive(id: string, commandId: string): Promise<void> {
		await this.cancel(id, commandId, "archive");
	}

	/** Returns only the current active task's visible children. */
	async list(): Promise<ChildSummary[]> {
		if (this.closed || this.finalizing) return [];
		const scope = await this.scope();
		if (this.closed || this.finalizing || scope?.phase !== "active") return [];
		if (scope.branchId && !this.options.sessionManager.getBranch().some((entry) => entry.id === scope.branchId))
			return [];
		const { harness } = await this.open();
		return Promise.all(
			Object.values(scope.children)
				.filter((child) => !child.archived)
				.map(async (child) => {
					const live = await harness.snapshot(LiveDoc, child.conversationId, BACKGROUND_CONTEXT);
					const pending = !child.outcome;
					return {
						...child,
						state: live?.run || pending ? "working" : child.outcome?.status === "answered" ? "answered" : "idle",
					};
				}),
		);
	}

	/** Exposes only read-only observation of an eligible conversation. */
	async observe(id: string, observer: Observer<ConversationView>): Promise<Observation<ConversationView>> {
		const child = await this.activeChild(id);
		if (child.archived) throw new Error("Child is archived");
		const { harness } = await this.open();
		const observation = await harness.observeConversation(child.conversationId, observer, BACKGROUND_CONTEXT, {
			min: 100,
			max: 200,
		});
		try {
			await this.activeChild(id);
		} catch (error) {
			observation.detach();
			throw error;
		}
		this.observations.add(observation);
		return {
			value: observation.value,
			detach: () => {
				observation.detach();
				this.observations.delete(observation);
			},
		};
	}

	/** Outbox reads are gated so a late result can never restart a finalized parent. */
	async reports(): Promise<readonly ChildReport[]> {
		if (this.closed || this.finalizing) return [];
		const scope = await this.scope();
		return !this.finalizing && !this.closed && scope?.phase === "active" ? Object.values(scope.reports) : [];
	}

	/** Reads the latest request outcome only while its owning task is active. */
	async answer(id: string): Promise<RegisteredChild["outcome"]> {
		return (await this.activeChild(id)).outcome;
	}

	/** Acknowledges an actual parent transcript append, never an in-memory queue insertion. */
	async acknowledge(id: string): Promise<void> {
		const { root } = await this.open();
		await root.commit(async (tx) => {
			const scope = (await tx.doc(AgentScopes, root.id)).current;
			if (scope) delete scope.reports[id];
		}, BACKGROUND_CONTEXT);
	}

	/** Closes the gate first, then drains child work; repeated cleanup is safe after interruption. */
	async finalize(): Promise<void> {
		this.finalizing = true;
		for (const observation of this.observations) observation.detach();
		this.observations.clear();
		this.changed();
		if (!this.host) return;
		const { root } = await this.open();
		const current = await this.scope();
		// Both durable steps are attempted independently: restart finalizes instead of resuming when either one
		// landed, so a failure in one must not skip the other.
		const failures: unknown[] = [];
		if (current && current.phase !== "finalized" && !this.finalizingMarked(current.id)) {
			try {
				this.options.sessionManager.appendCustomEntry(`agents-task-finalizing:${current.id}`, {});
			} catch (error) {
				failures.push(error);
			}
		}
		try {
			await root.commit(async (tx) => {
				const registry = await tx.doc(AgentScopes, root.id);
				const scope = registry.current;
				if (scope) registry.retired[scope.id] = true;
				if (scope && scope.phase !== "finalized") {
					scope.phase = "finalizing";
					scope.reports = {};
				}
			}, BACKGROUND_CONTEXT);
		} catch (error) {
			failures.push(error);
		}
		await root.abort(BACKGROUND_CONTEXT, { background: true });
		this.requests.clear();
		await root.commit(async (tx) => {
			const scope = (await tx.doc(AgentScopes, root.id)).current;
			if (scope) scope.phase = "finalized";
		}, BACKGROUND_CONTEXT);
		this.changed();
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, `${failures.length} finalization steps failed`);
	}

	/** Suspends unfinished work on process/session teardown; does not turn interruption into task completion. */
	close(): Promise<void> {
		this.closePromise ??= (async () => {
			this.closed = true;
			for (const observation of this.observations) observation.detach();
			this.observations.clear();
			try {
				if (this.host) await (await this.host).harness.close(BACKGROUND_CONTEXT);
			} finally {
				const release = this.release;
				this.release = undefined;
				this.changed();
				this.listeners.clear();
				await release?.();
			}
		})();
		return this.closePromise;
	}
}
