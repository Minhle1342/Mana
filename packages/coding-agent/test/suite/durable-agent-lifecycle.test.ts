import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage as childMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDurableAgentsTool } from "../../src/core/durable/agents-tool.ts";
import { createAgentLifecycle } from "../../src/core/durable/lifecycle.ts";
import { DurableAgentManager } from "../../src/core/durable/manager.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const resources: { host: DurableAgentManager; harness: Harness }[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const { host, harness } of resources.splice(0)) {
		await host.close();
		harness.cleanup();
	}
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function directory(): string {
	const path = mkdtempSync(join(tmpdir(), "pi-child-lifecycle-"));
	directories.push(path);
	return path;
}

describe("parent completion owns child lifetime", () => {
	it("admits a recovered outbox result once when restore and completion notifications race", async () => {
		const models = createModels();
		const child = fauxProvider();
		models.setProvider(child.provider);
		child.setResponses([childMessage([fauxText("recovered answer")])]);
		const parent = SessionManager.inMemory();
		const origin = parent.appendMessage({ role: "user", content: "unfinished task", timestamp: 0 });
		const options = {
			models,
			sessionManager: parent,
			agentDir: directory(),
			profile: () => ({ cwd: process.cwd(), model: { provider: "faux", modelId: "faux-1" } }),
		};
		const first = new DurableAgentManager(options);
		try {
			await first.spawn("recover", origin, "spawn", [{ name: "reader", task: "work" }]);
			await vi.waitFor(async () => expect(await first.reports()).toHaveLength(1));
		} finally {
			await first.close();
		}
		const host = new DurableAgentManager(options);
		const harness = await createHarness({
			sessionManager: parent,
			extensionFactories: [createAgentLifecycle(host, parent)],
		});
		resources.push({ host, harness });
		harness.setResponses([fauxAssistantMessage("Recovered final answer")]);
		await harness.session.bindExtensions({});
		await vi.waitFor(() => expect(harness.eventsOfType("agent_settled")).toHaveLength(1));
		expect(
			parent.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === "agents-report"),
		).toHaveLength(1);
		expect(await host.activeTask()).toBeUndefined();
		expect(harness.getPendingResponseCount()).toBe(0);
	});
	it("drains running children before settling a final answer and never wakes the parent afterwards", async () => {
		const models = createModels();
		const child = fauxProvider();
		models.setProvider(child.provider);
		let started!: () => void;
		const start = new Promise<void>((resolve) => {
			started = resolve;
		});
		let aborted = false;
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
		const parent = SessionManager.inMemory();
		const host = new DurableAgentManager({
			models,
			sessionManager: parent,
			agentDir: directory(),
			profile: () => ({ cwd: process.cwd(), model: { provider: "faux", modelId: "faux-1" } }),
		});
		const harness = await createHarness({
			sessionManager: parent,
			initialActiveToolNames: ["agents"],
			extensionFactories: [
				createAgentLifecycle(host, parent),
				(pi) => pi.registerTool(createDurableAgentsTool({ host, sessionManager: parent })),
			],
		});
		resources.push({ host, harness });
		await harness.session.bindExtensions({});
		let id = "";
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("agents", { action: "spawn", agents: [{ name: "reader", task: "unfinished" }] })],
				{ stopReason: "toolUse" },
			),
			async () => {
				await start;
				id = (await host.list())[0].id;
				return fauxAssistantMessage("Finished");
			},
		]);
		await harness.session.prompt("Start a child and finish");
		expect(aborted).toBe(true);
		expect(await host.list()).toEqual([]);
		expect(await host.reports()).toEqual([]);
		await expect(host.send(id, "late", "again", false)).rejects.toThrow("ended");
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("does not finalize at a tool-call boundary or at an intermediate answer that an extension continues", async () => {
		const models = createModels();
		const child = fauxProvider();
		models.setProvider(child.provider);
		child.setResponses([childMessage([fauxText("child done")])]);
		const parent = SessionManager.inMemory();
		const host = new DurableAgentManager({
			models,
			sessionManager: parent,
			agentDir: directory(),
			profile: () => ({ cwd: process.cwd(), model: { provider: "faux", modelId: "faux-1" } }),
		});
		let continueOnce = true;
		const harness = await createHarness({
			sessionManager: parent,
			initialActiveToolNames: ["agents"],
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						if (continueOnce) {
							continueOnce = false;
							return {
								continue: true,
								entries: [
									{ type: "custom_message", customType: "continue", content: "Continue", display: false },
								],
							};
						}
					});
				},
				createAgentLifecycle(host, parent),
				(pi) => pi.registerTool(createDurableAgentsTool({ host, sessionManager: parent })),
			],
		});
		resources.push({ host, harness });
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("agents", { action: "spawn", agents: [{ name: "reader", task: "work" }] })],
				{ stopReason: "toolUse" },
			),
			() => {
				expect(host.isTaskActive("task:unused")).toBe(false);
				return fauxAssistantMessage("Intermediate");
			},
			async () => {
				expect(await host.activeTask()).toBeDefined();
				return fauxAssistantMessage("Final");
			},
		]);
		await harness.session.prompt("Work");
		expect(
			harness.session.messages
				.filter((message) => message.role === "assistant")
				.map((message) => ({ stopReason: message.stopReason, error: message.errorMessage })),
		).toEqual([
			{ stopReason: "toolUse", error: undefined },
			{ stopReason: "stop", error: undefined },
			{ stopReason: "stop", error: undefined },
		]);
		expect(await host.activeTask()).toBeUndefined();
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
	});
});
