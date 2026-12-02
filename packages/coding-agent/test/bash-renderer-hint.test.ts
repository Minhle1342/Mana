// The running shell tool block shows the shortcut that can background it.
import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { createShellRenderers } from "../src/core/tools/renderers/bash.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function renderBackgroundHint(isPartial: boolean): string {
	const component = createShellRenderers("$").renderResult!(
		{ content: [{ type: "text", text: "working" }], isError: false, details: undefined },
		{ expanded: false, isPartial },
		theme,
		{ state: {}, isPartial, showImages: false } as never,
	);
	return stripAnsi(component.render(80).join("\n"));
}

describe("shell tool background hint", () => {
	beforeAll(() => initTheme("dark"));

	afterEach(() => setKeybindings(new KeybindingsManager()));

	it("shows the shortcut at the bottom of the running command", () => {
		setKeybindings(new KeybindingsManager());
		const text = renderBackgroundHint(true);
		expect(text.trimEnd().split("\n").at(-1)).toBe("(alt+g to background)");
	});

	it("follows a remapped shortcut and hides it once the command finishes", () => {
		setKeybindings(new KeybindingsManager({ "app.bash.background": "ctrl+g" }));
		expect(renderBackgroundHint(true)).toContain("(ctrl+g to background)");
		expect(renderBackgroundHint(false)).not.toContain("to background");
	});
});
