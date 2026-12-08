// The extension view registry: identity, branch pinning, watches and task-scoped revocation.
import { describe, expect, it, vi } from "vitest";
import { type ReadonlySubagentSource, type SubagentViewMetadata, SubagentViews } from "../src/core/subagent-views.ts";

function metadata(overrides: Partial<SubagentViewMetadata> = {}): SubagentViewMetadata {
	return { key: "call-1#0", group: "call-1", name: "worker", cwd: "/work", ...overrides };
}

/** A registry whose branch the test can move, so pinning and navigation are observable. */
function createViews() {
	const branch: { leaf: string | null; reachable: Set<string> } = {
		leaf: "entry-1",
		reachable: new Set(["entry-1"]),
	};
	const views = new SubagentViews({ leafId: () => branch.leaf, onBranch: (id) => branch.reachable.has(id) });
	return { views, branch };
}

describe("subagent view registry", () => {
	it("publishes an independent working directory and structured tool results", async () => {
		const { views } = createViews();
		const publisher = views.publish("ext-a", metadata({ followsCwd: false }));
		const [summary] = await views.source.list();
		expect(summary.followsCwd).toBe(false);
		const advance = vi.fn();
		const observation = await views.source.observe(summary.id, { advance, end: () => {} });
		const tools = [
			{
				callId: "call-1",
				name: "read",
				status: "done",
				started: true,
				args: { path: "notes.txt" },
				result: { content: [{ type: "text", text: "notes" }], isError: false },
			},
		];
		publisher.update({ state: "working", tools });
		expect(advance).toHaveBeenCalledWith(expect.objectContaining({ tools }));
		observation.detach();
	});

	it("gives every slot, invocation and extension a distinct namespaced identity", async () => {
		const { views } = createViews();
		const first = views.publish("ext-a", metadata());
		views.publish("ext-a", metadata({ key: "call-1#1" }));
		views.publish("ext-a", metadata({ key: "call-2#0", group: "call-2" }));
		views.publish("ext-b", metadata());

		const list = await views.source.list();
		expect(list).toHaveLength(4);
		expect(new Set(list.map((summary) => summary.id)).size).toBe(4);
		expect(list.every((summary) => summary.source === "extension" && summary.name === "worker")).toBe(true);

		first.update({ state: "answered", detail: "done" });
		const answered = (await views.source.list()).filter((summary) => summary.state === "answered");
		expect(answered).toHaveLength(1);
		expect(answered[0].detail).toBe("done");
	});

	it("hides views pinned to a branch the parent has navigated away from", async () => {
		const { views, branch } = createViews();
		views.publish("ext-a", metadata());
		expect(await views.source.list()).toHaveLength(1);

		branch.leaf = "entry-2";
		branch.reachable = new Set(["entry-1", "entry-2"]);
		views.notify();
		// The pinned entry is still reachable, so appending to the same branch keeps the view.
		expect(await views.source.list()).toHaveLength(1);

		branch.leaf = "fork-1";
		branch.reachable = new Set(["fork-1"]);
		views.notify();
		expect(await views.source.list()).toHaveLength(0);

		const id = views.publish("ext-a", metadata()).update;
		void id;
		const [summary] = await views.source.list();
		await expect(views.source.observe(summary.id, { advance: () => {}, end: () => {} })).resolves.toBeDefined();
		// A view published on the fork is listed; the earlier one stays hidden rather than moving.
		expect(await views.source.list()).toHaveLength(1);
	});

	it("delivers the latest snapshot to each observer and detaches idempotently", async () => {
		const { views } = createViews();
		const publisher = views.publish("ext-a", metadata());
		const advance = vi.fn();
		const listener = vi.fn();
		views.source.subscribe(listener);
		const observation = await views.source.observe("extension/ext-a/0/call-1#0", { advance, end: () => {} });
		expect(observation.value).toEqual({ messages: [], live: undefined, tools: [] });

		publisher.update({
			state: "working",
			messages: [{ role: "assistant", text: "reading" }],
			live: "partial",
			tools: [{ callId: "call-1", name: "read", status: "running" }],
		});
		expect(advance).toHaveBeenCalledWith({
			messages: [{ role: "assistant", text: "reading" }],
			live: "partial",
			tools: [{ callId: "call-1", name: "read", status: "running" }],
		});
		expect(listener).toHaveBeenCalled();

		observation.detach();
		observation.detach();
		advance.mockClear();
		publisher.update({ state: "answered" });
		expect(advance).not.toHaveBeenCalled();
	});

	it("expires a finished task without letting a late publisher or observer resurrect a view", async () => {
		const { views } = createViews();
		const publisher = views.publish("ext-a", metadata());
		const end = vi.fn();
		const advance = vi.fn();
		await views.source.observe("extension/ext-a/0/call-1#0", { advance, end });

		views.expire();
		expect(end).toHaveBeenCalledOnce();
		expect(await views.source.list()).toEqual([]);

		publisher.update({ state: "answered" });
		expect(advance).not.toHaveBeenCalled();
		await expect(views.source.observe("extension/ext-a/0/call-1#0", { advance, end })).rejects.toThrow(
			"Child view is not available",
		);

		// A fresh task publishes under a new generation, so the old id stays dead.
		const next = views.publish("ext-a", metadata());
		const [summary] = await views.source.list();
		expect(summary.id).not.toBe("extension/ext-a/0/call-1#0");
		next.dispose();
		expect(await views.source.list()).toEqual([]);
	});

	it("exposes no control capability beyond listing, subscribing and observing", () => {
		const { views } = createViews();
		const source: ReadonlySubagentSource = views.source;
		expect(Object.keys(source).sort()).toEqual(["id", "list", "observe", "subscribe"]);
		for (const forbidden of ["send", "stop", "archive", "executeTool", "publish", "kill"]) {
			expect(source).not.toHaveProperty(forbidden);
		}
	});
});
