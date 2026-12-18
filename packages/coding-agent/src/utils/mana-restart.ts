import { spawnProcess } from "./child-process.ts";

const RESTART_SUPERVISOR = "PI_MANA_RESTART_SUPERVISED";

/** Relaunch in the same terminal after graceful shutdown, with one waiting parent across restarts. */
export async function restartMana(entrypoint: string, args: string[], cwd: string): Promise<number> {
	const request = { type: "mana-restart", args, cwd };
	const send = process.send?.bind(process);
	if (process.env[RESTART_SUPERVISOR] === "1" && process.connected && send) {
		await new Promise<void>((resolve, reject) => {
			send(request, (error) => (error ? reject(error) : resolve()));
		});
		return 0;
	}

	const env: NodeJS.ProcessEnv = { ...process.env, [RESTART_SUPERVISOR]: "1" };
	delete env.PI_PACKAGE_DIR;
	let next: typeof request | undefined = request;
	while (next) {
		const current = next;
		next = undefined;
		const code = await new Promise<number>((resolve, reject) => {
			const child = spawnProcess(process.execPath, [entrypoint, ...current.args], {
				cwd: current.cwd,
				env,
				stdio: ["inherit", "inherit", "inherit", "ipc"],
			});
			child.on("message", (message: unknown) => {
				if (isRestartRequest(message)) next = message;
			});
			child.once("error", reject);
			child.once("close", (status) => resolve(status ?? 1));
		});
		if (code !== 0 || !next) return code;
	}
	return 0;
}

function isRestartRequest(value: unknown): value is { type: string; args: string[]; cwd: string } {
	return (
		!!value &&
		typeof value === "object" &&
		"type" in value &&
		value.type === "mana-restart" &&
		"cwd" in value &&
		typeof value.cwd === "string" &&
		"args" in value &&
		Array.isArray(value.args) &&
		value.args.every((arg) => typeof arg === "string")
	);
}
