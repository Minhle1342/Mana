import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, type UserMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import imageAttachments from "../../../.pi/packages/personal-tools/extensions/image-attachments/index.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, createTestUiContext } from "./suite/harness.ts";

it("attaches images on send without a preview and only compacts the transcript display", async () => {
	initTheme("dark");
	const harness = await createHarness({
		models: [{ id: "vision", input: ["text", "image"], inputLimits: { images: { resize: { maxWidth: 1 } } } }],
		extensionFactories: [imageAttachments],
	});
	try {
		const { session, sessionManager, tempDir } = harness;
		await session.bindExtensions({ uiContext: createTestUiContext({ setWidget: () => expect.unreachable() }) });
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		writeFileSync(join(tempDir, "one image.png"), Buffer.from(data, "base64"));
		const largerPng =
			"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGNoAAMGCAUAKg4GARWeQtcAAAAASUVORK5CYII=";
		writeFileSync(join(tempDir, "two.png"), Buffer.from(largerPng, "base64"));
		const text = 'Compare "one image.png", two.png and two.png. Also missing.png.';
		harness.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		await session.prompt(text);

		const entry = sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		const hint = "original 2x2, displayed at 1x1";
		expect(entry?.type === "message" && entry.message.role === "user" && entry.message.content).toEqual([
			{ type: "text", text: expect.stringContaining(`${text}\n\n[Image: ${hint}`) },
			{ type: "image", mimeType: "image/png", data },
			expect.objectContaining({ type: "image" }),
		]);
		const first = session.state.messages.find((message) => message.role === "user")!;
		const render = (message: UserMessage) => {
			const markdown =
				typeof message.content === "string"
					? message.content
					: message.content.find((part) => part.type === "text")!.text;
			const component = new UserMessageComponent(
				markdown,
				undefined,
				1,
				session.extensionRunner.getMarkdownTransformers(),
				undefined,
				undefined,
				undefined,
				message.timestamp,
			);
			return stripAnsi(component.render(120).join("\n"));
		};
		const labels = "Compare [Image #1], [Image #2] and [Image #2]. Also missing.png.";
		expect(render(first)).toContain(labels);
		rmSync(join(tempDir, "one image.png"));
		rmSync(join(tempDir, "two.png"));
		await session.prompt(text);
		const second = session.state.messages.findLast((message) => message.role === "user")!;
		expect(second.content).toEqual([{ type: "text", text }]);
		expect(render(second)).toContain(text);
		await session.reload();
		expect(render(first)).toContain(labels);
		expect(render(first)).toContain(hint);
		expect(render(second)).toContain(text);
	} finally {
		harness.cleanup();
	}
});
