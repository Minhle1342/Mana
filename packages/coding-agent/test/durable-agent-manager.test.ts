import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, type FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { AgentState } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableAgentManager } from "../src/core/durable/manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { subagentWorkspaceEnv } from "../src/core/subagent-workspace.ts";

const directories: string[] = [];
const hosts: DurableAgentManager[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(hosts.splice(0).map((host) => host.close()));
	for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup(responses: FauxResponseStep[] = [fauxAssistantMessage([fauxText("answer")])]) {
	const directory = mkdtempSync(join(tmpdir(), "pi-task-agents-"));
	directories.push(directory);
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	const sessionManager = SessionManager.inMemory(directory);
	const profile = { cwd: directory, model: { provider: "faux", modelId: "faux-1" } };
	const options = { models, sessionManager, agentDir: directory, profile: () => profile };
	const open = () => {
		const host = new DurableAgentManager(options);
		hosts.push(host);
		return host;
	};
	return { directory, open, models, faux, sessionManager, profile };
}

function workspaceRepo(directory: string): string {
	const repo = join(directory, "repo");
	mkdirSync(repo);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: subagentWorkspaceEnv() });
	git("init", "-q");
	git("config", "core.hooksPath", join(directory, "no-hooks"));
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base");
	for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, directory);
	return repo;
}

describe("task-scoped child host", () => {
	it("pins sends and retains dirty work after stop and archive", async () => {
		const { open, directory, faux, profile } = setup();
		profile.cwd = workspaceRepo(directory);
		const host = open();
		const [id] = await host.spawn("task", "", "spawn", [{ name: "writer", task: "work", ownedFiles: ["owned.txt"] }]);
		await vi.waitFor(async () => expect(await host.answer(id)).toMatchObject({ status: "answered" }));
		const [child] = await host.list();
		expect(child).toMatchObject({ followsCwd: false, workspace: { cwd: child.cwd } });
		const file = join(child.cwd, "owned.txt");
		writeFileSync(file, "uncommitted work");
		profile.cwd = directory;
		faux.setResponses([fauxAssistantMessage([fauxText("follow-up")])]);
		await host.send(id, "send", "continue", true);
		await vi.waitFor(async () =>
			expect(await host.answer(id)).toMatchObject({ status: "answered", answer: "follow-up" }),
		);
		expect((await host.list())[0].cwd).toBe(child.cwd);
		await host.stop(id, "stop");
		await host.archive(id, "archive");
		expect(await host.list()).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe("uncommitted work");
		renameSync(child.cwd, `${child.cwd}-retained`);
		await expect(host.send(id, "lost", "continue", true)).rejects.toThrow("missing or replaced");
	});
	it.each(["stop", "archive"] as const)("preserves the reported answer after a late %s", async (action) => {
		const { open } = setup();
		const host = open();
		const [id] = await host.spawn("task", "", "spawn", [{ name: "reader", task: "work" }]);
		await vi.waitFor(async () => expect(await host.reports()).toHaveLength(1));
		const [report] = await host.reports();

		await host[action](id, action);
		await host[action](id, action);

		expect(await host.answer(id)).toEqual({ status: "answered", answer: "answer" });
		expect(await host.reports()).toEqual([report]);
		if (action === "archive") expect(await host.list()).toEqual([]);
		else expect(await host.list()).toMatchObject([{ id, state: "answered" }]);
	});

	it("preserves an answer reported while cancellation is in flight", async () => {
		const answer = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		const { open } = setup([() => answer.promise]);
		const host = open();
		const [id] = await host.spawn("task", "", "spawn", [{ name: "reader", task: "work" }]);
		// biome-ignore lint/complexity/useLiteralKeys: Gate the harness call without widening the manager API.
		const { harness } = await host["open"]();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const abortTask = harness.abortTask.bind(harness);
		vi.spyOn(harness, "abortTask").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await release.promise;
			return abortTask(...args);
		});

		const stop = host.stop(id, "stop");
		await entered.promise;
		answer.resolve(fauxAssistantMessage([fauxText("won the race")]));
		try {
			await vi.waitFor(async () => expect(await host.reports()).toHaveLength(1));
		} finally {
			release.resolve();
			await stop;
		}
		expect(await host.answer(id)).toEqual({ status: "answered", answer: "won the race" });
	});

	it("does not repeat an old archive after a newer send", async () => {
		const { open } = setup([fauxAssistantMessage([fauxText("first")]), fauxAssistantMessage([fauxText("second")])]);
		const host = open();
		const [id] = await host.spawn("replay", "", "spawn", [{ name: "reader", task: "first request" }]);
		await vi.waitFor(async () => expect(await host.answer(id)).toMatchObject({ status: "answered" }));
		await host.archive(id, "archive-once");
		await host.send(id, "new-request", "second request", false);
		await vi.waitFor(async () => expect(await host.answer(id)).toEqual({ status: "answered", answer: "second" }));
		await host.archive(id, "archive-once");
		expect(await host.list()).toMatchObject([{ id, state: "answered" }]);
	});
	it("shares current parent profiles across single/group creation and honours child overrides", async () => {
		const { directory, models, sessionManager } = setup([
			fauxAssistantMessage([fauxText("one")]),
			fauxAssistantMessage([fauxText("two")]),
			fauxAssistantMessage([fauxText("three")]),
		]);
		let instructions = "initial parent";
		const host = new DurableAgentManager({
			models,
			sessionManager,
			agentDir: directory,
			profile: () => ({
				cwd: directory,
				model: { provider: "faux", modelId: "faux-1" },
				instructions,
				thinkingLevel: "low",
			}),
		});
		hosts.push(host);
		const [single] = await host.spawn("profile", "", "single", [{ name: "single", task: "work" }]);
		instructions = "current parent";
		const [inherited, overridden] = await host.spawn("profile", "", "group", [
			{ name: "inherited", task: "work" },
			{
				name: "overridden",
				task: "work",
				agent: { cwd: "nested", instructions: "own instructions", thinkingLevel: "off" },
				tools: ["read"],
			},
		]);
		const views = await Promise.all(
			[single, inherited, overridden].map((id) => host.observe(id, { advance: () => {}, end: () => {} })),
		);
		// These built-in documents are emitted by the Harness with their declared AgentState shape.
		const profiles = views.map((view) => view.value.docs["pi.agent"] as AgentState);
		expect(profiles[0]).toMatchObject({ instructions: "initial parent", thinkingLevel: "low", cwd: directory });
		expect(profiles[1]).toMatchObject({ instructions: "current parent", thinkingLevel: "low", cwd: directory });
		expect(profiles[2]).toMatchObject({
			instructions: "own instructions",
			thinkingLevel: "off",
			cwd: join(directory, "nested"),
			tools: ["read"],
		});
		for (const view of views) view.detach();
	});
	it("creates no store when a parent without children starts and closes", async () => {
		const { directory, open } = setup();
		const host = open();
		await host.restore();
		expect(await host.list()).toEqual([]);
		await host.close();
		expect(readdirSync(directory)).toEqual([]);
	});

	it("leases two stores in one session directory independently", async () => {
		const { directory, models } = setup([
			fauxAssistantMessage([fauxText("left")]),
			fauxAssistantMessage([fauxText("right")]),
		]);
		const options = {
			models,
			agentDir: directory,
			profile: () => ({ cwd: directory, model: { provider: "faux", modelId: "faux-1" } }),
		};
		// Two tabs of one project share agentDir/durable, so their host leases must not share a lock target.
		const left = new DurableAgentManager({ ...options, sessionManager: SessionManager.inMemory(directory) });
		const right = new DurableAgentManager({ ...options, sessionManager: SessionManager.inMemory(directory) });
		hosts.push(left, right);
		const [[leftId], [rightId]] = await Promise.all([
			left.spawn("task", "", "spawn", [{ name: "reader", task: "left work" }]),
			right.spawn("task", "", "spawn", [{ name: "reader", task: "right work" }]),
		]);
		await vi.waitFor(async () => {
			expect(await left.answer(leftId)).toMatchObject({ status: "answered" });
			expect(await right.answer(rightId)).toMatchObject({ status: "answered" });
		});
		const markers = () => readdirSync(join(directory, "durable")).filter((name) => name.endsWith(".host.lock"));
		expect(markers()).toHaveLength(2);
		await Promise.all([left.close(), right.close()]);
		expect(markers()).toEqual([]);
	});

	it("reuses a command receipt and delivers one durable outcome", async () => {
		const { open } = setup();
		const host = open();
		const requests = [{ name: "reader", task: "read this" }];
		const ids = await host.spawn("task-1", "", "call-1", requests);
		expect(await host.spawn("task-1", "", "call-1", requests)).toEqual(ids);
		await vi.waitFor(async () => expect(await host.reports()).toHaveLength(1));
		const [report] = await host.reports();
		expect(report.outcome).toEqual({ status: "answered", answer: "answer" });
		await host.acknowledge(report.id);
		expect(await host.reports()).toEqual([]);
		expect(await host.list()).toMatchObject([{ id: ids[0], state: "answered" }]);
	});

	it("finalization expires all child IDs and prevents reports and later sends", async () => {
		const { open } = setup();
		const host = open();
		const [id] = await host.spawn("task-1", "", "call-1", [{ name: "reader", task: "read" }]);
		await host.finalize();
		expect(await host.list()).toEqual([]);
		expect(await host.reports()).toEqual([]);
		await expect(host.send(id, "late-call", "again", false)).rejects.toThrow("ended");
		await expect(host.observe(id, { advance: () => {}, end: () => {} })).rejects.toThrow("ended");
		await host.close();
		const restored = open();
		await restored.restore();
		expect(await restored.list()).toEqual([]);
		await expect(restored.send(id, "later-call", "again", false)).rejects.toThrow("ended");
	});

	it("rejects invalid groups without creating children", async () => {
		const { open } = setup();
		const host = open();
		await expect(host.spawn("task-1", "branch-1", "call-1", [])).rejects.toThrow();
		await expect(
			host.spawn("task-1", "branch-1", "call-2", [
				{ name: "same", task: "first" },
				{ name: "same", task: "second" },
			]),
		).rejects.toThrow();
		expect(await host.list()).toEqual([]);
	});

	it("resumes an unfinished request after host interruption", async () => {
		let started!: () => void;
		const start = new Promise<void>((resolve) => {
			started = resolve;
		});
		const { open, faux } = setup([
			(_request, options) =>
				new Promise((_resolve, reject) => {
					started();
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				}),
		]);
		const first = open();
		const [id] = await first.spawn("unfinished", "", "spawn", [{ name: "reader", task: "recover" }]);
		await start;
		await first.close();
		faux.setResponses([fauxAssistantMessage([fauxText("recovered")])]);
		const restored = open();
		await restored.restore();
		await vi.waitFor(async () =>
			expect(await restored.answer(id)).toEqual({ status: "answered", answer: "recovered" }),
		);
		expect(await restored.list()).toHaveLength(1);
	});

	it("recovers finalization intent as cleanup without restarting generation", async () => {
		let started!: () => void;
		const start = new Promise<void>((resolve) => {
			started = resolve;
		});
		const { open, faux, sessionManager } = setup([
			(_request, options) =>
				new Promise((_resolve, reject) => {
					started();
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				}),
		]);
		const first = open();
		await first.spawn("finishing", "", "spawn", [{ name: "reader", task: "work" }]);
		await start;
		sessionManager.appendCustomEntry("agents-task-finalizing:finishing", {});
		await first.close();
		const generation = vi.fn(() => fauxAssistantMessage([fauxText("must not run")]));
		faux.setResponses([generation]);
		const restored = open();
		await restored.restore();
		expect(generation).not.toHaveBeenCalled();
		expect(await restored.list()).toEqual([]);
		expect(await restored.reports()).toEqual([]);
	});

	it("stops a child's queued follow-up without stopping its sibling", async () => {
		let started!: () => void;
		const start = new Promise<void>((resolve) => {
			started = resolve;
		});
		const step: FauxResponseStep = (request, options) => {
			if (JSON.stringify(request.messages).includes("slow work"))
				return new Promise((_resolve, reject) => {
					started();
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				});
			return fauxAssistantMessage([fauxText("sibling done")]);
		};
		const { open } = setup([step, step]);
		const host = open();
		const [slow, sibling] = await host.spawn("task", "", "spawn", [
			{ name: "slow", task: "slow work" },
			{ name: "sibling", task: "quick work" },
		]);
		await start;
		await host.send(slow, "queued", "queued follow-up", true);
		await host.stop(slow, "stop");
		expect(await host.answer(slow)).toEqual({ status: "aborted" });
		await vi.waitFor(async () =>
			expect(await host.answer(sibling)).toEqual({ status: "answered", answer: "sibling done" }),
		);
		await host.archive(slow, "archive");
		expect((await host.list()).map((child) => child.id)).toEqual([sibling]);
	});

	it("creates fresh children for a later task and rejects the retired task receipt", async () => {
		let freshContext = "";
		const { open } = setup([
			fauxAssistantMessage([fauxText("OLD_CHILD_ANSWER")]),
			(request) => {
				freshContext = JSON.stringify(request.messages);
				return fauxAssistantMessage([fauxText("new")]);
			},
		]);
		const host = open();
		const requests = [{ name: "reader", task: "OLD_CHILD_CONTEXT" }];
		const [old] = await host.spawn("old", "", "old-call", requests);
		await vi.waitFor(async () => expect(await host.answer(old)).toMatchObject({ status: "answered" }));
		await host.finalize();
		const [fresh] = await host.spawn("new", "", "new-call", [{ name: "reader", task: "FRESH_CHILD_TASK" }]);
		await vi.waitFor(async () => expect(await host.answer(fresh)).toMatchObject({ status: "answered" }));
		expect(fresh).not.toBe(old);
		expect(freshContext).toContain("FRESH_CHILD_TASK");
		expect(freshContext).not.toContain("OLD_CHILD_CONTEXT");
		expect(freshContext).not.toContain("OLD_CHILD_ANSWER");
		await expect(host.send(old, "stale", "again", false)).rejects.toThrow("belong");
		await expect(host.spawn("old", "", "old-call", requests)).rejects.toThrow("ended");
	});
});
