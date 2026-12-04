import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage as childMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDurableAgentsTool } from "../../src/core/durable/agents-tool.ts";
import { createAgentLifecycle } from "../../src/core/durable/lifecycle.ts";
import { DurableAgentManager } from "../../src/core/durable/manager.ts";
import { AGENT_REPORT_TYPE, AgentReportBridge } from "../../src/core/durable/report-bridge.ts";
import { type CustomMessageEntry, SessionManager } from "../../src/core/session-manager.ts";
import type { InlineExtension } from "../../src/index.ts";
import { createHarness, getAssistantTexts, type Harness } from "./harness.ts";

const hosts: DurableAgentManager[] = [];
const harnesses: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function directory(): string {
	const path = mkdtempSync(join(tmpdir(), "pi-agent-reports-"));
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

function customTypes(parent: SessionManager): string[] {
	return parent.getBranch().flatMap((entry) => (entry.type === "custom_message" ? [entry.customType] : []));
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
	const bind = async (
		host: DurableAgentManager,
		options: { responses?: FauxResponseStep[]; withTool?: boolean; before?: InlineExtension[] } = {},
	) => {
		const factories: InlineExtension[] = [...(options.before ?? []), createAgentLifecycle(host, parent)];
		if (options.withTool)
			factories.push((pi) => pi.registerTool(createDurableAgentsTool({ host, sessionManager: parent })));
		const harness = await createHarness({
			sessionManager: parent,
			initialActiveToolNames: options.withTool ? ["agents"] : undefined,
			extensionFactories: factories,
		});
		harnesses.push(harness);
		harness.setResponses(options.responses ?? []);
		await harness.session.bindExtensions({});
		return harness;
	};
	return { child, parent, origin, open, bind };
}

describe("durable agent report admission", () => {
	it("delivers every ready report before the recovered parent answers", async () => {
		const { child, parent, origin, open, bind } = setup();
		child.setResponses([childMessage([fauxText("reader result")]), childMessage([fauxText("tester result")])]);
		const first = open();
		await first.spawn("task", origin, "spawn", [
			{ name: "reader", task: "read" },
			{ name: "tester", task: "test" },
		]);
		await vi.waitFor(async () => expect(await first.reports()).toHaveLength(2));
		await first.close();
		const host = open();
		let context = "";
		const harness = await bind(host, {
			responses: [
				(request) => {
					context = JSON.stringify(request.messages);
					return fauxAssistantMessage("Recovered final answer");
				},
				fauxAssistantMessage("Must not start another turn"),
			],
		});
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		expect(context).toContain("reader result");
		expect(context).toContain("tester result");
		expect(reportEntries(parent)).toHaveLength(2);
		expect(await host.reports()).toEqual([]);
		expect(await host.activeTask()).toBeUndefined();
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("delivers a deferred report when navigation returns to its origin branch", async () => {
		const { child, parent, open, bind } = setup();
		const fork = parent.getLeafId()!;
		const origin = parent.appendMessage({ role: "user", content: "owning task", timestamp: 1 });
		const originLeaf = parent.appendCustomEntry("origin", {});
		parent.branch(fork);
		parent.appendMessage({ role: "user", content: "another branch", timestamp: 1 });
		child.setResponses([childMessage([fauxText("deferred result")])]);
		const host = open();
		const harness = await bind(host, { responses: [fauxAssistantMessage("Returned final answer")] });
		const changed = vi.fn();
		const unsubscribe = host.subscribe(changed);
		await host.spawn("task", origin, "spawn", [{ name: "reader", task: "read" }]);
		await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
		expect(await host.reports()).toHaveLength(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(0);
		changed.mockClear();
		await harness.session.navigateTree(originLeaf, { summarize: false });
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		expect(changed).toHaveBeenCalled();
		expect(reportEntries(parent)).toHaveLength(1);
		expect(reportEntries(parent)[0].content).toContain("deferred result");
		expect(await host.reports()).toEqual([]);
		unsubscribe();
	});

	it("delivers one report when the crash landed before the parent appended it", async () => {
		const { child, parent, origin, open, bind } = setup();
		child.setResponses([childMessage([fauxText("recovered answer")])]);
		const first = open();
		await first.spawn("task", origin, "spawn", [{ name: "reader", task: "read" }]);
		await vi.waitFor(async () => expect(await first.reports()).toHaveLength(1));
		// Crash before any parent turn observed the outbox: the report exists only in the durable store.
		await first.close();
		const host = open();
		const harness = await bind(host, { responses: [fauxAssistantMessage("Recovered final answer")] });
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		expect(reportEntries(parent)).toHaveLength(1);
		expect(reportEntries(parent)[0].content).toContain("recovered answer");
		expect(await host.reports()).toEqual([]);
		expect(await host.activeTask()).toBeUndefined();
	});

	it("acknowledges an already appended report once without appending it again", async () => {
		const { child, parent, origin, open, bind } = setup();
		child.setResponses([childMessage([fauxText("recovered answer")])]);
		const first = open();
		await first.spawn("task", origin, "spawn", [{ name: "reader", task: "read" }]);
		await vi.waitFor(async () => expect(await first.reports()).toHaveLength(1));
		// Substitution: a crash between the transcript append and the outbox acknowledgement is an instant
		// inside the running process. The draft comes from the production bridge and is appended through the
		// same SessionManager call the session uses, so the reopened transcript holds exactly the state that
		// window leaves: one persisted report and an outbox entry that was never acknowledged.
		const [draft] = await new AgentReportBridge(parent, first).collect();
		if (draft.type !== "custom_message") throw new Error("Expected a report draft");
		parent.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
		await first.close();
		const host = open();
		const harness = await bind(host, { responses: [fauxAssistantMessage("Continued final answer")] });
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		expect(reportEntries(parent)).toHaveLength(1);
		expect(await host.reports()).toEqual([]);
		expect(await host.activeTask()).toBeUndefined();
		// The persisted report without a later assistant response resumed the unfinished parent turn.
		expect(customTypes(parent)).toContain("agents-resume");
		expect(getAssistantTexts(harness)).toEqual(["Continued final answer"]);
	});

	it("does not append a report into a running parent turn", async () => {
		const { child, parent, open, bind } = setup();
		child.setResponses([childMessage([fauxText("child answer")])]);
		const host = open();
		let reportsDuringTurn = -1;
		const harness = await bind(host, {
			withTool: true,
			responses: [
				fauxAssistantMessage(
					[fauxToolCall("agents", { action: "spawn", agents: [{ name: "reader", task: "read" }] })],
					{ stopReason: "toolUse" },
				),
				async () => {
					await vi.waitFor(async () => expect(await host.reports()).toHaveLength(1));
					reportsDuringTurn = reportEntries(parent).length;
					return fauxAssistantMessage("Final answer");
				},
			],
		});
		await harness.session.prompt("Start a child and finish");
		// The report was already in the outbox while the parent turn streamed, and it stayed out of the
		// transcript until the final answer dropped it with the rest of the task's child work.
		expect(reportsDuringTurn).toBe(0);
		expect(reportEntries(parent)).toEqual([]);
		expect(await host.reports()).toEqual([]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(await host.activeTask()).toBeUndefined();
	});

	it("wakes an idle parent exactly once for a report", async () => {
		const { child, parent, origin, open, bind } = setup();
		child.setResponses([childMessage([fauxText("idle wake answer")])]);
		const host = open();
		const harness = await bind(host, {
			responses: [fauxAssistantMessage("Idle final answer"), fauxAssistantMessage("Must never be requested")],
		});
		expect(harness.eventsOfType("agent_settled")).toHaveLength(0);
		await host.spawn("task", origin, "spawn", [{ name: "reader", task: "read" }]);
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		expect(reportEntries(parent)).toHaveLength(1);
		expect(getAssistantTexts(harness)).toEqual(["Idle final answer"]);
		expect(await host.reports()).toEqual([]);
		// The spare response is still queued: the completion notification started one turn, not two.
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("admits a report only for its own branch and task", async () => {
		const { child, parent, origin, open, bind } = setup();
		child.setResponses([
			childMessage([fauxText("other branch answer")]),
			childMessage([fauxText("own branch answer")]),
		]);
		const host = open();
		const harness = await bind(host, { responses: [fauxAssistantMessage("Final for the own-branch task")] });
		// The registry stamps the branch the task was opened for; another tab's branch never sees the report.
		await host.spawn("task", "branch-of-another-tab", "spawn", [{ name: "reader", task: "read" }]);
		await vi.waitFor(async () => expect(await host.reports()).toHaveLength(1));
		expect(reportEntries(parent)).toEqual([]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(0);
		// Deferred, not acknowledged: the report stays for its own branch to admit later.
		expect(await host.reports()).toHaveLength(1);
		// A retired task's report cannot be delivered to the task that replaces it.
		await host.finalize();
		expect(await host.reports()).toEqual([]);
		await host.spawn("next", origin, "next-spawn", [{ name: "reader", task: "read again" }]);
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		expect(reportEntries(parent)).toHaveLength(1);
		expect(reportEntries(parent)[0].content).toContain("own branch answer");
	});

	it("finalizes on the final answer while a child report competes at the settle boundary", async () => {
		const { child, parent, open, bind } = setup();
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		child.setResponses([
			async () => {
				await released;
				return childMessage([fauxText("competing child answer")]);
			},
		]);
		const host = open();
		let reportsAtSettle = -1;
		const harness = await bind(host, {
			withTool: true,
			before: [
				(pi) => {
					pi.on("agent_before_settle", async () => {
						await vi.waitFor(async () => expect(await host.reports()).toHaveLength(1));
						reportsAtSettle = reportEntries(parent).length;
					});
				},
			],
			responses: [
				fauxAssistantMessage(
					[fauxToolCall("agents", { action: "spawn", agents: [{ name: "reader", task: "read" }] })],
					{ stopReason: "toolUse" },
				),
				() => {
					// Release the child just before the final answer so its report lands during the settle boundary.
					release();
					return fauxAssistantMessage("Final answer before the child report");
				},
			],
		});
		await harness.session.prompt("Spawn a child and answer before it finishes");
		expect(reportsAtSettle).toBe(0);
		expect(reportEntries(parent)).toEqual([]);
		expect(await host.reports()).toEqual([]);
		expect(getAssistantTexts(harness)).toEqual(["", "Final answer before the child report"]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(await host.activeTask()).toBeUndefined();
		// The child request ran once and was not restarted by the wake that raced the final answer.
		expect(child.state.callCount).toBe(1);
	});

	it("never restarts the parent loop for a late child result after finalization", async () => {
		const { child, parent, open, bind } = setup();
		let aborted = false;
		let started!: () => void;
		const start = new Promise<void>((resolve) => {
			started = resolve;
		});
		child.setResponses([
			(_request, options) =>
				new Promise((_resolve, reject) => {
					started();
					options?.signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(options.signal?.reason);
						},
						{ once: true },
					);
				}),
		]);
		const host = open();
		const harness = await bind(host, {
			withTool: true,
			responses: [
				fauxAssistantMessage(
					[fauxToolCall("agents", { action: "spawn", agents: [{ name: "reader", task: "read" }] })],
					{ stopReason: "toolUse" },
				),
				async () => {
					await start;
					return fauxAssistantMessage("Final answer that expires the child");
				},
				fauxAssistantMessage("Must never be requested"),
			],
		});
		await harness.session.prompt("Spawn a child and finish first");
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		const turns = harness.eventsOfType("turn_start").length;
		// The aborted reporter notifies the host after the parent settled; that wake finds a closed gate.
		await vi.waitFor(() => expect(aborted).toBe(true));
		await vi.waitFor(async () => expect(await host.list()).toEqual([]));
		expect(harness.eventsOfType("turn_start")).toHaveLength(turns);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(reportEntries(parent)).toEqual([]);
		// Neither does a restart replay a late report into a new loop.
		await host.close();
		const reopened = open();
		await reopened.restore();
		expect(await reopened.reports()).toEqual([]);
		expect(await reopened.activeTask()).toBeUndefined();
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("turn_start")).toHaveLength(turns);
	});
});
