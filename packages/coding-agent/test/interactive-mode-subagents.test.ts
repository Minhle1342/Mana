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
import { createInteractiveTui } from "../src/modes/interactive/interactive-mode.ts";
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
		const selector = new SubagentSelector(choose, () => {});
		selector.setChildren([child("expired", "working")]);
		selector.setChildren([]);
		selector.handleInput("\r");
		expect(choose).not.toHaveBeenCalled();
		expect(selector.render(60).join("\n")).not.toContain("expired");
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
