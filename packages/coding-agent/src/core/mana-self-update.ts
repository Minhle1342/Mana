import { constants, existsSync } from "node:fs";
import { access, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gt, parse, prerelease } from "semver";
import { detectInstallMethod } from "../config.ts";
import { spawnProcess } from "../utils/child-process.ts";
import { getCwdRelativePath } from "../utils/paths.ts";
import { killProcessTree } from "../utils/shell.ts";
import { stripBom } from "../utils/text.ts";
import {
	cleanupWindowsSelfUpdateQuarantine,
	quarantineWindowsNativeDependencies,
} from "../utils/windows-self-update.ts";

const PACKAGE_NAME = "@minhle1342/mana";
const REGISTRY = "https://registry.npmjs.org/";
const REGISTRY_ARGS = [`--registry=${REGISTRY}`, `--@minhle1342:registry=${REGISTRY}`];
const UNSUPPORTED = "This installation cannot be updated in Mana. Update it using the method you installed it with.";
const LOOKUP_FAILED = "Could not check npm for a stable Mana release. Check your connection and try again.";
const INSTALL_FAILED =
	"Could not install Mana. Try updating manually with npm install -g --ignore-scripts @minhle1342/mana.";
const VERIFY_FAILED = "Could not verify the Mana update. Check mana --version or reinstall Mana with npm.";
const MAX_CHILD_OUTPUT_BYTES = 64 * 1024;
const CHECK_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 180_000;

export interface ManaUpdateProgress {
	percent: number;
	message: string;
}

export type ManaUpdateResult =
	| { kind: "up-to-date"; version: string }
	| { kind: "installed"; version: string; entrypoint: string };

/** Checks the public npm dist-tag without invoking npm or touching the installation. */
export async function isManaUpdateAvailable(currentVersion: string): Promise<boolean> {
	if (process.env.PI_OFFLINE || process.env.PI_SKIP_VERSION_CHECK || !exactVersion(currentVersion)) return false;
	try {
		const response = await fetch(new URL(`${encodeURIComponent(PACKAGE_NAME)}/latest`, REGISTRY), {
			signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
		});
		if (!response.ok) return false;
		const data: unknown = await response.json();
		const latest = data && typeof data === "object" && "version" in data ? exactVersion(data.version) : undefined;
		return !!latest && !prerelease(latest) && gt(latest, currentVersion);
	} catch {
		return false;
	}
}

export async function runManaUpdate(
	npmCommand: readonly string[] | undefined,
	onProgress: (progress: ManaUpdateProgress) => void,
): Promise<ManaUpdateResult> {
	onProgress({ percent: 0, message: "Checking installation" });
	if (process.env.PI_OFFLINE) throw new Error("Mana cannot check for updates while offline.");

	const [command = "npm", ...npmArgs] = npmCommand ?? [];
	const runningEntry = process.argv[1];
	const method = detectInstallMethod();
	const separator = npmArgs.lastIndexOf("--");
	const wrapped = separator < 0 ? "" : (npmArgs[separator + 1] ?? "");
	const otherManager = /^(?:bun|pnpm|yarn|npx)(?:\.(?:cmd|exe|bat))?$/i;
	if (
		!command ||
		!runningEntry ||
		(method !== "npm" && method !== "unknown") ||
		otherManager.test(basename(command)) ||
		otherManager.test(basename(wrapped))
	) {
		throw new Error(UNSUPPORTED);
	}

	// Do not let npm or the verified launcher run in the user's project.
	const cwd = await createUpdateCwd();
	const env = { ...process.env };
	const runNpm = (args: string[], errorMessage: string, timeout = CHECK_TIMEOUT_MS) =>
		runCaptured(command, [...npmArgs, ...args], cwd, env, timeout, errorMessage);
	try {
		const npmRoot = await runNpm(["root", "-g"], UNSUPPORTED);
		const { root, packageDir, version: currentVersion } = await inspectCurrentInstall(npmRoot, runningEntry);

		onProgress({ percent: 20, message: "Checking npm" });
		let version: string;
		try {
			const output = await runNpm(
				["view", `${PACKAGE_NAME}@latest`, "version", "--json", "-g", "--prefer-online", ...REGISTRY_ARGS],
				LOOKUP_FAILED,
			);
			const latest = exactVersion(JSON.parse(output));
			if (!latest || prerelease(latest)) throw new Error(LOOKUP_FAILED);
			version = latest;
		} catch {
			throw new Error(LOOKUP_FAILED);
		}
		if (!gt(version, currentVersion)) return { kind: "up-to-date", version: currentVersion };

		onProgress({ percent: 40, message: `Installing v${version}` });
		if (process.platform === "win32") {
			try {
				cleanupWindowsSelfUpdateQuarantine(packageDir);
				quarantineWindowsNativeDependencies(packageDir);
			} catch {
				throw new Error(INSTALL_FAILED);
			}
		}
		await runNpm(
			["install", "-g", "--ignore-scripts", ...REGISTRY_ARGS, `${PACKAGE_NAME}@${version}`],
			INSTALL_FAILED,
			INSTALL_TIMEOUT_MS,
		);

		onProgress({ percent: 80, message: "Verifying installation" });
		let entrypoint: string;
		try {
			if (relative(root, await realpath(npmRoot)) !== "") throw new Error(VERIFY_FAILED);
			const installed = await readInstall(packageDir);
			if (installed.version !== version) throw new Error(VERIFY_FAILED);
			entrypoint = installed.entrypoint;
			const { PI_PACKAGE_DIR: _, ...verifyEnv } = env;
			const reportedVersion = await runCaptured(
				process.execPath,
				[entrypoint, "--version"],
				cwd,
				verifyEnv,
				CHECK_TIMEOUT_MS,
				VERIFY_FAILED,
			);
			if (reportedVersion !== version) throw new Error(VERIFY_FAILED);
		} catch {
			throw new Error(VERIFY_FAILED);
		}
		onProgress({ percent: 100, message: `Installed v${version}` });
		return { kind: "installed", version, entrypoint };
	} finally {
		await rm(cwd, { recursive: true, force: true }).catch(() => {});
	}
}

async function createUpdateCwd(): Promise<string> {
	try {
		const temp = await realpath(tmpdir());
		if (getCwdRelativePath(temp, await realpath(process.cwd())) !== undefined) throw new Error(UNSUPPORTED);
		return await mkdtemp(join(temp, "mana-update-"));
	} catch {
		throw new Error(UNSUPPORTED);
	}
}

async function inspectCurrentInstall(npmRoot: string, runningEntry: string) {
	try {
		if (!isAbsolute(npmRoot) || basename(npmRoot) !== "node_modules" || /[\r\n\0]/.test(npmRoot)) {
			throw new Error(UNSUPPORTED);
		}
		const root = await realpath(npmRoot);
		// npm exec uses a local install in _npx; on Windows a project prefix can also look global.
		if (
			root.toLowerCase().split(sep).includes("_npx") ||
			existsSync(join(dirname(root), "package.json")) ||
			existsSync(join(root, ".bin", "mana")) ||
			existsSync(join(root, ".bin", "mana.cmd"))
		) {
			throw new Error(UNSUPPORTED);
		}
		const packageDir = join(root, PACKAGE_NAME);
		const { entrypoint, version } = await readInstall(packageDir);
		if (relative(entrypoint, await realpath(runningEntry)) !== "") throw new Error(UNSUPPORTED);
		await Promise.all([root, dirname(packageDir), packageDir].map((path) => access(path, constants.W_OK)));
		return { root, packageDir, version };
	} catch {
		throw new Error(UNSUPPORTED);
	}
}

async function readInstall(packageDir: string) {
	const manifestPath = join(packageDir, "package.json");
	// A global npm link into a checkout is not an install we can replace.
	if (relative(manifestPath, await realpath(manifestPath)) !== "") throw new Error(UNSUPPORTED);
	const manifest = JSON.parse(stripBom(await readFile(manifestPath, "utf8"))) as {
		name?: unknown;
		version?: unknown;
		bin?: { mana?: unknown };
	} | null;
	const bin = manifest?.bin?.mana;
	const version = exactVersion(manifest?.version);
	if (manifest?.name !== PACKAGE_NAME || !version || typeof bin !== "string" || !bin || isAbsolute(bin)) {
		throw new Error(UNSUPPORTED);
	}
	const binPath = resolve(packageDir, bin);
	if (!getCwdRelativePath(binPath, packageDir)) throw new Error(UNSUPPORTED);
	const entrypoint = await realpath(binPath);
	if (!getCwdRelativePath(entrypoint, packageDir) || !(await stat(entrypoint)).isFile()) throw new Error(UNSUPPORTED);
	return { version, entrypoint };
}

function exactVersion(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const version = parse(value);
	if (!version) return undefined;
	const build = version.build.length ? `+${version.build.join(".")}` : "";
	return value === `${version.version}${build}` ? value : undefined;
}

async function runCaptured(
	command: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	timeout: number,
	errorMessage: string,
): Promise<string> {
	try {
		return await new Promise<string>((resolveOutput, reject) => {
			const child = spawnProcess(command, args, {
				cwd,
				env,
				detached: process.platform !== "win32",
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const chunks: Buffer[] = [];
			let bytes = 0;
			const abort = () => {
				clearTimeout(timer);
				if (child.pid && child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
				child.stdout.destroy();
				child.stderr.destroy();
				reject(new Error(errorMessage));
			};
			const timer = setTimeout(abort, timeout);
			child.stdout.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > MAX_CHILD_OUTPUT_BYTES) abort();
				else chunks.push(chunk);
			});
			child.stderr.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > MAX_CHILD_OUTPUT_BYTES) abort();
			});
			child.once("error", abort);
			child.once("close", (code) => {
				clearTimeout(timer);
				if (code === 0) resolveOutput(Buffer.concat(chunks).toString("utf8").trim());
				else reject(new Error(errorMessage));
			});
		});
	} catch {
		// Never put npm output, argv, or paths in the UI error.
		throw new Error(errorMessage);
	}
}
