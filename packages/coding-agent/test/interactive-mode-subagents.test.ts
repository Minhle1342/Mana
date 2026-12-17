import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { type Component, setKeybindings, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SubagentViewObservation, SubagentViewState, SubagentViewSummary } from "../src/core/subagent-views.ts";
import { withBuiltInRenderers } from "../src/core/tools/renderers/index.ts";
import { SubagentConversation } from "../src/modes/interactive/components/subagent-conversation.ts";
import { SubagentSelector } from "../src/modes/interactive/components/subagent-selector.ts";
import { subagentStatusLine } from "../src/modes/interactive/components/subagent-status.ts";
import { createInteractiveTui, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { SubagentUi } from "../src/modes/interactive/subagent-ui.ts";
import type { Theme } from "../src/modes/interactive/theme/theme.ts";
import { getMarkdownTheme, initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

const renderContext = () => ({
	cwd: process.cwd(),
	markdownTheme: getMarkdownTheme(),
	markdownTransformers: [],
	toolOptions: { outputPad: 2 },
	hideThinkingBlock: false,
	hiddenThinkingLabel: "Thinking...",
	resolveToolRenderers: (name: string) => withBuiltInRenderers(name, undefined),
});

function child(id: string, state: SubagentViewState, detail?: string): SubagentViewSummary {
	return { id, source: "durable", group: "group", name: id, cwd: "workspace", state, detail };
}

describe("temporary read-only child presentation", () => {
	it("dismisses an expired selector and detaches a watch that attaches after expiry", async () => {
		let children = [child("expiring", "working"), child("unopened", "working")];
		let notify = () => {};
		let component: Component | undefined;
		let attach!: (observation: SubagentViewObservation) => void;
		const watch = new Promise<SubagentViewObservation>((resolve) => {
			attach = resolve;
		});
		const detach = vi.fn();
		const onStatus = vi.fn();
		const errors = vi.fn();
		const tui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: process.env.TEMP!,
			terminal: new VirtualTerminal(60, 12),
		});
		const show: ExtensionUIContext["custom"] = async <T>(
			factory: (
				tui: TUI,
				theme: Theme,
				keys: KeybindingsManager,
				done: (value: T) => void,
			) => Component | Promise<Component>,
		) =>
			new Promise<T>((resolve) => {
				void Promise.resolve(factory(tui, theme, new KeybindingsManager(), resolve)).then((value) => {
					component = value;
				});
			});
		const view = new SubagentUi({
			renderContext,
			sources: [
				{
					id: "durable",
					list: async () => children,
					subscribe: (listener) => {
						notify = listener;
						return () => {
							notify = () => {};
						};
					},
					observe: async () => watch,
				},
			],
			show,
			onStatus,
			onError: errors,
		});
		const opened = view.open();
		await vi.waitFor(() => expect(component).toBeDefined());
		component?.handleInput?.("\r");
		children = [];
		notify();
		await opened;
		// An in-flight attachment resolves after finalAnswer has removed every handle.
		attach({ value: { messages: [], tools: [] }, detach });
		await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
		expect(onStatus).toHaveBeenLastCalledWith([]);
		expect(errors).not.toHaveBeenCalled();
		await view.open();
		view.dispose();
	});
	it("counts only latest successful requests as done", () => {
		expect(subagentStatusLine([])).toBe("");
		expect(subagentStatusLine([child("one", "working"), child("two", "answered")])).toBe("1 subagent(s) working");
		expect(subagentStatusLine([child("one", "failed"), child("two", "answered")])).toBe("1/2 subagent(s) done");
		expect(subagentStatusLine([child("one", "answered"), child("two", "answered")])).toBe("2/2 subagent(s) done");
	});

	it("drops expired IDs from selector navigation, including unopened children", () => {
		const choose = vi.fn();
		const selector = new SubagentSelector(
			choose,
			() => {},
			() => 24,
		);
		selector.setChildren([child("expired", "working")]);
		selector.setChildren([]);
		selector.handleInput("\r");
		expect(choose).not.toHaveBeenCalled();
		expect(selector.render(60).join("\n")).not.toContain("expired");
	});

	it("keeps the selected child visible when navigating and resizing a short terminal", () => {
		const choose = vi.fn();
		let height = 12;
		const selector = new SubagentSelector(
			choose,
			() => {},
			() => height,
		);
		selector.setChildren(Array.from({ length: 16 }, (_, index) => child(`child-${index + 1}`, "working")));
		for (let index = 0; index < 15; index++) selector.handleInput("\x1b[B");
		for (const rows of [12, 5, 1, 20]) {
			height = rows;
			const lines = selector.render(80);
			expect(lines.length).toBeLessThanOrEqual(rows);
			expect(lines.join("\n")).toContain("> Group 1: child-16");
		}
		selector.handleInput("\r");
		expect(choose).toHaveBeenLastCalledWith("child-16");
		for (let index = 0; index < 15; index++) selector.handleInput("\x1b[A");
		height = 5;
		expect(selector.render(80).join("\n")).toContain("> Group 1: child-1 (");
	});

	it("previews real metadata beside the list, or below it on a narrow terminal", () => {
		const choose = vi.fn();
		const selector = new SubagentSelector(choose, vi.fn(), () => 14);
		const worker = {
			...child("extension/worker", "failed", "接続エラー"),
			source: "extension" as const,
			name: "調査担当",
			cwd: "/workspace/資料",
			model: "provider/Model-X",
		};
		selector.setChildren([child("durable/worker", "working"), worker]);
		selector.handleInput("\x1b[B");
		for (const width of [92, 44]) {
			const lines = selector.render(width);
			const output = lines.join("\n");
			expect(lines.every((line) => visibleWidth(line) === width)).toBe(true);
			expect(lines[0]).toContain(`╭${"─".repeat(width - 2)}╮`);
			expect(lines.at(-1)).toContain(`╰${"─".repeat(width - 2)}╯`);
			for (const line of lines.slice(1, -1)) {
				expect(line.startsWith(theme.fg("border", "│"))).toBe(true);
				expect(line.endsWith(theme.fg("border", "│"))).toBe(true);
			}
			expect(lines.find((line) => line.includes("Preview"))?.match(/│/g)).toHaveLength(width === 92 ? 3 : 2);
			expect(lines.find((line) => line.includes("Name:"))).toContain(worker.name);
			expect(output).toContain("Source:");
			expect(output).toContain("Extension");
			expect(output).toContain("provider/Model-X");
			expect(output).toContain("/workspace/資料");
			expect(output).toContain("接続エラー");
			expect(output).toContain(theme.fg("error", "Failed"));
		}
		expect(choose).not.toHaveBeenCalled();

		// A refresh can reorder the list. The preview and Enter still target the same opaque ID.
		selector.setChildren([{ ...worker, state: "working", detail: undefined }, child("durable/worker", "answered")]);
		const refreshed = selector.render(92).join("\n");
		expect(refreshed).toContain(theme.fg("accent", "Working"));
		expect(refreshed).not.toContain("接続エラー");
		selector.handleInput("\r");
		expect(choose).toHaveBeenCalledWith(worker.id);
	});

	it("keeps the state and any fitting detail in the list when the preview does not fit", () => {
		const selector = new SubagentSelector(vi.fn(), vi.fn(), () => 4);
		selector.setChildren([child("worker", "pending", "Queued")]);
		const output = selector.render(44).join("\n");
		expect(output).not.toContain("Preview");
		expect(output).toContain(theme.fg("muted", "Pending"));
		expect(output).toContain(": Queued)");
		expect(selector.render(36).join("\n")).toContain(": Qu…)");

		selector.setChildren([{ ...child("worker", "aborted", "Cancelled"), name: "長い名前".repeat(20) }]);
		for (const width of [11, 15, 25, 26, 44, 76]) {
			const lines = selector.render(width);
			expect(lines.join("\n"), `width ${width}`).toContain(theme.fg("warning", "Aborted"));
			expect(lines.every((line) => visibleWidth(line) === width)).toBe(true);
		}
		expect(selector.render(26).join("\n")).toContain("Group 1: … (");
	});

	it("moves the visible selection between identical status rows at 11 columns", () => {
		const choose = vi.fn();
		const selector = new SubagentSelector(choose, vi.fn(), () => 5);
		selector.setChildren([child("first", "answered"), child("second", "answered")]);
		const rows = () => selector.render(11).slice(2, 4).map(stripAnsi);
		expect(rows()).toEqual(["│>Answered│", "│ Answered│"]);
		selector.handleInput("\x1b[B");
		expect(rows()).toEqual(["│ Answered│", "│>Answered│"]);
		selector.handleInput("\r");
		expect(choose).toHaveBeenCalledWith("second");
	});

	it("routes same-named children from both sources to their own transcript", async () => {
		let component: Component | undefined;
		const observed: string[] = [];
		const tui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: process.env.TEMP!,
			terminal: new VirtualTerminal(60, 12),
		});
		const show: ExtensionUIContext["custom"] = async <T>(
			factory: (
				tui: TUI,
				theme: Theme,
				keys: KeybindingsManager,
				done: (value: T) => void,
			) => Component | Promise<Component>,
		) =>
			new Promise<T>((resolve) => {
				void Promise.resolve(factory(tui, theme, new KeybindingsManager(), resolve)).then((value) => {
					component = value;
				});
			});
		const source = (id: "durable" | "extension", cwd: string) => ({
			id,
			list: async () => [{ ...child("worker", "working"), id: `${id}/worker`, source: id, cwd, followsCwd: false }],
			subscribe: () => () => {},
			observe: async (childId: string) => {
				observed.push(childId);
				return {
					value: { messages: [{ role: "assistant", text: `${id} transcript` }], tools: [] },
					detach: () => {},
				};
			},
		});
		const view = new SubagentUi({
			renderContext,
			sources: [source("durable", "/durable-cwd"), source("extension", "/extension-cwd")],
			show,
			onStatus: () => {},
			onError: () => {},
		});
		const opened = view.open();
		await vi.waitFor(() => expect(component).toBeDefined());

		expect(component!.render(90).join("\n")).toContain("/durable-cwd");
		component?.handleInput?.("\x1b[B");
		expect(component!.render(90).join("\n")).toContain("/extension-cwd");
		expect(observed).toEqual([]);
		component?.handleInput?.("\r");
		await vi.waitFor(() => expect(observed).toEqual(["extension/worker"]));
		const lines = component!.render(60).join("\n");
		expect(lines).toContain("/extension-cwd");
		expect(lines).toContain("extension transcript");
		expect(lines).not.toContain("durable transcript");

		component!.handleInput?.("\x1b");
		await opened;
		view.dispose();
	});

	it("ignores user text and submission in the child screen, and permits back navigation", () => {
		const back = vi.fn();
		const tui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: process.env.TEMP!,
			terminal: new VirtualTerminal(80, 20),
		});
		let rows = 30;
		const screen = new SubagentConversation({ ...child("reader", "working"), model: "model" }, back, () => rows, {
			...renderContext(),
			tui,
			theme,
		});
		screen.setView({
			messages: [
				{ role: "user", text: "", message: { role: "user", content: "Inspect the notes", timestamp: 0 } },
				{
					role: "assistant",
					text: "",
					message: fauxAssistantMessage([fauxThinking("Checking notes"), fauxText("I found the file")]),
				},
			],
			liveMessage: fauxAssistantMessage("Checking the result"),
			tools: [
				{
					callId: "call-1",
					name: "read",
					status: "done",
					args: { path: "notes.txt" },
					messageIndex: 1,
					result: { content: [{ type: "text", text: "File contents" }], isError: false },
				},
			],
		});
		const before = screen.render(80);
		const transcript = before.join("\n");
		expect(before[0]).toContain("reader · model");
		expect(transcript).not.toContain("workspace");
		expect(transcript).toContain("Inspect the notes");
		expect(transcript).toContain("I found the file");
		expect(transcript).toContain("Checking notes");
		expect(transcript).toContain("Checking the result");
		expect(transcript).toContain("notes.txt");
		expect(transcript).not.toContain("File contents");
		expect(transcript.indexOf("notes.txt")).toBeLessThan(transcript.indexOf("Checking the result"));
		expect(transcript.match(/\x1b\]133;A\x07/g)).toHaveLength(3);
		for (const input of ["hello", "send", "stop", "archive", "\r", "\x1b[200~paste\x1b[201~"])
			screen.handleInput(input);
		expect(screen.render(80)).toEqual(before);
		expect(back).not.toHaveBeenCalled();
		rows = 6;
		expect(screen.render(80).join("\n")).toContain("Checking the result");
		screen.handleInput("\x1b[5~");
		expect(screen.render(80).join("\n")).not.toContain("Checking the result");
		screen.handleInput("\x1b");
		expect(back).toHaveBeenCalledOnce();
	});

	it("previews running and completed tools and lets the user expand their output", () => {
		const tui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: process.env.TEMP!,
			terminal: new VirtualTerminal(80, 8),
		});
		const screen = new SubagentConversation(child("worker", "answered"), vi.fn(), () => 8, {
			...renderContext(),
			tui,
			theme,
		});
		const output = Array.from({ length: 10 }, (_, index) => `output line ${index + 1}`).join("\n");
		for (const status of ["running", "done"]) {
			screen.setView({
				messages: [],
				tools: [{ callId: "bash-1", name: "bash", status, args: { command: "echo output" }, output }],
			});
			const preview = screen.render(80).join("\n");
			expect(preview).toContain("output line 10");
			expect(preview).not.toMatch(/output line 1\b/);
		}
		screen.handleInput("\x0f");
		screen.render(80);
		screen.handleInput("\x1b[5~");
		screen.handleInput("\x1b[5~");
		expect(screen.render(80).join("\n")).toMatch(/output line 1\b/);
		screen.handleInput("\x0f");
		expect(screen.render(80).join("\n")).not.toMatch(/output line 1\b/);
	});
});

describe("the /agents command", () => {
	it("opens the selector from the editor submit handler without replacing the palette user's draft", async () => {
		let component: Component | undefined;
		let editorText = "unfinished draft";
		const show: ExtensionUIContext["custom"] = async <T>(
			factory: (
				tui: TUI,
				theme: Theme,
				keys: KeybindingsManager,
				done: (value: T) => void,
			) => Component | Promise<Component>,
		) =>
			new Promise<T>((resolve) => {
				void Promise.resolve(
					factory(
						{ requestRender: () => {}, terminal: { rows: 24 } } as TUI,
						theme,
						new KeybindingsManager(),
						resolve,
					),
				).then((value) => {
					component = value;
					resolve(undefined as T);
				});
			});
		const view = new SubagentUi({
			renderContext,
			sources: [
				{
					id: "durable",
					list: async () => [child("worker", "working")],
					subscribe: () => () => {},
					observe: async () => {
						throw new Error("not observed by this test");
					},
				},
			],
			show,
			onStatus: () => {},
			onError: () => {},
		});
		type SubmitContext = {
			defaultEditor: { onSubmit?: (text: string) => void | Promise<void> };
			editor: { setText: (text: string) => void };
			subagentUi: SubagentUi;
		};
		const prototype = InteractiveMode.prototype as unknown as {
			setupEditorSubmitHandler(this: SubmitContext): void;
		};
		const target: SubmitContext = {
			defaultEditor: {},
			editor: {
				setText: (text: string) => {
					editorText = text;
				},
			},
			subagentUi: view,
		};
		const context = new Proxy(target, {
			get(object, key, receiver) {
				if (key in object) return Reflect.get(object, key, receiver);
				const value = (prototype as unknown as Record<string, unknown>)[key as string];
				return typeof value === "function" ? value.bind(receiver) : value;
			},
		});
		prototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.("  /agents  ");

		expect(editorText).toBe("unfinished draft");
		await vi.waitFor(() => expect(component).toBeDefined());
		expect(component!.render(60).join("\n")).toContain("worker");
		view.dispose();
	});
});
