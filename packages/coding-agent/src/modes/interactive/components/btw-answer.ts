/**
 * Centered modal that shows the answer to a /btw side question, scrollable from inside.
 */

import {
	type Component,
	getKeybindings,
	Markdown,
	type MarkdownTheme,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";

/** Rows kept for the border, header, and footer around the scrolled answer. */
const CHROME_ROWS = 4;

export class BtwAnswer implements Component {
	private readonly question: string;
	private readonly markdown: Markdown;
	private readonly rows: () => number;
	private readonly onClose: () => void;
	private scrollOffset = 0;
	private contentLines = 0;
	private viewportLines = 1;

	constructor(
		answer: string,
		question: string,
		markdownTheme: MarkdownTheme,
		rows: () => number,
		onClose: () => void,
	) {
		this.question = question;
		this.markdown = new Markdown(answer, 1, 0, markdownTheme);
		this.rows = rows;
		this.onClose = onClose;
	}

	render(width: number): readonly string[] {
		const innerWidth = Math.max(1, width - 2);
		const content = this.markdown.render(innerWidth);
		const maxLines = Math.max(CHROME_ROWS + 1, Math.floor(this.rows() * 0.8));
		this.contentLines = content.length;
		this.viewportLines = Math.max(1, maxLines - CHROME_ROWS);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, content.length - this.viewportLines));

		const border = theme.fg("borderAccent", "─".repeat(innerWidth));
		const title = `${theme.fg("accent", "Side answer:")} ${this.question}`;
		const hint = keyHint("tui.select.cancel", "close");
		const scroll =
			content.length > this.viewportLines
				? theme.fg(
						"muted",
						`${keyHint("tui.select.up", "↑")} ${keyHint("tui.select.down", "↓")}  ${this.scrollOffset + this.viewportLines}/${content.length}`,
					)
				: "";
		// The close hint sits in the footer's right corner, so a long question or scroll count never pushes it out.
		const scrollShown = truncateToWidth(scroll, Math.max(0, innerWidth - visibleWidth(hint) - 1), "…");
		const gap = Math.max(0, innerWidth - visibleWidth(scrollShown) - visibleWidth(hint));
		const footer = `${scrollShown}${" ".repeat(gap)}${hint}`;
		return [
			border,
			truncateToWidth(` ${title}`, innerWidth, ""),
			...content.slice(this.scrollOffset, this.scrollOffset + this.viewportLines),
			truncateToWidth(footer, innerWidth, ""),
			border,
		];
	}

	/** Theme changes rebuild the rendered markdown, so the old scroll position is stale. */
	invalidate(): void {
		this.markdown.invalidate();
		this.scrollOffset = 0;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.up")) {
			this.scrollBy(-1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.scrollBy(1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollBy(-this.viewportLines);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollBy(this.viewportLines);
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.onClose();
		}
	}

	/** The modal owns the wheel over its box; `wheelDelta` already counts lines. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		const previous = this.scrollOffset;
		this.scrollBy(event.wheelDelta);
		return { handled: true, render: this.scrollOffset !== previous };
	}

	private scrollBy(delta: number): void {
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + delta, this.contentLines - this.viewportLines));
	}
}
