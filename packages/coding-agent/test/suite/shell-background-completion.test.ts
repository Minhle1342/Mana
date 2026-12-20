import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import type { BashOperations } from "../../src/core/tools/bash.ts";
import * as tools from "../../src/core/tools/index.ts";
import { createHarness, getMessageText } from "./harness.ts";

const outputPath = "background-check.log";

async function createShellHarness(operations: BashOperations) {
	const createTools = tools.createAllToolDefinitions;
	const override = vi.spyOn(tools, "createAllToolDefinitions").mockImplementation((cwd, options) =>
		createTools(cwd, {
			...options,
			bash: { ...options?.bash, operations },
			powershell: { ...options?.powershell, operations },
		}),
	);
	try {
		return await createHarness({ initialActiveToolNames: ["bash", "powershell"] });
	} finally {
		override.mockRestore();
	}
}

it.each([true, false])("waits before settling only when requested (%s)", async (waitForResult) => {
	const job = Promise.withResolvers<number>();
	const attemptedFinal = Promise.withResolvers<void>();
	const harness = await createShellHarness({
		exec: async () => ({ exitCode: 0 }),
		startBackground: async () => ({ outputPath, completion: job.promise }),
	});
	let response = "";
	harness.setResponses([
		fauxAssistantMessage(
			fauxToolCall("bash", { command: "run check", background: true, wait_for_result: waitForResult }),
			{ stopReason: "toolUse" },
		),
		() => {
			attemptedFinal.resolve();
			return fauxAssistantMessage("answer before completion");
		},
		(context) => {
			response = context.messages.map(getMessageText).join("\n");
			return fauxAssistantMessage("answer after completion");
		},
	]);

	const run = harness.session.prompt("Run the check and report the result.");
	try {
		await attemptedFinal.promise;
		if (!waitForResult) await run;
		expect(harness.eventsOfType("agent_settled")).toHaveLength(waitForResult ? 0 : 1);
		job.resolve(7);
		if (waitForResult) {
			await run;
			expect(response).not.toContain("answer before completion");
		} else {
			await job.promise;
			expect(harness.faux.state.callCount).toBe(2);
			await harness.session.prompt("What finished?");
		}
		expect(response).toContain(`Background bash command completed (exit code 7). Log: ${outputPath}`);
		expect(harness.session.getLastAssistantText()).toBe("answer after completion");
	} finally {
		job.resolve(7);
		await run;
		harness.cleanup();
	}
});

it("delivers PowerShell completion after the current tool finishes", async () => {
	const job = Promise.withResolvers<number>();
	const started = Promise.withResolvers<void>();
	const foreground = Promise.withResolvers<{ exitCode: number }>();
	const harness = await createShellHarness({
		exec: async () => {
			started.resolve();
			return foreground.promise;
		},
		startBackground: async () => ({ outputPath, completion: job.promise }),
	});
	let response = "";
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("powershell", { command: "run check", background: true }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(fauxToolCall("powershell", { command: "do other work" }), { stopReason: "toolUse" }),
		(context) => {
			response = context.messages.map(getMessageText).join("\n");
			return fauxAssistantMessage("done");
		},
	]);

	const run = harness.session.prompt("Run the check and continue working.");
	try {
		await started.promise;
		job.resolve(0);
		await job.promise;
		expect(harness.faux.state.callCount).toBe(2);
		foreground.resolve({ exitCode: 0 });
		await run;
		expect(response).toContain(`Background powershell command completed (exit code 0). Log: ${outputPath}`);
	} finally {
		job.resolve(0);
		foreground.resolve({ exitCode: 0 });
		await run;
		harness.cleanup();
	}
});
