import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { builtInExtensions } from "../src/extensions/index.ts";
import { fetchPage, MAX_BODY_BYTES } from "../src/extensions/web-fetch/page.ts";
import { createWebFetchToolDefinition, WEB_FETCH_TOOL_NAME } from "../src/extensions/web-fetch/tool.ts";
import { htmlToText } from "../src/utils/html.ts";

/** A captured article page: heading, paragraph with inline tags, list, script, style, and preformatted text. */
const ARTICLE_HTML = `<h1>TypeBox &amp; schema</h1>
<p>Runtime types for <b>TypeScript</b>, with <a href="/docs">docs</a>.</p>
<script>window.track("pageview");</script>
<ul>
  <li>First &#x27;item&#x27;</li>
  <li>Second</li>
</ul>
<style>.hidden { display: none }</style>
<pre>line 1
line 2</pre>`;

const signal = () => new AbortController().signal;

function textOf(result: { content: unknown[] }): string {
	const [first] = result.content;
	return first && typeof first === "object" && "text" in first ? String(first.text) : "";
}

/** A response whose `url` reports where a followed redirect ended up. */
function response(body: BodyInit | null, init: { url: string; contentType?: string; status?: number }): Response {
	const result = new Response(body, {
		status: init.status ?? 200,
		headers: init.contentType === undefined ? undefined : { "content-type": init.contentType },
	});
	Object.defineProperty(result, "url", { value: init.url });
	return result;
}

/** A body stream that hands out `chunks` on demand, so a cancelled read stops before the last one. */
function streamOf(chunks: Uint8Array[], onCancel: () => void): ReadableStream<Uint8Array> {
	let index = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < chunks.length) controller.enqueue(chunks[index++]);
			else controller.close();
		},
		cancel() {
			onCancel();
		},
	});
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("htmlToText", () => {
	it("keeps block text, drops scripts and styles, and decodes entities", () => {
		expect(htmlToText(ARTICLE_HTML)).toBe(
			[
				"TypeBox & schema",
				"",
				"Runtime types for TypeScript, with docs.",
				"",
				"First 'item'",
				"Second",
				"",
				"line 1",
				"line 2",
			].join("\n"),
		);
	});

	it("collapses whitespace in text without tags but keeps its paragraphs", () => {
		expect(htmlToText("Hello   world\n\n\n\nsecond\tline")).toBe("Hello world\n\nsecond line");
	});

	it("breaks on <br> and separates table cells", () => {
		expect(htmlToText("<p>one</p><br><p>two</p>")).toBe("one\n\ntwo");
		expect(htmlToText("<table><tr><td>A1</td><td>B1</td></tr></table>")).toBe("A1 B1");
	});

	it("breaks on block tags whose closing tag the page may omit", () => {
		expect(htmlToText("<ul><li>one<li>two</ul>")).toBe("one\ntwo");
		expect(htmlToText("<p>first<p>second")).toBe("first\n\nsecond");
		expect(htmlToText("<table><tr><td>a<td>b</tr><tr><td>c<td>d</tr></table>")).toBe("a b\nc d");
	});

	it("keeps a nested list's items on their own lines", () => {
		expect(htmlToText("<ul><li>a<ul><li>a1</li></ul></li><li>b</li></ul>")).toBe("a\n\na1\n\nb");
	});

	it("decodes the named entities ordinary pages use", () => {
		expect(htmlToText("Don&rsquo;t &mdash; &ldquo;quoted&rdquo; &hellip; &copy; 2024&nbsp;x")).toBe(
			"Don\u2019t \u2014 \u201cquoted\u201d \u2026 \u00a9 2024 x",
		);
	});

	it("drops a script or style that is never closed", () => {
		expect(htmlToText("<p>before</p><script>var leak = 1;<p>after</p>")).toBe("before");
		expect(htmlToText("<style>.a{color:red}<p>text</p>")).toBe("");
	});

	it("leaks a tag body that holds a `>` inside an attribute", () => {
		// Regex extraction, not a parser: pinned so a parser replacement shows up as a change here.
		expect(htmlToText('<p title="a>b">quoted</p>')).toBe('b">quoted');
	});
});

describe("fetchPage", () => {
	it("rejects a URL that is not absolute http(s) before any request", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch");

		await expect(fetchPage("not a url", signal())).rejects.toThrow("url must be an absolute http(s) URL: not a url");
		await expect(fetchPage("javascript:alert(1)", signal())).rejects.toThrow(
			"url must be an absolute http(s) URL: javascript:alert(1)",
		);
		await expect(fetchPage("file:///etc/passwd", signal())).rejects.toThrow(
			"url must be an absolute http(s) URL: file:///etc/passwd",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("converts HTML and reports where the request ended up", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				response(ARTICLE_HTML, { url: "https://example.com/final", contentType: "text/html; charset=utf-8" }),
			);

		const page = await fetchPage("https://example.com/start", signal());

		expect(String(fetchMock.mock.calls[0][0])).toBe("https://example.com/start");
		expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ "user-agent": expect.stringContaining("pi") });
		expect(page).toEqual({
			finalUrl: "https://example.com/final",
			contentType: "text/html",
			text: htmlToText(ARTICLE_HTML),
			bodyTruncated: false,
		});
		expect(page.text).not.toContain("<");
		expect(page.text).not.toContain("pageview");
	});

	it("returns JSON and plain text unchanged", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				response('{"a": 1}', { url: "https://example.com/a.json", contentType: "application/json" }),
			)
			.mockResolvedValueOnce(
				response("line one\nline two", { url: "https://example.com/a.txt", contentType: "text/plain" }),
			);

		expect((await fetchPage("https://example.com/a.json", signal())).text).toBe('{"a": 1}');
		expect((await fetchPage("https://example.com/a.txt", signal())).text).toBe("line one\nline two");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("rejects a content type that is not text", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response(null, { url: "https://example.com/pic.png", contentType: "image/png" }),
		);

		await expect(fetchPage("https://example.com/pic.png", signal())).rejects.toThrow(
			"unsupported content type: image/png (web_fetch returns text)",
		);
	});

	it("converts a document served without a content type", async () => {
		// A string body would make `Response` add `text/plain`; a buffer leaves the header absent.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response(Buffer.from("<!DOCTYPE html><p>Hello <b>there</b></p><script>leak()</script>"), {
				url: "https://example.com/no-type",
			}),
		);

		const page = await fetchPage("https://example.com/no-type", signal());

		expect(page.contentType).toBe("text/html");
		expect(page.text).toBe("Hello there");
	});

	it("passes through text served without a content type", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response(Buffer.from("if a < b then <html> is a symbol"), { url: "https://example.com/no-type.txt" }),
		);

		const page = await fetchPage("https://example.com/no-type.txt", signal());

		expect(page.contentType).toBe("text/plain");
		expect(page.text).toBe("if a < b then <html> is a symbol");
	});

	it("reports the HTTP status without reading the body", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response("<html>missing</html>", {
				url: "https://example.com/missing",
				contentType: "text/html",
				status: 404,
			}),
		);

		await expect(fetchPage("https://example.com/missing", signal())).rejects.toThrow(
			"fetch failed: 404 for https://example.com/missing",
		);
	});

	it("stops at the body cap and cancels the rest of the download", async () => {
		const chunk = new Uint8Array(64 * 1024).fill(97);
		let cancelled = false;
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response(
				streamOf(
					Array.from({ length: 40 }, () => chunk),
					() => {
						cancelled = true;
					},
				),
				{ url: "https://example.com/big.txt", contentType: "text/plain" },
			),
		);

		const page = await fetchPage("https://example.com/big.txt", signal());

		expect(page.bodyTruncated).toBe(true);
		expect(Buffer.byteLength(page.text, "utf-8")).toBe(MAX_BODY_BYTES);
		expect(cancelled).toBe(true);
	});

	it("decodes the declared charset and falls back to UTF-8 for an unknown one", async () => {
		const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9]);
		vi.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				response(latin1, { url: "https://example.com/latin1.txt", contentType: "text/plain; charset=iso-8859-1" }),
			)
			.mockResolvedValueOnce(
				response(new TextEncoder().encode("ok"), {
					url: "https://example.com/unknown.txt",
					contentType: "text/plain; charset=x-unknown-charset",
				}),
			);

		expect((await fetchPage("https://example.com/latin1.txt", signal())).text).toBe("café");
		expect((await fetchPage("https://example.com/unknown.txt", signal())).text).toBe("ok");
	});
});

describe("web_fetch tool", () => {
	const tool = createWebFetchToolDefinition();
	const ctx = {} as Parameters<typeof tool.execute>[4];

	it("rejects an empty url before any request", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch");

		await expect(tool.execute("call-1", { url: "   " }, signal(), undefined, ctx)).rejects.toThrow(
			"url must not be empty",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("renders where the text came from, its type, and the text", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response(ARTICLE_HTML, { url: "https://example.com/final", contentType: "text/html; charset=utf-8" }),
		);

		const result = await tool.execute("call-1", { url: " https://example.com/ " }, signal(), undefined, ctx);

		expect(textOf(result)).toBe(
			["Fetched https://example.com/final", "Content-Type: text/html", htmlToText(ARTICLE_HTML)].join("\n"),
		);
		expect(result.details).toEqual({
			url: "https://example.com/final",
			contentType: "text/html",
			truncated: false,
		});
	});

	it("notes a body over the cap", async () => {
		const chunk = new Uint8Array(64 * 1024).fill(97);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response(
				streamOf(
					Array.from({ length: 40 }, () => chunk),
					() => {},
				),
				{ url: "https://example.com/big.txt", contentType: "text/plain" },
			),
		);

		const result = await tool.execute("call-1", { url: "https://example.com/big.txt" }, signal(), undefined, ctx);

		expect(textOf(result)).toContain("[Body truncated at 2.0MB; results may be incomplete.]");
		expect(result.details.truncated).toBe(true);
	});

	it("notes text over the read limits", async () => {
		const manyLines = Array.from({ length: 1000 }, () => "x".repeat(100)).join("\n");
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response(manyLines, { url: "https://example.com/long.txt", contentType: "text/plain" }),
		);

		const text = textOf(
			await tool.execute("call-1", { url: "https://example.com/long.txt" }, signal(), undefined, ctx),
		);

		expect(text).toContain("[Text truncated to 2000 lines or 50.0KB.]");
		expect(text).not.toContain("[Body truncated at 2MB; results may be incomplete.]");
		expect(text).not.toContain("x".repeat(600));
	});

	it("returns the start of a page that is one over-long line", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			response("\u20ac".repeat(MAX_BODY_BYTES), {
				url: "https://example.com/oneline.txt",
				contentType: "text/plain",
			}),
		);

		const result = await tool.execute("call-1", { url: "https://example.com/oneline.txt" }, signal(), undefined, ctx);

		const text = textOf(result);
		expect(text).toContain("\u20ac".repeat(1024));
		// The byte cap cuts a three-byte character in half; the text must not end with U+FFFD.
		expect(text).not.toContain("\uFFFD");
		expect(text).toContain("[Text truncated to 2000 lines or 50.0KB.]");
		expect(result.details.truncated).toBe(true);
	});

	it("is named and declared as a direct tool", () => {
		expect(tool.name).toBe(WEB_FETCH_TOOL_NAME);
		expect(tool.exposure ?? "direct").toBe("direct");
		expect(tool.promptSnippet).toContain(WEB_FETCH_TOOL_NAME);
	});
});

describe("web-fetch built-in extension", () => {
	it("registers web_fetch as an active replaceable built-in", () => {
		const entry = builtInExtensions.find(
			(extension) => typeof extension === "object" && extension.name === "web-fetch",
		);
		if (typeof entry !== "object") throw new Error("web-fetch is not a named built-in extension");
		expect(entry.builtin).toBe(true);
		expect(entry.replaceable).toBe(true);

		const tools: unknown[] = [];
		const pi = { registerTool: (definition: unknown) => tools.push(definition) } as unknown as ExtensionAPI;
		entry.factory(pi);
		const [definition] = tools as { name: string; defaultActive?: boolean }[];
		expect(definition.name).toBe(WEB_FETCH_TOOL_NAME);
		expect(definition.defaultActive).not.toBe(false);
	});
});
