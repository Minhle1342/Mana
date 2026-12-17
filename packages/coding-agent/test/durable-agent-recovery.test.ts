import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import {
	fauxAssistantMessage as childMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDurableAgentsTool } from "../src/core/durable/agents-tool.ts";
import { createAgentLifecycle } from "../src/core/durable/lifecycle.ts";
import { DurableAgentManager } from "../src/core/durable/manager.ts";
import { AGENT_REPORT_TYPE } from "../src/core/durable/report-bridge.ts";
import { type CustomMessageEntry, SessionManager } from "../src/core/session-manager.ts";
import { subagentWorkspaceEnv } from "../src/core/subagent-workspace.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const hosts: DurableAgentManager[] = [];
const harnesses: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const host of hosts.splice(0)) await host.close();
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const directory of directories.splice(0)) {
		// On Windows a released checkout filter can still be exiting when the test returns.
		rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
	}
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
	const child = fauxProvider({ models: [{ id: "faux-1" }, { id: "vendor/reader" }] });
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
	return { child, parent, origin, agentDir, open, bind };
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

describe("durable agent recovery", () => {
	it.each([false, true])("reopens isolated work after profile removal (missing checkout: %s)", async (missing) => {
		const { child, origin, agentDir, open } = setup();
		const repo = workspaceRepo(agentDir);
		const profiles = join(agentDir, "agents");
		mkdirSync(profiles);
		const profile = join(profiles, "reader.md");
		writeFileSync(profile, "---\nname: reader\ndescription: Reader\n---\nRead carefully.\n");
		const { start } = blockingChild(child);
		const first = open();
		const [id] = await first.spawn("task", origin, "spawn", [
			{ name: "reader", task: "continue", profile: "reader", agent: { cwd: repo }, ownedFiles: ["owned.txt"] },
		]);
		await start;
		const [before] = await first.list();
		writeFileSync(join(before.cwd, "owned.txt"), "still here");
		let sibling: string | undefined;
		if (missing) {
			const healthy = blockingChild(child);
			[sibling] = await first.spawn("task", origin, "sibling", [{ name: "healthy", task: "healthy work" }]);
			await healthy.start;
		}
		await first.close();
		rmSync(profile);
		if (missing) renameSync(before.cwd, `${before.cwd}-retained`);
		child.setResponses([childMessage([fauxText("reopened")])]);
		const reopened = open();
		await reopened.restore();
		if (missing) {
			expect(await reopened.answer(id)).toMatchObject({
				status: "failed",
				error: expect.stringContaining("missing or replaced"),
			});
			await expect(reopened.send(id, "later", "must not run", false)).rejects.toThrow("missing or replaced");
			await vi.waitFor(async () =>
				expect(await reopened.answer(sibling!)).toEqual({ status: "answered", answer: "reopened" }),
			);
			child.setResponses([childMessage([fauxText("fresh answer")])]);
			const fresh = await reopened.run("fresh", [{ name: "fresh", task: "new work" }], undefined, undefined);
			expect(fresh.results).toMatchObject([{ status: "answered", answer: "fresh answer" }]);
			expect(child.state.callCount).toBe(4);
			expect(existsSync(before.cwd)).toBe(false);
			return;
		}
		await vi.waitFor(async () =>
			expect(await reopened.answer(id)).toMatchObject({ status: "answered", answer: "reopened" }),
		);
		const [after] = await reopened.list();
		expect(after.workspace).toEqual(before.workspace);
		expect(readFileSync(join(after.cwd, "owned.txt"), "utf8")).toBe("still here");
		await reopened.finalize();
		await reopened.close();
		renameSync(before.cwd, `${before.cwd}-retained`);
		const finalized = open();
		await finalized.restore();
		expect(await finalized.activeTask()).toBeUndefined();
		expect(child.state.callCount).toBe(2);
	});
	it("gates SDK first use when a settled steer is newer than a suspended follow-up", async () => {
		const { child, origin, agentDir, open } = setup();
		const repo = workspaceRepo(agentDir);
		const first = open();
		const { promise: initial, resolve: finishInitial } = Promise.withResolvers<ReturnType<typeof childMessage>>();
		let followUp = "";
		child.setResponses([
			() => initial,
			childMessage([fauxText("steer answered")]),
			(request, options) =>
				new Promise((_resolve, reject) => {
					followUp = JSON.stringify(request.messages.at(-1));
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				}),
		]);
		const [id] = await first.spawn("task", origin, "spawn", [
			{ name: "isolated", task: "initial", agent: { cwd: repo }, ownedFiles: ["owned.txt"] },
		]);
		await vi.waitFor(() => expect(child.state.callCount).toBe(1));
		const [{ cwd }] = await first.list();
		await first.send(id, "older", "older follow-up", true);
		await first.send(id, "latest", "newer steer", false);
		await vi.waitFor(async () => {
			const view = await first.observe(id, { advance: () => {}, end: () => {} });
			try {
				expect(view.value.docs["pi.inbox"].items).toHaveLength(2);
			} finally {
				view.detach();
			}
		});
		finishInitial(childMessage([fauxToolCall("read", { path: "missing.txt" })], { stopReason: "toolUse" }));
		await vi.waitFor(() => expect(followUp).toContain("older follow-up"));
		await vi.waitFor(async () =>
			expect(await first.answer(id)).toEqual({ status: "answered", answer: "steer answered" }),
		);
		await first.close();
		renameSync(cwd, `${cwd}-retained`);
		const prompts: string[] = [];
		child.setResponses(
			Array.from({ length: 2 }, () => (context) => {
				prompts.push(JSON.stringify(context.messages));
				return childMessage([fauxText("fresh answer")]);
			}),
		);
		const reopened = open();
		// No lifecycle binding or restore(): this SDK operation is the first to open the store.
		const result = await reopened.run("fresh", [{ name: "fresh", task: "new work" }], undefined, undefined);
		expect(result.results).toMatchObject([{ status: "answered", answer: "fresh answer" }]);
		await vi.waitFor(async () => expect(await reopened.list()).toMatchObject([{ id, state: "answered" }]));
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("new work");
	});

	it("retires an unrelated foreground receipt before the first SDK run can resume it", async () => {
		const { child, agentDir, open } = setup();
		const repo = workspaceRepo(agentDir);
		const first = open();
		const { start } = blockingChild(child);
		const request = { name: "isolated", task: "old work", agent: { cwd: repo }, ownedFiles: ["owned.txt"] };
		const old = first.run("old", [request], undefined, undefined);
		const interrupted = expect(old).rejects.toThrow();
		await start;
		const checkouts = execFileSync("git", ["worktree", "list", "--porcelain"], {
			cwd: repo,
			env: subagentWorkspaceEnv(),
			encoding: "utf8",
		});
		const checkout = checkouts.match(/^worktree (.*\/checkout)$/m)![1];
		await first.close();
		await interrupted;
		renameSync(checkout, `${checkout}-retained`);
		child.setResponses([childMessage([fauxText("fresh answer")])]);
		const reopened = open();
		const fresh = await reopened.run("fresh", [{ name: "fresh", task: "new work" }], undefined, undefined);
		expect(fresh.results).toMatchObject([{ status: "answered", answer: "fresh answer" }]);
		const replay = await reopened.run("old", [request], undefined, undefined);
		expect(replay.results).toMatchObject([{ status: "aborted" }]);
		expect(child.state.callCount).toBe(2);
	});

	it.each(["run", "spawn"] as const)("retains the checkout when %s is cancelled during setup", async (action) => {
		const { child, origin, agentDir, open } = setup();
		const repo = workspaceRepo(agentDir);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: subagentWorkspaceEnv() });
		writeFileSync(join(repo, ".gitattributes"), "tracked.txt filter=setup\n");
		writeFileSync(join(repo, "tracked.txt"), "base\n");
		git("add", ".");
		git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "filter fixture");
		git(
			"config",
			"filter.setup.smudge",
			"touch setup-started; while test ! -f setup-released; do sleep 0.05; done; cat",
		);
		const controller = new AbortController();
		const host = open();
		const requests = [
			{ name: "isolated", task: "must not start", agent: { cwd: repo }, ownedFiles: ["tracked.txt"] },
		];
		const run =
			action === "run"
				? host.run("isolated", requests, controller.signal, undefined)
				: host.spawn("task", origin, "isolated", requests, controller.signal);
		let failure: unknown;
		const finished = run.catch((error: unknown) => {
			failure = error;
		});
		let checkout: string | undefined;
		try {
			await vi.waitFor(() => {
				const allocation = readdirSync(agentDir).find((name) => name.startsWith("pi-subagent-worktree-"));
				if (allocation) checkout = join(agentDir, allocation, "checkout");
				expect(checkout && existsSync(join(checkout, "setup-started"))).toBe(true);
			});
			controller.abort(new Error("setup cancelled"));
			await vi.waitFor(() =>
				expect(failure).toMatchObject({
					message: expect.stringMatching(/allocation retained[\s\S]*setup cancelled/),
				}),
			);
		} finally {
			controller.abort();
			if (checkout && existsSync(checkout)) writeFileSync(join(checkout, "setup-released"), "");
			await finished;
		}
		expect(checkout && existsSync(join(checkout, ".git"))).toBe(true);
		expect(await host.list()).toEqual([]);
		expect(child.state.callCount).toBe(0);
	});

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

	it.each(["changed", "deleted"])("restores and replays a spawn when its profile file is %s", async (change) => {
		const { child, parent, agentDir, open } = setup();
		const dir = join(agentDir, "agents");
		mkdirSync(dir);
		const path = join(dir, "reader.md");
		writeFileSync(
			path,
			"---\nname: reader\ndescription: Read plans\nmodel: faux/vendor/reader\ntools: [read]\n---\nOriginal profile instructions.\n",
		);
		const { start } = blockingChild(child);
		const first = open();
		const spawn = (host: DurableAgentManager) =>
			wrapToolDefinition(createDurableAgentsTool({ host, sessionManager: parent })).execute("profile-spawn", {
				action: "spawn",
				agents: [{ name: "plan-reader", task: "read the unfinished plan", profile: "reader" }],
			});
		const result = await spawn(first);
		const content = result.content[0];
		if (content.type !== "text") throw new Error("Expected spawn IDs");
		const [id] = JSON.parse(content.text);
		await start;
		await first.close();
		if (change === "deleted") rmSync(path);
		else
			writeFileSync(
				path,
				"---\nname: reader\ndescription: Changed profile\ntools: [write]\n---\nChanged profile instructions.\n",
			);
		let resumedPrompt = "";
		let resumedTools: string[] = [];
		let resumedModel = "";
		child.setResponses([
			(context, _options, _state, model) => {
				resumedPrompt = JSON.stringify(context.messages);
				resumedModel = model.id;
				resumedTools = context.messages
					.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
					.map(({ name }) => name);
				return childMessage([fauxText("resumed answer")]);
			},
		]);
		const host = open();
		await host.restore();
		expect((await spawn(host)).content).toEqual(result.content);
		await vi.waitFor(async () =>
			expect(await host.answer(id)).toEqual({ status: "answered", answer: "resumed answer" }),
		);
		expect(await host.list()).toMatchObject([{ id, name: "plan-reader" }]);
		expect(await host.reports()).toHaveLength(1);
		expect(child.state.callCount).toBe(2);
		expect(resumedPrompt).toContain("Original profile instructions.");
		expect(resumedPrompt).not.toContain("Changed profile instructions.");
		expect(resumedPrompt.match(/read the unfinished plan/g)).toHaveLength(1);
		expect(resumedTools).toEqual(["read"]);
		expect(resumedModel).toBe("vendor/reader");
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
