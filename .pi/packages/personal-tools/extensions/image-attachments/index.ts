import { readFile, stat } from "node:fs/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import { type ExtensionAPI, resizeImage } from "@earendil-works/pi-coding-agent";
import { formatImageMarker } from "@earendil-works/pi-tui";
import { extractImagePaths } from "./editor-scan.ts";

const DISPLAY_ENTRY = "image-attachment-labels";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const SUBMISSION_MAX_BYTES = 4_500_000;

export default function imageAttachments(pi: ExtensionAPI): void {
	const pending = new Map<string, { display: string; imageCount: number }[]>();
	const displays = new Map<number, { text: string; display: string }>();
	pi.on("session_start", (_event, ctx) => {
		pending.clear();
		displays.clear();
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== DISPLAY_ENTRY) continue;
			const data = entry.data as { timestamp?: unknown; text?: unknown; display?: unknown } | undefined;
			if (typeof data?.timestamp === "number" && typeof data.text === "string" && typeof data.display === "string") {
				displays.set(data.timestamp, { text: data.text, display: data.display });
			}
		}
	});
	pi.on("message_start", ({ message }) => {
		if (message.role !== "user" || typeof message.content === "string") return;
		const text = message.content.find((part) => part.type === "text")?.text.trim();
		if (!text) return;
		// AgentSession can append notices when normalizing attachments before message_start.
		const hintStart = text.lastIndexOf("\n\n[Image");
		const prompt = pending.has(text) || hintStart < 0 ? text : text.slice(0, hintStart).trim();
		const labels = pending.get(prompt);
		if (!labels) return;
		const imageCount = message.content.filter((part) => part.type === "image").length;
		const index = labels.findIndex((label) => label.imageCount === imageCount);
		if (index === -1) return;
		const label = labels.splice(index, 1)[0];
		if (labels.length === 0) pending.delete(prompt);
		const display = label.display + text.slice(prompt.length);
		displays.set(message.timestamp, { text, display });
		pi.appendEntry(DISPLAY_ENTRY, { timestamp: message.timestamp, text, display });
	});
	pi.registerMarkdownTransformer(
		(markdown, { userMessageTimestamp }) => {
			const entry = userMessageTimestamp === undefined ? undefined : displays.get(userMessageTimestamp);
			return entry && entry.text === markdown.trim() ? entry.display : markdown;
		},
		{ messageTypes: ["user"] },
	);

	pi.on("input", async (event, ctx) => {
		if (!ctx.hasUI || event.source !== "interactive") return;
		const text = event.text.trim();
		if (text.startsWith("/") || text.startsWith("!")) return;
		const images = [...(event.images ?? [])];
		const numbers = new Map<string, number | undefined>();
		let display = "";
		let end = 0;
		for (const { start, raw, filePath } of extractImagePaths(text, ctx.cwd)) {
			if (!numbers.has(filePath)) {
				const image = await loadImage(filePath);
				numbers.set(filePath, image ? images.push(image) : undefined);
			}
			const number = numbers.get(filePath);
			if (number === undefined) continue;
			display += text.slice(end, start) + formatImageMarker(number);
			end = start + raw.length;
		}
		if (end === 0) return;
		const label = { display: display + text.slice(end), imageCount: images.length };
		const labels = pending.get(text);
		if (labels) labels.push(label);
		else pending.set(text, [label]);
		return { action: "transform", text: event.text, images };
	});
}

async function loadImage(filePath: string): Promise<ImageContent | undefined> {
	try {
		const info = await stat(filePath);
		if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) return;
		const bytes = await readFile(filePath);
		const mimeType = sniffMimeType(bytes, filePath);
		if (!mimeType) return;
		const image: ImageContent = { type: "image", data: bytes.toString("base64"), mimeType };
		if (image.data.length <= SUBMISSION_MAX_BYTES) return image;
		try {
			const resized = await resizeImage(bytes, mimeType, {
				maxWidth: 8000,
				maxHeight: 8000,
				maxBytes: SUBMISSION_MAX_BYTES,
			});
			return resized ? { type: "image", data: resized.data, mimeType: resized.mimeType } : image;
		} catch {
			return image;
		}
	} catch {
		return undefined;
	}
}

function sniffMimeType(bytes: Buffer, filePath: string): string | undefined {
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
	if (bytes.length >= 4 && bytes.toString("ascii", 0, 4) === "GIF8") return "image/gif";
	if (
		bytes.length >= 12 &&
		bytes.toString("ascii", 0, 4) === "RIFF" &&
		bytes.toString("ascii", 8, 12) === "WEBP"
	) {
		return "image/webp";
	}
	switch (filePath.slice(filePath.lastIndexOf(".") + 1).toLowerCase()) {
		case "png":
			return "image/png";
		case "jpg":
		case "jpeg":
			return "image/jpeg";
		case "gif":
			return "image/gif";
		case "webp":
			return "image/webp";
		default:
			return undefined;
	}
}
