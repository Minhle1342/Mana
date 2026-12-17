// Task-scoped children, command receipts and undelivered results in the parent's durable store.
import { type ConversationId, defineDoc, type TaskId } from "@earendil-works/pi-durable";
import type { WorkspaceIdentity } from "../subagent-workspace.ts";

export type ChildOutcome =
	| { status: "answered"; answer: string }
	| { status: "failed"; error: string }
	| { status: "aborted" };

export type RegisteredChild = {
	id: string;
	name: string;
	groupId: string;
	conversationId: ConversationId;
	archived: boolean;
	requestId: string;
	reporterId: TaskId;
	reporters: TaskId[];
	cwd: string;
	followsCwd: boolean;
	workspace?: WorkspaceIdentity;
	outcome?: ChildOutcome;
};

export type ChildReport = {
	id: string;
	childId: string;
	name: string;
	branchId: string;
	outcome: ChildOutcome;
};

export type AgentTaskScope = {
	id: string;
	phase: "active" | "finalizing" | "finalized";
	branchId: string;
	children: Record<string, RegisteredChild>;
	commands: Record<string, string[]>;
	reports: Record<string, ChildReport>;
};

/** The task registry is stored with its child work; forks do not inherit another task's children. */
export const AgentScopes = defineDoc<{ current: AgentTaskScope | null; retired: Record<string, true> }>({
	kind: "pi.coding-agent.scopes",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({ current: null, retired: {} }),
});
