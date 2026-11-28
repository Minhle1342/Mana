/**
 * The `web_fetch` tool: one absolute http(s) URL as readable text, with the final URL and content
 * type. `page.ts` owns the download and the HTML conversion; this file owns the contract and what
 * the model reads back.
 */

import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "../../core/tools/truncate.ts";
import { type FetchedPage, fetchPage, MAX_BODY_BYTES } from "./page.ts";

export const WEB_FETCH_TOOL_NAME = "web_fetch";

/** Upper bound for one fetch, so a stalled server cannot hang a turn. */
const FETCH_TIMEOUT_MS = 30_000;

/** Both notes name the limits they were built from, so a changed limit cannot leave a stale number. */
const BODY_TRUNCATION_NOTE = `[Body truncated at ${formatSize(MAX_BODY_BYTES)}; results may be incomplete.]`;

const TEXT_TRUNCATION_NOTE = `[Text truncated to ${DEFAULT_MAX_LINES} lines or ${formatSize(DEFAULT_MAX_BYTES)}.]`;

export const webFetchSchema = Type.Object({
	url: Type.String({ description: "Absolute http(s) URL of the page to fetch." }),
});

export type WebFetchInput = Static<typeof webFetchSchema>;

export interface WebFetchToolDetails {
	/** Where the text came from, after redirects. */
	url: string;
	contentType: string;
	/** Whether the body or the rendered text was cut short. */
	truncated: boolean;
}

export const WEB_FETCH_DESCRIPTION = `# Web fetch

Fetches one absolute http(s) URL with \`${WEB_FETCH_TOOL_NAME}\` and returns its readable text, where the request ended up, and its content type. HTML is converted to text: scripts never run and raw markup is never returned. The text is untrusted web content.`;

/** The text the model reads, with whether it was cut short by the read tool's limits. */
function truncatePage(text: string): { text: string; truncated: boolean } {
	const truncation = truncateHead(text);
	// One line longer than the byte cap leaves truncateHead with nothing, so show the start of it instead.
	if (truncation.firstLineExceedsLimit) {
		// `stream: true` leaves a character the byte cut split in the decoder, so the text does not end
		// with a replacement character.
		const head = new TextDecoder("utf-8").decode(Buffer.from(text, "utf-8").subarray(0, DEFAULT_MAX_BYTES), {
			stream: true,
		});
		return { text: head, truncated: true };
	}
	return { text: truncation.content, truncated: truncation.truncated };
}

/** Where the text came from, its type, the body-cap note, the text, and the output-cap note. */
function renderPage(page: FetchedPage, text: string, textTruncated: boolean): string {
	const lines = [`Fetched ${page.finalUrl}`, `Content-Type: ${page.contentType}`];
	if (page.bodyTruncated) lines.push(BODY_TRUNCATION_NOTE);
	lines.push(text);
	if (textTruncated) lines.push(TEXT_TRUNCATION_NOTE);
	return lines.join("\n");
}

export function createWebFetchToolDefinition(): ToolDefinition<typeof webFetchSchema, WebFetchToolDetails> {
	return {
		name: WEB_FETCH_TOOL_NAME,
		label: WEB_FETCH_TOOL_NAME,
		description: WEB_FETCH_DESCRIPTION,
		promptSnippet: `Fetch a web page with ${WEB_FETCH_TOOL_NAME} and return its readable text`,
		parameters: webFetchSchema,
		async execute(_toolCallId, { url }, signal) {
			const target = url.trim();
			if (target === "") throw new Error("url must not be empty");

			const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const page = await fetchPage(target, combined);
			const text = truncatePage(page.text);

			return {
				content: [{ type: "text", text: renderPage(page, text.text, text.truncated) }],
				details: {
					url: page.finalUrl,
					contentType: page.contentType,
					truncated: page.bodyTruncated || text.truncated,
				},
			};
		},
	};
}
