export interface DecodedHtmlEntity {
	text: string;
	length: number;
}

function decodeCodePoint(codePoint: number): string | undefined {
	if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
		return undefined;
	}
	return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntity(entity: string): string | undefined {
	switch (entity) {
		case "amp":
			return "&";
		case "lt":
			return "<";
		case "gt":
			return ">";
		case "quot":
			return '"';
		case "apos":
			return "'";
		// The named entities that ordinary pages use most. `nbsp` decodes to a no-break space, which
		// the whitespace collapse in {@link htmlToText} turns into a plain space.
		case "nbsp":
			return "\u00a0";
		case "rsquo":
			return "\u2019";
		case "lsquo":
			return "\u2018";
		case "ldquo":
			return "\u201c";
		case "rdquo":
			return "\u201d";
		case "mdash":
			return "\u2014";
		case "ndash":
			return "\u2013";
		case "hellip":
			return "\u2026";
		case "bull":
			return "\u2022";
		case "middot":
			return "\u00b7";
		case "copy":
			return "\u00a9";
		case "reg":
			return "\u00ae";
		case "trade":
			return "\u2122";
		case "deg":
			return "\u00b0";
		case "laquo":
			return "\u00ab";
		case "raquo":
			return "\u00bb";
		case "times":
			return "\u00d7";
		case "divide":
			return "\u00f7";
		case "plusmn":
			return "\u00b1";
		case "frac12":
			return "\u00bd";
		case "frac14":
			return "\u00bc";
		case "frac34":
			return "\u00be";
		case "sect":
			return "\u00a7";
		case "para":
			return "\u00b6";
		case "euro":
			return "\u20ac";
		case "pound":
			return "\u00a3";
		case "yen":
			return "\u00a5";
		case "cent":
			return "\u00a2";
		case "hearts":
			return "\u2665";
	}

	if (entity.startsWith("#x") || entity.startsWith("#X")) {
		return decodeCodePoint(Number.parseInt(entity.slice(2), 16));
	}

	if (entity.startsWith("#")) {
		return decodeCodePoint(Number.parseInt(entity.slice(1), 10));
	}

	return undefined;
}

export function decodeHtmlEntityAt(html: string, index: number): DecodedHtmlEntity | undefined {
	const semicolonIndex = html.indexOf(";", index + 1);
	if (semicolonIndex === -1 || semicolonIndex - index > 16) {
		return undefined;
	}

	const entity = html.slice(index + 1, semicolonIndex);
	const decoded = decodeHtmlEntity(entity);
	if (decoded === undefined) {
		return undefined;
	}

	return { text: decoded, length: semicolonIndex - index + 1 };
}

/**
 * `text` with every entity decoded once. An entity the shared decoder does not know keeps its `&`,
 * so the text stays readable instead of losing a character.
 */
export function decodeHtmlEntities(text: string): string {
	let decoded = "";
	let index = 0;
	while (index < text.length) {
		if (text[index] === "&") {
			const entity = decodeHtmlEntityAt(text, index);
			if (entity) {
				decoded += entity.text;
				index += entity.length;
				continue;
			}
			decoded += "&";
			index += 1;
			continue;
		}
		decoded += text[index];
		index += 1;
	}
	return decoded;
}

/** Tags whose tag ends a paragraph: their text never runs into the next block. */
const PARAGRAPH_TAGS =
	"p|div|h[1-6]|section|article|blockquote|pre|ul|ol|dl|table|header|footer|nav|main|aside|figure|figcaption|form|address|details";

/** Tags whose tag ends one row of a list or table. */
const ROW_TAGS = new Set(["li", "dt", "dd", "tr"]);

/** Tags whose tag ends one cell of a table, so adjacent cells do not merge into one word. */
const CELL_TAGS = new Set(["td", "th"]);

/** Every tag the converter breaks on, opening or closing. */
const BREAKABLE_TAGS = `${PARAGRAPH_TAGS}|${[...ROW_TAGS, ...CELL_TAGS].join("|")}`;

/** Elements whose content is never page text: markup, styling, and inline code. */
const SKIPPED_BLOCKS = /<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

/**
 * A `<script>` or `<style>` that is never closed, with everything after it: a browser reads the rest
 * of such a document as script or style text, so dropping it is what the reader would see.
 */
const UNCLOSED_RAW_TEXT = /<(script|style)\b[^>]*>[\s\S]*$/i;

/**
 * A `<br>`, or a block tag's opening or closing tag, with the whitespace on either side of it: that
 * whitespace is the source's formatting, so it is consumed with the tag instead of adding a line.
 * Opening tags break too, because HTML lets a closing `p`, `li`, or `td` be omitted; without a break
 * there, their text would run into the next block as one word.
 */
const BREAK_TAG = new RegExp(
	`\\s*<br\\b[^>]*>\\s*|\\s*</(${BREAKABLE_TAGS})>\\s*|\\s*<(${BREAKABLE_TAGS})\\b[^>]*>\\s*`,
	"gi",
);

/** Placeholders for one break: {@link breakSeparator} turns a run of them into one separator. */
const PARAGRAPH_BREAK = "\u0001";
const ROW_BREAK = "\u0002";
const CELL_BREAK = "\u0003";

/** The placeholder for one {@link BREAK_TAG} match: a paragraph break, a row break, or a cell gap. */
function breakForTag(name: string | undefined): string {
	if (name === undefined) return ROW_BREAK;
	const tag = name.toLowerCase();
	if (ROW_TAGS.has(tag)) return ROW_BREAK;
	if (CELL_TAGS.has(tag)) return CELL_BREAK;
	return PARAGRAPH_BREAK;
}

/** Any run of adjacent break placeholders. */
const BREAK_RUN = /[\u0001-\u0003]+/g;

/**
 * The separator for one run of adjacent breaks, so a tag that opens and closes next to its sibling
 * (`</li><li>`) adds one break, not two: the strongest break in the run wins, so a block after a
 * list still starts on its own.
 */
function breakSeparator(run: string): string {
	if (run.includes(PARAGRAPH_BREAK)) return "\n\n";
	return run.includes(ROW_BREAK) ? "\n" : " ";
}

/**
 * `html` as readable plain text: scripts and styles dropped, tags replaced by the line breaks they
 * stand for, entities decoded, and whitespace collapsed.
 *
 * Shortcut: regex extraction, not a parser. Replace it with a parser if real pages still read badly.
 */
export function htmlToText(html: string): string {
	const withoutTags = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(SKIPPED_BLOCKS, "")
		.replace(UNCLOSED_RAW_TEXT, "")
		.replace(BREAK_TAG, (_break, closing: string | undefined, opening: string | undefined) =>
			breakForTag(closing ?? opening),
		)
		.replace(BREAK_RUN, (run) => breakSeparator(run))
		.replace(/<[^>]*>/g, "");
	return decodeHtmlEntities(withoutTags)
		.replace(/\r\n?/g, "\n")
		.replace(/[^\S\n]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
