import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { spawnProcess } from "../src/utils/child-process.ts";
import { restartMana } from "../src/utils/mana-restart.ts";

vi.mock("../src/utils/child-process.ts", () => ({ spawnProcess: vi.fn() }));

afterEach(() => vi.resetAllMocks());

function mockChild(run: (child: EventEmitter) => void): ReturnType<typeof spawnProcess> {
	const child = new EventEmitter();
	queueMicrotask(() => run(child));
	// Only the child process event surface is used by the supervisor.
	return child as ReturnType<typeof spawnProcess>;
}

it("reuses one parent and the verified entrypoint for consecutive restarts", async () => {
	vi.mocked(spawnProcess)
		.mockImplementationOnce(() =>
			mockChild((child) => {
				child.emit("message", { type: "mana-restart", args: ["--session", "session 2"], cwd: "workspace 2" });
				child.emit("close", 0);
			}),
		)
		.mockImplementationOnce(() => mockChild((child) => child.emit("close", 7)));

	await expect(restartMana("installed/cli.js", ["--no-session"], "workspace 1")).resolves.toBe(7);
	expect(spawnProcess).toHaveBeenNthCalledWith(
		1,
		process.execPath,
		["installed/cli.js", "--no-session"],
		expect.objectContaining({ cwd: "workspace 1", stdio: ["inherit", "inherit", "inherit", "ipc"] }),
	);
	expect(spawnProcess).toHaveBeenNthCalledWith(
		2,
		process.execPath,
		["installed/cli.js", "--session", "session 2"],
		expect.objectContaining({ cwd: "workspace 2" }),
	);
});

it("reports a relaunch spawn failure instead of starting another process", async () => {
	vi.mocked(spawnProcess).mockImplementationOnce(() =>
		mockChild((child) => child.emit("error", new Error("spawn failed"))),
	);
	await expect(restartMana("installed/cli.js", [], "workspace")).rejects.toThrow("spawn failed");
	expect(spawnProcess).toHaveBeenCalledOnce();
});
