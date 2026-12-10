import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
	convertToPng,
	type ExtensionAPI,
	type ExtensionContext,
	type ImageContent,
	resizeImage,
} from "@earendil-works/pi-coding-agent";
import { extractImagePaths } from "./editor-scan.ts";
import { WinPreviewWidget } from "./widget.ts";

const WIDGET_KEY = "win-image-preview";
const POLL_INTERVAL_MS = 250;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const SUBMISSION_MAX_BYTES = 4_500_000;
const PREVIEW_MAX_DIMENSION = 192;

type Tracked = {
	filePath: string;
	label: string;
	image: ImageContent;
	previewData: string;
	previewMimeType: string;
	previewPng: string | null;
};

function sniffMimeType(bytes: Uint8Array, filePath: string): string | null {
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
			return null;
	}
}

async function loadImage(filePath: string): Promise<ImageContent | null> {
	try {
		const info = await stat(filePath);
		if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) return null;
		const bytes = await readFile(filePath);
		const mimeType = sniffMimeType(bytes, filePath);
		if (!mimeType) return null;
		return { type: "image", data: bytes.toString("base64"), mimeType };
	} catch {
		return null;
	}
}

async function buildPreview(image: ImageContent): Promise<Pick<Tracked, "previewData" | "previewMimeType" | "previewPng">> {
	let data = image.data;
	let mimeType = image.mimeType;
	try {
		const resized = await resizeImage(Buffer.from(image.data, "base64"), image.mimeType, {
			maxWidth: PREVIEW_MAX_DIMENSION,
			maxHeight: PREVIEW_MAX_DIMENSION,
		});
		if (resized) {
			data = resized.data;
			mimeType = resized.mimeType;
		}
	} catch {
		// Keep the original as the preview source.
	}
	const png = await convertToPng(data, mimeType).catch(() => null);
	return {
		previewData: data,
		previewMimeType: mimeType,
		previewPng: png?.data ?? (mimeType === "image/png" ? data : null),
	};
}

export default function winImagePreview(pi: ExtensionAPI): void {
	let tracked = new Map<string, Tracked>();
	let latestCtx: ExtensionContext | null = null;
	let pollTimer: ReturnType<typeof setInterval> | null = null;

	const refreshWidget = (ctx: ExtensionContext): void => {
		if (tracked.size === 0) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		const entries = [...tracked.values()].map((t) => ({
			label: t.label,
			data: t.previewData,
			mimeType: t.previewMimeType,
			pngBase64: t.previewPng,
		}));
		ctx.ui.setWidget(
			WIDGET_KEY,
			(_tui, theme) =>
				new WinPreviewWidget(entries, {
					accent: (s) => theme.fg("accent", s),
					muted: (s) => theme.fg("muted", s),
					dim: (s) => theme.fg("dim", s),
				}),
			{ placement: "aboveEditor" },
		);
	};

	const resetDraft = (ctx: ExtensionContext): void => {
		tracked = new Map();
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	};

	const scanEditorText = async (ctx: ExtensionContext): Promise<void> => {
		let text: string;
		try {
			text = ctx.ui.getEditorText();
		} catch {
			return;
		}
		const detected = extractImagePaths(text, ctx.cwd);
		const current = new Set(detected.map((d) => d.raw));
		let changed = false;
		for (const { raw, filePath } of detected) {
			if (tracked.has(raw)) continue;
			const image = await loadImage(filePath);
			if (!image) continue;
			const entry: Tracked = {
				filePath,
				label: basename(filePath),
				image,
				previewData: image.data,
				previewMimeType: image.mimeType,
				previewPng: image.mimeType === "image/png" ? image.data : null,
			};
			tracked.set(raw, entry);
			changed = true;
			void buildPreview(image)
				.then((preview) => {
					if (tracked.get(raw) !== entry) return;
					Object.assign(entry, preview);
					if (latestCtx) refreshWidget(latestCtx);
				})
				.catch(() => {});
		}
		for (const raw of [...tracked.keys()]) {
			if (!current.has(raw)) {
				tracked.delete(raw);
				changed = true;
			}
		}
		if (changed) refreshWidget(ctx);
	};

	const startPolling = (): void => {
		stopPolling();
		pollTimer = setInterval(() => {
			if (latestCtx) void scanEditorText(latestCtx).catch(() => {});
		}, POLL_INTERVAL_MS);
		pollTimer.unref?.();
	};

	const stopPolling = (): void => {
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		if (!ctx.hasUI) return;
		resetDraft(ctx);
		startPolling();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopPolling();
		if (ctx.hasUI) {
			try {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
			} catch {
				// UI may already be torn down.
			}
		}
	});

	pi.on("input", async (event, ctx) => {
		latestCtx = ctx;
		if (tracked.size === 0) return { action: "continue" };
		const fullText = (event.text || "").trim();
		if (fullText.startsWith("/") || fullText.startsWith("!")) return { action: "continue" };
		const matched = [...tracked.entries()].filter(([raw]) => fullText.includes(raw)).map(([, e]) => e);
		if (matched.length === 0) return { action: "continue" };
		const usedImages: ImageContent[] = await Promise.all(
			matched.map(async (entry) => {
				if (entry.image.data.length <= SUBMISSION_MAX_BYTES) return entry.image;
				try {
					const resized = await resizeImage(Buffer.from(entry.image.data, "base64"), entry.image.mimeType, {
						maxWidth: 8000,
						maxHeight: 8000,
						maxBytes: SUBMISSION_MAX_BYTES,
					});
					return resized ? { type: "image" as const, data: resized.data, mimeType: resized.mimeType } : entry.image;
				} catch {
					return entry.image;
				}
			}),
		);
		resetDraft(ctx);
		return { action: "transform", text: fullText, images: [...(event.images ?? []), ...usedImages] };
	});
}
