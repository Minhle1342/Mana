// A checkpointed child request records its result only while the owning parent task remains active.
import { AssistantEntry, type ConversationId, defineExtension, defineTask } from "@earendil-works/pi-durable";
import { AgentScopes, type ChildOutcome } from "./registry.ts";

type ReporterInput = {
	scopeId: string;
	childId: string;
	conversationId: ConversationId;
	message: string;
	followUp: boolean;
};

/** A stable reporter task ID deduplicates child admission across interrupted invocations. */
export const ChildReporter = defineTask<ReporterInput, { phase: "run" }, null>({
	name: "pi.coding-agent.child-reporter",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (task, runtime, context) => {
			const current = await runtime.snapshot(AgentScopes, runtime.conversationId, context);
			if (current?.current?.id !== task.input.scopeId || current.current.phase !== "active") {
				await runtime.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: null } }),
					context,
				);
				return;
			}
			const child = await runtime.conversation(task.input.conversationId, context);
			if (!child) throw new Error("Child conversation is missing");
			const submission = await child.submit(
				{
					type: "input",
					content: task.input.message,
					whenBusy: task.input.followUp ? "followUp" : "steer",
					requestId: `child:${task.id}`,
				},
				context,
			);
			const settled = await submission.wait(context);
			await runtime.commit(async (tx) => {
				const scope = (await tx.doc(AgentScopes, runtime.conversationId)).current;
				if (scope?.id === task.input.scopeId && scope.phase === "active") {
					const registered = scope.children[task.input.childId];
					let outcome: ChildOutcome;
					if (settled.status === "done" && settled.type === "input") {
						const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0];
						const content = answer?.content;
						outcome = {
							status: "answered",
							answer:
								typeof content === "string"
									? content
									: (content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
						};
					} else {
						outcome =
							settled.status === "unanswered" && settled.reason === "aborted"
								? { status: "aborted" }
								: { status: "failed", error: "Child request did not produce an answer" };
					}
					if (registered.requestId === `${task.id}`) registered.outcome = outcome;
					const id = `child-report:${task.id}`;
					scope.reports[id] = {
						id,
						childId: registered.id,
						name: registered.name,
						branchId: scope.branchId,
						outcome,
					};
				}
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Background ownership separates a child from the parent's ordinary Escape/idle scope. */
export const ChildAnchor = defineTask<null, { phase: "done" }, null>({
	name: "pi.coding-agent.child-anchor",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Install the definitions before resuming saved child requests. */
export const PersistentAgentTasks = defineExtension({
	name: "pi.coding-agent.persistent-agents",
	tasks: [ChildAnchor, ChildReporter],
});
