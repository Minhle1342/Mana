import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { CONTEXT_NOTE_PREFIX, CONTEXT_NOTE_SUFFIX, stripContextNoteFrame } from "../../src/core/messages.ts";
import {
	createHarness,
	getAssistantTexts,
	getMessageText,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

// Image processing omits images it cannot decode, so the fixture must be a real PNG.
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function framed(note: string): string {
	return `${CONTEXT_NOTE_PREFIX}${note}${CONTEXT_NOTE_SUFFIX}`;
}

async function createStreamingHarness(
	options: { extensionFactories?: HarnessOptions["extensionFactories"] } = {},
): Promise<{
	harness: Harness;
	releaseToolExecution: () => void;
	promptPromise: Promise<void>;
	waitForToolStart: Promise<void>;
}> {
	let releaseToolExecution: () => void = () => {};
	const toolRelease = new Promise<void>((resolve) => {
		releaseToolExecution = resolve;
	});
	const waitTool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for release",
		parameters: Type.Object({}),
		execute: async () => {
			await toolRelease;
			return {
				content: [{ type: "text", text: "released" }],
				details: {},
			};
		},
	};
	const harness = await createHarness({ tools: [waitTool], extensionFactories: options.extensionFactories });

	const waitForToolStart = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") {
				unsubscribe();
				resolve();
			}
		});
	});

	return {
		harness,
		releaseToolExecution: () => releaseToolExecution(),
		promptPromise: harness.session.prompt("start"),
		waitForToolStart,
	};
}

describe("AgentSession context notes", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	// Pins the wire format to the literal text, so a change to the framing constants fails here.
	it("frames a note with the documented <user_context> wrapper", () => {
		const note = framed("use the existing table name");

		expect(note.startsWith('<user_context sent_while_working="true">\n')).toBe(true);
		expect(note.endsWith("\n</user_context>")).toBe(true);
		expect(note).toContain("use the existing table name");
		expect(note).toContain("not a new request");
		expect(note).toContain("Do not cancel or replace the original task");
	});

	it("strips the frame for display, keeping only the note", () => {
		expect(stripContextNoteFrame(framed("use the existing table name"))).toBe("use the existing table name");
		expect(stripContextNoteFrame("plain prompt")).toBe("plain prompt");
	});

	it("delivers the context note after the in-flight tool result", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createStreamingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await waitForToolStart;
		await harness.session.prompt("the dev database", { streamingBehavior: "context" });
		releaseToolExecution();
		await promptPromise;

		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"user",
			"assistant",
		]);
		expect(getUserTexts(harness)).toEqual(["start", framed("the dev database")]);
	});

	it("reaches the model wrapped and keeps the original request", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createStreamingHarness();
		harnesses.push(harness);
		let modelUserTexts: string[] = [];
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				modelUserTexts = context.messages
					.filter((message) => message.role === "user")
					.map((message) => getMessageText(message));
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.prompt("the dev database", { streamingBehavior: "context" });
		releaseToolExecution();
		await promptPromise;

		expect(modelUserTexts).toEqual(["start", framed("the dev database")]);
	});

	// Regression: a note must not become a second run that replaces the original request.
	it("still completes the original request after a context note", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createStreamingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("finished the original request"),
		]);

		await waitForToolStart;
		await harness.session.prompt("the dev database", { streamingBehavior: "context" });
		releaseToolExecution();
		await promptPromise;

		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
		expect(harness.eventsOfType("agent_end")).toHaveLength(1);
		expect(getAssistantTexts(harness)).toEqual(["", "finished the original request"]);
	});

	it("reports the context delivery mode to input handlers", async () => {
		const observed: Array<string | undefined> = [];
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createStreamingHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						observed.push(event.streamingBehavior);
						return { action: "continue" };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await waitForToolStart;
		await harness.session.prompt("the dev database", { streamingBehavior: "context", source: "rpc" });
		releaseToolExecution();
		await promptPromise;

		expect(observed).toEqual([undefined, "context"]);
		expect(harness.session.getContextMessages()).toEqual([]);
	});

	it("lists the raw note in queue updates and clears it on delivery", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createStreamingHarness();
		harnesses.push(harness);
		const contextQueueUpdates: string[][] = [];
		harness.session.subscribe((event) => {
			if (event.type === "queue_update") contextQueueUpdates.push([...event.context]);
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await waitForToolStart;
		await harness.session.prompt("the dev database", { streamingBehavior: "context" });
		expect(harness.session.getContextMessages()).toEqual(["the dev database"]);
		releaseToolExecution();
		await promptPromise;

		expect(contextQueueUpdates).toEqual([["the dev database"], []]);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("restores context notes when the queue is cleared", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createStreamingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await waitForToolStart;
		await harness.session.prompt("the dev database", { streamingBehavior: "context" });
		expect(harness.session.pendingMessageCount).toBe(1);

		expect(harness.session.clearQueue()).toEqual({
			steering: [],
			followUp: [],
			context: ["the dev database"],
		});
		expect(harness.session.pendingMessageCount).toBe(0);

		releaseToolExecution();
		await promptPromise;

		expect(getUserTexts(harness)).toEqual(["start"]);
	});

	it("keeps the framed text and the image when the note carries one", async () => {
		const { harness, waitForToolStart, promptPromise, releaseToolExecution } = await createStreamingHarness();
		harnesses.push(harness);
		let sawImageAndFraming = false;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				const user = [...context.messages].reverse().find((message) => message.role === "user");
				sawImageAndFraming =
					user?.role === "user" &&
					typeof user.content !== "string" &&
					user.content.some((part) => part.type === "image") &&
					getMessageText(user) === framed("this screenshot");
				return fauxAssistantMessage("done");
			},
		]);

		await waitForToolStart;
		await harness.session.prompt("this screenshot", {
			images: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 }],
			streamingBehavior: "context",
		});
		releaseToolExecution();
		await promptPromise;

		expect(sawImageAndFraming).toBe(true);
		expect(harness.session.pendingMessageCount).toBe(0);
	});

	it("starts a normal run for an idle prompt with streamingBehavior context", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("hello", { streamingBehavior: "context" });

		expect(getUserTexts(harness)).toEqual(["hello"]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(1);
	});
});
