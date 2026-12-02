// The TUI transcript component: a render whose callbacks (onTop, onMissingAnchor, onVisibleGap) sync the transcript
// synchronously (store change -> runtime.changed() -> sync) must finish on the views it rendered.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { type EntryId, type EntryRecord, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { ScrollView, stripTerminalSequences } from "@earendil-works/pi-tui";
import { builtinToolSummaries } from "../../src/runtime/tool-summary.ts";
import { ToolSummaryComponent } from "../../src/tui/components/tool-summary.ts";
import { TranscriptView } from "../../src/tui/components/transcript.ts";
import { ThemeRef } from "../../src/tui/theme/ref.ts";
import { BUILTIN_THEMES, createTheme } from "../../src/tui/theme/theme.ts";
import { buildTranscript } from "../../src/web/transcript.ts";
import { wholeView } from "../fixtures/whole-view.ts";

const user = (id: number): EntryRecord =>
	({
		id: id as EntryId,
		conversationId: ROOT_CONVERSATION_ID,
		kind: "pi.user",
		model: [{ role: "user", content: `message ${id}`, timestamp: id }],
	}) as EntryRecord;
const transcriptOf = (ids: number[]) =>
	buildTranscript(
		wholeView({
			conversation: { id: ROOT_CONVERSATION_ID } as Parameters<typeof wholeView>[0]["conversation"],
			entries: ids.map(user),
			docs: {},
		}),
	);

test("a render whose onTop syncs a longer transcript does not crash", () => {
	const view = new TranscriptView(
		{
			theme: new ThemeRef(createTheme(BUILTIN_THEMES.dark!, "truecolor")),
			keyText: () => "ctrl+o",
			requestRender: () => {},
			cwd: "/work",
			markdownTransformers: [],
			toolRenderers: () => undefined,
			toolSummaries: new Map(),
			entryRenderers: new Map(),
		},
		{ expanded: false, showThinking: false, contract: true, openGroups: new Set() },
	);
	const scroll = new ScrollView(view, { follow: "end" });
	view.attach(scroll);
	view.sync(transcriptOf([1]));
	// Everything fits: the viewport is at the top, so render asks for older history.
	scroll.updateLayout(1, 40, () => {});
	let synced = false;
	view.onTop = () => {
		if (synced) return;
		synced = true;
		// As `loadEarlier` does through the store and runtime listeners, before the render returns.
		view.sync(transcriptOf([1, 2, 3, 4]));
	};
	view.render(80);
	assert.equal(synced, true);
	assert.match(view.render(80).join("\n"), /message 4/);
});

const plain = (lines: readonly string[]): string =>
	lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const entry = (id: number, record: Omit<EntryRecord, "id" | "conversationId">): EntryRecord =>
	({ id: id as EntryId, conversationId: ROOT_CONVERSATION_ID, ...record }) as EntryRecord;
const assistant: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "considering" },
		{ type: "text", text: "done" },
		{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } },
		{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm run check" } },
		{ type: "toolCall", id: "t3", name: "read", arguments: { path: "/work/src/a.ts" } },
	],
	api: "openai-completions",
	provider: "faux",
	model: "faux-1",
	stopReason: "toolUse",
	timestamp: 2,
	usage,
};
const result = (id: number, toolCallId: string, name: string, text: string): EntryRecord =>
	entry(id, {
		kind: "pi.tool-result",
		model: [
			{
				role: "toolResult",
				toolCallId,
				toolName: name,
				content: [{ type: "text", text }],
				isError: false,
				durationMs: 5,
				timestamp: id,
			} satisfies ToolResultMessage,
		],
	});
const toolEntries = [
	entry(1, { kind: "pi.user", model: [{ role: "user", content: "go", timestamp: 1 }] }),
	entry(2, { kind: "pi.assistant", model: [assistant] }),
	result(3, "t1", "bash", "test output"),
	result(4, "t2", "bash", "check output"),
	result(5, "t3", "read", "file text"),
];
const toolTranscript = buildTranscript(
	wholeView({
		conversation: { id: ROOT_CONVERSATION_ID } as Parameters<typeof wholeView>[0]["conversation"],
		entries: toolEntries,
		docs: {},
	}),
);
const ctx = {
	theme: new ThemeRef(createTheme(BUILTIN_THEMES.dark!, "truecolor")),
	keyText: () => "ctrl+o",
	requestRender: () => {},
	cwd: "/work",
	markdownTransformers: [],
	toolRenderers: () => undefined,
	toolSummaries: new Map(Object.entries(builtinToolSummaries)),
	entryRenderers: new Map(),
};
const contractView = (contract: boolean, expanded = false): TranscriptView => {
	const view = new TranscriptView(ctx, {
		expanded,
		showThinking: false,
		contract,
		openGroups: new Set<string>(),
	});
	view.sync(toolTranscript);
	return view;
};

test("contract mode shows one tool summary line and keeps thinking collapsed", () => {
	const text = plain(contractView(true).render(80));
	assert.match(text, /ran 2 commands/);
	assert.match(text, /read a file/);
	assert.match(text, /Thinking\.\.\./);
	assert.doesNotMatch(text, /command: npm test/);
});

test("contract off keeps the existing expandedTools toggle", () => {
	const view = contractView(false);
	assert.doesNotMatch(plain(view.render(80)), /ran 2 commands/);
	view.setState({ expanded: true });
	assert.match(plain(view.render(80)), /test output/);
});

test("ctrl+o temporarily overrides contract, then restores the summary", () => {
	const view = contractView(true);
	view.setState({ expanded: true });
	const expanded = plain(view.render(80));
	assert.doesNotMatch(expanded, /ran 2 commands/);
	assert.match(expanded, /test output/);
	view.setState({ expanded: false });
	assert.match(plain(view.render(80)), /ran 2 commands/);
});

test("an opened group shows only that tool's cards", () => {
	const view = contractView(true);
	view.setState({ openGroups: new Set(["bash"]) });
	const text = plain(view.render(80));
	assert.match(text, /command: npm test/);
	assert.doesNotMatch(text, /path: \/work\/src\/a\.ts/);
});

test("no tools means no summary line", () => {
	const view = new TranscriptView(ctx, {
		expanded: false,
		showThinking: false,
		contract: true,
		openGroups: new Set(),
	});
	view.sync(transcriptOf([1]));
	assert.doesNotMatch(plain(view.render(80)), /ran |read \d/);
});

test("clicking a summary label reports that tool group", () => {
	const opened: string[] = [];
	const summary = new ToolSummaryComponent(
		ctx,
		[
			{ name: "bash", count: 2 },
			{ name: "read", count: 1 },
		],
		new Map(Object.entries(builtinToolSummaries)),
		(name) => opened.push(name),
	);
	summary.render(80);
	summary.handleMouse({
		type: "click",
		button: "left",
		x: 1,
		y: 0,
		screenX: 1,
		screenY: 0,
		width: 80,
		height: 1,
		shift: false,
		alt: false,
		ctrl: false,
	});
	assert.deepEqual(opened, ["bash"]);
});
