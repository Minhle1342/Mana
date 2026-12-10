import { inflateSync } from "node:zlib";

export type RgbaImage = {
	width: number;
	height: number;
	/** width*height*4 RGBA bytes, row-major. */
	rgba: Uint8Array;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHANNELS: Record<number, number | undefined> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Decodes an 8-bit non-interlaced PNG (gray/RGB/palette/gray-alpha/RGBA) to
 * RGBA. Returns null for anything else (16-bit, interlaced, corrupt) so
 * callers fall back to a text label instead of failing.
 */
export function decodePngToRgba(bytes: Uint8Array): RgbaImage | null {
	if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
	let width = 0;
	let height = 0;
	let colorType = -1;
	let palette: Uint8Array | undefined;
	const idatParts: Uint8Array[] = [];
	let offset = 8;
	while (offset + 12 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		const type = bytes.toString("ascii", offset + 4, offset + 8);
		const dataStart = offset + 8;
		if (dataStart + length > bytes.length) return null;
		if (type === "IHDR") {
			width = bytes.readUInt32BE(dataStart);
			height = bytes.readUInt32BE(dataStart + 4);
			if (bytes[dataStart + 8] !== 8 || bytes[dataStart + 12] !== 0) return null;
			colorType = bytes[dataStart + 9]!;
		} else if (type === "PLTE") {
			palette = bytes.subarray(dataStart, dataStart + length);
		} else if (type === "IDAT") {
			idatParts.push(bytes.subarray(dataStart, dataStart + length));
		} else if (type === "IEND") {
			break;
		}
		offset = dataStart + length + 4;
	}
	const channels = CHANNELS[colorType];
	if (!width || !height || !channels) return null;
	if (colorType === 3 && !palette) return null;
	let raw: Uint8Array;
	try {
		raw = inflateSync(Buffer.concat(idatParts));
	} catch {
		return null;
	}
	const stride = width * channels;
	if (raw.length < height * (stride + 1)) return null;
	const unfiltered = new Uint8Array(height * stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)]!;
		const rowStart = y * (stride + 1) + 1;
		const outStart = y * stride;
		const upStart = outStart - stride;
		for (let x = 0; x < stride; x++) {
			const value = raw[rowStart + x]!;
			const left = x >= channels ? unfiltered[outStart + x - channels]! : 0;
			const up = y > 0 ? unfiltered[upStart + x]! : 0;
			const upLeft = y > 0 && x >= channels ? unfiltered[upStart + x - channels]! : 0;
			let predictor = 0;
			if (filter === 1) predictor = left;
			else if (filter === 2) predictor = up;
			else if (filter === 3) predictor = Math.floor((left + up) / 2);
			else if (filter === 4) predictor = paeth(left, up, upLeft);
			else if (filter !== 0) return null;
			unfiltered[outStart + x] = (value + predictor) & 0xff;
		}
	}
	const rgba = new Uint8Array(width * height * 4);
	for (let p = 0; p < width * height; p++) {
		const src = p * channels;
		const dst = p * 4;
		if (colorType === 6) {
			rgba.set(unfiltered.subarray(src, src + 4), dst);
		} else if (colorType === 2) {
			rgba.set(unfiltered.subarray(src, src + 3), dst);
			rgba[dst + 3] = 255;
		} else if (colorType === 4) {
			const gray = unfiltered[src]!;
			rgba[dst] = gray;
			rgba[dst + 1] = gray;
			rgba[dst + 2] = gray;
			rgba[dst + 3] = unfiltered[src + 1]!;
		} else if (colorType === 3) {
			const idx = unfiltered[src]! * 3;
			if (idx + 2 >= palette!.length) return null;
			rgba.set(palette!.subarray(idx, idx + 3), dst);
			rgba[dst + 3] = 255;
		} else {
			const gray = unfiltered[src]!;
			rgba[dst] = gray;
			rgba[dst + 1] = gray;
			rgba[dst + 2] = gray;
			rgba[dst + 3] = 255;
		}
	}
	return { width, height, rgba };
}

function sampleAverage(image: RgbaImage, sx: number, sy: number, scale: number): number[] {
	const x0 = Math.floor(sx * scale);
	const y0 = Math.floor(sy * scale);
	const x1 = Math.max(x0 + 1, Math.floor((sx + 1) * scale));
	const y1 = Math.max(y0 + 1, Math.floor((sy + 1) * scale));
	let r = 0;
	let g = 0;
	let b = 0;
	let a = 0;
	let count = 0;
	for (let y = y0; y < y1 && y < image.height; y++) {
		for (let x = x0; x < x1 && x < image.width; x++) {
			const off = (y * image.width + x) * 4;
			r += image.rgba[off]!;
			g += image.rgba[off + 1]!;
			b += image.rgba[off + 2]!;
			a += image.rgba[off + 3]!;
			count++;
		}
	}
	if (!count) return [0, 0, 0, 0];
	return [Math.round(r / count), Math.round(g / count), Math.round(b / count), Math.round(a / count)];
}

/**
 * Renders an image as ANSI truecolor half-block lines (`▀` with fg = top
 * pixel, bg = bottom pixel). `cellAspect` is cellWidth/cellHeight (~0.5);
 * each output row pairs two sampled pixel rows. Transparent (<128 alpha)
 * samples render as blank/background cells.
 */
export function encodeHalfBlock(image: RgbaImage, maxCols: number, cellAspect = 0.5): string[] {
	const cols = Math.max(1, Math.min(maxCols, image.width));
	const scale = image.width / cols;
	const sampleH = Math.max(1, Math.round(image.height * scale * cellAspect * 2));
	const lines: string[] = [];
	for (let row = 0; row < sampleH; row += 2) {
		let line = "";
		for (let col = 0; col < cols; col++) {
			const top = sampleAverage(image, col, row, scale);
			const bottom = row + 1 < sampleH ? sampleAverage(image, col, row + 1, scale) : [0, 0, 0, 0];
			const topVisible = top[3]! >= 128;
			const bottomVisible = bottom[3]! >= 128;
			if (topVisible && bottomVisible) {
				line += `\x1b[38;2;${top[0]};${top[1]};${top[2]}m\x1b[48;2;${bottom[0]};${bottom[1]};${bottom[2]}m▀`;
			} else if (topVisible) {
				line += `\x1b[38;2;${top[0]};${top[1]};${top[2]}m\x1b[49m▀`;
			} else if (bottomVisible) {
				line += `\x1b[38;2;${bottom[0]};${bottom[1]};${bottom[2]}m▄`;
			} else {
				line += " ";
			}
		}
		lines.push(line + "\x1b[0m");
	}
	return lines;
}
