import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import { createHarness, getAssistantTexts, getMessageText, getUserTexts, type Harness } from "./harness.ts";

function createWaitTool(): { tool: AgentTool; release: () => void } {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		tool: {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				await gate;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		},
		release: () => release?.(),
	};
}

function waitForToolStart(harness: Harness): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "tool_execution_start") return;
			unsubscribe();
			resolve();
		});
	});
}

function signal(): AbortSignal {
	return new AbortController().signal;
}

/** Tool names declared to the model across the transcript's tool-change system messages. */
function declaredToolNames(messages: readonly unknown[]): string[] {
	const names: string[] = [];
	for (const message of messages) {
		const added = (message as { toolsAdded?: Array<{ name: string }> }).toolsAdded;
		if (added) for (const tool of added) names.push(tool.name);
	}
	return names;
}

function exploreBashTool(execute: AgentTool["execute"] = async () => ({ content: [], details: {} })): AgentTool {
	return {
		name: "bash",
		label: "Bash",
		description: "Explore the codebase",
		parameters: Type.Object({ command: Type.String() }),
		execute,
	};
}

describe("/btw side question", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function harnessWith(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
		// No callable explore tool by default, so these cases exercise the one-shot fallback.
		const harness = await createHarness(options.tools ? options : { ...options, initialActiveToolNames: [] });
		harnesses.push(harness);
		return harness;
	}

	it("answers while the main turn is held and leaves the session untouched", async () => {
		const wait = createWaitTool();
		const harness = await harnessWith({ tools: [wait.tool] });
		let mainSessionId: string | undefined;
		let sidePrompt = "";
		let sideSessionId: string | undefined;
		harness.setResponses([
			(_context, options) => {
				mainSessionId = options?.sessionId;
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context, options) => {
				sidePrompt = getMessageText(context.messages[context.messages.length - 1]);
				sideSessionId = options?.sessionId;
				return fauxAssistantMessage("**side answer**");
			},
			fauxAssistantMessage("main done"),
		]);
		const toolStarted = waitForToolStart(harness);
		const mainTurn = harness.session.prompt("main question");
		await toolStarted;

		await expect(harness.session.askBtw("what is running?", { signal: signal() })).resolves.toBe("**side answer**");

		expect(sidePrompt).toContain("main question");
		expect(sidePrompt).toContain("what is running?");
		expect(sideSessionId).toBeDefined();
		expect(sideSessionId).not.toBe(mainSessionId);

		wait.release();
		await mainTurn;

		expect(getUserTexts(harness)).toEqual(["main question"]);
		expect(getAssistantTexts(harness).at(-1)).toBe("main done");
		expect(harness.session.messages.some((message) => getMessageText(message).includes("side answer"))).toBe(false);
	});

	it("runs an agent loop with an existing explore tool without emitting session events", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "explored" }], details: {} }));
		const tool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Explore the codebase",
			parameters: Type.Object({ command: Type.String() }),
			execute,
		};
		const harness = await harnessWith({ tools: [tool] });
		harness.session.messages.push({
			role: "user",
			content: [{ type: "text", text: "context line" }],
			timestamp: 1,
		});
		let sidePrompt = "";
		let sideSystem = "";
		let declaredTools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
			(context) => {
				sidePrompt = context.messages.map(getMessageText).join("\n");
				sideSystem = getMessageText(context.messages[0]);
				const systemMessage = context.messages.find((message) => message.role === "system") as
					| { toolsAdded?: Array<{ name: string }> }
					| undefined;
				declaredTools = systemMessage?.toolsAdded?.map((tool) => tool.name) ?? [];
				return fauxAssistantMessage("from tool");
			},
		]);

		await expect(harness.session.askBtw("from question", { signal: signal() })).resolves.toBe("from tool");

		expect(execute).toHaveBeenCalledTimes(1);
		expect(sidePrompt).toContain("context line");
		expect(sidePrompt).toContain("from question");
		expect(sideSystem).toContain("inspect the codebase");
		expect(declaredTools).toContain("bash");
		expect(declaredTools).not.toContain("codemode");
		expect(harness.events.filter((event) => event.type === "tool_execution_start")).toHaveLength(0);
	});

	it("falls back to one shot when an explore tool is registered but inactive", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "unused" }], details: {} }));
		const tool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Explore the codebase",
			parameters: Type.Object({ command: Type.String() }),
			execute,
		};
		const harness = await harnessWith({ tools: [tool], initialActiveToolNames: [] });
		harness.setResponses([fauxAssistantMessage("plain answer")]);

		await expect(harness.session.askBtw("q", { signal: signal() })).resolves.toBe("plain answer");
		expect(execute).not.toHaveBeenCalled();
	});

	it("keeps codemode out of the side loop so nested tool events cannot leak", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "unused" }], details: {} }));
		const tool: AgentTool = {
			name: "codemode",
			label: "Codemode",
			description: "Run a script that calls other tools",
			parameters: Type.Object({ code: Type.String() }),
			execute,
		};
		const harness = await harnessWith({ tools: [tool] });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code: "call edit()" }), { stopReason: "toolUse" }),
		]);

		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("attempted to call a tool");

		expect(execute).not.toHaveBeenCalled();
		expect(
			harness.events.filter((event) => event.type === "tool_execution_start" || event.type === "tool_execution_end"),
		).toHaveLength(0);
	});

	it("rejects every answer that is not a plain stopped text", async () => {
		const harness = await harnessWith();
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" }),
			fauxAssistantMessage("partial", { stopReason: "length" }),
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("plain", { stopReason: "deferred" }),
			fauxAssistantMessage(fauxThinking("only thinking")),
			fauxAssistantMessage("   "),
			fauxAssistantMessage("", { stopReason: "aborted" }),
		]);

		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("Side question failed: boom");
		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("token cap");
		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("attempted to call a tool");
		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("ended with deferred");
		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("returned no answer");
		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("returned no answer");
		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("cancelled");
	});

	it("rejects when the provider has no credentials", async () => {
		const harness = await harnessWith({ withConfiguredAuth: false });

		await expect(harness.session.askBtw("q", { signal: signal() })).rejects.toThrow("No API key found");
	});

	it("rejects when no model is selected", async () => {
		const askBtw = AgentSession.prototype.askBtw as (
			this: { model?: unknown },
			question: string,
			options: { signal: AbortSignal },
		) => Promise<string>;

		await expect(askBtw.call({}, "q", { signal: signal() })).rejects.toThrow("No model selected");
	});

	it("sends only the newest history that fits the model window", async () => {
		const harness = await harnessWith({ models: [{ id: "tiny", contextWindow: 2000, maxTokens: 512 }] });
		const prompts: string[] = [];
		harness.setResponses([
			(context) => {
				prompts.push(getMessageText(context.messages[context.messages.length - 1]));
				return fauxAssistantMessage("first");
			},
			(context) => {
				prompts.push(getMessageText(context.messages[context.messages.length - 1]));
				return fauxAssistantMessage("second");
			},
		]);
		for (let index = 0; index < 6; index++) {
			harness.session.messages.push({
				role: "user",
				content: [{ type: "text", text: `old-${index}-${"x".repeat(1500)}` }],
				timestamp: index,
			});
		}

		await expect(harness.session.askBtw("newest?", { signal: signal() })).resolves.toBe("first");
		expect(prompts[0]).toContain("only the last");
		expect(prompts[0]).not.toContain("old-0-");
		expect(prompts[0]).toContain("newest?");

		// One message longer than the whole budget is cut instead of overflowing the request.
		harness.session.messages.push({
			role: "user",
			content: [{ type: "text", text: "y".repeat(20_000) }],
			timestamp: 99,
		});
		await expect(harness.session.askBtw("after huge message?", { signal: signal() })).resolves.toBe("second");
		expect(prompts[1]).toContain("[...earlier transcript truncated]");
		expect(prompts[1]).toContain("after huge message?");
	});

	it("keeps surrogate pairs intact when a huge message is truncated", async () => {
		const harness = await harnessWith({ models: [{ id: "tiny", contextWindow: 1000, maxTokens: 256 }] });
		const prompts: string[] = [];
		for (let shift = 0; shift < 8; shift++) {
			harness.setResponses([
				(context) => {
					prompts.push(getMessageText(context.messages[context.messages.length - 1]));
					return fauxAssistantMessage("ok");
				},
			]);
			harness.session.messages.splice(0, harness.session.messages.length, {
				role: "user",
				content: [{ type: "text", text: `${"s".repeat(shift)}${"😀".repeat(2000)}` }],
				timestamp: shift,
			});
			await expect(harness.session.askBtw("q", { signal: signal() })).resolves.toBe("ok");
		}

		for (const prompt of prompts) {
			expect(prompt).toContain("[...earlier transcript truncated]");
			expect(prompt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		}
	});

	it("loads a deferred tool through a side-only tool_search and leaves the session alone", async () => {
		const read = vi.fn(async () => ({ content: [{ type: "text" as const, text: "doc hit" }], details: {} }));
		const harness = await harnessWith({
			tools: [exploreBashTool()],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "mcp__docs__read",
						label: "docs/read",
						description: "Read a page from the docs server",
						parameters: Type.Object({ path: Type.String() }),
						exposure: "deferred",
						execute: read,
					});
				},
			],
		});
		const declared: string[][] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("tool_search", { query: "docs read" }), { stopReason: "toolUse" }),
			(context) => {
				declared.push(declaredToolNames(context.messages));
				return fauxAssistantMessage(fauxToolCall("mcp__docs__read", { path: "a.md" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("from the docs"),
		]);
		const activeBefore = harness.session.getActiveToolNames();

		await expect(harness.session.askBtw("q", { signal: signal() })).resolves.toBe("from the docs");

		expect(read).toHaveBeenCalledTimes(1);
		expect(declared[0]).toEqual(expect.arrayContaining(["mcp__docs__read", "tool_search"]));
		expect(harness.session.getActiveToolNames()).toEqual(activeBefore);
		expect(harness.events.filter((event) => event.type === "tool_execution_start")).toHaveLength(0);
	});

	it("adds a callable read-only tool by annotation instead of by name", async () => {
		const explore = vi.fn(async () => ({ content: [{ type: "text" as const, text: "graph hit" }], details: {} }));
		const harness = await harnessWith({
			tools: [exploreBashTool()],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "mcp__graph__explore",
						label: "graph/explore",
						description: "Explore the code graph",
						parameters: Type.Object({ query: Type.String() }),
						exposure: "deferred",
						annotations: { readOnlyHint: true },
						execute: explore,
					});
				},
			],
		});
		let declared: string[] = [];
		harness.setResponses([
			(context) => {
				declared = declaredToolNames(context.messages);
				return fauxAssistantMessage(fauxToolCall("mcp__graph__explore", { query: "x" }), {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("from the graph"),
		]);

		await expect(harness.session.askBtw("q", { signal: signal() })).resolves.toBe("from the graph");

		expect(declared).toContain("mcp__graph__explore");
		expect(declared).not.toContain("tool_search");
		expect(explore).toHaveBeenCalledTimes(1);
	});

	it("runs the session's tool_call hooks for side-question tools", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "explored" }], details: {} }));
		const seen: string[] = [];
		const harness = await harnessWith({
			tools: [exploreBashTool(execute)],
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", async (event) => {
						seen.push(event.toolName);
						return { block: true, reason: "blocked by policy" };
					});
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("blocked"),
		]);

		await expect(harness.session.askBtw("q", { signal: signal() })).resolves.toBe("blocked");

		expect(seen).toEqual(["bash"]);
		expect(execute).not.toHaveBeenCalled();
	});
});
