import { type Component, getCapabilities, getCellDimensions, Image } from "@earendil-works/pi-tui";
import { decodePngToRgba, encodeHalfBlock } from "./halfblock.ts";

export type PreviewEntry = {
	label: string;
	/** Base64 image data (resized preview source) for protocol rendering. */
	data: string;
	mimeType: string;
	/** Base64 PNG of the preview, used by the half-block fallback. */
	pngBase64: string | null;
};

type ThemeLike = {
	accent: (text: string) => string;
	muted: (text: string) => string;
	dim: (text: string) => string;
};

/**
 * Above-editor preview stacked per image. Render ladder: pi-tui protocol
 * image (kitty/iterm2) when the terminal advertises one, else ANSI
 * truecolor half-block (Windows Terminal / VS Code / win32 console all
 * report trueColor), else a plain filename label.
 */
export class WinPreviewWidget implements Component {
	private cachedLines?: readonly string[];
	private cachedWidth?: number;
	private readonly entries: PreviewEntry[];
	private readonly theme: ThemeLike;

	constructor(entries: PreviewEntry[], theme: ThemeLike) {
		this.entries = entries;
		this.theme = theme;
	}

	invalidate(): void {
		this.cachedLines = undefined;
		this.cachedWidth = undefined;
	}

	render(width: number): readonly string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const lines: string[] = [];
		const count = this.entries.length;
		lines.push(this.theme.accent(count === 1 ? " 1 image attached" : ` ${count} images attached`));
		const caps = getCapabilities();
		for (const entry of this.entries) {
			lines.push(this.theme.dim(` ${entry.label}`));
			if (caps.images) {
				const image = new Image(
					entry.data,
					entry.mimeType,
					{ fallbackColor: (s: string) => this.theme.muted(s) },
					{ maxWidthCells: Math.min(25, Math.max(8, width - 2)), filename: entry.label },
				);
				lines.push(...image.render(width));
			} else if (caps.trueColor && entry.pngBase64) {
				const decoded = decodePngToRgba(Buffer.from(entry.pngBase64, "base64"));
				if (decoded) {
					const cell = getCellDimensions();
					const aspect = cell.heightPx > 0 ? cell.widthPx / cell.heightPx : 0.5;
					lines.push(...encodeHalfBlock(decoded, Math.min(25, Math.max(8, width - 2)), aspect));
				} else {
					lines.push(this.theme.muted(`  ${entry.label}`));
				}
			} else {
				lines.push(this.theme.muted(`  ${entry.label}`));
			}
		}
		this.cachedLines = lines;
		this.cachedWidth = width;
		return lines;
	}
}
