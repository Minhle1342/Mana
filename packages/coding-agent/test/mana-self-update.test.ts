import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isManaUpdateAvailable, type ManaUpdateProgress, runManaUpdate } from "../src/core/mana-self-update.ts";

describe("Mana update discovery", () => {
	it.each([
		["1.1.0", true],
		["1.0.0", false],
		["0.9.0", false],
		["2.0.0-beta.1", false],
		["not a version", false],
	])("only advertises a newer stable npm version (%s)", async (version, available) => {
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ version }));
		await expect(isManaUpdateAvailable("1.0.0")).resolves.toBe(available);
		expect(fetch.mock.calls[0]?.[0].toString()).toBe("https://registry.npmjs.org/%40minhle1342%2Fmana/latest");
		expect(existsSync(join(prefix, "commands.jsonl"))).toBe(false);
	});

	it("keeps the update hidden offline or when npm cannot answer", async () => {
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network unavailable"));
		vi.stubEnv("PI_OFFLINE", "1");
		await expect(isManaUpdateAvailable("1.0.0")).resolves.toBe(false);
		expect(fetch).not.toHaveBeenCalled();
		vi.stubEnv("PI_OFFLINE", undefined);
		await expect(isManaUpdateAvailable("1.0.0")).resolves.toBe(false);
		expect(fetch).toHaveBeenCalledOnce();
	});
});

const PACKAGE = "@minhle1342/mana";
const ORIGINAL_ENTRY = process.argv[1];
const FAKE_NPM = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const [option, prefix, action, ...args] = process.argv.slice(2);
if (option !== "--prefix") process.exit(1);
fs.appendFileSync(path.join(prefix, "commands.jsonl"), JSON.stringify({ cwd: process.cwd(), action, args }) + "\n");
const root = path.join(prefix, "node_modules");
if (action === "root") {
	console.log(root);
} else if (action === "view") {
	console.log(process.env.MANA_TEST_NPM_RESPONSE || '"1.1.0"');
} else if (action === "install") {
	const failure = process.env.MANA_TEST_NPM_FAILURE;
	if (failure === "signal") process.kill(process.pid, "SIGTERM");
	if (failure === "timeout") {
		setInterval(() => {}, 1000);
		return;
	}
	if (failure === "overflow") process.stderr.write("x".repeat(128 * 1024));
	if (failure === "exit") {
		process.stderr.write("unexpected output containing npm credentials");
		process.exit(1);
	}
	const packageDir = path.join(root, "${PACKAGE}");
	const manifest = path.join(packageDir, "package.json");
	const metadata = JSON.parse(fs.readFileSync(manifest, "utf8"));
	metadata.version = process.env.MANA_TEST_MANIFEST_VERSION || "1.1.0";
	fs.writeFileSync(manifest, JSON.stringify(metadata));
	fs.writeFileSync(path.join(packageDir, metadata.bin.mana),
		"if (process.argv[2] !== '--version' || process.env.PI_PACKAGE_DIR) process.exit(8);\n" +
		"console.log(" + JSON.stringify(process.env.MANA_TEST_LAUNCHER_VERSION || "1.1.0") + ");\n");
} else {
	process.exit(1);
}
`;

let fixture: string;
let prefix: string;
let packageDir: string;
let entrypoint: string;
let npmScript: string;
let phases: number[];

beforeEach(() => {
	fixture = realpathSync(mkdtempSync(join(tmpdir(), "mana self-update test-")));
	prefix = join(fixture, "global prefix");
	packageDir = join(prefix, "node_modules", PACKAGE);
	entrypoint = join(packageDir, "dist", "cli.cjs");
	npmScript = join(fixture, "fake npm.cjs");
	mkdirSync(dirname(entrypoint), { recursive: true });
	writeFileSync(npmScript, FAKE_NPM);
	writeManifest();
	writeFileSync(entrypoint, 'console.log("1.0.0");\n');
	process.argv[1] = entrypoint;
	vi.stubEnv("PI_OFFLINE", undefined);
	vi.stubEnv("PI_SKIP_VERSION_CHECK", undefined);
	vi.stubEnv("PI_PACKAGE_DIR", fixture);
	phases = [];
});

afterEach(() => {
	process.argv[1] = ORIGINAL_ENTRY;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(fixture, { recursive: true, force: true });
});

function writeManifest(overrides: object = {}) {
	writeFileSync(
		join(packageDir, "package.json"),
		JSON.stringify({ name: PACKAGE, version: "1.0.0", bin: { mana: "dist/cli.cjs" }, ...overrides }),
	);
}

function update() {
	return runManaUpdate([process.execPath, npmScript, "--prefix", prefix], ({ percent }: ManaUpdateProgress) =>
		phases.push(percent),
	);
}

function commands(): { cwd: string; action: string; args: string[] }[] {
	const log = join(prefix, "commands.jsonl");
	return existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
}

describe("Mana npm self-update", () => {
	it.each(["1.0.0", "0.9.0"])("does not install when latest is %s", async (latest) => {
		vi.stubEnv("MANA_TEST_NPM_RESPONSE", JSON.stringify(latest));
		await expect(update()).resolves.toEqual({ kind: "up-to-date", version: "1.0.0" });
		expect(commands().map(({ action }) => action)).toEqual(["root", "view"]);
		expect(phases).toEqual([0, 20]);
	});

	it("installs only the exact stable version and verifies the absolute launcher", async () => {
		await expect(update()).resolves.toEqual({ kind: "installed", version: "1.1.0", entrypoint });
		const calls = commands();
		const cwd = calls[0].cwd;
		const registry = "https://registry.npmjs.org/";
		const registries = [`--registry=${registry}`, `--@minhle1342:registry=${registry}`];
		expect(cwd).not.toBe(process.cwd());
		expect(existsSync(cwd)).toBe(false);
		expect(calls).toEqual([
			{ cwd, action: "root", args: ["-g"] },
			{
				cwd,
				action: "view",
				args: [`${PACKAGE}@latest`, "version", "--json", "-g", "--prefer-online", ...registries],
			},
			{ cwd, action: "install", args: ["-g", "--ignore-scripts", ...registries, `${PACKAGE}@1.1.0`] },
		]);
		expect(phases).toEqual([0, 20, 40, 80, 100]);
	});

	it("does not invoke npm when offline", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		await expect(update()).rejects.toThrow("while offline");
		expect(commands()).toEqual([]);
	});

	it.each(['"1.1.0-rc.1"', '["1.1.0"]', '"^1.1.0"', '"v1.1.0"', "invalid"])(
		"rejects latest output %s",
		async (output) => {
			vi.stubEnv("MANA_TEST_NPM_RESPONSE", output);
			await expect(update()).rejects.toThrow("Could not check npm");
			expect(commands().map(({ action }) => action)).toEqual(["root", "view"]);
			expect(phases).toEqual([0, 20]);
		},
	);

	it("refuses to update a different running launcher even when a matching global install exists", async () => {
		process.argv[1] = join(fixture, "cli.cjs");
		writeFileSync(process.argv[1], 'console.log("1.0.0");\n');
		await expect(update()).rejects.toThrow("cannot be updated in Mana");
		expect(commands().map(({ action }) => action)).toEqual(["root"]);
	});

	it("rejects a local install even when npm root points to it", async () => {
		writeFileSync(join(prefix, "package.json"), "{}");
		await expect(update()).rejects.toThrow("cannot be updated in Mana");
		expect(commands().map(({ action }) => action)).toEqual(["root"]);
	});

	it("rejects an npm exec cache install even when npm root points to it", async () => {
		const npxPrefix = join(fixture, "_npx", "cache");
		mkdirSync(dirname(npxPrefix));
		renameSync(prefix, npxPrefix);
		process.argv[1] = join(npxPrefix, "node_modules", PACKAGE, "dist", "cli.cjs");
		prefix = npxPrefix;
		await expect(update()).rejects.toThrow("cannot be updated in Mana");
		expect(commands().map(({ action }) => action)).toEqual(["root"]);
	});

	it("rejects a linked checkout at the global package path", async () => {
		const checkout = join(fixture, "checkout");
		mkdirSync(join(checkout, "dist"), { recursive: true });
		writeFileSync(join(checkout, "package.json"), readFileSync(join(packageDir, "package.json")));
		writeFileSync(join(checkout, "dist", "cli.cjs"), "");
		rmSync(packageDir, { recursive: true });
		symlinkSync(checkout, packageDir, "junction");
		await expect(update()).rejects.toThrow("cannot be updated in Mana");
		expect(commands().map(({ action }) => action)).toEqual(["root"]);
	});

	it.each([{ name: "@other/mana" }, { bin: { mana: "../../other.cjs" } }])(
		"rejects a mismatched global manifest (%j)",
		async (overrides) => {
			writeManifest(overrides);
			await expect(update()).rejects.toThrow("cannot be updated in Mana");
			expect(commands().map(({ action }) => action)).toEqual(["root"]);
		},
	);

	it.each(["exit", "signal", "overflow"])(
		"stops at install failure (%s) without leaking npm output",
		async (failure) => {
			vi.stubEnv("MANA_TEST_NPM_FAILURE", failure);
			await expect(update()).rejects.toThrow(/^Could not install Mana\./);
			expect(phases).toEqual([0, 20, 40]);
		},
	);

	it("rejects a timed-out npm install before verification", async () => {
		vi.stubEnv("MANA_TEST_NPM_FAILURE", "timeout");
		const setTimer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) =>
			setTimer(callback, delay === 180_000 ? 750 : delay, ...args),
		);
		await expect(update()).rejects.toThrow(/^Could not install Mana\./);
		expect(commands().map(({ action }) => action)).toEqual(["root", "view", "install"]);
		expect(phases).toEqual([0, 20, 40]);
	});

	it.skipIf(process.platform !== "win32")("supports a Windows npm .cmd shim with spaces in its path", async () => {
		const shim = join(fixture, "npm.cmd");
		writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${npmScript}" %*\r\n`);
		vi.stubEnv("MANA_TEST_NPM_RESPONSE", '"1.0.0"');
		await expect(runManaUpdate([shim, "--prefix", prefix], () => {})).resolves.toEqual({
			kind: "up-to-date",
			version: "1.0.0",
		});
	});

	it.each(["MANA_TEST_MANIFEST_VERSION", "MANA_TEST_LAUNCHER_VERSION"])(
		"does not report success when verification fails (%s)",
		async (staleVersion) => {
			vi.stubEnv(staleVersion, "1.0.0");
			await expect(update()).rejects.toThrow("Could not verify the Mana update");
			expect(phases).toEqual([0, 20, 40, 80]);
		},
	);
});
