// The shared /agents view surface end to end: the example extension publishes fixture children.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import subagentExtension from "../../examples/extensions/subagent/index.ts";
import { CONFIG_DIR_NAME } from "../../src/config.ts";
import { createDurableSubagentSource } from "../../src/core/durable/view-source.ts";
import type { ExtensionAPI, ExtensionUIContext } from "../../src/core/extensions/index.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import type { SubagentViewSummary } from "../../src/core/subagent-views.ts";
import { createInteractiveTui } from "../../src/modes/interactive/interactive-mode.ts";
import { SubagentUi } from "../../src/modes/interactive/subagent-ui.ts";
import { getMarkdownTheme, initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "./harness.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/subagent-child.mjs", import.meta.url));

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** A parent turn that delegates one task to the example extension's `subagent` tool. */
function delegate(task: string) {
	return fauxAssistantMessage(
		[fauxToolCall("subagent", { agent: "worker", task, agentScope: "project", confirmProjectAgents: false })],
		{ stopReason: "toolUse" },
	);
}

async function parentSession(): Promise<Harness> {
	const harness = await createHarness({
		extensionFactories: [{ name: "subagent", factory: subagentExtension }],
		initialActiveToolNames: ["subagent"],
	});
	harnesses.push(harness);
	mkdirSync(join(harness.tempDir, CONFIG_DIR_NAME, "agents"), { recursive: true });
	writeFileSync(
		join(harness.tempDir, CONFIG_DIR_NAME, "agents", "worker.md"),
		"---\nname: worker\ndescription: test agent\n---\n",
	);
	await harness.session.bindExtensions({});
	return harness;
}

/** Runs the parent while `process.argv[1]` points the example's re-exec at the fixture child. */
async function withFixtureChild<T>(run: () => Promise<T>): Promise<T> {
	const original = process.argv[1];
	process.argv[1] = FIXTURE;
	try {
		return await run();
	} finally {
		process.argv[1] = original;
	}
}

describe("shared subagent views", () => {
	it("lists an extension child beside a Durable one and inspects it without new work", async () => {
		const harness = await parentSession();
		const releaseFile = join(harness.tempDir, "release");
		harness.setResponses([delegate(`tool-wait:${releaseFile}`), fauxAssistantMessage("parent final")]);

		await withFixtureChild(async () => {
			const run = harness.session.prompt("delegate").catch(() => {});
			await vi.waitFor(async () => expect(await harness.session.subagentViews.list()).toHaveLength(1));

			const [child] = await harness.session.subagentViews.list();
			expect(child.source).toBe("extension");
			expect(child.name).toBe("worker");
			expect(child.state).toBe("working");

			// The same selector lists both engines; Durable children keep their own identities.
			const durable = createDurableSubagentSource({
				list: async () => [
					{
						id: "durable-1",
						name: "worker",
						groupId: "group",
						conversationId: 1,
						reporterId: "task",
						reporters: [],
						requestId: "request",
						cwd: "/work",
						followsCwd: false,
						archived: false,
						state: "answered",
					},
				],
				subscribe: () => () => {},
				observe: async () => {
					throw new Error("not opened by this test");
				},
			} as never);
			const statuses: SubagentViewSummary[][] = [];
			initTheme("dark");
			const tui = createInteractiveTui({
				tuiMode: "regular",
				showHardwareCursor: false,
				logDirectory: harness.tempDir,
				terminal: new VirtualTerminal(80, 20),
			});
			let component: Component | undefined;
			const show: ExtensionUIContext["custom"] = (factory) =>
				new Promise((resolve, reject) => {
					Promise.resolve(factory(tui, theme, new KeybindingsManager(), resolve)).then((view) => {
						component = view;
					}, reject);
				});
			const ui = new SubagentUi({
				sources: [harness.session.subagentViews, durable],
				show,
				renderContext: () => ({
					cwd: harness.tempDir,
					markdownTheme: getMarkdownTheme(),
					markdownTransformers: [],
					toolOptions: {},
					hideThinkingBlock: false,
					hiddenThinkingLabel: "",
					resolveToolRenderers: () => undefined,
				}),
				onStatus: (children) => statuses.push([...children]),
				onError: () => {},
			});
			try {
				const opened = ui.open();
				await vi.waitFor(() => expect(component).toBeDefined());
				expect((statuses.at(-1) ?? []).map((summary) => summary.source).sort()).toEqual(["durable", "extension"]);
				expect(new Set((statuses.at(-1) ?? []).map((summary) => summary.id)).size).toBe(2);
				component?.handleInput?.("\r");
				await vi.waitFor(() => expect(component?.render(80).at(-1)).toContain("read only"));
				await vi.waitFor(() => expect(component?.render(80).join("\n")).toContain("working"));
				component?.handleInput?.("another prompt");
				component?.handleInput?.("\r");
				expect(harness.getPendingResponseCount()).toBe(1);
				expect(harness.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
				component?.handleInput?.("\x1b");
				await opened;
			} finally {
				ui.dispose();
				writeFileSync(releaseFile, "release");
				await run;
			}
		});
	});

	it("expires every task handle after the parent's successful final answer", async () => {
		const harness = await parentSession();
		harness.setResponses([delegate("plain"), fauxAssistantMessage("parent final")]);

		await withFixtureChild(async () => {
			await harness.session.prompt("delegate");
			expect(await harness.session.subagentViews.list()).toEqual([]);
		});
	});

	it("keeps views while a boundary continues the task, then expires them after the real answer", async () => {
		let continued = false;
		const samples: number[] = [];
		const harness = await createHarness({
			extensionFactories: [
				{ name: "subagent", factory: subagentExtension },
				{
					name: "continue-once",
					factory: (pi: ExtensionAPI) => {
						pi.on("agent_before_settle", async () => {
							if (continued) return;
							continued = true;
							samples.push((await session().subagentViews.list()).length);
							return { continue: true };
						});
					},
				},
			],
			initialActiveToolNames: ["subagent"],
		});
		harnesses.push(harness);
		const session = () => harness.session;
		mkdirSync(join(harness.tempDir, CONFIG_DIR_NAME, "agents"), { recursive: true });
		writeFileSync(
			join(harness.tempDir, CONFIG_DIR_NAME, "agents", "worker.md"),
			"---\nname: worker\ndescription: test agent\n---\n",
		);
		await harness.session.bindExtensions({});
		harness.setResponses([
			delegate("plain"),
			fauxAssistantMessage("intermediate answer"),
			fauxAssistantMessage("final answer"),
		]);

		await withFixtureChild(async () => {
			await harness.session.prompt("delegate");
		});

		// The intermediate answer still had its child; only the later final answer expired it.
		expect(samples).toEqual([1]);
		expect(await harness.session.subagentViews.list()).toEqual([]);
	});

	it("keeps views inspectable when the parent aborts instead of answering", async () => {
		const harness = await parentSession();
		const releaseFile = join(harness.tempDir, "release");
		harness.setResponses([delegate(`tool-wait:${releaseFile}`), fauxAssistantMessage("never reached")]);

		await withFixtureChild(async () => {
			const run = harness.session.prompt("delegate").catch(() => {});
			await vi.waitFor(async () => expect(await harness.session.subagentViews.list()).toHaveLength(1));
			await harness.session.abort();
			await run;
			// An aborted task did not answer successfully, so its children stay inspectable.
			expect(await harness.session.subagentViews.list()).toHaveLength(1);
		});
	});

	it("revokes extension publishers on reload so a stale handle cannot recreate a view", async () => {
		const harness = await parentSession();
		const releaseFile = join(harness.tempDir, "release");
		harness.setResponses([delegate(`tool-wait:${releaseFile}`), fauxAssistantMessage("parent final")]);

		await withFixtureChild(async () => {
			const run = harness.session.prompt("delegate").catch(() => {});
			await vi.waitFor(async () => expect(await harness.session.subagentViews.list()).toHaveLength(1));
			writeFileSync(releaseFile, "release");
			await run;

			// A fresh task republishes under its own generation; reloading drops the registry entirely.
			harness.appendResponses([delegate("plain"), fauxAssistantMessage("second final")]);
			await harness.session.prompt("delegate again");
			expect(await harness.session.subagentViews.list()).toEqual([]);

			await harness.session.reload();
			expect(await harness.session.subagentViews.list()).toEqual([]);
			await expect(
				harness.session.subagentViews.observe("extension/anything/0/call#0", { advance: () => {}, end: () => {} }),
			).rejects.toThrow();
		});
	});
});
