// Cooperative batch ownership and retained detached Git checkouts for subagents.
import { execFile } from "node:child_process";
import { mkdtemp, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

export type SubagentWorkspace = {
	root: string;
	cwd: string;
	baseCommit: string;
	ownedFiles: readonly string[];
};

export type WorkspaceIdentity = Omit<SubagentWorkspace, "ownedFiles"> & {
	ownedFiles: string[];
	gitDir: string;
	directoryId: string;
};

const exec = promisify(execFile);
const windowsDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu;

/** Reject ambiguous file declarations and overlapping ownership within one concurrent batch. */
export function validateSubagentOwnership(requests: readonly { ownedFiles?: readonly string[] }[]): void {
	const claimed: string[] = [];
	for (const { ownedFiles } of requests) {
		if (ownedFiles === undefined) continue;
		if (!ownedFiles.length) throw new Error("ownedFiles must list at least one repository-relative file");
		for (const file of ownedFiles) {
			const parts = file.split("/");
			if (
				parts.some(
					(part) =>
						!part ||
						/[\\:\x00-\x1f\x7f<>"|?*~]|[ .]$/u.test(part) ||
						part.toLowerCase() === ".git" ||
						windowsDevice.test(part),
				)
			) {
				throw new Error(
					`Invalid owned file: ${JSON.stringify(file)}; use literal repository-relative paths with / separators`,
				);
			}
			const key = file.normalize("NFC").toUpperCase();
			if (claimed.some((other) => other === key || other.startsWith(`${key}/`) || key.startsWith(`${other}/`))) {
				throw new Error(`Overlapping owned file: ${file}`);
			}
			claimed.push(key);
		}
	}
}

/** Isolated subprocesses must not inherit Git repository, index or config overrides. */
export function subagentWorkspaceEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
}

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
	const { stdout } = await exec("git", args, { cwd, env: subagentWorkspaceEnv(), windowsHide: true, signal });
	return stdout.replace(/\r?\n$/, "");
}

function outside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
}

async function directoryId(path: string): Promise<string> {
	const { dev, ino } = await stat(path, { bigint: true });
	return `${dev}:${ino}`;
}

/** Check out committed HEAD, retaining any allocation even when checkout or nested cwd setup fails. */
export async function createSubagentWorkspace(
	cwd: string,
	ownedFiles: readonly string[],
	signal?: AbortSignal,
): Promise<WorkspaceIdentity> {
	signal?.throwIfAborted();
	const original = await realpath(cwd);
	const source = await realpath(await git(original, ["rev-parse", "--show-toplevel"], signal));
	if (outside(source, original)) throw new Error(`Working directory is outside the Git checkout: ${original}`);
	const baseCommit = await git(source, ["rev-parse", "--verify", "HEAD^{commit}"], signal);
	const temp = await realpath(tmpdir());
	if (!outside(source, temp)) throw new Error(`Temporary directory must be outside the checkout: ${temp}`);
	signal?.throwIfAborted();
	const allocation = await mkdtemp(join(temp, "pi-subagent-worktree-"));
	const root = join(allocation, "checkout");
	const noHooks = ["-c", `core.hooksPath=${join(allocation, "hooks")}`];
	try {
		// Finish shared registration before allowing cancellation of the private checkout.
		signal?.throwIfAborted();
		await git(source, [...noHooks, "worktree", "add", "--detach", "--no-checkout", "--", root, baseCommit]);
		signal?.throwIfAborted();
		await git(root, [...noHooks, "read-tree", "-m", "-u", baseCommit], signal);
		signal?.throwIfAborted();
		const childCwd = join(root, relative(source, original));
		if ((await realpath(childCwd)) !== childCwd || !(await stat(childCwd)).isDirectory()) {
			throw new Error(`Nested working directory is not a directory in the checkout: ${childCwd}`);
		}
		const gitDir = await git(root, ["rev-parse", "--absolute-git-dir"], signal);
		const identity = await directoryId(root);
		signal?.throwIfAborted();
		return { root, cwd: childCwd, baseCommit, ownedFiles: [...ownedFiles], gitDir, directoryId: identity };
	} catch (error) {
		const cause = signal?.aborted ? signal.reason : error;
		throw new Error(`Workspace setup failed; allocation retained at ${allocation} (checkout: ${root}): ${cause}`, {
			cause,
		});
	}
}

/** Verify a persisted checkout without requiring HEAD to remain at its original commit. */
export async function verifySubagentWorkspace(workspace: Omit<WorkspaceIdentity, "ownedFiles">): Promise<void> {
	try {
		if (
			(await directoryId(workspace.root)) !== workspace.directoryId ||
			(await realpath(workspace.cwd)) !== workspace.cwd ||
			!(await stat(workspace.cwd)).isDirectory() ||
			(await git(workspace.cwd, ["rev-parse", "--absolute-git-dir"])) !== workspace.gitDir
		) {
			throw new Error("Checkout identity changed");
		}
	} catch (error) {
		throw new Error(`Isolated workspace is missing or replaced: ${workspace.cwd}: ${error}`, { cause: error });
	}
}

/** Give the child its assignment without changing the parent's task text or the chain's answer substitution. */
export function workspaceTask(task: string, { ownedFiles }: SubagentWorkspace): string {
	return `${task}\n\nThis is a private Git worktree. Only modify these assigned repository-root-relative files: ${JSON.stringify(ownedFiles)}.`;
}
