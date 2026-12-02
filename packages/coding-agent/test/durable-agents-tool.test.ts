import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDurableAgentsTool } from "../src/core/durable/index.ts";
import { DurableAgentManager } from "../src/core/durable/manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";

let directory: string;
// The host created by the last createTool() call; tests that need storage inspect this one.
let host: DurableAgentManager;
const hosts: DurableAgentManager[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-durable-agents-tool-"));
});

afterEach(async () => {
	await Promise.all(hosts.splice(0).map((created) => created.close()));
	rmSync(directory, { recursive: true, force: true });
});

function createTool(responses: FauxResponseStep[] = []) {
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	const sessionManager = SessionManager.inMemory(directory);
	host = new DurableAgentManager({
		models,
		sessionManager,
		agentDir: directory,
		profile: () => ({ cwd: directory, model: { provider: "faux", modelId: "faux-1" } }),
	});
	hosts.push(host);
	return createDurableAgentsTool({ host, sessionManager });
}

/** The tool answers with a single text block; every assertion below owns that shape. */
function resultText(content: readonly { type: string; text?: string }[]): string {
	return content[0]?.text ?? "";
}

describe("the agents tool", () => {
	it("uses an object declaration and rejects missing action arguments before opening storage", async () => {
		const definition = createTool();
		expect(definition.parameters).toMatchObject({ type: "object" });
		const tool = wrapToolDefinition(definition);
		await expect(tool.execute("missing-agents", { action: "spawn" })).rejects.toThrow("Agents are required");
		await expect(tool.execute("missing-id", { action: "send", message: "work" })).rejects.toThrow("id is required");
	});
	it("is inactive by default and runs its calls one at a time", () => {
		const tool = createTool();
		expect(tool.name).toBe("agents");
		expect(tool.defaultActive).toBe(false);
		expect(tool.executionMode).toBe("sequential");
	});

	it("takes a list of named agents with their tasks", () => {
		const tool = createTool();
		expect(Check(tool.parameters, { action: "run", agents: [{ name: "reader", task: "read the file" }] })).toBe(true);
		expect(Check(tool.parameters, { action: "spawn", agents: [{ name: "reader", task: "read the file" }] })).toBe(
			true,
		);
		expect(Check(tool.parameters, { agents: [{ name: "reader" }] })).toBe(false);
		expect(Check(tool.parameters, {})).toBe(false);
	});

	it("rejects more than eight agents without writing", async () => {
		// The provider-side schema already caps `maxItems: 8`; this payload bypasses schema validation on purpose to
		// pin the runtime guard underneath it.
		const tool = wrapToolDefinition(createTool());
		await expect(
			tool.execute("too-many", {
				action: "spawn",
				agents: Array.from({ length: 9 }, (_, index) => ({ name: `a${index}`, task: "work" })),
			}),
		).rejects.toThrow("between one and eight");
		expect(await host.list()).toEqual([]);
		expect(await host.activeTask()).toBeUndefined();
		const durable = join(directory, "durable");
		expect(existsSync(durable) ? readdirSync(durable).filter((name) => name.endsWith(".sqlite")) : []).toEqual([]);
	});

	it("runs a foreground group through the tool and reports progress", async () => {
		const tool = wrapToolDefinition(
			createTool([fauxAssistantMessage([fauxText("first")]), fauxAssistantMessage([fauxText("second")])]),
		);
		const updates: string[] = [];
		const result = await tool.execute(
			"run-1",
			{
				action: "run",
				agents: [
					{ name: "reader", task: "read" },
					{ name: "writer", task: "write" },
				],
			},
			undefined,
			(update) => updates.push(resultText(update.content)),
		);
		expect(JSON.parse(resultText(result.content))).toEqual([
			{ name: "reader", status: "answered", answer: "first" },
			{ name: "writer", status: "answered", answer: "second" },
		]);
		expect(updates.length).toBeGreaterThan(0);
		for (const update of updates) expect(update).toMatch(/^(reader|writer): answered/);
	});

	it("spawns through the tool without waiting for answers", async () => {
		const tool = wrapToolDefinition(createTool([fauxAssistantMessage([fauxText("done")])]));
		const spawned = await tool.execute("spawn-1", {
			action: "spawn",
			agents: [{ name: "reader", task: "work" }],
		});
		const ids = JSON.parse(resultText(spawned.content));
		expect(ids).toHaveLength(1);
		// spawn returns before the report lands, so the state settles asynchronously; wait for the terminal one.
		await vi.waitFor(async () =>
			expect(await host.list()).toMatchObject([{ id: ids[0], name: "reader", state: "answered" }]),
		);
		expect((await host.list()).map((child) => child.id)).toEqual(ids);
	});

	it("rejects commands against a finalized task", async () => {
		const tool = wrapToolDefinition(createTool([fauxAssistantMessage([fauxText("done")])]));
		const spawned = await tool.execute("spawn-1", {
			action: "spawn",
			agents: [{ name: "reader", task: "work" }],
		});
		const [id] = JSON.parse(resultText(spawned.content));
		await host.finalize();
		const commands = [
			{ action: "send", id, message: "more" },
			{ action: "stop", id },
			{ action: "archive", id },
			{ action: "answer", id },
		];
		for (const params of commands)
			await expect(tool.execute("after-final", params)).rejects.toThrow("The owning task has ended");
		const status = await tool.execute("after-final-status", { action: "status" });
		expect(JSON.parse(resultText(status.content))).toEqual([]);
	});

	it("lists only visible children of the active task", async () => {
		const tool = wrapToolDefinition(
			createTool([fauxAssistantMessage([fauxText("one")]), fauxAssistantMessage([fauxText("two")])]),
		);
		const spawned = await tool.execute("spawn-1", {
			action: "spawn",
			agents: [
				{ name: "reader", task: "one" },
				{ name: "writer", task: "two" },
			],
		});
		const [first, second] = JSON.parse(resultText(spawned.content));
		await tool.execute("archive-1", { action: "archive", id: second });
		const status = await tool.execute("status-1", { action: "status" });
		expect((JSON.parse(resultText(status.content)) as { id: string }[]).map((child) => child.id)).toEqual([first]);
		await host.finalize();
		const afterFinalize = await tool.execute("status-2", { action: "status" });
		expect(JSON.parse(resultText(afterFinalize.content))).toEqual([]);
	});
});
