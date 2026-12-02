import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage as childMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentLifecycle } from "../src/core/durable/lifecycle.ts";
import { DurableAgentManager } from "../src/core/durable/manager.ts";
import { AGENT_REPORT_TYPE } from "../src/core/durable/report-bridge.ts";
import { type CustomMessageEntry, SessionManager } from "../src/core/session-manager.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const hosts: DurableAgentManager[] = [];
const harnesses: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function directory(): string {
	const path = mkdtempSync(join(tmpdir(), "pi-agent-recovery-"));
	directories.push(path);
	return path;
}

function reportEntries(parent: SessionManager): CustomMessageEntry[] {
	return parent
		.getBranch()
		.filter(
			(entry): entry is CustomMessageEntry =>
				entry.type === "custom_message" && entry.customType === AGENT_REPORT_TYPE,
		);
}

function setup() {
	const models = createModels();
	const child = fauxProvider();
	models.setProvider(child.provider);
	const parent = SessionManager.inMemory();
	const origin = parent.appendMessage({ role: "user", content: "unfinished task", timestamp: 0 });
	// One agent directory per test: a reopened host on an in-memory session finds its store only there.
	const agentDir = directory();
	const open = () => {
		const host = new DurableAgentManager({
			models,
			sessionManager: parent,
			agentDir,
			profile: () => ({ cwd: process.cwd(), model: { provider: "faux", modelId: "faux-1" } }),
		});
		hosts.push(host);
		return host;
	};
	const bind = async (host: DurableAgentManager, responses: FauxResponseStep[] = []) => {
		const harness = await createHarness({
			sessionManager: parent,
			extensionFactories: [createAgentLifecycle(host, parent)],
		});
		harnesses.push(harness);
		harness.setResponses(responses);
		await harness.session.bindExtensions({});
		return harness;
	};
	return { child, parent, origin, open, bind };
}

/** A child request that starts and never answers until its run is aborted. */
function blockingChild(child: ReturnType<typeof fauxProvider>) {
	let started!: () => void;
	const start = new Promise<void>((resolve) => {
		started = resolve;
	});
	child.setResponses([
		(_request, options) =>
			new Promise((_resolve, reject) => {
				started();
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			}),
	]);
	return { start };
}

describe("durable agent recovery", () => {
	it("resumes the same child work on reopen without another agents call", async () => {
		const { child, parent, origin, open, bind } = setup();
		const { start } = blockingChild(child);
		const first = open();
		const [id] = await first.spawn("task", origin, "spawn", [{ name: "reader", task: "read the unfinished plan" }]);
		await start;
		await first.close();
		let resumedPrompt = "";
		child.setResponses([
			(context) => {
				resumedPrompt = JSON.stringify(context.messages);
				return childMessage([fauxText("recovered answer")]);
			},
		]);
		const host = open();
		const harness = await bind(host, [fauxAssistantMessage("Recovered final answer")]);
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		// The report names the conversation that was interrupted, so the same child work resumed.
		expect(reportEntries(parent)).toHaveLength(1);
		expect(reportEntries(parent)[0].content).toContain("recovered answer");
		expect(reportEntries(parent)[0].details).toMatchObject({ childId: id });
		expect(child.state.callCount).toBe(2);
		// The resumed request carried the original task once, not a second submission next to it.
		expect(resumedPrompt.match(/read the unfinished plan/g)).toHaveLength(1);
		// Nothing in the reopened session called the agents tool; recovery ran without it.
		expect(parent.getBranch().some((entry) => entry.type === "message" && entry.message.role === "toolResult")).toBe(
			false,
		);
		expect(reportEntries(parent)).toHaveLength(1);
		expect(await host.activeTask()).toBeUndefined();
	});

	it("never resumes old work after the task finalized before the close", async () => {
		const { child, origin, parent, open, bind } = setup();
		const { start } = blockingChild(child);
		const first = open();
		const [id] = await first.spawn("task", origin, "spawn", [{ name: "reader", task: "read" }]);
		await start;
		await first.finalize();
		await first.close();
		let generation = 0;
		child.setResponses([
			() => {
				generation++;
				return childMessage([fauxText("must not run")]);
			},
		]);
		const host = open();
		const harness = await bind(host, [fauxAssistantMessage("Must never answer")]);
		// The close left a finalized task behind; restoring it performs no work of any kind.
		expect(generation).toBe(0);
		expect(child.state.callCount).toBe(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(0);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(await host.list()).toEqual([]);
		expect(await host.reports()).toEqual([]);
		expect(await host.activeTask()).toBeUndefined();
		expect(reportEntries(parent)).toEqual([]);
		await expect(host.send(id, "late", "again", false)).rejects.toThrow("ended");
	});

	it("resumes cleanup only when the crash landed between finalizing and cleanup", async () => {
		const { child, parent, origin, open, bind } = setup();
		const { start } = blockingChild(child);
		const first = open();
		const [id] = await first.spawn("task", origin, "spawn", [{ name: "reader", task: "read" }]);
		await start;
		// Substitution: finalize() records this durable intent before it retires the scope, and a crash in
		// between that step and the retirement commit can only be produced inside the process. The test writes
		// the same custom entry the production code writes and closes before the retirement commit lands.
		parent.appendCustomEntry("agents-task-finalizing:task", {});
		await first.close();
		let generation = 0;
		child.setResponses([
			() => {
				generation++;
				return childMessage([fauxText("must not run")]);
			},
		]);
		const host = open();
		const harness = await bind(host, [fauxAssistantMessage("Must never answer")]);
		await vi.waitFor(async () => expect(await host.reports()).toEqual([]));
		expect(generation).toBe(0);
		expect(child.state.callCount).toBe(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(0);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(await host.list()).toEqual([]);
		expect(await host.activeTask()).toBeUndefined();
		expect(reportEntries(parent)).toEqual([]);
		await expect(host.send(id, "late", "again", false)).rejects.toThrow("ended");
		// Cleanup is repeatable: the next reopen finishes it again and still runs nothing.
		await host.close();
		const again = open();
		await again.restore();
		expect(generation).toBe(0);
		expect(child.state.callCount).toBe(1);
		expect(await again.list()).toEqual([]);
		expect(await again.reports()).toEqual([]);
		expect(await again.activeTask()).toBeUndefined();
	});

	it("replays a group and a submission without duplicating children or requests", async () => {
		const { child, origin, open } = setup();
		const { start } = blockingChild(child);
		const requests = [{ name: "reader", task: "read the unfinished plan" }];
		const first = open();
		const [id] = await first.spawn("task", origin, "spawn-call", requests);
		await start;
		await first.close();
		let resumedPrompt = "";
		child.setResponses([
			(context) => {
				resumedPrompt = JSON.stringify(context.messages);
				return childMessage([fauxText("resumed answer")]);
			},
			childMessage([fauxText("follow-up answer")]),
		]);
		const host = open();
		await host.restore();
		await vi.waitFor(async () =>
			expect(await host.answer(id)).toEqual({ status: "answered", answer: "resumed answer" }),
		);
		// Substitution: a replayed tool call is reproduced by calling the host with the arguments
		// createDurableAgentsTool passes (its tool-call id as command id, the owning task as scope, the same
		// requests). No parent session is bound here: a bound session's final answer would expire the task
		// before the replayed submission could be asserted.
		expect(await host.spawn("task", origin, "spawn-call", requests)).toEqual([id]);
		expect((await host.list()).map((entry) => entry.id)).toEqual([id]);
		expect(child.state.callCount).toBe(2);
		// A replayed submission reuses its receipt instead of running the child twice.
		await host.send(id, "send-call", "read the rest", false);
		await host.send(id, "send-call", "read the rest", false);
		await vi.waitFor(async () =>
			expect(await host.answer(id)).toEqual({ status: "answered", answer: "follow-up answer" }),
		);
		expect(child.state.callCount).toBe(3);
		// The two submissions produced exactly two results, one per child request.
		const reports = await host.reports();
		expect(reports).toHaveLength(2);
		expect(resumedPrompt.match(/read the unfinished plan/g)).toHaveLength(1);
		expect(new Set(reports.map((report) => report.id)).size).toBe(2);
		expect(reports.map((report) => report.outcome)).toEqual([
			{ status: "answered", answer: "resumed answer" },
			{ status: "answered", answer: "follow-up answer" },
		]);
	});
});
