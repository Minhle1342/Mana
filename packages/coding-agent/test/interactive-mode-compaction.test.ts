import type { Usage } from "@earendil-works/pi-ai";
import { Container, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("InteractiveMode compaction events", () => {
	test("centers the animated preview and does not remount it on a late chunk after stop", () => {
		initTheme("dark");
		const mode = Object.create(InteractiveMode.prototype) as InteractiveMode;
		const chatContainer = new Container();
		const requestRender = vi.fn();
		const slot = {
			session: { subscribe: vi.fn<(_listener: unknown, preview?: (text: string) => void) => void>() },
		};
		Object.defineProperty(mode, "settingsManager", { value: { getShowTerminalProgress: () => false } });
		Object.assign(mode, {
			isInitialized: true,
			tabManager: { getActiveTab: () => slot },
			chatContainer,
			ui: { requestRender },
			outputPad: 0,
			getMarkdownThemeWithSettings: getMarkdownTheme,
			workingIndicatorOptions: { frames: ["⠋", "界"], intervalMs: 100 },
			themeController: { disableAutoSync() {} },
			footer: { dispose() {} },
			footerDataProvider: { dispose() {} },
			disposeActiveSelector() {},
			clearStatusIndicator() {},
			clearExtensionTerminalInputListeners() {},
			stopInteractiveTui() {},
			unregisterSignalHandlers() {},
		});
		Reflect.get(mode, "setupTabListeners").call(mode, slot);
		const updatePreview = slot.session.subscribe.mock.calls[0][1]!;
		const render = (width = 40) => chatContainer.render(width).map(stripAnsi);
		vi.useFakeTimers();
		try {
			updatePreview("First chunk");
			expect(render().slice(1)).toEqual([
				"───────────[⠋] Compacting...────────────",
				`${" ".repeat(14)}First chunk`,
			]);
			vi.advanceTimersByTime(100);
			updatePreview("First chunk and more text");
			expect(render().slice(1)).toEqual([
				"───────────[界] Compacting...───────────",
				`${" ".repeat(7)}First chunk and more text`,
			]);
			expect(render(8).every((line) => visibleWidth(line) <= 8)).toBe(true);
			expect(chatContainer.children).toHaveLength(1);
			mode.stop("transcript");
			expect(chatContainer.children).toHaveLength(0);
			requestRender.mockClear();
			updatePreview("First chunk and more text after stop");
			expect(chatContainer.children).toHaveLength(0);
			expect(vi.getTimerCount()).toBe(0);
			expect(requestRender).not.toHaveBeenCalled();
		} finally {
			updatePreview("");
			vi.useRealTimers();
		}
	});

	test("only shows the active tab's buffered preview", () => {
		initTheme("dark");
		const makeSlot = () => ({
			session: { subscribe: vi.fn<(_listener: unknown, preview?: (text: string) => void) => void>() },
		});
		const first = makeSlot();
		const second = makeSlot();
		let active = first;
		const mode = Object.create(InteractiveMode.prototype) as InteractiveMode;
		const chatContainer = new Container();
		Object.assign(mode, {
			isInitialized: true,
			tabManager: { getActiveTab: () => active },
			chatContainer,
			ui: { requestRender: vi.fn() },
			outputPad: 0,
			getMarkdownThemeWithSettings: getMarkdownTheme,
			workingIndicatorOptions: { frames: ["⠋"] },
		});
		const attach = Reflect.get(mode, "setupTabListeners").bind(mode) as (slot: typeof first) => void;
		const bind = Reflect.get(mode, "subscribeToAgent").bind(mode) as () => void;
		attach(first);
		attach(second);
		const firstPreview = first.session.subscribe.mock.calls[0][1]!;
		const secondPreview = second.session.subscribe.mock.calls[0][1]!;
		firstPreview("first summary");
		secondPreview("second summary");
		const render = () => stripAnsi(chatContainer.render(120).join("\n"));
		expect(render()).toContain("first summary");
		expect(render()).not.toContain("second summary");

		active = second;
		bind();
		firstPreview("");
		expect(render()).toContain("second summary");
		expect(render()).not.toContain("first summary");
		secondPreview("");
		expect(chatContainer.children).toHaveLength(0);
	});

	test("uses the cache miss notice setting for compaction and branch summary costs", () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const addCompactionCostNotice = Reflect.get(InteractiveMode.prototype, "addCompactionCostNotice") as (
			this: { chatContainer: Container; settingsManager: { getShowCacheMissNotices(): boolean } },
			notice: {
				type: "compaction_cost";
				kind: "compaction" | "branch_summary";
				usage: Usage;
			},
		) => void;

		initTheme("dark");
		const enabled = {
			chatContainer: new Container(),
			settingsManager: { getShowCacheMissNotices: () => true },
		};
		addCompactionCostNotice.call(enabled, { type: "compaction_cost", kind: "compaction", usage });
		addCompactionCostNotice.call(enabled, {
			type: "compaction_cost",
			kind: "branch_summary",
			usage,
		});
		const output = stripAnsi(enabled.chatContainer.render(120).join("\n"));
		expect(output).toContain("Compaction: 100 tokens billed (~$0.13)");
		expect(output).toContain("Branch summary: 100 tokens billed (~$0.13)");

		const disabled = {
			chatContainer: new Container(),
			settingsManager: { getShowCacheMissNotices: () => false },
		};
		addCompactionCostNotice.call(disabled, { type: "compaction_cost", kind: "compaction", usage });
		expect(disabled.chatContainer.children).toHaveLength(0);
	});

	test("renders each compaction cost after its summary", () => {
		const currentUsage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.04, total: 0.1 },
		};
		const previousUsage: Usage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
		};
		const entries: SessionEntry[] = [
			{
				type: "compaction",
				id: "current",
				parentId: "previous",
				timestamp: "2025-01-02T00:00:00Z",
				summary: "current summary",
				firstKeptEntryId: "kept",
				tokensBefore: 200,
				usage: currentUsage,
			},
			{
				type: "compaction",
				id: "previous",
				parentId: null,
				timestamp: "2025-01-01T00:00:00Z",
				summary: "previous summary",
				firstKeptEntryId: "kept",
				tokensBefore: 100,
				usage: previousUsage,
			},
		];
		const fakeThis = { renderSessionItems: vi.fn() };
		const renderSessionEntries = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
			this: typeof fakeThis,
			entries: SessionEntry[],
		) => void;

		renderSessionEntries.call(fakeThis, entries);

		expect(fakeThis.renderSessionItems).toHaveBeenCalledWith(
			[
				expect.objectContaining({ role: "compactionSummary", summary: "current summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: currentUsage },
				expect.objectContaining({ role: "compactionSummary", summary: "previous summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: previousUsage },
			],
			expect.any(Map),
			{},
		);
		const [items, messageMeta] = fakeThis.renderSessionItems.mock.calls[0] as [
			unknown[],
			Map<unknown, { id: string; timestamp: string }>,
		];
		expect(messageMeta.get(items[0])).toEqual({ id: "current", timestamp: "2025-01-02T00:00:00Z" });
		expect(messageMeta.get(items[2])).toEqual({ id: "previous", timestamp: "2025-01-01T00:00:00Z" });
	});

	test("renders retained entries and appends the latest summary cost at the bottom", async () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const latestCompaction: SessionEntry = {
			type: "compaction",
			id: "latest",
			parentId: "previous",
			timestamp: "2025-01-02T00:00:00Z",
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 123,
			usage,
		};
		const previousCompaction: SessionEntry = {
			type: "compaction",
			id: "previous",
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			summary: "previous summary",
			firstKeptEntryId: "kept",
			tokensBefore: 100,
			usage,
		};
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			autoCompactionLoader: undefined,
			defaultEditor: {},
			statusContainer: { clear: vi.fn() },
			chatContainer: { clear: vi.fn() },
			sessionManager: { buildContextEntries: vi.fn().mockReturnValue([latestCompaction, previousCompaction]) },
			renderSessionEntries: vi.fn(),
			addMessageToChat: vi.fn(),
			addCompactionCostNotice: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
			clearStatusIndicator: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			settingsManager: { getShowTerminalProgress: () => false },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};

		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: {
				type: "compaction_end";
				reason: "manual" | "threshold" | "overflow";
				result: { tokensBefore: number; summary: string; usage?: Usage } | undefined;
				aborted: boolean;
				willRetry: boolean;
				errorMessage?: string;
			},
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: {
				tokensBefore: 123,
				summary: "summary",
				usage,
			},
			aborted: false,
			willRetry: false,
		});

		expect(fakeThis.chatContainer.clear).toHaveBeenCalledTimes(1);
		expect(fakeThis.renderSessionEntries).toHaveBeenCalledWith([previousCompaction]);
		expect(fakeThis.addMessageToChat).toHaveBeenCalledTimes(1);
		expect(fakeThis.addMessageToChat).toHaveBeenCalledWith(
			expect.objectContaining({
				role: "compactionSummary",
				tokensBefore: 123,
				summary: "summary",
			}),
		);
		expect(fakeThis.addCompactionCostNotice).toHaveBeenCalledWith({
			type: "compaction_cost",
			kind: "compaction",
			usage,
		});
		expect(fakeThis.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
	});

	test("updates the working state when the same agent run resumes after compaction", async () => {
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			activeStatusIndicator: undefined,
			workingVisible: true,
			showWorkingStatusIndicator: vi.fn(),
			clearStatusIndicator: vi.fn(),
			settingsManager: { getShowTerminalProgress: () => true },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "turn_start" },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.ui.terminal.setProgress).toHaveBeenCalledWith(true);
		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).not.toHaveBeenCalled();
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(1);

		fakeThis.workingVisible = false;
		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(2);
	});

	// Regression test for #9340.
	test("routes interactive response aborts through AgentSession", () => {
		const abort = vi.fn(async () => {});
		const ui = {
			clearAllQueues: () => ({ steering: [], followUp: [], context: [] }),
			updatePendingMessagesDisplay: vi.fn(),
			session: { abort },
		};
		const restoreQueuedMessagesToEditor = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
			this: typeof ui,
			options?: { abort?: boolean },
		) => number;

		restoreQueuedMessagesToEditor.call(ui, { abort: true });

		expect(abort).toHaveBeenCalledOnce();
	});

	test("preserves steering behavior when flushing into an active agent run", async () => {
		const session = {
			clearQueue: vi.fn(),
			prompt: vi.fn().mockResolvedValue(undefined),
			steer: vi.fn().mockResolvedValue(undefined),
			followUp: vi.fn().mockResolvedValue(undefined),
		};
		const fakeThis = {
			compactionQueues: new WeakMap([[session, [{ text: "change direction", mode: "steer" as const }]]]),
			session,
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: false });

		expect(fakeThis.session.prompt).toHaveBeenCalledWith("change direction", { streamingBehavior: "steer" });
		expect(fakeThis.compactionQueues.has(session)).toBe(false);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("delivers a queued prompt to the tab that completes compaction in the background", async () => {
		const listeners: Array<(event: { type: "compaction_end"; willRetry: boolean }) => Promise<void>> = [];
		const origin = {
			prompt: vi.fn(async () => {}),
			subscribe: (listener: (typeof listeners)[number]) => listeners.push(listener),
		};
		const foreground = { prompt: vi.fn(async () => {}) };
		const context = {
			compactionQueues: new WeakMap([[origin, [{ text: "after compaction", mode: "steer" }]]]),
			session: foreground,
			tabManager: { getActiveTab: () => ({ id: "tab-2" }) },
			isExtensionCommand: () => false,
			updatePendingMessagesDisplay: vi.fn(),
			flushCompactionQueue: Reflect.get(InteractiveMode.prototype, "flushCompactionQueue"),
		};
		const runtime = { isSessionEnding: false };
		Reflect.get(InteractiveMode.prototype, "setupTabListeners").call(context, {
			id: "tab-1",
			session: origin,
			runtime,
		});
		runtime.isSessionEnding = true;
		await listeners[0]({ type: "compaction_end", willRetry: false });
		expect(origin.prompt).not.toHaveBeenCalled();
		expect(context.compactionQueues.has(origin)).toBe(true);
		runtime.isSessionEnding = false;
		await listeners[0]({ type: "compaction_end", willRetry: false });
		expect(origin.prompt).toHaveBeenCalledWith("after compaction", { streamingBehavior: "steer" });
		expect(foreground.prompt).not.toHaveBeenCalled();
		expect(context.updatePendingMessagesDisplay).not.toHaveBeenCalled();
		expect(context.compactionQueues.has(origin)).toBe(false);
	});
});
