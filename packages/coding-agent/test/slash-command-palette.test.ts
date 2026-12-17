import {
	type AutocompleteProvider,
	type Component,
	Container,
	Editor,
	setKeybindings,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { type PaletteItem, SlashCommandPalette } from "../src/modes/interactive/components/slash-command-palette.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const listTheme = {
	selectedPrefix: (text: string) => text,
	selectedText: (text: string) => text,
	description: (text: string) => text,
	scrollInfo: (text: string) => text,
	noMatch: (text: string) => text,
};

function palette(items: PaletteItem[]): SlashCommandPalette {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
	return new SlashCommandPalette(items, listTheme);
}

describe("SlashCommandPalette", () => {
	it("fuzzy filters entries by label, description and group", () => {
		const component = palette([
			{ label: "model", description: "Select model", commandText: "/model", group: "selector" },
			{ label: "settings", description: "Open settings", commandText: "/settings", group: "selector" },
		]);
		component.handleInput("mod");
		const rendered = component.render(80).join("\n");
		expect(rendered).toContain("model");
		expect(rendered).not.toContain("settings");
	});

	it("routes selection keys to the list and Enter reports commandText", () => {
		const component = palette([
			{ label: "first", commandText: "/first", group: "command" },
			{ label: "second", commandText: "/second", group: "command" },
		]);
		const onSelect = vi.fn();
		component.onSelect = onSelect;
		component.handleInput("\x1b[B");
		component.handleInput("\r");
		expect(onSelect).toHaveBeenCalledWith("/second");
	});

	it("reports cancel on Escape", () => {
		const component = palette([{ label: "first", commandText: "/first", group: "command" }]);
		const onCancel = vi.fn();
		component.onCancel = onCancel;
		component.handleInput("\x1b");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it("renders a no-match message", () => {
		const component = palette([{ label: "model", commandText: "/model", group: "selector" }]);
		component.handleInput("zzzz");
		expect(component.render(80).join("\n")).toContain("No matching commands");
	});
});

type PaletteHost = {
	autocompleteProvider: AutocompleteProvider | undefined;
	argumentCompletionCommands: string[];
	ui: {
		showOverlay: (component: Component) => { hide: () => void };
		requestRender: () => void;
	};
	defaultEditor: {
		setText: (text: string) => void;
		insertTextAtCursor: (text: string) => void;
		onSubmit?: (text: string) => void;
	};
	showStatus: (message: string) => void;
	showError: (message: string) => void;
	showSlashCommandPalette: () => Promise<void>;
};

describe("InteractiveMode.showSlashCommandPalette", () => {
	it("tags selector commands, expands argument items and runs the selected command", async () => {
		initTheme("dark");
		const provider: AutocompleteProvider = {
			getSuggestions: async (lines) => {
				if (lines[0] === "/") {
					return {
						items: [
							{ value: "model", label: "/model", description: "Select model" },
							{ value: "settings", label: "/settings", description: "Open settings menu" },
						],
						prefix: "/",
					};
				}
				if (lines[0] === "/model ") {
					return {
						items: [{ value: "anthropic/claude", label: "anthropic/claude", description: "anthropic" }],
						prefix: "",
					};
				}
				return null;
			},
			applyCompletion: (lines) => ({ lines, cursorLine: 0, cursorCol: 0 }),
		};
		let overlay: SlashCommandPalette | undefined;
		let hidden = false;
		const onSubmit = vi.fn();
		const setText = vi.fn();
		const insertTextAtCursor = vi.fn();
		const host: PaletteHost = {
			autocompleteProvider: provider,
			argumentCompletionCommands: ["model"],
			ui: {
				showOverlay: (component) => {
					overlay = component as SlashCommandPalette;
					return {
						hide: () => {
							hidden = true;
						},
					};
				},
				requestRender: () => {},
			},
			defaultEditor: { setText, onSubmit, insertTextAtCursor },
			showStatus: vi.fn(),
			showError: vi.fn(),
			showSlashCommandPalette: () => Promise.resolve(),
		};

		const showPalette = (InteractiveMode.prototype as unknown as PaletteHost).showSlashCommandPalette;
		await showPalette.call(host);

		expect(overlay).toBeDefined();
		const rendered = overlay!.render(80).join("\n");
		expect(rendered).toContain("Selector");
		expect(rendered).toContain("Argument");
		overlay!.onSelect?.("/model anthropic/claude");
		expect(hidden).toBe(true);
		expect(setText).not.toHaveBeenCalled();
		expect(onSubmit).toHaveBeenCalledWith("/model anthropic/claude");

		onSubmit.mockClear();
		insertTextAtCursor.mockClear();
		overlay!.onSelect?.("/btw");
		overlay!.onSelect?.("/bug");
		expect(onSubmit).not.toHaveBeenCalled();
		expect(insertTextAtCursor).toHaveBeenCalledWith("/btw ");
		expect(insertTextAtCursor).toHaveBeenCalledWith("/bug ");
		overlay!.onCancel?.();
	});

	it.each(["\x1b", "\r"])("restores the untouched draft after closing the thinking selector with %j", async (key) => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		const editor = new Editor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme);
		const draft = "  first line\nsecond line  ";
		editor.setText(draft);
		editor.handleInput("\x1b[D");
		const cursor = editor.getCursor();
		const editorContainer = new Container();
		editorContainer.addChild(editor);
		let overlay: SlashCommandPalette | undefined;
		const mode = Object.create(InteractiveMode.prototype) as {
			setupEditorSubmitHandler: () => void;
			showSlashCommandPalette: () => Promise<void>;
		};
		const selectThinkingLevel = vi.fn();
		Object.defineProperties(mode, {
			session: { value: { thinkingLevel: "low", getAvailableThinkingLevels: () => ["low", "high"] } },
			settingsManager: { value: { getDefaultThinkingLevel: () => "low" } },
		});
		Object.assign(mode, {
			argumentCompletionCommands: [],
			autocompleteProvider: {
				getSuggestions: () => ({ items: [{ label: "/thinking", value: "thinking" }], prefix: "/" }),
			},
			ui: {
				showOverlay: (component: SlashCommandPalette) => {
					overlay = component;
					return { hide: vi.fn() };
				},
				setFocus: vi.fn(),
				requestRender: vi.fn(),
			},
			editor,
			defaultEditor: editor,
			editorContainer,
			selectThinkingLevel,
		});
		mode.setupEditorSubmitHandler();
		await mode.showSlashCommandPalette();
		overlay?.handleInput("\r");
		const selector = editorContainer.children[0];
		expect(selector).not.toBe(editor);
		selector.handleInput?.(key);

		expect(editorContainer.children).toEqual([editor]);
		expect(editor.getText()).toBe(draft);
		expect(editor.getCursor()).toEqual(cursor);
		expect(selectThinkingLevel).toHaveBeenCalledTimes(key === "\r" ? 1 : 0);
	});

	it("discards completions if the workspace changes while the palette is opening", async () => {
		const entered = Promise.withResolvers<void>();
		const suggestion = Promise.withResolvers<{ items: Array<{ value: string; label: string }>; prefix: string }>();
		const provider: AutocompleteProvider = {
			getSuggestions: async ([line]) => {
				if (line === "/") return { items: [{ value: "new", label: "/new" }], prefix: "/" };
				entered.resolve();
				return suggestion.promise;
			},
			applyCompletion: (lines) => ({ lines, cursorLine: 0, cursorCol: 0 }),
		};
		const host: PaletteHost = {
			autocompleteProvider: provider,
			argumentCompletionCommands: ["first"],
			ui: { showOverlay: vi.fn(), requestRender: vi.fn() },
			defaultEditor: { setText: vi.fn(), insertTextAtCursor: vi.fn(), onSubmit: vi.fn() },
			showStatus: vi.fn(),
			showError: vi.fn(),
			showSlashCommandPalette: () => Promise.resolve(),
		};
		const showPalette = (InteractiveMode.prototype as unknown as PaletteHost).showSlashCommandPalette;
		const opening = showPalette.call(host);
		await entered.promise;
		host.autocompleteProvider = { ...provider };
		host.argumentCompletionCommands = ["second"];
		suggestion.resolve({ items: [{ label: "old", value: "old" }], prefix: "" });
		await opening;
		expect(host.ui.showOverlay).not.toHaveBeenCalled();
		expect(host.defaultEditor.onSubmit).not.toHaveBeenCalled();
	});
});
