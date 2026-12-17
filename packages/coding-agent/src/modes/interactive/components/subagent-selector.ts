// Navigation and read-only metadata for live task children.
import { type Component, getKeybindings, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { SubagentViewSummary } from "../../../core/subagent-views.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { type ThemeColor, theme } from "../theme/theme.ts";

const states = {
	pending: ["Pending", "muted"],
	working: ["Working", "accent"],
	answered: ["Answered", "success"],
	failed: ["Failed", "error"],
	aborted: ["Aborted", "warning"],
} as const satisfies Record<SubagentViewSummary["state"], readonly [string, ThemeColor]>;

/** Lists eligible child handles; replacing the list removes expired handles immediately. */
export class SubagentSelector implements Component {
	private children: readonly SubagentViewSummary[] = [];
	private selected = 0;
	private readonly select: (id: string) => void;
	private readonly back: () => void;
	private readonly height: () => number;
	constructor(select: (id: string) => void, back: () => void, height: () => number) {
		this.select = select;
		this.back = back;
		this.height = height;
	}
	setChildren(children: readonly SubagentViewSummary[]): void {
		const selectedId = this.children[this.selected]?.id;
		this.children = [...children].sort((a, b) => Number(b.state === "working") - Number(a.state === "working"));
		const next = this.children.findIndex((child) => child.id === selectedId);
		this.selected = next >= 0 ? next : 0;
	}
	invalidate(): void {}
	render(width: number): string[] {
		const height = Math.max(1, this.height());
		const framed = width >= 4 && height >= 3;
		// Give up frame padding before shortening the status or its selection marker.
		const padding = width >= 14 ? " " : "";
		const innerWidth = framed ? width - 2 - 2 * padding.length : width;
		const innerHeight = framed ? height - 2 : height;
		const header = innerHeight > 1 ? [theme.bold("Subagents")] : [];
		const bodyHeight = innerHeight - header.length;
		const wide = innerWidth >= 72;
		const listWidth = wide ? Math.floor(innerWidth * 0.4) : innerWidth;

		// Keep first-seen group numbers even when only part of the list fits on screen.
		const groups = new Map<string, number>();
		for (const child of this.children) {
			if (!groups.has(child.group)) groups.set(child.group, groups.size + 1);
		}
		const current = this.children[this.selected];
		const preview = current && (wide || bodyHeight >= 5) ? previewRows(current, groups.get(current.group)!) : [];
		const stacked = wide ? [] : preview.slice(0, bodyHeight - 2);
		const visible = bodyHeight - stacked.length;
		const start = Math.max(0, Math.min(this.selected - Math.floor(visible / 2), this.children.length - visible));
		const list = this.children.slice(start, start + visible).map((child, index) => {
			const selected = start + index === this.selected;
			const marker = selected ? "> " : "  ";
			const color = selected ? "accent" : "text";
			const statusWidth = states[child.state][0].length;
			const labelWidth = listWidth - statusWidth - " ()".length;
			const groupPrefix = `${marker}Group ${groups.get(child.group)}: `;
			const prefix = labelWidth > groupPrefix.length ? groupPrefix : marker;
			const nameWidth = labelWidth - prefix.length;
			if (nameWidth < 1) {
				const compactMarker = listWidth >= statusWidth + marker.length ? marker : marker[0];
				return `${theme.fg(color, compactMarker)}${truncateToWidth(stateText(child), listWidth - compactMarker.length)}`;
			}
			// Strip truncation's resets before applying the row colors.
			const name = stripAnsi(truncateToWidth(inlineText(child.name), nameWidth, "…"));
			const detailWidth = nameWidth - visibleWidth(name) - ": ".length;
			const detail =
				child.detail && detailWidth > 1
					? `: ${stripAnsi(truncateToWidth(inlineText(child.detail), detailWidth, "…"))}`
					: "";
			return `${theme.fg(color, `${prefix}${name} (`)}${stateText(child)}${theme.fg("text", `${detail})`)}`;
		});
		const body =
			wide && preview.length
				? Array.from(
						{ length: Math.min(bodyHeight, Math.max(list.length, preview.length)) },
						(_, index) =>
							`${truncateToWidth(list[index] ?? "", listWidth, "…", true)}${theme.fg("border", " │ ")}${preview[index] ?? ""}`,
					)
				: [...list, ...stacked];
		const lines = [...header, ...body];
		if (!framed) return lines.map((line) => truncateToWidth(line, width));
		return [
			theme.fg("border", `╭${"─".repeat(width - 2)}╮`),
			...lines.map(
				(line) =>
					`${theme.fg("border", "│")}${padding}${truncateToWidth(line, innerWidth, "…", true)}${padding}${theme.fg("border", "│")}`,
			),
			theme.fg("border", `╰${"─".repeat(width - 2)}╯`),
		];
	}
	handleInput(data: string): void {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.cancel")) this.back();
		else if (keys.matches(data, "tui.select.up")) this.selected = Math.max(0, this.selected - 1);
		else if (keys.matches(data, "tui.select.down"))
			this.selected = Math.min(this.children.length - 1, this.selected + 1);
		else if (keys.matches(data, "tui.select.confirm")) {
			const child = this.children[this.selected];
			if (child) this.select(child.id);
		}
	}
}

function previewRows(child: SubagentViewSummary, group: number): string[] {
	return [
		theme.bold("Preview"),
		`${theme.fg("muted", "Name:")} ${inlineText(child.name)}`,
		`${theme.fg("muted", "Status:")} ${stateText(child)}`,
		`${theme.fg("muted", "Group:")} ${group}`,
		`${theme.fg("muted", "Source:")} ${child.source === "durable" ? "Durable" : "Extension"}`,
		...(child.model ? [`${theme.fg("muted", "Model:")} ${inlineText(child.model)}`] : []),
		`${theme.fg("muted", "Working directory:")} ${inlineText(child.cwd)}`,
		...(child.detail ? [`${theme.fg("muted", "Detail:")} ${inlineText(child.detail)}`] : []),
	];
}

function stateText(child: SubagentViewSummary): string {
	const [label, color] = states[child.state];
	return theme.fg(color, label);
}

function inlineText(text: string): string {
	// Metadata from providers and extensions is text, not terminal control input.
	return stripAnsi(text).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
}
