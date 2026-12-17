import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
} from "@earendil-works/pi-ai/providers/faux";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import { createDurableAgentsTool } from "../src/core/durable/index.ts";
import { DurableAgentManager } from "../src/core/durable/manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { subagentWorkspaceEnv } from "../src/core/subagent-workspace.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";

let directory: string;
// The host created by the last createTool() call; tests that need storage inspect this one.
let host: DurableAgentManager;
const hosts: DurableAgentManager[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "pi-durable-agents-tool-"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(hosts.splice(0).map((created) => created.close()));
	rmSync(directory, { recursive: true, force: true });
});

function createTool(responses: FauxResponseStep[] = []) {
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: "faux-1" }, { id: "vendor/nested:variant" }] });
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

function writeProfile(file: string, frontmatter: string, body = "Read carefully."): string {
	const dir = join(directory, "agents");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${file}.md`);
	writeFileSync(path, `---\n${frontmatter}\n---\n${body}\n`);
	return path;
}

function initWorkspaceRepo(directory: string): string {
	const repo = join(directory, "repo");
	mkdirSync(repo);
	const git = (args: string[]) => execFileSync("git", args, { cwd: repo, env: subagentWorkspaceEnv() });
	git(["init", "-q"]);
	git(["config", "core.hooksPath", join(directory, "no-hooks")]);
	git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base"]);
	for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, directory);
	return repo;
}

describe("the agents tool", () => {
	it("reports distinct run and spawn worktrees and reuses both receipts", async () => {
		const cwd = initWorkspaceRepo(directory);
		const tool = wrapToolDefinition(
			createTool([fauxAssistantMessage([fauxText("foreground")]), fauxAssistantMessage([fauxText("background")])]),
		);
		const agent = { name: "worker", task: "change a file", cwd, ownedFiles: ["owned.txt"] };
		const run = async () =>
			JSON.parse(resultText((await tool.execute("run", { action: "run", agents: [agent] })).content));
		const spawn = async () =>
			JSON.parse(resultText((await tool.execute("spawn", { action: "spawn", agents: [agent] })).content));
		const [foreground] = await run();
		const [background] = await spawn();
		expect(foreground).toMatchObject({ status: "answered", workspace: { ownedFiles: ["owned.txt"] } });
		expect(background).toMatchObject({ id: expect.any(String), workspace: { ownedFiles: ["owned.txt"] } });
		expect(background.workspace.root).not.toBe(foreground.workspace.root);
		expect(await run()).toEqual([foreground]);
		expect(await spawn()).toEqual([background]);
		const status = await tool.execute("status", { action: "status" });
		expect(JSON.parse(resultText(status.content))).toMatchObject([background]);
		expect(readdirSync(directory).filter((entry) => entry.startsWith("pi-subagent-worktree-"))).toHaveLength(2);
	});

	it("rejects concurrent conflicts and inherited Git overrides without provisioning", async () => {
		const cwd = initWorkspaceRepo(directory);
		const tool = wrapToolDefinition(createTool());
		const worker = { name: "worker", task: "work", cwd, ownedFiles: ["owned.txt"] };
		for (const action of ["run", "spawn"]) {
			await expect(
				tool.execute(action, {
					action,
					agents: [worker, { ...worker, name: "other", ownedFiles: ["OWNED.TXT"] }],
				}),
			).rejects.toThrow("Overlapping owned file");
		}
		vi.stubEnv("GIT_WORK_TREE", cwd);
		await expect(tool.execute("unsafe", { action: "spawn", agents: [worker] })).rejects.toThrow(
			"Unset GIT_WORK_TREE",
		);
		expect(readdirSync(directory).filter((entry) => entry.startsWith("pi-subagent-worktree-"))).toEqual([]);
	});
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

	it("runs named profiles, snapshots nested model ids, and lets requests narrow tools", async () => {
		const path = writeProfile(
			"review-file",
			"name: reviewer\ndescription: Review code\nmodel: faux/vendor/nested:variant\ntools: read, grep, find, ls, bash",
		);
		const capture = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage([fauxText("done")]));
		const tool = wrapToolDefinition(createTool([capture, capture, capture]));
		const params = {
			action: "run",
			agents: [
				{ name: "reviewer", task: "not profiled" },
				{ name: "reader", task: "review code", profile: "reviewer", tools: ["read"] },
				{
					name: "second-reader",
					task: "review with overrides",
					profile: "reviewer",
					instructions: "Use explicit instructions.",
					model: { provider: "faux", modelId: "faux-1" },
					tools: [],
				},
			],
		};
		expect(Check(tool.parameters, params)).toBe(true);
		const result = await tool.execute("profile-run", params);
		expect(JSON.parse(resultText(result.content))).toEqual(
			params.agents.map(({ name }) => ({ name, status: "answered", answer: "done" })),
		);
		const callFor = (task: string) => {
			const call = capture.mock.calls.find(([context]) =>
				context.messages.some((message) => message.role === "user" && message.content === task),
			);
			expect(call).toBeDefined();
			const [context, , , model] = call!;
			const system = context.messages.filter((message) => message.role === "system");
			return {
				model: model.id,
				prompt: JSON.stringify(system),
				tools: system.flatMap((message) => message.toolsAdded ?? []).map(({ name }) => name),
			};
		};
		expect(callFor("not profiled")).toMatchObject({
			model: "faux-1",
			tools: expect.arrayContaining(["write", "bash"]),
		});
		expect(callFor("not profiled").prompt).not.toContain("Read carefully.");
		expect(callFor("review code")).toMatchObject({
			model: "vendor/nested:variant",
			prompt: expect.stringContaining("Read carefully."),
			tools: ["read"],
		});
		expect(callFor("review with overrides")).toMatchObject({
			model: "faux-1",
			prompt: expect.stringContaining("Use explicit instructions."),
			tools: [],
		});
		rmSync(path);
		expect(resultText((await tool.execute("profile-run", params)).content)).toBe(resultText(result.content));
		expect(capture).toHaveBeenCalledTimes(3);
	});

	it.each([
		["missing", undefined, "Agent profile missing not found"],
		["bad-yaml", "name: bad-yaml\ndescription: [", "Invalid agent profile bad-yaml"],
		["bad-tools", "name: bad-tools\ndescription: Test\ntools: [read, 42]", "tools must be a list of nonempty names"],
		["unsupported", "name: unsupported\ndescription: Test\ntools: [read, grep]", "unknown Durable tool: grep"],
		[
			"unknown-model",
			"name: unknown-model\ndescription: Test\nmodel: faux/does-not-exist",
			"unknown or ambiguous model",
		],
		["narrow", "name: narrow\ndescription: Test\ntools: [read]", "does not allow tool: write"],
	])("rejects a %s profile before starting the group", async (profile, frontmatter, error) => {
		if (frontmatter !== undefined) writeProfile(profile, frontmatter);
		const tool = wrapToolDefinition(createTool());
		await expect(
			tool.execute("invalid-profile", {
				action: "spawn",
				agents: [
					{ name: "sibling", task: "work" },
					{ name: "reader", task: "work", profile, ...(profile === "narrow" && { tools: ["write"] }) },
				],
			}),
		).rejects.toThrow(error);
		expect(await host.activeTask()).toBeUndefined();
	});

	it("does not discover profiles in a child's working directory or its project configuration", async () => {
		const cwd = join(directory, "project");
		const projectAgents = join(cwd, CONFIG_DIR_NAME, "agents");
		mkdirSync(projectAgents, { recursive: true });
		writeFileSync(join(projectAgents, "reader.md"), "---\nname: reader\ndescription: Project profile\n---\nRead.\n");
		const tool = wrapToolDefinition(createTool());
		await expect(
			tool.execute("project-profile", {
				action: "run",
				agents: [{ name: "child", task: "work", profile: "reader", cwd }],
			}),
		).rejects.toThrow("Agent profile reader not found");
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
