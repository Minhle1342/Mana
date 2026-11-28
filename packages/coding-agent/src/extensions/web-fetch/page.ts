/**
 * One page for `web_fetch`: URL validation, the download, the content-type gate, and decoding.
 * The tool contract and what the model reads back live in `tool.ts`; this file owns the HTTP.
 */

import { VERSION } from "../../config.ts";
import { htmlToText } from "../../utils/html.ts";
import { getPiUserAgent } from "../../utils/pi-user-agent.ts";
import { webUrl } from "../../utils/web-url.ts";

/** Largest body read from one page. Anything after it is dropped and reported. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface FetchedPage {
	/** Where the text came from: the request URL after redirects. */
	finalUrl: string;
	contentType: string;
	text: string;
	/** Whether the page was longer than {@link MAX_BODY_BYTES} and its tail was dropped. */
	bodyTruncated: boolean;
}

/** Fetch one absolute http(s) URL and return its readable text. Redirects are followed. */
export async function fetchPage(rawUrl: string, signal: AbortSignal): Promise<FetchedPage> {
	const url = webUrl(rawUrl);
	if (!url) throw new Error(`url must be an absolute http(s) URL: ${rawUrl}`);
	const response = await fetch(url, {
		signal,
		redirect: "follow",
		headers: {
			accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8",
			"user-agent": getPiUserAgent(VERSION),
		},
	});
	// `response.url` is the last URL of the redirect chain, which is what the text actually came from.
	const finalUrl = response.url === "" ? url : response.url;
	if (!response.ok) throw new Error(`fetch failed: ${response.status} for ${finalUrl}`);

	const { mediaType, charset } = parseContentType(response.headers.get("content-type"));
	if (!isTextMediaType(mediaType)) {
		throw new Error(`unsupported content type: ${mediaType} (web_fetch returns text)`);
	}
	const body = await readBody(response, MAX_BODY_BYTES);
	const text = decodeBody(body.bytes, charset);
	// A response without a `Content-Type` is read as `text/plain`, but a page that clearly starts like
	// a document is still markup: converting it keeps raw HTML away from the model.
	const html = isHtml(mediaType) || (mediaType === "" && HTML_HEAD.test(text));
	return {
		finalUrl,
		contentType: html ? "text/html" : mediaType === "" ? "text/plain" : mediaType,
		text: html ? htmlToText(text) : text,
		bodyTruncated: body.truncated,
	};
}

/** The start of a document served without a declared type. */
const HTML_HEAD = /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i;

/** Non-`text/*` types that are text with a structured body; every other type is rejected. */
const APPLICATION_XML = /^application\/.+\+xml$/;

/** Whether the model can read this media type as text. A missing type is accepted as text too. */
function isTextMediaType(mediaType: string): boolean {
	return (
		mediaType === "" ||
		mediaType.startsWith("text/") ||
		mediaType === "application/json" ||
		mediaType === "application/xml" ||
		APPLICATION_XML.test(mediaType)
	);
}

function isHtml(mediaType: string): boolean {
	return mediaType === "text/html" || mediaType === "application/xhtml+xml";
}

/** The media type and charset of a `Content-Type` header, lowercased; both may be missing. */
function parseContentType(header: string | null): { mediaType: string; charset: string | undefined } {
	const [type, ...params] = (header ?? "").split(";");
	let charset: string | undefined;
	for (const param of params) {
		const [key, value] = param.split("=");
		if (key?.trim().toLowerCase() === "charset" && value !== undefined) {
			charset = value
				.trim()
				.replace(/^["']|["']$/g, "")
				.toLowerCase();
		}
	}
	return { mediaType: type.trim().toLowerCase(), charset };
}

/** The body, read only up to `maxBytes`; the rest is dropped and the stream cancelled. */
async function readBody(response: Response, maxBytes: number): Promise<{ bytes: Buffer; truncated: boolean }> {
	const stream = response.body;
	if (stream === null) {
		const bytes = Buffer.from(await response.arrayBuffer());
		return { bytes: bytes.subarray(0, maxBytes), truncated: bytes.byteLength > maxBytes };
	}
	const reader = stream.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return { bytes: Buffer.concat(chunks, total), truncated: false };
		const remaining = maxBytes - total;
		if (value.byteLength > remaining) {
			chunks.push(Buffer.from(value.subarray(0, remaining)));
			await reader.cancel();
			return { bytes: Buffer.concat(chunks, maxBytes), truncated: true };
		}
		chunks.push(Buffer.from(value));
		total += value.byteLength;
	}
}

/** The body as text with its declared charset; an unknown charset falls back to UTF-8. */
function decodeBody(bytes: Buffer, charset: string | undefined): string {
	try {
		return new TextDecoder(charset ?? "utf-8").decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}
