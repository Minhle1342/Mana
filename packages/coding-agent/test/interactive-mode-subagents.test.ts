import type { ConversationView, Observation, TaskId } from "@earendil-works/pi-durable";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ChildSummary } from "../src/core/durable/manager.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SubagentConversation } from "../src/modes/interactive/components/subagent-conversation.ts";
import { SubagentSelector } from "../src/modes/interactive/components/subagent-selector.ts";
import { subagentStatusLine } from "../src/modes/interactive/components/subagent-status.ts";
import { createInteractiveTui, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { SubagentUi } from "../src/modes/interactive/subagent-ui.ts";
import type { Theme } from "../src/modes/interactive/theme/theme.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));

function child(id: string, state: ChildSummary["state"]): ChildSummary {
	return {
		id,
		name: id,
		groupId: "group",
		conversationId: 1 as ChildSummary["conversationId"],
		// Synthetic identities carry the same brands as real Harness IDs; these components never submit them.
		reporterId: 2 as TaskId,
		reporters: [],
		requestId: "request",
		cwd: "workspace",
		followsCwd: true,
		archived: false,
		state,
	};
}

describe("temporary read-only child presentation", () => {
	it("dismisses an expired selector and detaches a watch that attaches after expiry", async () => {
		let children = [child("expiring", "working"), child("unopened", "working")];
		let notify = () => {};
		let component: Component | undefined;
		let attach!: (observation: Observation<ConversationView>) => void;
		const watch = new Promise<Observation<ConversationView>>((resolve) => {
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
			host: {
				list: async () => children,
				subscribe: (listener) => {
					notify = listener;
					return () => {
						notify = () => {};
					};
				},
				observe: async () => watch,
			},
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
		attach({
			value: { conversation: { id: child("expiring", "working").conversationId }, docs: {}, entries: [] },
			detach,
		});
		await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
		expect(onStatus).toHaveBeenLastCalledWith([]);
		expect(errors).not.toHaveBeenCalled();
		await view.open();
		view.dispose();
	});
	it("counts only latest successful requests as done", () => {
		expect(subagentStatusLine([])).toBe("");
		expect(subagentStatusLine([child("one", "working"), child("two", "answered")])).toBe("1 subagent(s) working");
		expect(subagentStatusLine([child("one", "idle"), child("two", "answered")])).toBe("1/2 subagent(s) done");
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

	it("ignores user text and submission in the child screen, and permits back navigation", () => {
		const back = vi.fn();
		const screen = new SubagentConversation(child("reader", "working"), back, () => 20);
		const before = screen.render(80);
		for (const input of ["hello", "send", "stop", "archive", "\r", "\x1b[200~paste\x1b[201~"])
			screen.handleInput(input);
		expect(screen.render(80)).toEqual(before);
		expect(back).not.toHaveBeenCalled();
		screen.handleInput("\x1b");
		expect(back).toHaveBeenCalledOnce();
	});
});

describe("the /agents command", () => {
	it("opens the selector for a working child from the editor submit handler and clears the draft", async () => {
		let component: Component | undefined;
		let editorText = "/agents";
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
			host: {
				list: async () => [child("worker", "working")],
				subscribe: () => () => {},
				observe: async () => {
					throw new Error("not observed by this test");
				},
			},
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

		expect(editorText).toBe("");
		await vi.waitFor(() => expect(component).toBeDefined());
		expect(component!.render(60).join("\n")).toContain("worker");
		view.dispose();
	});
});
