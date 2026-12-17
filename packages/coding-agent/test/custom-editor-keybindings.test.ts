import { setKeybindings, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { WorkingStatusIndicator } from "../src/modes/interactive/components/status-indicator.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createInteractiveTuiReference } from "../src/modes/interactive/tui-renderer.ts";

afterEach(() => {
	setKeybindings(new KeybindingsManager());
});

describe("CustomEditor /btw status", () => {
	it("shows the side-question spinner on the top border until it is cleared", () => {
		initTheme("dark");
		const ui = new TuiMainScreen(new VirtualTerminal());
		const editor = new CustomEditor(ui, defaultEditorTheme, new KeybindingsManager(), { embedWorkingStatus: true });
		editor.setWorkingStatusIndicator(new WorkingStatusIndicator(ui, "Working"));
		editor.setBtwStatusIndicator(new WorkingStatusIndicator(ui, "Asking side question..."));

		const topBorder = () => editor.render(120)[0] ?? "";
		expect(topBorder()).toContain("Working");
		expect(topBorder()).toContain("Asking side question");
		expect(topBorder().indexOf("Working")).toBeLessThan(topBorder().indexOf("Asking side question"));

		editor.setBtwStatusIndicator(undefined);
		expect(topBorder()).toContain("Working");
		expect(topBorder()).not.toContain("Asking side question");
	});
});

describe("CustomEditor prompt history keybindings", () => {
	it("gives an explicit history binding precedence over model cycling", () => {
		const keybindings = new KeybindingsManager({
			"tui.editor.historyPrevious": "ctrl+p",
			"tui.editor.historyNext": "ctrl+n",
		});
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
		let modelCycles = 0;
		editor.onAction("app.model.cycleForward", () => {
			modelCycles++;
		});
		editor.addToHistory("previous prompt");
		editor.setText("draft");

		editor.handleInput("\x10"); // Ctrl+P
		expect(editor.getText()).toBe("previous prompt");
		expect(modelCycles).toBe(0);

		editor.handleInput("\x0e"); // Ctrl+N
		expect(editor.getText()).toBe("draft");
	});
});

describe("CustomEditor selection page keybindings", () => {
	it("pages an open autocomplete menu before pasting an image with the same key (#7629)", async () => {
		// Bind both explicitly: the paste default is Alt+V on Windows and WSL.
		const keybindings = new KeybindingsManager({
			"tui.select.pageDown": "ctrl+v",
			"app.clipboard.pasteImage": "ctrl+v",
		});
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
		let pastes = 0;
		editor.onPasteImage = () => {
			pastes++;
		};
		let submitted = "";
		editor.onSubmit = (text) => {
			submitted = text;
		};
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({
				items: Array.from({ length: 12 }, (_, index) => ({
					value: `/command-${index}`,
					label: `command-${index}`,
				})),
				prefix: "/",
			}),
			applyCompletion: (lines, cursorLine, _cursorCol, item) => ({
				lines: lines.map((line, index) => (index === cursorLine ? item.value : line)),
				cursorLine,
				cursorCol: item.value.length,
			}),
		});

		editor.handleInput("/");
		await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
		editor.handleInput("\x16"); // Ctrl+V
		editor.handleInput("\r");

		expect(pastes).toBe(0);
		expect(submitted).toBe("/command-5");

		editor.handleInput("\x16"); // Ctrl+V with autocomplete closed pastes again
		expect(pastes).toBe(1);
	});
});

describe("CustomEditor copy-selection keybinding", () => {
	it.each([true, false])("uses fullscreen copy-on-select (%s) when a prompt drag ends", async (copyOnSelect) => {
		const terminal = new VirtualTerminal(20, 6);
		const copySelection = vi.fn(async () => true);
		const ui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect, copySelection });
		const editor = new CustomEditor(
			createInteractiveTuiReference(() => ui),
			defaultEditorTheme,
			new KeybindingsManager(),
		);
		editor.setText("hello world");
		ui.addChild(editor);
		ui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<32;6;2M");
			expect(copySelection).not.toHaveBeenCalled();

			terminal.sendInput("\x1b[<3;6;2m");
			expect(copySelection.mock.calls).toEqual(copyOnSelect ? [["hello"]] : []);
			expect(editor.getSelectionText()).toBe("hello");
			expect(editor.getText()).toBe("hello world");

			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<0;1;2m");
			expect(copySelection).toHaveBeenCalledTimes(copyOnSelect ? 1 : 0);
		} finally {
			ui.stop();
		}
	});

	function createEditor(): CustomEditor {
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		return new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
	}

	it("wires Alt+C to a clipboard callback by default", () => {
		expect(typeof createEditor().onCopySelection).toBe("function");
	});

	it("copies the selection on Alt+C and drops the highlight", () => {
		const editor = createEditor();
		const copied: string[] = [];
		editor.onCopySelection = (text) => copied.push(text);
		editor.setText("hello world");
		for (let index = 0; index < 5; index++) editor.handleInput("\x1b[d"); // Shift+Left
		expect(editor.getSelectionText()).toBe("world");

		editor.handleInput("\x1bc"); // Alt+C

		expect(copied).toEqual(["world"]);
		expect(editor.getSelectionText()).toBe("");
		expect(editor.getText()).toBe("hello world");
	});

	it("leaves Alt+C a no-op without a selection and Ctrl+C to the app", () => {
		const editor = createEditor();
		const copied: string[] = [];
		editor.onCopySelection = (text) => copied.push(text);
		let clears = 0;
		editor.onAction("app.clear", () => {
			clears++;
		});
		editor.setText("hello world");

		editor.handleInput("\x1bc"); // Alt+C without a selection
		expect(copied).toEqual([]);
		expect(editor.getText()).toBe("hello world");

		editor.handleInput("\x03"); // Ctrl+C stays the app's clear
		expect(clears).toBe(1);
	});
});

describe("CustomEditor command palette keybinding", () => {
	it("dispatches app.commands.select on F1 while autocomplete is open", async () => {
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
		const opened = vi.fn();
		editor.onAction("app.commands.select", opened);
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({ items: [{ value: "/model", label: "model" }], prefix: "/" }),
			applyCompletion: (lines) => ({ lines, cursorLine: 0, cursorCol: 0 }),
		});

		editor.handleInput("/");
		await vi.waitFor(() => expect(editor.isShowingAutocomplete()).toBe(true));
		editor.handleInput("\x1bOP"); // F1

		expect(opened).toHaveBeenCalledTimes(1);
	});
});
