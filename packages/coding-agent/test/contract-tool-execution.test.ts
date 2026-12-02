import {
	Container,
	resetCapabilitiesCache,
	setCapabilities,
	Text,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ContractToolExecutionComponent } from "../src/modes/interactive/components/contract-tool-execution.ts";
import { ToolContract } from "../src/modes/interactive/components/tool-contract.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const mouse: TuiMouseEvent = {
	type: "click",
	button: "left",
	x: 2,
	y: 0,
	screenX: 2,
	screenY: 0,
	width: 120,
	height: 1,
	shift: false,
	alt: false,
	ctrl: false,
};

describe("contract tool execution", () => {
	beforeAll(() => initTheme("dark"));
	afterEach(() => resetCapabilitiesCache());

	it("suppresses inline image output while hidden and restores it when opened", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const component = new ContractToolExecutionComponent(
			"image",
			"image-call",
			{},
			{},
			undefined,
			{ requestRender() {} } as unknown as TUI,
			process.cwd(),
		);
		component.updateResult({
			content: [
				{
					type: "image",
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLFkAAAAASUVORK5CYII=",
				},
			],
			isError: false,
		});
		component.setContractHidden(true);
		expect(component.render(120)).toEqual([]);
		component.setContractHidden(false);
		expect(component.render(120).join("\n")).toContain("\x1b_G");
	});

	it("keeps the usual preview when contract is off and expands only on override", () => {
		const chat = new Container();
		const state = new ToolContract(chat, () => {}, true, false, 1);
		const component = new ContractToolExecutionComponent(
			"sample",
			"sample-call",
			{},
			{},
			{
				renderCall: () => new Text("CALL", 0, 0),
				renderResult: (_result, { expanded }) => new Text(expanded ? "FULL_OUTPUT" : "PREVIEW", 0, 0),
			},
			{ requestRender() {} } as unknown as TUI,
			process.cwd(),
		);
		component.updateResult({ content: [], isError: false });
		state.add("sample-call", "sample", component);
		state.setView(false, false);
		expect(stripAnsi(chat.render(120).join("\n"))).toContain("PREVIEW");
		state.setView(false, true);
		expect(stripAnsi(chat.render(120).join("\n"))).toContain("FULL_OUTPUT");
		state.setView(false, false);
		expect(stripAnsi(chat.render(120).join("\n"))).not.toContain("FULL_OUTPUT");
	});

	it.each(["default", "self"] as const)("preserves live renderer state and output for %s shells", (renderShell) => {
		const states: unknown[] = [];
		const component = new ContractToolExecutionComponent(
			"test",
			"one",
			{},
			{ showImages: false },
			{
				renderShell,
				renderCall: (_args, _theme, context) => {
					states.push(context.state);
					return new Text("CALL", 0, 0);
				},
				renderResult: (result) =>
					new Text(
						result.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join(""),
						0,
						0,
					),
			},
			{ requestRender: vi.fn() } as unknown as TUI,
			process.cwd(),
		);
		component.setContractHidden(true);
		component.updateResult({ content: [{ type: "text", text: "PARTIAL" }], isError: false }, true);
		expect(component.render(120)).toEqual([]);
		expect(component.handleMouse(mouse)).toBeUndefined();
		component.setOutputPad(0);
		component.setImageWidthCells(80);
		component.setContractHidden(false);
		expect(stripAnsi(component.render(120).join("\n"))).toContain("PARTIAL");
		expect(new Set(states).size).toBe(1);
		component.updateResult({ content: [{ type: "text", text: "FINAL" }], isError: true });
		expect(stripAnsi(component.render(120).join("\n"))).toContain("FINAL");
	});

	it("resets counts after each summary while preserving earlier snapshots", () => {
		const chat = new Container();
		const state = new ToolContract(chat, () => {}, true, false, 1);
		const create = (id: string) =>
			new ContractToolExecutionComponent(
				"read",
				id,
				{},
				{},
				undefined,
				{ requestRender() {} } as unknown as TUI,
				process.cwd(),
			);
		const one = create("one");
		one.updateResult({ content: [{ type: "text", text: "FILE_ONE" }], isError: false });
		state.add("one", "read", one);
		const first = state.summary()!;
		expect(state.summary()).toBeUndefined();
		chat.children.unshift(first);
		expect(stripAnsi(chat.render(120).join("\n"))).toBe(" read a file");
		chat.handleMouse(mouse);
		expect(stripAnsi(chat.render(120).join("\n"))).toContain("FILE_ONE");
		state.setView(true, true);
		state.setView(true, false);
		expect(stripAnsi(chat.render(120).join("\n"))).toContain("FILE_ONE");
		state.add("two", "read", create("two"));
		expect(stripAnsi(first.render(120).join("\n"))).toBe(" Click again to contract!");
		expect(stripAnsi(state.summary()!.render(120).join("\n"))).toBe(" read a file");
		expect(state.summary()).toBeUndefined();
		state.clear();
		chat.clear();
		expect(state.get("one")).toBeUndefined();
		expect(state.summary()).toBeUndefined();
		expect(chat.render(120)).toEqual([]);
		state.resetGroups();
		state.add("three", "read", create("three"));
		expect(stripAnsi(state.summary()!.render(120).join("\n"))).toBe(" read a file");
	});

	it.each(["live", "replay", "same task"] as const)(
		"isolates summary clicks during %s rendering and rebuilds",
		(mode) => {
			const chat = new Container();
			const state = new ToolContract(chat, () => {}, true, false, 1);
			const add = (id: string, name = "read") => {
				const component = new ContractToolExecutionComponent(
					name,
					id,
					{},
					{},
					undefined,
					{ requestRender() {} } as unknown as TUI,
					process.cwd(),
				);
				component.updateResult({ content: [{ type: "text", text: id }], isError: false });
				state.add(id, name, component);
				return component;
			};
			const first = add("FIRST");
			add("COMMAND", "bash");
			const earlier = state.summary()!;
			if (mode === "live") state.startUserTurn();
			else if (mode === "replay") state.resetCounts();
			const second = add("SECOND");
			const later = state.summary()!;
			earlier.render(120);
			later.render(120);
			later.handleMouse(mouse);
			expect(second.render(120).join("\n")).toContain("SECOND");
			expect(first.render(120)).toEqual([]);
			earlier.handleMouse(mouse);
			expect(first.render(120).join("\n")).toContain("FIRST");
			expect(second.render(120).join("\n")).toContain("SECOND");
			expect(state.get("COMMAND")!.render(120)).toEqual([]);
			later.handleMouse(mouse);
			expect(second.render(120)).toEqual([]);
			expect(first.render(120).join("\n")).toContain("FIRST");
			state.setView(true, true);
			expect(second.render(120).join("\n")).toContain("SECOND");
			state.setView(true, false);
			expect(second.render(120)).toEqual([]);
			expect(first.render(120).join("\n")).toContain("FIRST");
			state.clear();
			chat.clear();
			const rebuiltFirst = add("FIRST");
			add("COMMAND", "bash");
			state.resetCounts();
			const rebuiltSecond = add("SECOND");
			state.pruneGroups();
			expect(rebuiltFirst.render(120).join("\n")).toContain("FIRST");
			expect(rebuiltSecond.render(120)).toEqual([]);
			const rebuiltSummary = state.summary()!;
			rebuiltSummary.render(120);
			rebuiltSummary.handleMouse(mouse);
			expect(rebuiltSecond.render(120).join("\n")).toContain("SECOND");
			expect(rebuiltFirst.render(120).join("\n")).toContain("FIRST");
		},
	);

	it("restarts the count and closes every group at a new user turn", () => {
		const chat = new Container();
		const state = new ToolContract(chat, () => {}, true, false, 1);
		const create = (id: string) =>
			new ContractToolExecutionComponent(
				"read",
				id,
				{},
				{},
				undefined,
				{ requestRender() {} } as unknown as TUI,
				process.cwd(),
			);
		const one = create("one");
		one.updateResult({ content: [{ type: "text", text: "FILE_ONE" }], isError: false });
		state.add("one", "read", one);
		const earlier = state.summary()!;
		chat.children.unshift(earlier);
		chat.handleMouse(mouse);
		expect(stripAnsi(chat.render(120).join("\n"))).toContain("FILE_ONE");
		state.startUserTurn();
		expect(stripAnsi(chat.render(120).join("\n"))).not.toContain("FILE_ONE");
		expect(state.summary()).toBeUndefined();
		state.add("two", "read", create("two"));
		expect(stripAnsi(state.summary()!.render(120).join("\n"))).toBe(" read a file");
		expect(stripAnsi(earlier.render(120).join("\n"))).toBe(" read a file");
	});
});
