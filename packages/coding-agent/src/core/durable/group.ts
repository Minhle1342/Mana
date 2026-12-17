// One run of a group of subagents: a background anchor owns their conversations, drivers run them, a join collects
// every answer.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AgentDriver,
	type AgentGroup,
	type AgentRequest,
	type AgentResult,
	type AgentSlot,
	type Conversation,
	type ConversationId,
	createDrivers,
	createGroup,
	defineDoc,
	defineExtension,
	defineTask,
	type Harness,
	type HarnessInspection,
	joinAgents,
	OrchestratedAgent,
	type TaskId,
} from "@earendil-works/pi-durable";
import { verifySubagentWorkspace, type WorkspaceIdentity } from "../subagent-workspace.ts";

// The group's conversations are owned by this task. It finishes at once, so the group outlives the call that made it,
// and the parent conversation's idle waits and Esc stop at it.
const Anchor = defineTask<null, { phase: "done" }, null>({
	name: "pi.coding-agent.anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_anchor, runtime, taskContext) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), taskContext),
	},
	abort: (_anchor, runtime, taskContext) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext),
});

/** The tasks a group runs. The Harness must install them, or its drivers never leave the queue. */
export const AgentGroupTasks = defineExtension({ name: "pi.coding-agent.agents", tasks: [Anchor, OrchestratedAgent] });

export type PreparedGroup = { agents: readonly AgentRequest[]; workspaces?: (WorkspaceIdentity | null)[] };

type GroupReceipt = { agents: AgentSlot[]; drivers: AgentDriver[]; workspaces?: PreparedGroup["workspaces"] };

const GroupReceipts = defineDoc<{ groups: Record<string, GroupReceipt> }>({
	kind: "pi.coding-agent.group-receipts",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({ groups: {} }),
});

/** Mark invalid foreground work for cancellation without resuming the scheduler. */
export async function retireRestoredGroups(
	harness: Harness,
	root: Conversation,
	inspection: HarnessInspection,
): Promise<void> {
	const receipts = await harness.snapshot(GroupReceipts, root.id, BACKGROUND_CONTEXT);
	const pending = new Set<TaskId>();
	const pendingConversations = new Set(inspection.submissions.map(({ conversationId }) => conversationId));
	for (const { record } of inspection.tasks) {
		pending.add(record.id);
		pendingConversations.add(record.conversationId);
	}
	const tasks = new Set<TaskId>();
	const conversations = new Set<ConversationId>();
	for (const { agents, drivers, workspaces } of Object.values(receipts?.groups ?? {})) {
		for (const [index, workspace] of workspaces?.entries() ?? []) {
			if (!workspace) continue;
			const { conversationId } = agents[index];
			const { taskId } = drivers[index];
			if (!pending.has(taskId) && !pendingConversations.has(conversationId)) continue;
			try {
				assertDurableWorkspaceEnv();
				await verifySubagentWorkspace(workspace);
			} catch {
				tasks.add(taskId);
				conversations.add(conversationId);
			}
		}
	}
	await abortPersistedWork(
		harness,
		inspection,
		(conversationId, taskId) => conversations.has(conversationId) || (taskId !== undefined && tasks.has(taskId)),
	);
}

/** Withdraw queued inputs and abort-mark live tasks before any wait can resume scheduling. */
export async function abortPersistedWork(
	harness: Harness,
	inspection: HarnessInspection,
	matches: (conversationId: ConversationId, taskId?: TaskId) => boolean,
): Promise<void> {
	for (const submission of inspection.submissions) {
		if (submission.status === "queued" && matches(submission.conversationId)) {
			await harness.abortSubmission(submission.id, BACKGROUND_CONTEXT, submission.conversationId);
		}
	}
	for (const { record } of inspection.tasks) {
		if (matches(record.conversationId, record.id)) await harness.abortTask(record.id, BACKGROUND_CONTEXT);
	}
}

export type AgentGroupRun = {
	/** The group's conversations, one per agent, oldest first. */
	readonly group: AgentGroup;
	readonly results: (AgentResult & { workspace?: WorkspaceIdentity })[];
};

export type RunAgentGroupOptions = {
	readonly harness: Harness;
	readonly root: Conversation;
	/** The group's name: a rerun of the same call reuses the drivers' request ids. */
	readonly groupId: string;
	/** A resolver runs only on the first admission, not on receipt replay. */
	readonly agents: readonly AgentRequest[] | (() => Promise<PreparedGroup>);
	readonly signal?: AbortSignal;
	/** Called once per agent, in the order the agents settle. */
	readonly onProgress?: (result: AgentGroupRun["results"][number]) => void;
};

/**
 * Creates the group and its drivers in one commit, then waits for every driver and returns one result per agent. One
 * agent's failure does not hide another's answer. An abort stops every driver, and their settled outcomes are returned.
 */
export async function runAgentGroup(options: RunAgentGroupOptions): Promise<AgentGroupRun> {
	const { harness, root, groupId, agents, signal, onProgress } = options;
	let drivers: readonly AgentDriver[] | undefined;
	const abort = () => {
		if (drivers) void abortDrivers(drivers).catch(() => {});
	};
	const abortDrivers = (drivers: readonly AgentDriver[]) =>
		Promise.all(drivers.map(({ taskId }) => harness.abortTask(taskId, BACKGROUND_CONTEXT)));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const receipt = await root.commit(async (tx) => {
			const receipts = await tx.doc(GroupReceipts, root.id);
			const previous = receipts.groups[groupId];
			if (previous)
				return {
					group: { agents: previous.agents.map((agent) => ({ ...agent })) },
					drivers: previous.drivers.map((driver) => ({ ...driver })),
					workspaces: previous.workspaces?.map(
						(workspace) => workspace && { ...workspace, ownedFiles: [...workspace.ownedFiles] },
					),
				};
			const { agents: requests, workspaces } = typeof agents === "function" ? await agents() : { agents };
			const anchor = await tx.createTask(Anchor, null, { ownership: { kind: "conversation" }, background: true });
			const group = await createGroup(tx, { groupId, ownerTaskId: anchor, agents: requests });
			const drivers = await createDrivers(tx, { groupId, ownerTaskId: anchor, group });
			if (workspaces) signal?.throwIfAborted();
			receipts.groups[groupId] = {
				agents: [...group.agents],
				drivers: [...drivers],
				...(workspaces && { workspaces }),
			};
			return { group, drivers, workspaces };
		}, BACKGROUND_CONTEXT);
		const { group, workspaces } = receipt;
		drivers = receipt.drivers;
		if (signal?.aborted) await abortDrivers(drivers);
		const results = await Promise.all(
			drivers.map(async (driver, index) => {
				const [result] = await joinAgents(harness, { drivers: [driver] }, BACKGROUND_CONTEXT);
				const workspace = workspaces?.[index];
				const value = workspace ? { ...result, workspace } : result;
				onProgress?.(value);
				return value;
			}),
		);
		return { group, results };
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

/** Durable's shell inherits process.env, so reject redirects instead of changing the parent environment. */
export function assertDurableWorkspaceEnv(): void {
	const inherited = Object.keys(process.env).find((key) => /^GIT_/i.test(key));
	if (inherited)
		throw new Error(`Unset ${inherited} (and other GIT_* variables) before running isolated Durable agents`);
}
