/** Center overlay that lists slash commands, argument completions and selector commands. */

import {
	type Component,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	type Keybinding,
	SelectList,
	type SelectListTheme,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

export type PaletteGroup = "command" | "argument" | "selector";

export interface PaletteItem {
	label: string;
	description?: string;
	commandText: string;
	group: PaletteGroup;
}

const GROUP_LABELS: Record<PaletteGroup, string> = {
	command: "Command",
	argument: "Argument",
	selector: "Selector",
};

const SELECT_KEYS = [
	"tui.select.up",
	"tui.select.down",
	"tui.select.pageUp",
	"tui.select.pageDown",
	"tui.select.confirm",
	"tui.select.cancel",
] as const satisfies readonly Keybinding[];

export class SlashCommandPalette implements Component, Focusable {
	readonly capturesViewportInput: boolean = true;
	focused = false;
	private readonly input = new Input();
	private list!: SelectList;
	private readonly items: PaletteItem[];
	private readonly listTheme: SelectListTheme;

	onSelect?: (commandText: string) => void;
	onCancel?: () => void;

	constructor(items: PaletteItem[], listTheme: SelectListTheme) {
		this.items = items;
		this.listTheme = listTheme;
		this.filter();
	}

	private filter(): void {
		const query = this.input.getValue();
		const matches = fuzzyFilter(
			this.items,
			query,
			(item) => `${item.label} ${item.description ?? ""} ${GROUP_LABELS[item.group]}`,
		);
		this.list = new SelectList(
			matches.map((item) => ({
				value: item.commandText,
				label: item.label,
				description: `${GROUP_LABELS[item.group]}${item.description ? ` · ${item.description}` : ""}`,
			})),
			10,
			this.listTheme,
		);
		this.list.onSelect = (item) => this.onSelect?.(item.value);
		this.list.onCancel = () => this.onCancel?.();
	}

	handleInput(data: string): void {
		const keybindings = getKeybindings();
		if (SELECT_KEYS.some((id) => keybindings.matches(data, id))) {
			this.list.handleInput(data);
		} else {
			this.input.handleInput(data);
			this.filter();
		}
	}

	render(width: number): string[] {
		this.input.focused = this.focused;
		const border = theme.fg("border", "─".repeat(Math.max(1, width)));
		return [border, theme.fg("accent", "Commands"), ...this.input.render(width), ...this.list.render(width), border];
	}

	invalidate(): void {
		this.input.invalidate();
		this.list.invalidate();
	}
}
