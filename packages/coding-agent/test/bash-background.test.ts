import { readFile, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
	type BashBackgroundOutcome,
	type BashOperations,
	createBashBackgroundController,
	createBashTool,
	createBashToolDefinition,
	createLocalShellOperations,
} from "../src/core/tools/bash.ts";
import { createPowerShellTool } from "../src/core/tools/powershell.ts";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

/**
 * The WriteStream opens the temp file before it flushes queued writes, so a file can exist
 * while still being empty. Poll the content, not the file.
 */
async function waitForContent(path: string, expected: string): Promise<string> {
	for (let waited = 0; waited < 2000; waited += 10) {
		const content = await readFile(path, "utf-8").catch(() => "");
		if (content.includes(expected)) return content;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return await readFile(path, "utf-8").catch(() => "");
}

/** Fake backend that honors detach: returns a detached result and lets the test finish the child later. */
function createDetachableOperations() {
	let emit: ((data: Buffer) => void) | undefined;
	let finish: (() => void) | undefined;
	const operations: BashOperations = {
		exec: async (_command, _cwd, { onData, detach }) => {
			emit = onData;
			onData(Buffer.from("before\n"));
			const completion = new Promise<{ exitCode: number | null }>((resolve) => {
				finish = () => resolve({ exitCode: 0 });
			});
			// This fake backend requires the detach option, like the local backend.
			const detached = await Promise.race([detach!.then(() => true), completion.then(() => false)]);
			if (!detached) {
				return await completion;
			}
			return { exitCode: null, detached: true, completion };
		},
	};
	return {
		operations,
		/** Output written after the tool already returned, as a real detached child would. */
		emitAfterDetach: (data: Buffer) => emit?.(data),
		finishChild: () => finish?.(),
	};
}

/** Fake backend that ignores backgrounding entirely, as custom remote operations would. */
function createPlainOperations(options: { block: () => void }): BashOperations {
	return {
		exec: async (_command, _cwd, { onData }) => {
			onData(Buffer.from("plain\n"));
			options.block();
			return { exitCode: 0 };
		},
	};
}

describe("shell tool background parameter", () => {
	const cases = [
		{
			name: "bash",
			createTool: () =>
				createBashTool(process.cwd(), {
					operations: createLocalShellOperations("test shell", () => ({ shell: process.execPath, args: ["-e"] })),
				}),
			command: `setTimeout(() => { console.log('stdout'); console.error('stderr'); }, 600)`,
		},
		{
			name: "powershell",
			createTool: () => createPowerShellTool(process.cwd()),
			command: `Start-Sleep -Milliseconds 600; Write-Output 'stdout'; [Console]::Error.WriteLine('stderr')`,
		},
	];
	for (const { name, createTool, command } of cases) {
		it.skipIf(name === "powershell" && process.platform !== "win32")(
			`returns before ${name} completes and writes both streams to the log without a controller`,
			async () => {
				const result = await createTool().execute("bg", { command, background: true });
				const path = result.details?.fullOutputPath;
				if (!path) throw new Error(`Missing background log: ${textOf(result)}`);
				try {
					expect(textOf(result)).toContain(path);
					expect(result.structuredContent).toEqual({ background: true, full_output_path: path });
					expect(await readFile(path, "utf-8")).toBe("");
					await expect.poll(() => readFile(path, "utf-8"), { timeout: 5000 }).toMatch(/stdout[\s\S]*stderr/);
				} finally {
					await rm(path, { force: true });
				}
			},
		);
	}

	it("delivers a bounded output preview once and preserves the full log and exit code", async () => {
		const background = createBashBackgroundController();
		const tool = createBashTool(process.cwd(), {
			background,
			operations: createLocalShellOperations("test shell", () => ({ shell: process.execPath, args: ["-e"] })),
		});
		const result = await tool.execute("preview", {
			command: `console.log('first' + 'x'.repeat(12000)); console.log('last'); process.exitCode = 7`,
			background: true,
			wait_for_result: true,
		});
		const path = result.details!.fullOutputPath!;
		try {
			await Promise.all(background.requiredResults());
			const [notice] = background.takeCompleted();
			expect(notice).toContain(`exit code 7). Log: ${path}`);
			expect(notice).toContain("[earlier output omitted]");
			expect(notice).toMatch(/last$/);
			expect(notice).not.toContain("first");
			expect(background.takeCompleted()).toEqual([]);
			expect(await readFile(path, "utf8")).toContain("first");
		} finally {
			await rm(path, { force: true });
		}
	});

	it("rejects timeouts and unsupported backends instead of running the command in the foreground", async () => {
		const tool = createBashTool(process.cwd(), {
			operations: createPlainOperations({ block: () => expect.unreachable("command must not run") }),
		});
		const args = { command: "x", background: true };
		await expect(tool.execute("bg", { ...args, timeout: 1 })).rejects.toThrow(
			"timeout cannot be used with background: true",
		);
		await expect(tool.execute("bg", args)).rejects.toThrow("does not support starting commands in the background");
	});
});

describe("bash tool backgrounding", () => {
	it("returns immediately with a real output path when detached", async () => {
		const controller = createBashBackgroundController();
		const child = createDetachableOperations();
		const tool = createBashToolDefinition(process.cwd(), {
			operations: child.operations,
			exposeSessionEnvironment: false,
			background: controller,
		});

		const execute = tool.execute("bg-1", { command: "x" }, undefined, undefined, {} as never);
		const request = controller.request();
		const result = await execute;

		const text = textOf(result);
		expect(text).toContain("detached");
		const path = text.match(/written to (\S+?\.log)/)?.[1];
		expect(path).toBeTruthy();
		const contents = await waitForContent(path!, "before\n");
		expect(contents).toBe("before\n");
		const outcome = await request;
		expect(outcome).toEqual({ status: "detached", outputPath: path });
		// The slot was released: a second request finds no running command.
		expect(await controller.request()).toEqual({ status: "no-command" });
	});

	it("keeps writing post-detach output to the file until the child completes", async () => {
		const controller = createBashBackgroundController();
		const child = createDetachableOperations();
		const tool = createBashToolDefinition(process.cwd(), {
			operations: child.operations,
			exposeSessionEnvironment: false,
			background: controller,
		});

		const execute = tool.execute("bg-2", { command: "x" }, undefined, undefined, {} as never);
		const request = controller.request();
		const result = await execute;
		const path = textOf(result).match(/written to (\S+?\.log)/)?.[1];
		expect(path).toBeTruthy();

		child.emitAfterDetach(Buffer.from("after-detach\n"));
		child.finishChild();
		const outcome = (await request) as Extract<BashBackgroundOutcome, { status: "detached" }>;
		expect(outcome.status).toBe("detached");

		expect(await waitForContent(path!, "after-detach\n")).toBe("before\nafter-detach\n");
	});

	it("stops reporting output updates once the command is detached", async () => {
		const controller = createBashBackgroundController();
		const child = createDetachableOperations();
		const tool = createBashToolDefinition(process.cwd(), {
			operations: child.operations,
			exposeSessionEnvironment: false,
			background: controller,
		});

		const updates: string[] = [];
		const execute = tool.execute(
			"bg-updates",
			{ command: "x" },
			undefined,
			(partial) => {
				updates.push(textOf(partial as { content: Array<{ type: string; text?: string }> }));
			},
			{} as never,
		);
		const request = controller.request();
		const result = await execute;
		const updatesAtDetach = updates.length;

		// The agent loop has already dropped the update sink, so the tool must not keep snapshotting output.
		child.emitAfterDetach(Buffer.from("after-detach\n"));
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(updates.length).toBe(updatesAtDetach);

		child.finishChild();
		expect((await request).status).toBe("detached");
		expect(textOf(result)).toContain("detached");
	});

	it("reports an unsupported backend when the request arrives but the command finishes normally", async () => {
		const controller = createBashBackgroundController();
		let release: (() => void) | undefined;
		const operations = createPlainOperations({
			block: () =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		});
		const tool = createBashToolDefinition(process.cwd(), {
			operations,
			exposeSessionEnvironment: false,
			background: controller,
		});

		const execute = tool.execute("bg-3", { command: "x" }, undefined, undefined, {} as never);
		const request = controller.request();
		release?.();
		const result = await execute;
		expect(textOf(result)).toContain("plain");
		expect(await request).toEqual({ status: "unsupported" });
		// Released after the outcome: the next request finds no running command.
		expect(await controller.request()).toEqual({ status: "no-command" });
	});

	it("releases the slot when the command finishes without a background request", async () => {
		const controller = createBashBackgroundController();
		let release: (() => void) | undefined;
		const operations = createPlainOperations({
			block: () =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		});
		const tool = createBashToolDefinition(process.cwd(), {
			operations,
			exposeSessionEnvironment: false,
			background: controller,
		});

		const execute = tool.execute("bg-4", { command: "x" }, undefined, undefined, {} as never);
		await new Promise((resolve) => setTimeout(resolve, 10));
		release?.();
		await execute;
		// The slot is free again; the next request finds nothing running.
		expect(await controller.request()).toEqual({ status: "no-command" });
	});

	it("ignores registrations while suspended, so a side run leaves the slot on the current command", async () => {
		const controller = createBashBackgroundController();
		const current = controller.register();

		await controller.suspend(async () => {
			const nested = controller.register();
			expect(nested.requested()).toBe(false);
			// Settling the suspended handle must not release the command the user is watching.
			nested.settle({ status: "settled" });
		});

		const outcome = controller.request();
		current.settle({ status: "unsupported" });
		expect(await outcome).toEqual({ status: "unsupported" });
	});
});
