import { type Component, getKeybindings, SelectList, truncateToWidth } from "@earendil-works/pi-tui";
import type { ManaUpdateProgress } from "../../../core/mana-self-update.ts";
import { getSelectListTheme, theme } from "../theme/theme.ts";

type ReleaseDialogBody =
	| { kind: "confirm"; message: string; onChoice: (confirmed: boolean) => void }
	| { kind: "progress"; getProgress: () => ManaUpdateProgress }
	| { kind: "notes"; content: Component; getRows: () => number; onClose: () => void };

/** A focused overlay shared by the updater and the release notes viewer. */
export class ReleaseDialog implements Component {
	readonly capturesViewportInput = true;
	private readonly title: string;
	private readonly body: ReleaseDialogBody;
	private readonly choices?: SelectList;
	private offset = 0;
	private visibleRows = 1;

	constructor(title: string, body: ReleaseDialogBody) {
		this.title = title;
		this.body = body;
		if (body.kind === "confirm") {
			this.choices = new SelectList(
				[
					{ value: "yes", label: "Yes" },
					{ value: "no", label: "No" },
				],
				2,
				getSelectListTheme(),
			);
			this.choices.setSelectedIndex(1);
			this.choices.onSelect = ({ value }) => body.onChoice(value === "yes");
			this.choices.onCancel = () => body.onChoice(false);
		}
	}

	render(width: number): string[] {
		const border = theme.fg("borderAccent", "─".repeat(width));
		const heading = theme.bold(theme.fg("accent", this.title));
		const body = this.body;
		let lines: readonly string[];
		if (body.kind === "progress") {
			const { percent, message } = body.getProgress();
			const cells = Math.max(1, Math.min(30, width - 7));
			const done = Math.floor((percent * cells) / 100);
			lines = [
				message,
				`${theme.fg("accent", "█".repeat(done))}${"░".repeat(cells - done)} ${percent}%`,
				"Steps complete",
			];
		} else if (body.kind === "notes") {
			const content = body.content.render(width);
			this.visibleRows = Math.max(1, Math.floor(body.getRows() * 0.8) - 4);
			this.offset = Math.max(0, Math.min(this.offset, content.length - this.visibleRows));
			lines = [
				...content.slice(this.offset, this.offset + this.visibleRows),
				theme.fg("muted", "Scroll · Close with Enter or Esc"),
			];
		} else {
			lines = [body.message, ...this.choices!.render(width)];
		}
		return [border, heading, ...lines, border].map((line) => truncateToWidth(line, width));
	}

	handleInput(data: string): void {
		if (this.choices) {
			this.choices.handleInput(data);
			return;
		}
		if (this.body.kind !== "notes") return;
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.select.cancel")) this.body.onClose();
		else if (keys.matches(data, "tui.select.up")) this.offset--;
		else if (keys.matches(data, "tui.select.down")) this.offset++;
		else if (keys.matches(data, "tui.select.pageUp")) this.offset -= this.visibleRows;
		else if (keys.matches(data, "tui.select.pageDown")) this.offset += this.visibleRows;
	}

	invalidate(): void {
		if (this.body.kind === "notes") this.body.content.invalidate();
	}
}
