import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export type DetectedImagePath = {
	/** Exact editor substring, used as the tracking/matching key. */
	raw: string;
	/** Resolved absolute path used to read the file. */
	filePath: string;
};

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp)$/i;

function isImageValue(value: string): boolean {
	return value.length > 4 && IMAGE_EXTENSION.test(value);
}

function toFilePath(value: string, cwd: string): string {
	const unquoted = value.replace(/\\([ ])/g, "$1");
	if (unquoted === "~") return homedir();
	if (unquoted.startsWith("~/") || unquoted.startsWith("~\\")) {
		return resolve(homedir(), unquoted.slice(2));
	}
	return isAbsolute(unquoted) ? unquoted : resolve(cwd, unquoted);
}

/**
 * Tokenizes editor text on unescaped whitespace outside quotes, so quoted
 * paths and backslash-escaped spaces (typed, pasted, or drag-and-dropped)
 * survive as single tokens. Returns only tokens ending in an image extension.
 */
export function extractImagePaths(text: string, cwd: string): DetectedImagePath[] {
	const detected: DetectedImagePath[] = [];
	const seen = new Set<string>();
	let i = 0;
	while (i < text.length) {
		while (i < text.length && /\s/.test(text[i]!)) i++;
		if (i >= text.length) break;
		const start = i;
		const quote = text[i] === '"' || text[i] === "'" ? text[i] : undefined;
		if (quote) {
			i++;
			while (i < text.length && text[i] !== quote) i++;
			if (i < text.length) i++;
		} else {
			while (i < text.length) {
				if (text[i] === "\\" && text[i + 1] === " ") {
					i += 2;
				} else if (/\s/.test(text[i]!)) {
					break;
				} else {
					i++;
				}
			}
		}
		const raw = text.slice(start, i);
		const value = raw.replace(/^["']|["']$/g, "").replace(/[.,;]+$/, "");
		if (!isImageValue(value)) continue;
		if (seen.has(raw)) continue;
		seen.add(raw);
		detected.push({ raw, filePath: toFilePath(value, cwd) });
	}
	return detected;
}
