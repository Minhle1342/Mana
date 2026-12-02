import { Container, Text } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";

describe("chat viewport", () => {
	test("places temporary status below the editor and removes the row when it expires", () => {
		let active = true;
		const viewport = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Text("EDITOR"),
			subagents: { render: () => (active ? ["CHILDREN"] : []), invalidate: () => {} },
			footer: new Text("FOOTER"),
		});
		const lines = viewport.root.render(80).join("\n");
		expect(lines.indexOf("EDITOR")).toBeLessThan(lines.indexOf("CHILDREN"));
		expect(lines.indexOf("CHILDREN")).toBeLessThan(lines.indexOf("FOOTER"));
		active = false;
		expect(viewport.root.render(80).join("\n")).not.toContain("CHILDREN");
	});
	test("defaults the transcript scrollbar to auto and accepts overrides", () => {
		const automatic = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
		});
		const hidden = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
			scrollbar: "hidden",
		});

		expect(automatic.transcript.scrollbar).toBe("auto");
		expect(hidden.transcript.scrollbar).toBe("hidden");
	});
});
