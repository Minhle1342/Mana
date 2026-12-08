// The Durable adapter: shared-contract mapping over the manager's read-only host, with no mutation path.

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationView, LiveState, Observation, Observer } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import type { ChildSummary } from "../src/core/durable/manager.ts";
import { createDurableSubagentSource, type DurableViewHost } from "../src/core/durable/view-source.ts";

function child(id: string, state: ChildSummary["state"], outcome?: ChildSummary["outcome"]): ChildSummary {
	return {
		id,
		name: id,
		groupId: "group",
		conversationId: 1 as ChildSummary["conversationId"],
		reporterId: 2 as ChildSummary["reporterId"],
		reporters: [],
		requestId: "request",
		cwd: "/work",
		followsCwd: false,
		archived: false,
		state,
		outcome,
	} as ChildSummary;
}

function view(live: LiveState = {}, text = "answer"): ConversationView {
	return {
		conversation: { id: 1 },
		entries: [{ id: "entry-1", conversationId: 1, kind: "message", model: [fauxAssistantMessage(text)] }],
		docs: { "pi.live": live },
	} as unknown as ConversationView;
}

type Calls = string[];

/** A read-only host that records every call, so a mutation reaching it would be visible. */
function fakeHost(children: ChildSummary[], conversation: ConversationView) {
	const calls: Calls = [];
	const observers: Observer<ConversationView>[] = [];
	const listeners = new Set<() => void>();
	const host: DurableViewHost = {
		list: async () => {
			calls.push("list");
			return children;
		},
		subscribe: (listener) => {
			calls.push("subscribe");
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		observe: async (id, observer) => {
			calls.push(`observe:${id}`);
			observers.push(observer);
			return { value: conversation, detach: () => calls.push("detach") } as Observation<ConversationView>;
		},
	};
	return { source: createDurableSubagentSource(host), calls, observers, listeners };
}

describe("durable subagent view source", () => {
	it("maps child state and outcome into the shared summary with prefixed identities", async () => {
		const { source } = fakeHost(
			[
				child("a", "working"),
				{ ...child("b", "answered", { status: "answered", answer: "done" }), followsCwd: true },
				child("c", "idle", { status: "failed", error: "boom" }),
				child("d", "idle", { status: "aborted" }),
			],
			view(),
		);

		const list = await source.list();
		expect(source.id).toBe("durable");
		expect(list.map((summary) => summary.id)).toEqual(["durable/a", "durable/b", "durable/c", "durable/d"]);
		expect(list.map((summary) => summary.state)).toEqual(["working", "answered", "failed", "aborted"]);
		expect(list.map((summary) => summary.followsCwd)).toEqual([false, true, false, false]);
		expect(list.every((summary) => summary.source === "durable" && summary.cwd === "/work")).toBe(true);
		expect(list[2].detail).toBe("boom");
		expect(list[3].detail).toBe("stopped");
	});

	it("maps the committed transcript, live generation and tool progress without a new request", async () => {
		const { source, calls } = fakeHost(
			[child("a", "working")],
			view(
				{
					generation: {
						attempt: 1,
						message: {
							role: "assistant",
							content: [{ type: "text", text: "partial" }],
							api: "anthropic-messages",
							provider: "fixture",
							model: "fixture-model",
							usage: fauxAssistantMessage("").usage,
							stopReason: "stop",
							timestamp: 0,
						},
					},
					tools: [{ callId: "call-1", name: "read", status: "running", output: "so far" }],
				},
				"answer",
			),
		);

		const observation = await source.observe("durable/a", { advance: () => {}, end: () => {} });
		expect(observation.value).toEqual({
			messages: [
				{
					role: "assistant",
					text: "answer",
					message: expect.objectContaining({ role: "assistant", model: expect.any(String) }),
				},
			],
			live: "partial",
			liveMessage: expect.objectContaining({ content: [{ type: "text", text: "partial" }] }),
			tools: [{ callId: "call-1", name: "read", status: "running", started: true, output: "so far" }],
		});
		// The manager receives its own id, never the namespaced one the UI routes by.
		expect(calls).toEqual(["observe:a"]);
		expect(observation.value.tools[0]).not.toHaveProperty("args");
		expect(observation.value.tools[0]).not.toHaveProperty("result");
	});

	it("joins tool arguments with the committed result and retains the card after the live slot disappears", async () => {
		const args = { path: "notes.txt" };
		const content = [{ type: "text", text: "permission denied" }] as const;
		const details = { path: args.path };
		const answer = fauxAssistantMessage([
			{ type: "text", text: "answer" },
			fauxToolCall("read", args, { id: "call-1" }),
		]);
		const base = view({ tools: [{ callId: "call-1", name: "read", status: "done" }] });
		const [entry] = base.entries;
		const completed: ConversationView = {
			...base,
			entries: [
				{ ...entry, model: [answer] },
				{
					...entry,
					model: [
						{
							role: "toolResult",
							toolCallId: "call-1",
							toolName: "read",
							content: [...content],
							details,
							isError: true,
							durationMs: 15,
							timestamp: 0,
						},
					],
				},
			],
		};
		const { source, observers } = fakeHost([], completed);
		const advance = vi.fn();
		const observation = await source.observe("durable/a", { advance, end: () => {} });
		const card = expect.objectContaining({
			callId: "call-1",
			name: "read",
			started: true,
			args,
			messageIndex: 0,
			result: expect.objectContaining({ content, details, isError: true, durationMs: 15 }),
		});
		expect(observation.value.messages).toEqual([{ role: "assistant", text: "answer", message: answer }]);
		expect(observation.value.tools).toEqual([card]);
		observers[0].advance(
			{ kind: "value", value: { ...completed, docs: {} }, ops: [], retired: false },
			{} as Parameters<Observer<ConversationView>["advance"]>[1],
		);
		expect(advance).toHaveBeenCalledWith(expect.objectContaining({ tools: [card] }));
	});

	it("forwards value advances only, and detach and end reach the manager", async () => {
		const { source, calls, observers } = fakeHost([child("a", "working")], view());
		const advance = vi.fn();
		const end = vi.fn();
		const observation = await source.observe("durable/a", { advance, end });

		observers[0].advance(
			{ kind: "value", value: view({}, "committed"), ops: [], retired: false },
			{} as Parameters<Observer<ConversationView>["advance"]>[1],
		);
		expect(advance).toHaveBeenCalledWith(
			expect.objectContaining({ messages: [expect.objectContaining({ role: "assistant", text: "committed" })] }),
		);

		advance.mockClear();
		observers[0].advance({ kind: "retired", ops: [] } as never, {} as never);
		expect(advance).not.toHaveBeenCalled();

		observers[0].end({} as never);
		expect(end).toHaveBeenCalledOnce();
		observation.detach();
		expect(calls).toContain("detach");
	});

	it("exposes no manager mutation method to the UI", () => {
		const { source } = fakeHost([], view());
		expect(Object.keys(source).sort()).toEqual(["id", "list", "observe", "subscribe"]);
		for (const forbidden of ["send", "stop", "archive", "cancel", "executeTool", "changed", "finalize"]) {
			expect(source).not.toHaveProperty(forbidden);
		}
	});
});
