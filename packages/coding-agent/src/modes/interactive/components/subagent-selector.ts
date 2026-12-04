// Navigation among live task children, with no editable fields or mutation controls.
import { type Component, getKeybindings, truncateToWidth } from "@earendil-works/pi-tui";
import type { ChildSummary } from "../../../core/durable/manager.ts";
import { theme } from "../theme/theme.ts";

/** Lists eligible child handles; replacing the list removes expired handles immediately. */
export class SubagentSelector implements Component {
	private children: readonly ChildSummary[] = [];
	private selected = 0;
	private readonly select: (id: string) => void;
	private readonly back: () => void;
	private readonly height: () => number;
	constructor(select: (id: string) => void, back: () => void, height: () => number) {
		this.select = select;
		this.back = back;
		this.height = height;
	}
	setChildren(children: readonly ChildSummary[]): void {
		const selectedId = this.children[this.selected]?.id;
		this.children = [...children].sort((a, b) => Number(b.state === "working") - Number(a.state === "working"));
		const next = this.children.findIndex((child) => child.id === selectedId);
		this.selected = next >= 0 ? next : 0;
	}
	invalidate(): void {}
	render(width: number): string[] {
		const groups = new Map<string, number>();
		const rows = this.children.map((child, index) => {
			if (!groups.has(child.groupId)) groups.set(child.groupId, groups.size + 1);
			const detail =
				child.outcome?.status === "failed"
					? `: ${child.outcome.error}`
					: child.outcome?.status === "aborted"
						? ": stopped"
						: "";
			return truncateToWidth(
				theme.fg(
					index === this.selected ? "accent" : "text",
					`${index === this.selected ? ">" : " "} Group ${groups.get(child.groupId)}: ${child.name} (${child.state}${detail})`,
				),
				width,
			);
		});
		const height = Math.max(1, this.height());
		const visible = Math.max(1, height - 1);
		const start = Math.max(0, Math.min(this.selected - Math.floor(visible / 2), rows.length - visible));
		return [
			...(height > 1 ? [truncateToWidth(theme.bold("Subagents"), width)] : []),
			...rows.slice(start, start + visible),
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
