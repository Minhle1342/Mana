import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { Container, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { AssistantMessageComponent } from "../../src/modes/interactive/components/assistant-message.ts";
import type { ContractToolExecutionComponent } from "../../src/modes/interactive/components/contract-tool-execution.ts";
import type { ToolContract } from "../../src/modes/interactive/components/tool-contract.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, type Harness } from "./harness.ts";

interface ContractMode {
	chatContainer: Container;
	toolContract?: ToolContract;
	pendingTools: Map<string, ContractToolExecutionComponent>;
	contractTools: boolean;
	toolOutputExpanded: boolean;
	hideThinkingBlock: boolean;
	ui: TUI;
	handleEvent(event: AgentSessionEvent): Promise<void>;
	setToolsExpanded(expanded: boolean): void;
	toggleToolOutputExpansion(): void;
	rebuildChatFromMessages(): void;
	renderSessionItems(items: readonly unknown[]): void;
	renderCurrentSessionState(): void;
	handleClearCommand(): Promise<void>;
	handleReloadCommand(): Promise<void>;
}

const click: TuiMouseEvent = {
	type: "click",
	button: "left",
	x: 2,
	y: 0,
	screenX: 2,
	screenY: 0,
	width: 120,
	height: 1,
	shift: false,
	alt: false,
	ctrl: false,
};

function createMode(harness: Harness): ContractMode {
	const mode = Object.create(InteractiveMode.prototype) as ContractMode;
	Object.assign(mode, {
		runtimeHost: { session: harness.session, newSession: async () => ({ cancelled: false }) },
		chatContainer: new Container(),
		loadedResourcesContainer: new Container(),
		pendingMessagesContainer: new Container(),
		pendingBashComponents: [],
		pendingTools: new Map(),
		retryUiByTab: new Map(),
		entriesRenderedByBoundaryCompaction: new Set(),
		contractTools: true,
		toolOutputExpanded: false,
		hideThinkingBlock: true,
		hiddenThinkingLabel: "Thinking...",
		outputPad: 1,
		isInitialized: true,
		editor: { getText: () => "", setText() {}, addToHistory() {} },
		ui: { requestRender: vi.fn() },
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		getRegisteredToolDefinition: () => undefined,
		getMarkdownTransformers: () => [],
		updatePendingMessagesDisplay() {},
		clearStatusIndicator() {},
		showStatus() {},
		showWarning: vi.fn(),
		updateEditorBorderColor() {},
		maybeShowInstallChangeWarning() {},
	});
	return mode;
}

function output(mode: ContractMode): string {
	return stripAnsi(mode.chatContainer.render(120).join("\n"));
}

/** Click the line holding `text`; the summary now lives inside an assistant turn, not at row 0. */
function clickLine(mode: ContractMode, text: string): void {
	const lines = mode.chatContainer.render(120);
	const y = lines.findIndex((line) => stripAnsi(line).includes(text));
	expect(y).toBeGreaterThanOrEqual(0);
	mode.chatContainer.handleMouse({ ...click, y, height: lines.length });
}

describe("interactive contract mode", () => {
	const harnesses: Harness[] = [];
	beforeAll(() => initTheme("dark"));
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function setup() {
		const harness = await createHarness({
			tools: [
				{
					name: "read",
					label: "read",
					description: "test read",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "FILE_CONTENT" }], details: {} }),
				},
				{
					name: "grep",
					label: "grep",
					description: "test grep",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "GREP_OUTPUT" }], details: {} }),
				},
			],
			initialActiveToolNames: ["read", "grep"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return { harness, mode: createMode(harness) };
	}

	it("counts a faux-provider tool once across streaming, execution and history replay", async () => {
		const { harness, mode } = await setup();
		const unsubscribe = harness.session.subscribe((event) => mode.handleEvent(event));
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxThinking("naming"), fauxText("DONE")]),
		]);
		await harness.session.prompt("read the file");
		unsubscribe();
		expect(output(mode)).toContain("read a file");
		expect(output(mode)).not.toContain("FILE_CONTENT");
		expect(mode.pendingTools.size).toBe(0);
		clickLine(mode, "read a file");
		expect(output(mode)).toContain("FILE_CONTENT");
		mode.setToolsExpanded(true);
		expect(output(mode)).not.toContain("read a file");
		mode.setToolsExpanded(false);
		expect(output(mode)).toContain("FILE_CONTENT");
		mode.rebuildChatFromMessages();
		expect(output(mode)).toContain("Click again to contract!");
		expect(output(mode)).toContain("FILE_CONTENT");
		expect(mode.pendingTools.size).toBe(0);
	});

	it("restarts the summary at each user turn", async () => {
		const { harness, mode } = await setup();
		const unsubscribe = harness.session.subscribe((event) => mode.handleEvent(event));
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxThinking("first"), fauxText("FIRST")]),
			fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxThinking("second"), fauxText("SECOND")]),
		]);
		await harness.session.prompt("first task");
		expect(output(mode).match(/read a file/g)).toHaveLength(1);
		clickLine(mode, "read a file");
		expect(output(mode)).toContain("FILE_CONTENT");
		await harness.session.prompt("second task");
		expect(output(mode)).not.toContain("FILE_CONTENT");
		expect(output(mode).match(/read a file/g)).toHaveLength(2);
		expect(output(mode)).not.toContain("read 2 files");
		unsubscribe();
	});

	it("resets summary counts and isolates clicks at each thinking message, including history replay", async () => {
		const { harness, mode } = await setup();
		const unsubscribe = harness.session.subscribe((event) => mode.handleEvent(event));
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("read", {}, { id: "first" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxThinking("planning"), fauxToolCall("read", {}, { id: "second" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxThinking("final"), fauxText("DONE")]),
		]);
		await harness.session.prompt("task");
		unsubscribe();
		for (const replay of [false, true]) {
			if (replay) mode.rebuildChatFromMessages();
			const lines = mode.chatContainer.render(120);
			const summaries = lines.flatMap((line, y) => (stripAnsi(line).includes("read a file") ? [y] : []));
			expect(summaries).toHaveLength(2);
			expect(output(mode)).not.toContain("read 2 files");
			mode.chatContainer.handleMouse({ ...click, y: summaries[1]!, height: lines.length });
			expect(mode.toolContract!.get("first")!.render(120)).toEqual([]);
			expect(mode.toolContract!.get("second")!.render(120).join("\n")).toContain("FILE_CONTENT");
			clickLine(mode, "read a file");
			expect(mode.toolContract!.get("first")!.render(120).join("\n")).toContain("FILE_CONTENT");
			// Close both groups before exercising the same click sequence after replay.
			clickLine(mode, "Click again to contract!");
			const updatedLines = mode.chatContainer.render(120);
			const lastSummary = updatedLines.findLastIndex((line) => stripAnsi(line).includes("Click again to contract!"));
			mode.chatContainer.handleMouse({ ...click, y: lastSummary, height: updatedLines.length });
		}
	});

	it("merges adjacent tool-only summaries and opens every merged call, including history replay", async () => {
		const { harness, mode } = await setup();
		const unsubscribe = harness.session.subscribe((event) => mode.handleEvent(event));
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("read", {}, { id: "first" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", {}, { id: "second" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("DONE")]),
		]);
		await harness.session.prompt("read twice");
		unsubscribe();
		for (const replay of [false, true]) {
			if (replay) mode.rebuildChatFromMessages();
			const assistants = mode.chatContainer.children.filter(
				(child): child is AssistantMessageComponent => child instanceof AssistantMessageComponent,
			);
			expect(assistants).toHaveLength(3);
			expect(output(mode).match(/read 2 files/g)).toHaveLength(1);
			expect(output(mode)).not.toContain("read a file");
			expect(output(mode)).not.toContain("FILE_CONTENT");
			clickLine(mode, "read 2 files");
			for (const id of ["first", "second"]) {
				expect(mode.toolContract!.get(id)!.render(120).join("\n")).toContain("FILE_CONTENT");
			}
			const expanded = output(mode);
			expect(expanded.match(/Click again to contract!/g)).toHaveLength(1);
			expect(expanded.indexOf("Click again to contract!")).toBeGreaterThan(expanded.lastIndexOf("FILE_CONTENT"));
			mode.setToolsExpanded(true);
			expect(output(mode)).not.toContain("Click again to contract!");
			mode.setToolsExpanded(false);
			expect(output(mode).indexOf("Click again to contract!")).toBeGreaterThan(
				output(mode).lastIndexOf("FILE_CONTENT"),
			);
			clickLine(mode, "Click again to contract!");
			expect(output(mode)).not.toContain("FILE_CONTENT");
		}
	});

	it.each(["", " ", "Thinking..."])("groups calls according to the visible thinking label %j", async (label) => {
		const { mode } = await setup();
		Object.assign(mode, { hiddenThinkingLabel: label });
		mode.renderSessionItems([
			fauxAssistantMessage([fauxToolCall("edit", {}, { id: "first" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxThinking("planning"), fauxToolCall("bash", {}, { id: "second" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("DONE")]),
		]);
		const text = output(mode);
		if (label.trim()) {
			expect(text).toContain("Thinking...");
			expect(text).not.toContain("edited a file, ran a command");
		} else {
			expect(text).toContain("edited a file, ran a command");
		}
	});

	it("keeps an open group when later summaries merge into it", async () => {
		const { mode } = await setup();
		mode.renderSessionItems([
			fauxAssistantMessage([fauxToolCall("read", {}, { id: "first" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", {}, { id: "second" })], { stopReason: "toolUse" }),
		]);
		clickLine(mode, "read a file");
		mode.renderSessionItems([
			fauxAssistantMessage([fauxToolCall("grep", {}, { id: "third" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("DONE")]),
		]);
		expect(output(mode).match(/Click again to contract!/g)).toHaveLength(1);
		for (const id of ["first", "second"]) expect(mode.toolContract!.get(id)!.render(120).length).toBeGreaterThan(0);
		expect(mode.toolContract!.get("third")!.render(120)).toEqual([]);
		mode.setToolsExpanded(true);
		mode.setToolsExpanded(false);
		clickLine(mode, "Click again to contract!");
		expect(output(mode)).toContain("read 2 files, used grep");
		for (const id of ["first", "second", "third"]) expect(mode.toolContract!.get(id)!.render(120)).toEqual([]);
	});

	it.each(["length", "aborted", "error"] as const)("does not merge across a visible %s notice", async (stopReason) => {
		const { mode } = await setup();
		mode.renderSessionItems([
			fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([], { stopReason }),
			fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("DONE")]),
		]);
		expect(output(mode).match(/read a file/g)).toHaveLength(2);
		expect(output(mode)).not.toContain("read 2 files");
	});

	it("keeps summaries separate when assistant text is displayed between them", async () => {
		const { mode } = await setup();
		mode.renderSessionItems([
			fauxAssistantMessage([fauxToolCall("edit", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Checking the change"), fauxToolCall("bash", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("DONE")]),
		]);
		const text = output(mode);
		expect(text).toContain("edited a file");
		expect(text).toContain("ran a command");
		expect(text).not.toContain("edited a file, ran a command");
		expect(text.indexOf("edited a file")).toBeLessThan(text.indexOf("Checking the change"));
		expect(text.indexOf("Checking the change")).toBeLessThan(text.indexOf("ran a command"));
	});

	it("rebuilds one summary per task from history", async () => {
		const { harness, mode } = await setup();
		for (const task of ["first", "second"]) {
			harness.sessionManager.appendMessage({ role: "user", content: task, timestamp: Date.now() });
			harness.sessionManager.appendMessage(
				fauxAssistantMessage([fauxToolCall("read", {}, { id: `${task}-call` })], { stopReason: "toolUse" }),
			);
			harness.sessionManager.appendMessage(
				fauxAssistantMessage([fauxThinking(`${task} thinking`), fauxText(`${task} done`)]),
			);
		}
		mode.renderCurrentSessionState();
		const text = output(mode);
		expect(text.match(/read a file/g)).toHaveLength(2);
		expect(text).not.toContain("read 2 files");
	});

	it("does not count user shell commands in the summary", async () => {
		const { harness, mode } = await setup();
		harness.sessionManager.appendMessage({ role: "user", content: "task", timestamp: Date.now() });
		harness.sessionManager.appendMessage(fauxAssistantMessage([fauxToolCall("read", {})], { stopReason: "toolUse" }));
		for (const excludeFromContext of [false, true]) {
			harness.sessionManager.appendMessage({
				role: "bashExecution",
				command: "echo hi",
				output: "hi",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: Date.now(),
				excludeFromContext,
			});
		}
		harness.sessionManager.appendMessage(fauxAssistantMessage([fauxThinking("final"), fauxText("DONE")]));
		mode.renderCurrentSessionState();
		const text = output(mode);
		expect(text).toContain("read a file");
		expect(text).not.toContain("ran a command");
	});

	it.each([1, 2])("shows live progress for %i bash calls before the completed summary", async (count) => {
		const { mode } = await setup();
		const calls = ["first", "second"].slice(0, count);
		const running = ["", "Running a command...", "Running 2 commands..."];
		for (const [index, toolCallId] of calls.entries()) {
			await mode.handleEvent({ type: "tool_execution_start", toolCallId, toolName: "bash", args: {} });
			expect(output(mode).trim()).toBe(running[index + 1]);
		}
		for (const [index, toolCallId] of calls.entries()) {
			await mode.handleEvent({
				type: "tool_execution_end",
				toolCallId,
				toolName: "bash",
				result: { content: [{ type: "text", text: "COMMAND_OUTPUT" }], details: {} },
				isError: false,
			});
			expect(output(mode).trim()).toBe(running[count - index - 1]);
		}
		await mode.handleEvent({ type: "message_start", message: fauxAssistantMessage(fauxThinking("planning")) });
		const summary = count === 1 ? "ran a command" : "ran 2 commands";
		expect(output(mode)).toContain(summary);
		expect(output(mode)).not.toContain("Running");
		expect(output(mode)).not.toContain("COMMAND_OUTPUT");
		clickLine(mode, summary);
		expect(output(mode).match(/COMMAND_OUTPUT/g)).toHaveLength(count);
	});

	it("keeps the live line passive while completed summaries still open tool cards", async () => {
		const { mode } = await setup();
		for (const [toolCallId, toolName] of [
			["first", "read"],
			["second", "grep"],
		]) {
			await mode.handleEvent({ type: "tool_execution_start", toolCallId, toolName, args: {} });
		}
		const read = mode.pendingTools.get("first")!;
		const grep = mode.pendingTools.get("second")!;
		expect(read.render(120)).toEqual([]);
		clickLine(mode, "Reading a file, using grep...");
		expect(read.render(120)).toEqual([]);
		expect(grep.render(120)).toEqual([]);
		expect(output(mode)).toContain("Reading a file, using grep...");
		for (const [toolCallId, toolName] of [
			["first", "read"],
			["second", "grep"],
		]) {
			await mode.handleEvent({
				type: "tool_execution_end",
				toolCallId,
				toolName,
				result: { content: [], details: {} },
				isError: false,
			});
		}
		await mode.handleEvent({ type: "message_start", message: fauxAssistantMessage("DONE") });
		clickLine(mode, "read a file, used grep");
		expect(read.render(120).length).toBeGreaterThan(0);
		expect(grep.render(120)).toEqual([]);
	});

	it("opens and closes the live subagent card without expanding other tools", async () => {
		const { mode } = await setup();
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "child", toolName: "subagent", args: {} });
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "other", toolName: "read", args: {} });
		await mode.handleEvent({
			type: "tool_execution_update",
			toolCallId: "child",
			toolName: "subagent",
			args: {},
			partialResult: { content: [{ type: "text", text: "LIVE_SUBAGENT_OUTPUT" }], details: {} },
		});
		const line = "Using subagent, reading a file...";
		expect(output(mode)).not.toContain("LIVE_SUBAGENT_OUTPUT");
		clickLine(mode, line);
		expect(output(mode)).toContain("LIVE_SUBAGENT_OUTPUT");
		expect(mode.pendingTools.get("other")?.render(120)).toEqual([]);
		expect(mode.toolOutputExpanded).toBe(false);
		expect(output(mode)).toContain("Click again to contract!, reading a file...");
		clickLine(mode, "Click again to contract!");
		expect(output(mode)).toContain(line);
		expect(output(mode)).not.toContain("LIVE_SUBAGENT_OUTPUT");
	});

	it("restores current live progress when contract mode is re-enabled", async () => {
		const { mode } = await setup();
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "first", toolName: "read", args: {} });
		expect(output(mode)).toContain("Reading a file...");
		mode.contractTools = false;
		mode.toolContract?.setView(false, false);
		expect(output(mode)).not.toContain("Reading a file...");
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "second", toolName: "read", args: {} });
		expect(output(mode)).not.toContain("Reading");
		mode.contractTools = true;
		mode.toolContract?.setView(true, false);
		expect(output(mode)).toContain("Reading 2 files...");
	});

	it("clears live progress on agent end and session replay", async () => {
		const { mode } = await setup();
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "first", toolName: "grep", args: {} });
		expect(output(mode)).toContain("Using grep...");
		await mode.handleEvent({ type: "agent_end", messages: [], willRetry: false });
		expect(output(mode)).not.toContain("Using grep...");
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "second", toolName: "grep", args: {} });
		expect(output(mode)).toContain("Using grep...");
		mode.renderCurrentSessionState();
		expect(output(mode)).not.toContain("Using grep...");
	});

	it("keeps the live component while changing visibility and routes its final result", async () => {
		const { mode } = await setup();
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "running", toolName: "read", args: {} });
		expect(output(mode)).toContain("Reading a file...");
		const original = mode.pendingTools.get("running");
		await mode.handleEvent({
			type: "tool_execution_update",
			toolCallId: "running",
			toolName: "read",
			args: {},
			partialResult: { content: [{ type: "text", text: "PARTIAL" }], details: {} },
		});
		mode.setToolsExpanded(true);
		expect(output(mode)).toContain("PARTIAL");
		expect(output(mode)).not.toContain("Reading a file...");
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "second", toolName: "grep", args: {} });
		await mode.handleEvent({
			type: "tool_execution_end",
			toolCallId: "second",
			toolName: "grep",
			result: { content: [], details: {} },
			isError: false,
		});
		mode.setToolsExpanded(false);
		expect(output(mode)).not.toContain("PARTIAL");
		expect(output(mode)).toContain("Reading a file...");
		expect(output(mode)).not.toContain("using grep");
		expect(mode.pendingTools.get("running")).toBe(original);
		await mode.handleEvent({
			type: "tool_execution_end",
			toolCallId: "running",
			toolName: "read",
			result: { content: [{ type: "text", text: "FINAL" }], details: {} },
			isError: false,
		});
		expect(output(mode)).not.toContain("Reading a file...");
		mode.setToolsExpanded(true);
		expect(output(mode)).toContain("FINAL");
		expect(mode.pendingTools.size).toBe(0);
		expect(mode.hideThinkingBlock).toBe(true);
	});

	it("expands every card on the first Ctrl+O and restores only the previously open groups on the second", async () => {
		const { mode } = await setup();
		for (const [id, name, text] of [
			["open", "read", "FILE_CONTENT"],
			["closed", "grep", "GREP_OUTPUT"],
		] as const) {
			await mode.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: name, args: {} });
			await mode.handleEvent({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: name,
				result: { content: [{ type: "text", text }], details: {} },
				isError: false,
			});
		}
		mode.renderSessionItems([fauxAssistantMessage([fauxThinking("planning")])]);
		expect(output(mode)).toContain("read a file, used grep");

		// Open one group before the press, so the restore has a choice to preserve.
		clickLine(mode, "read a file");
		expect(output(mode)).toContain("Click again to contract!");
		expect(mode.toolContract!.get("closed")!.render(120)).toEqual([]);

		mode.toggleToolOutputExpansion();
		expect(mode.toolOutputExpanded).toBe(true);
		expect(output(mode)).not.toContain("Click again to contract!");
		expect(mode.toolContract!.get("open")!.render(120).join("\n")).toContain("FILE_CONTENT");
		expect(mode.toolContract!.get("closed")!.render(120).join("\n")).toContain("GREP_OUTPUT");

		mode.toggleToolOutputExpansion();
		expect(mode.toolOutputExpanded).toBe(false);
		expect(output(mode)).toContain("Click again to contract!");
		expect(output(mode)).toContain("FILE_CONTENT");
		expect(output(mode)).not.toContain("GREP_OUTPUT");
		expect(mode.toolContract!.get("closed")!.render(120)).toEqual([]);
	});

	it("counts failed and aborted calls in the summary", async () => {
		const { mode } = await setup();
		for (const [id, text] of [
			["failed", "boom"],
			["aborted", "Operation aborted"],
		] as const) {
			await mode.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: {} });
			await mode.handleEvent({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "read",
				result: { content: [{ type: "text", text }], details: {} },
				isError: true,
			});
		}
		mode.renderSessionItems([fauxAssistantMessage([fauxThinking("planning")])]);
		expect(output(mode)).toContain("read 2 files");
		clickLine(mode, "read 2 files");
		expect(mode.toolContract!.get("failed")!.render(120).join("\n")).toContain("boom");
		expect(mode.toolContract!.get("aborted")!.render(120).join("\n")).toContain("Operation aborted");
	});

	it("excludes nested calls and keeps completed calls through agent boundaries", async () => {
		const { mode } = await setup();
		await mode.handleEvent({
			type: "tool_execution_start",
			toolCallId: "nested",
			toolName: "read",
			args: {},
			parentToolCallId: "parent",
		});
		expect(output(mode)).toBe("");
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "one", toolName: "read", args: {} });
		await mode.handleEvent({
			type: "tool_execution_end",
			toolCallId: "one",
			toolName: "read",
			result: { content: [], details: {} },
			isError: true,
		});
		await mode.handleEvent({ type: "agent_end", messages: [], willRetry: false });
		await mode.handleEvent({ type: "agent_start" });
		mode.renderSessionItems([fauxAssistantMessage(fauxThinking("planning"))]);
		expect(output(mode)).toContain("read a file");
		expect(output(mode)).toContain("Thinking...");
		mode.contractTools = false;
		mode.toolContract?.setView(false, false);
		expect(output(mode)).not.toContain("read a file");
		expect(output(mode)).toContain("read");
	});

	it("replays both batches of a compaction replay without duplicating a turn's summary", async () => {
		const { mode } = await setup();
		mode.renderSessionItems([
			fauxAssistantMessage([fauxThinking("first"), fauxToolCall("read", {})], { stopReason: "toolUse" }),
		]);
		mode.renderSessionItems([
			fauxAssistantMessage([fauxThinking("second"), fauxToolCall("read", {})], { stopReason: "toolUse" }),
		]);
		expect(output(mode).match(/read a file/g)).toHaveLength(1);
		expect(output(mode)).not.toContain("read 2 files");
		expect(output(mode).match(/Thinking\.\.\./g)).toHaveLength(2);
	});

	it("resets group choices when replacing the displayed session and on clear", async () => {
		const { harness, mode } = await setup();
		for (const thinking of ["first", "second"]) {
			harness.sessionManager.appendMessage(
				fauxAssistantMessage([fauxThinking(thinking), fauxToolCall("read", {})], { stopReason: "toolUse" }),
			);
		}
		mode.renderCurrentSessionState();
		clickLine(mode, "read a file");
		expect(output(mode)).toContain("{}");
		mode.renderCurrentSessionState();
		expect(output(mode)).toContain("read a file");
		expect(output(mode)).not.toContain("{}");
		await mode.handleClearCommand();
		expect(output(mode)).not.toContain("read a file");
	});

	it("retains the current renderer when reload is rejected during a live tool", async () => {
		const { harness, mode } = await setup();
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "live", toolName: "read", args: {} });
		const original = mode.pendingTools.get("live");
		Object.defineProperty(harness.session, "isStreaming", { configurable: true, value: true });
		await mode.handleReloadCommand();
		expect(mode.pendingTools.get("live")).toBe(original);
		expect(mode.toolContract?.get("live")).toBe(original);
	});

	it("keeps thinking preference and per-block click overrides independent of contract mode", async () => {
		const { harness, mode } = await setup();
		await mode.handleEvent({ type: "tool_execution_start", toolCallId: "one", toolName: "read", args: {} });
		mode.renderSessionItems([fauxAssistantMessage([{ type: "thinking", thinking: "PRIVATE_THOUGHT" }])]);
		expect(output(mode)).toContain("read a file");
		expect(output(mode)).toContain("Thinking...");
		expect(output(mode)).not.toContain("PRIVATE_THOUGHT");
		const assistant = mode.chatContainer.children.find(
			(child): child is AssistantMessageComponent => child instanceof AssistantMessageComponent,
		)!;
		const lines = assistant.render(120);
		assistant.handleMouse({
			...click,
			y: lines.findIndex((line) => stripAnsi(line).includes("Thinking...")),
			height: lines.length,
		});
		expect(output(mode)).toContain("PRIVATE_THOUGHT");
		mode.contractTools = false;
		mode.toolContract?.setView(false, false);
		expect(output(mode)).toContain("PRIVATE_THOUGHT");
		expect(harness.settingsManager.getHideThinkingBlock()).toBe(true);
	});
});
