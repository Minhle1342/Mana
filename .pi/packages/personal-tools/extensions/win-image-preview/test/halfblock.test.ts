import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { deflateSync } from "node:zlib";
import { decodePngToRgba, encodeHalfBlock } from "../halfblock.ts";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	out.set(data, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

function buildPng(width: number, height: number, colorType: number, scanlines: Uint8Array[], interlace = 0): Uint8Array {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = colorType;
	ihdr[12] = interlace;
	const raw = Buffer.concat(scanlines.map((row) => Buffer.concat([Buffer.from([0]), row])));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

describe("decodePngToRgba", () => {
	test("decodes 2x2 RGBA", () => {
		const png = buildPng(2, 2, 6, [
			new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
			new Uint8Array([0, 0, 255, 255, 9, 9, 9, 0]),
		]);
		const decoded = decodePngToRgba(png);
		assert.ok(decoded);
		assert.deepEqual([...decoded.rgba], [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 0]);
	});

	test("decodes 1x1 grayscale", () => {
		const decoded = decodePngToRgba(buildPng(1, 1, 0, [new Uint8Array([128])]));
		assert.ok(decoded);
		assert.deepEqual([...decoded.rgba], [128, 128, 128, 255]);
	});

	test("rejects interlaced and corrupt input", () => {
		assert.equal(decodePngToRgba(buildPng(1, 1, 6, [new Uint8Array([0, 0, 0, 255])], 1)), null);
		assert.equal(decodePngToRgba(new Uint8Array([1, 2, 3])), null);
	});
});

describe("encodeHalfBlock", () => {
	test("pairs top/bottom pixels into fg/bg half blocks", () => {
		const decoded = decodePngToRgba(
			buildPng(2, 2, 6, [
				new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
				new Uint8Array([0, 0, 255, 255, 9, 9, 9, 0]),
			]),
		)!;
		const lines = encodeHalfBlock(decoded, 2, 0.5);
		assert.equal(lines.length, 1);
		assert.ok(lines[0]!.includes("\x1b[38;2;255;0;0m\x1b[48;2;0;0;255m▀"));
		assert.ok(lines[0]!.includes("\x1b[38;2;0;255;0m\x1b[49m▀"));
		assert.ok(lines[0]!.endsWith("\x1b[0m"));
	});

	test("transparent top uses lower half block", () => {
		const decoded = decodePngToRgba(
			buildPng(1, 2, 6, [new Uint8Array([0, 0, 0, 0]), new Uint8Array([0, 0, 255, 255])]),
		)!;
		const lines = encodeHalfBlock(decoded, 1, 0.5);
		assert.ok(lines[0]!.includes("\x1b[38;2;0;0;255m▄"));
	});

	test("odd height resets background on last row", () => {
		const decoded = decodePngToRgba(buildPng(1, 1, 0, [new Uint8Array([128])]))!;
		const lines = encodeHalfBlock(decoded, 1, 0.5);
		assert.ok(lines[0]!.includes("\x1b[38;2;128;128;128m\x1b[49m▀"));
	});
});
