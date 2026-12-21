import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

let harness: Harness;
beforeEach(async () => {
	harness = await createHarness({
		settings: { codemode: { enabled: true, mode: "only" } },
		initialActiveToolNames: ["codemode", "read", "grep", "find", "bash", "powershell"],
		extensionFactories: [createCodemodeExtension()],
	});
});
afterEach(() => harness.cleanup());

it("lets a Codemode script search the working tree and read current and historical declarations", async () => {
	const cwd = harness.tempDir;
	const git = (...args: string[]) => execFileSync("git", args, { cwd });
	git("init", "-q");
	writeFileSync(join(cwd, "sample.ts"), "export const value = 1;");
	git("add", "sample.ts");
	git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "fixture");
	writeFileSync(join(cwd, "sample.ts"), "export const value = 2;");
	const code = `
		const { paths } = await tools.find({ pattern: "*.ts" });
		const { files } = await tools.grep({ path: paths[0], pattern: "value" });
		const { path, lines } = files[0];
		return [path, lines[0].line, lines[0].match, await tools.read({path, symbols: ["value"]}), await tools.read({path, symbol: "value", ref: "HEAD"})];`;
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("Compare the value");
	const result = getToolResult(harness, "codemode");
	expect(result.isError, getMessageText(result)).toBe(false);
	expect(getMessageText(result)).toContain(
		JSON.stringify([
			"sample.ts",
			1,
			true,
			"[value, lines 1-1]\nexport const value = 2;",
			"[value, lines 1-1]\nexport const value = 1;",
		]),
	);
});

it.each(process.platform === "win32" ? ["bash", "powershell"] : ["bash"])(
	"waits for required %s work launched through Codemode and sends its output to the assistant",
	async (shell) => {
		const delay = shell === "bash" ? "sleep 0.5" : "Start-Sleep -Milliseconds 500";
		const code = `return (await tools.${shell}({command: "${delay}; echo preview-from-job; exit 7", background: true, wait_for_result: true})).full_output_path;`;
		let request = "";
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			(context) => {
				request = context.messages.map(getMessageText).join("\n");
				return fauxAssistantMessage("early");
			},
			(context) => {
				request = context.messages.map(getMessageText).join("\n");
				return fauxAssistantMessage("finished");
			},
		]);
		await harness.session.prompt("Run a background check and verify its output");
		const result = getToolResult(harness, "codemode");
		expect(result.isError, getMessageText(result)).toBe(false);
		const path = getMessageText(result).trim().split("\n").at(-1)!;
		try {
			expect(request).toContain(`Background ${shell} command completed (exit code 7). Log: ${path}`);
			expect(request).toContain("\npreview-from-job");
		} finally {
			if (path.endsWith(".log")) rmSync(path, { force: true });
		}
	},
);
