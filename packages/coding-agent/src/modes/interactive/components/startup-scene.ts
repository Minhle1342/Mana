/**
 * Startup scene - the animated braille backdrop shared by both startup views.
 *
 * A perspective camera slowly yaws and pitches. One ray per braille dot is cast against a ground
 * and ceiling grid, and a small rotating point constellation is projected with the same matrix.
 * Hits are packed into braille glyphs. The output is a pure function of size and time.
 */

import { foregroundAnsi, rgbColor } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

/** Startup backdrop scene: the current perspective grid, or the colorful sunset over the sea. */
export type BackgroundTheme = "grid" | "sunset";

/** Braille dot bits, indexed by row * 2 + column within the 2x4 cell. */
const DOT_BITS = [0x01, 0x08, 0x02, 0x10, 0x04, 0x20, 0x40, 0x80];
const BRAILLE = Array.from({ length: 256 }, (_, bits) => String.fromCharCode(0x2800 + bits));

/** World grid spacing, plane heights, and the distance where hits stop. */
const GRID_SPACING = 1;
const FLOOR_Y = -1;
const CEILING_Y = 1;
const FAR = 14;
/** Half-width of a grid line in grid units; larger reads as a denser, brighter field. */
const LINE_WIDTH = 0.045;

/** Deterministic constellation in view space: x, y, z triplets behind the camera. */
const POINTS = createPoints(48);

function createPoints(count: number): number[] {
	const points: number[] = [];
	let seed = 0x9e3779b9;
	const random = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 0x100000000;
	};
	for (let index = 0; index < count; index++) {
		const angle = random() * Math.PI * 2;
		const radius = 1.4 + random() * 2.2;
		points.push(Math.cos(angle) * radius, Math.sin(angle) * radius * 0.5, -(3 + random() * 8));
	}
	return points;
}

/** Set the braille dot at `dotX`, `dotY` in the cell buffer. */
function setDot(bits: Uint8Array, cellColumns: number, dotX: number, dotY: number): void {
	const cell = Math.floor(dotY / 4) * cellColumns + Math.floor(dotX / 2);
	bits[cell]! |= DOT_BITS[(dotY & 3) * 2 + (dotX & 1)];
}

/** Render `rows` rows of `columns` braille glyphs for the startup backdrop. */
export function renderStartupScene(
	columns: number,
	rows: number,
	timeMs: number,
	theme: BackgroundTheme = "grid",
): string[] {
	if (theme === "sunset") return renderSunsetScene(columns, rows, timeMs);
	const cellColumns = Math.max(1, Math.floor(columns));
	const cellRows = Math.max(1, Math.floor(rows));
	const dotWidth = cellColumns * 2;
	const dotHeight = cellRows * 4;

	const time = timeMs / 1000;
	const yaw = time * 0.09;
	const pitch = -0.22 + Math.sin(time * 0.35) * 0.1;
	const cosYaw = Math.cos(yaw);
	const sinYaw = Math.sin(yaw);
	const cosPitch = Math.cos(pitch);
	const sinPitch = Math.sin(pitch);

	const bits = new Uint8Array(cellColumns * cellRows);
	const depth = new Float32Array(dotWidth * dotHeight).fill(Infinity);
	// Keep the field square: the vertical field of view shrinks with the band height.
	const aspect = dotHeight / dotWidth;

	// One ray per braille dot, from the camera at the origin through the cell grid.
	for (let dotY = 0; dotY < dotHeight; dotY++) {
		const ndcY = (((dotY + 0.5) / dotHeight) * 2 - 1) * aspect;
		for (let dotX = 0; dotX < dotWidth; dotX++) {
			const ndcX = ((dotX + 0.5) / dotWidth) * 2 - 1;

			// Yaw around Y, then pitch around X.
			const x1 = ndcX * cosYaw - sinYaw;
			const z1 = -ndcX * sinYaw - cosYaw;
			const y2 = ndcY * cosPitch - z1 * sinPitch;
			const z2 = ndcY * sinPitch + z1 * cosPitch;

			const index = dotY * dotWidth + dotX;
			if (Math.abs(y2) < 1e-4) continue;
			const planeY = y2 < 0 ? FLOOR_Y : CEILING_Y;
			const distance = planeY / y2;
			if (distance <= 0 || distance > FAR) continue;

			const px = x1 * distance;
			const pz = z2 * distance;
			const u = px / GRID_SPACING;
			const v = pz / GRID_SPACING;
			const du = Math.abs(u - Math.round(u));
			const dv = Math.abs(v - Math.round(v));
			if (Math.min(du, dv) > LINE_WIDTH) continue;

			depth[index] = distance;
			setDot(bits, cellColumns, dotX, dotY);
		}
	}

	// Project the constellation and keep only points in front of the grid hit at that dot.
	for (let point = 0; point < POINTS.length; point += 3) {
		const px = POINTS[point]!;
		const py = POINTS[point + 1]!;
		const pz = POINTS[point + 2]!;
		const x1 = px * cosYaw + pz * sinYaw;
		const z1 = -px * sinYaw + pz * cosYaw;
		const y2 = py * cosPitch - z1 * sinPitch;
		const z2 = py * sinPitch + z1 * cosPitch;
		if (z2 >= -0.1) continue;

		const inverseDistance = 1 / -z2;
		const dotX = Math.floor(((x1 * inverseDistance + 1) / 2) * dotWidth);
		const dotY = Math.floor((((y2 * inverseDistance) / aspect + 1) / 2) * dotHeight);
		if (dotX < 0 || dotX >= dotWidth || dotY < 0 || dotY >= dotHeight) continue;

		const index = dotY * dotWidth + dotX;
		if (-z2 >= depth[index]!) continue;
		setDot(bits, cellColumns, dotX, dotY);
	}

	const lines: string[] = [];
	for (let row = 0; row < cellRows; row++) {
		let line = "";
		for (let column = 0; column < cellColumns; column++) {
			line += BRAILLE[bits[row * cellColumns + column]!]!;
		}
		lines.push(line);
	}
	return lines;
}

type RgbTuple = readonly [number, number, number];

const SKY_STOPS: readonly (readonly [number, RgbTuple])[] = [
	[0, [32, 26, 74]],
	[0.42, [110, 44, 112]],
	[0.72, [205, 72, 86]],
	[1, [246, 158, 62]],
];
const SEA_STOPS: readonly (readonly [number, RgbTuple])[] = [
	[0, [238, 132, 64]],
	[0.18, [52, 96, 128]],
	[1, [10, 30, 72]],
];
const SUN_CORE: RgbTuple = [255, 214, 96];
const SUN_EDGE: RgbTuple = [250, 122, 52];
const SUN_GLOW: RgbTuple = [255, 170, 80];

/** Deterministic [0, 1) hash of a dot position and seed; keeps the scene a pure function of time. */
function dotHash(x: number, y: number, seed: number): number {
	let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 974634211);
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function mixRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
	const k = Math.max(0, Math.min(1, t));
	return [
		Math.round(a[0] + (b[0] - a[0]) * k),
		Math.round(a[1] + (b[1] - a[1]) * k),
		Math.round(a[2] + (b[2] - a[2]) * k),
	];
}

function gradient(stops: readonly (readonly [number, RgbTuple])[], t: number): RgbTuple {
	const clamped = Math.max(0, Math.min(1, t));
	for (let i = 1; i < stops.length; i++) {
		const [at, color] = stops[i]!;
		if (clamped <= at) {
			const [prevAt, prevColor] = stops[i - 1]!;
			return mixRgb(prevColor, color, (clamped - prevAt) / Math.max(1e-6, at - prevAt));
		}
	}
	return stops[stops.length - 1]![1];
}

/** Per-cell sunset color: sky/sea row gradients, sun disc and reflection path warmed by proximity. */
function sunsetCellColor(
	dotCx: number,
	dotCy: number,
	dotWidth: number,
	dotHeight: number,
	horizonY: number,
	sunX: number,
	sunY: number,
	sunR: number,
): RgbTuple {
	const sunDist = Math.hypot(dotCx - sunX, (dotCy - sunY) * 2);
	if (sunDist <= sunR * 1.15) return mixRgb(SUN_CORE, SUN_EDGE, Math.min(1, sunDist / sunR));
	if (dotCy < horizonY) {
		const base = gradient(SKY_STOPS, dotCy / Math.max(1, horizonY));
		const glow = Math.max(0, 1 - sunDist / (sunR * 3)) * 0.35;
		return mixRgb(base, SUN_GLOW, glow);
	}
	const seaT = Math.max(0, Math.min(1, (dotCy - horizonY) / Math.max(1, dotHeight - horizonY)));
	const base = gradient(SEA_STOPS, seaT);
	const pathHalf = sunR * (0.55 + seaT * 2.4);
	const refl = Math.max(0, 1 - Math.abs(dotCx - sunX) / Math.max(1, pathHalf)) * (1 - seaT * 0.6);
	return mixRgb(base, [245, 150, 70], refl * 0.7);
}

/** Sunset over the sea: sun disc on the horizon, gradient sky with fading stars, sparkling sea. */
function renderSunsetScene(columns: number, rows: number, timeMs: number): string[] {
	const cellColumns = Math.max(1, Math.floor(columns));
	const cellRows = Math.max(1, Math.floor(rows));
	const dotWidth = cellColumns * 2;
	const dotHeight = cellRows * 4;
	const horizonY = Math.max(2, Math.floor(dotHeight * 0.55));
	const sunX = dotWidth / 2;
	const sunR = Math.max(2.5, Math.min(dotWidth, dotHeight) * 0.16);
	const sunY = horizonY - sunR * 0.4;
	const frame = Math.floor(timeMs / 400);

	const bits = new Uint8Array(cellColumns * cellRows);
	for (let dotY = 0; dotY < dotHeight; dotY++) {
		for (let dotX = 0; dotX < dotWidth; dotX++) {
			const sunDist = Math.hypot(dotX - sunX, (dotY - sunY) * 2);
			let on: boolean;
			if (sunDist <= sunR) {
				on = true;
			} else if (dotY < horizonY) {
				const glow = Math.max(0, 1 - sunDist / (sunR * 2.8));
				const star = dotHash(dotX, dotY, 7) < 0.05 * (1 - (dotY / horizonY) * 0.75);
				on = star || (glow > 0 && dotHash(dotX, dotY, 11) < glow * 0.55);
			} else {
				const depthT = (dotY - horizonY) / Math.max(1, dotHeight - horizonY);
				const pathHalf = sunR * (0.55 + depthT * 2.4);
				const inPath =
					Math.abs(dotX - sunX) < pathHalf * (0.55 + 0.45 * dotHash(Math.floor(dotX / 6), dotY, 13));
				const threshold = inPath ? 0.5 : 0.045;
				on = dotHash(dotX - frame * 7, dotY * 2, 23) < threshold && dotHash(Math.floor(dotX / 4), dotY, 29) >= 0.35;
			}
			if (on) setDot(bits, cellColumns, dotX, dotY);
		}
	}

	const mode = theme.getColorMode();
	const colorCache = new Map<string, string>();
	const colorFor = (rgb: RgbTuple): string => {
		const q: RgbTuple = [
			Math.min(255, Math.round(rgb[0] / 8) * 8),
			Math.min(255, Math.round(rgb[1] / 8) * 8),
			Math.min(255, Math.round(rgb[2] / 8) * 8),
		];
		const key = `${q[0]},${q[1]},${q[2]}`;
		let ansi = colorCache.get(key);
		if (!ansi) {
			ansi = foregroundAnsi(rgbColor(q[0], q[1], q[2]), mode);
			colorCache.set(key, ansi);
		}
		return ansi;
	};

	const lines: string[] = [];
	for (let row = 0; row < cellRows; row++) {
		let line = "";
		let lastAnsi = "";
		for (let column = 0; column < cellColumns; column++) {
			const ansi = colorFor(
				sunsetCellColor(column * 2 + 1, row * 4 + 2, dotWidth, dotHeight, horizonY, sunX, sunY, sunR),
			);
			if (ansi !== lastAnsi) {
				line += ansi;
				lastAnsi = ansi;
			}
			line += BRAILLE[bits[row * cellColumns + column]!]!;
		}
		lines.push(line + "\x1b[0m");
	}
	return lines;
}
