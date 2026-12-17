import type { Component, MarkdownTheme, OverlayHandle, TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { BtwAnswer } from "../src/modes/interactive/components/btw-answer.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";

interface FakeSession {
	sessionManager: { getLeafId: () => string | null; getBranch: () => Array<{ id: string }> };
	askBtw: (question: string, options: { signal: AbortSignal }) => Promise<string>;
	isCompacting: boolean;
	isStreaming: boolean;
	prompt: (text: string, options?: unknown) => Promise<void>;
}

type BtwContext = {
	btw?: unknown;
	btwBySession: Map<unknown, unknown>;
	defaultEditor: { onSubmit?: (text: string) => void | Promise<void> };
	editor: {
		getText: () => string;
		getExpandedText?: () => string;
		setText: (text: string) => void;
		addToHistory?: (text: string) => void;
		onSubmit?: (text: string) => void | Promise<void>;
		setBtwStatusIndicator?: (indicator: unknown) => void;
	};
	btwStatusIndicator: unknown;
	session: FakeSession;
	ui: {
		showOverlay: (component: Component, options?: unknown) => OverlayHandle;
		requestRender: () => void;
		terminal: { rows: number };
	};
	isShuttingDown: boolean;
	showWarning: (message: string) => void;
	showStatus: (message: string) => void;
	showError: (message: string) => void;
	getMarkdownThemeWithSettings: () => MarkdownTheme;
	flushPendingBashComponents: () => void;
	updatePendingMessagesDisplay: () => void;
	queueCompactionMessage: (text: string, behavior: string) => void;
	pendingUserInputs: string[];
	overlays: Component[];
};

type InteractiveModeInternals = {
	handleBtwCommand(this: BtwContext, text: string): boolean;
	setupEditorSubmitHandler(this: BtwContext): void;
	handleFollowUp(this: BtwContext): Promise<void>;
	cancelBtw(this: BtwContext): void;
};

const prototype = InteractiveMode.prototype as unknown as InteractiveModeInternals;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function createContext(): BtwContext {
	let editorText = "";
	const overlays: Component[] = [];
	const session: FakeSession = {
		sessionManager: { getLeafId: () => "leaf-1", getBranch: () => [{ id: "leaf-1" }] },
		askBtw: vi.fn(async () => "answer"),
		isCompacting: false,
		isStreaming: false,
		prompt: vi.fn(async () => {}),
	};
	const target: BtwContext = {
		btwBySession: new Map(),
		defaultEditor: {},
		editor: {
			getText: () => editorText,
			getExpandedText: () => editorText,
			setText: (text: string) => {
				editorText = text;
			},
			addToHistory: vi.fn(),
			setBtwStatusIndicator: (indicator: unknown) => {
				target.btwStatusIndicator = indicator;
			},
		},
		btwStatusIndicator: undefined,
		session,
		ui: {
			showOverlay: (component) => {
				overlays.push(component);
				return {
					hide: () => {
						const index = overlays.indexOf(component);
						if (index !== -1) overlays.splice(index, 1);
					},
				} as unknown as OverlayHandle;
			},
			requestRender: vi.fn(),
			terminal: { rows: 24 },
		},
		isShuttingDown: false,
		showWarning: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		getMarkdownThemeWithSettings: () => getMarkdownTheme(),
		flushPendingBashComponents: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		queueCompactionMessage: vi.fn(),
		pendingUserInputs: [],
		overlays,
	};
	return new Proxy(target, {
		get(object, key, receiver) {
			if (key in object) return Reflect.get(object, key, receiver);
			const value = (prototype as unknown as Record<string, unknown>)[key as string];
			return typeof value === "function" ? value.bind(receiver) : value;
		},
	});
}

async function openModal(context: BtwContext, answer = "answer"): Promise<Component> {
	const pending = deferred<string>();
	context.session.askBtw = vi.fn(() => pending.promise);
	context.editor.setText("/btw what is running?");
	await context.defaultEditor.onSubmit?.("/btw what is running?");
	pending.resolve(answer);
	await vi.waitFor(() => expect(context.overlays).toHaveLength(1));
	return context.overlays[0];
}

describe("InteractiveMode /btw", () => {
	beforeAll(() => initTheme("dark"));

	it("dispatches /btw before the streaming branch and lets /btwfoo through", async () => {
		const context = createContext();
		context.session.isStreaming = true;
		prototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.("/btw what is running?");

		expect(context.session.askBtw).toHaveBeenCalledWith("what is running?", expect.anything());
		expect(context.session.prompt).not.toHaveBeenCalled();
		expect(context.editor.getText()).toBe("");

		await context.defaultEditor.onSubmit?.("/btwfoo not a command");

		expect(context.session.prompt).toHaveBeenCalledWith("/btwfoo not a command", { streamingBehavior: "steer" });

		const compacting = createContext();
		compacting.session.isCompacting = true;
		prototype.setupEditorSubmitHandler.call(compacting);
		await compacting.defaultEditor.onSubmit?.("/btw during compaction");
		expect(compacting.session.askBtw).toHaveBeenCalledWith("during compaction", expect.anything());
		expect(compacting.queueCompactionMessage).not.toHaveBeenCalled();
	});

	it("dispatches /btw from Alt+Enter while streaming", async () => {
		const context = createContext();
		context.session.isStreaming = true;
		context.editor.setText("/btw what is running?");

		await prototype.handleFollowUp.call(context);

		expect(context.session.askBtw).toHaveBeenCalledWith("what is running?", expect.anything());
		expect(context.session.prompt).not.toHaveBeenCalled();
	});

	it("shows a spinner on the input bar until the side question settles", async () => {
		const context = createContext();
		prototype.setupEditorSubmitHandler.call(context);
		const pending = deferred<string>();
		context.session.askBtw = vi.fn(() => pending.promise);

		await context.defaultEditor.onSubmit?.("/btw q");

		const indicator = context.btwStatusIndicator as { render: (width: number) => string[] };
		expect(indicator.render(80).join("")).toContain("Asking side question");

		pending.resolve("done");
		await vi.waitFor(() => expect(context.btwStatusIndicator).toBeUndefined());
	});

	it("shows usage for an empty question and one message for a duplicate", async () => {
		const multiline = createContext();
		prototype.setupEditorSubmitHandler.call(multiline);
		await multiline.defaultEditor.onSubmit?.("/btw first line\nsecond line");
		expect(multiline.session.askBtw).toHaveBeenCalledWith("first line\nsecond line", expect.anything());

		const context = createContext();
		prototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.("/btw");
		expect(context.showWarning).toHaveBeenCalledWith("Usage: /btw <question>");
		expect(context.session.askBtw).not.toHaveBeenCalled();

		await context.defaultEditor.onSubmit?.("/btw first");
		await context.defaultEditor.onSubmit?.("/btw second");

		expect(context.session.askBtw).toHaveBeenCalledTimes(1);
		expect(context.showStatus).toHaveBeenCalledWith("A /btw question is already open");
	});

	it("reports a failed current question and stays silent after an abort", async () => {
		const context = createContext();
		prototype.setupEditorSubmitHandler.call(context);
		context.session.askBtw = vi.fn(async () => {
			throw new Error("boom");
		});

		await context.defaultEditor.onSubmit?.("/btw q");

		await vi.waitFor(() => expect(context.showError).toHaveBeenCalledWith("/btw failed: boom"));
		expect(context.overlays).toHaveLength(0);
		expect(context.btwStatusIndicator).toBeUndefined();

		const aborted = createContext();
		prototype.setupEditorSubmitHandler.call(aborted);
		aborted.session.askBtw = vi.fn(
			(_question: string, options: { signal: AbortSignal }) =>
				new Promise<string>((_resolve, reject) => {
					options.signal.addEventListener("abort", () => reject(new Error("cancelled")));
				}),
		);
		await aborted.defaultEditor.onSubmit?.("/btw q");
		prototype.cancelBtw.call(aborted);
		await Promise.resolve();

		expect(aborted.showError).not.toHaveBeenCalled();
	});

	it("shows the answer in a focused modal and keeps the draft after closing", async () => {
		const context = createContext();
		prototype.setupEditorSubmitHandler.call(context);
		const modal = await openModal(context, "**side answer**");

		expect(modal.render(60).join("\n")).toContain("side answer");

		context.editor.setText("half-written draft");
		modal.handleInput?.("\x1b");

		expect(context.overlays).toHaveLength(0);
		expect(context.editor.getText()).toBe("half-written draft");
	});

	it("drops a late answer after the session, branch, or shutdown changed", async () => {
		const context = createContext();
		prototype.setupEditorSubmitHandler.call(context);
		const pending = deferred<string>();
		context.session.askBtw = vi.fn(() => pending.promise);

		await context.defaultEditor.onSubmit?.("/btw q");

		context.session = {
			...context.session,
			sessionManager: { getLeafId: () => "other-leaf", getBranch: () => [{ id: "other-leaf" }] },
		};
		pending.resolve("stale");
		await vi.waitFor(() => expect(context.session.askBtw).toHaveBeenCalled());
		await Promise.resolve();
		expect(context.overlays).toHaveLength(0);
		expect(context.showError).not.toHaveBeenCalled();

		// Same session, but the branch moved past the recorded leaf.
		const context2 = createContext();
		prototype.setupEditorSubmitHandler.call(context2);
		const pending2 = deferred<string>();
		context2.session.askBtw = vi.fn(() => pending2.promise);
		await context2.defaultEditor.onSubmit?.("/btw q");
		context2.session.sessionManager.getBranch = () => [{ id: "moved-leaf" }];
		pending2.resolve("stale");
		await vi.waitFor(() => expect(context2.session.askBtw).toHaveBeenCalled());
		await Promise.resolve();
		expect(context2.overlays).toHaveLength(0);
		context2.session.sessionManager.getLeafId = () => "moved-leaf";
		await context2.defaultEditor.onSubmit?.("/btw new branch");
		expect(context2.session.askBtw).toHaveBeenCalledTimes(2);

		const context3 = createContext();
		prototype.setupEditorSubmitHandler.call(context3);
		const pending3 = deferred<string>();
		context3.session.askBtw = vi.fn(() => pending3.promise);
		await context3.defaultEditor.onSubmit?.("/btw q");
		context3.isShuttingDown = true;
		pending3.resolve("stale");
		await vi.waitFor(() => expect(context3.session.askBtw).toHaveBeenCalled());
		await Promise.resolve();
		expect(context3.overlays).toHaveLength(0);
		expect(context3.showError).not.toHaveBeenCalled();
	});
});

describe("BtwAnswer modal", () => {
	beforeAll(() => initTheme("dark"));

	it("shows the question in the header and the close hint in the footer's right corner", () => {
		const answer = Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n\n");
		const modal = new BtwAnswer(answer, "A đang hoạt động như thế nào?", getMarkdownTheme(), () => 24, vi.fn());
		const plain = (width: number): string[] => modal.render(width).map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));

		const wide = plain(100);
		expect(wide[1]).toContain("Side answer: A đang hoạt động như thế nào?");
		expect(wide[1]).not.toContain("close");
		// No trailing padding: the hint ends exactly at the inner edge.
		expect(wide[wide.length - 2]).toMatch(/escape\/ctrl\+c close$/);
		expect(wide[wide.length - 2].length).toBe(98);
		// The scroll counter stays on the left; a narrow modal drops it, never the hint.
		expect(plain(40)[plain(40).length - 2]).toMatch(/escape\/ctrl\+c close$/);
	});

	it("scrolls to the last line and stays inside the terminal", () => {
		let rows = 24;
		const onClose = vi.fn();
		const answer = Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n\n");
		const modal = new BtwAnswer(answer, "why?", getMarkdownTheme(), () => rows, onClose);

		const first = modal.render(60);
		expect(first.length).toBeLessThanOrEqual(Math.floor(rows * 0.8));
		expect(first.join("\n")).not.toContain("line 199");

		for (let page = 0; page < 50; page++) modal.handleInput?.("\x1b[6~");
		expect(modal.render(60).join("\n")).toContain("line 199");

		modal.handleInput?.("\x1b[A");
		modal.handleInput?.("\x1b[B");

		rows = 10;
		expect(modal.render(60).length).toBeLessThanOrEqual(Math.floor(rows * 0.8));

		for (const line of modal.render(8)) {
			expect(line.replace(/\x1b\[[0-9;]*m/g, "").length).toBeLessThanOrEqual(8);
		}

		modal.handleInput?.("\x1b");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("scrolls on the wheel and keeps the wheel inside the modal", () => {
		const answer = Array.from({ length: 200 }, (_, index) => `line ${index}`).join("\n\n");
		const modal = new BtwAnswer(answer, "why?", getMarkdownTheme(), () => 24, vi.fn());
		const wheel = (wheelDelta: number): TuiMouseEvent => ({
			type: "wheel",
			button: "none",
			x: 0,
			y: 0,
			screenX: 0,
			screenY: 0,
			width: 60,
			height: 24,
			shift: false,
			alt: false,
			ctrl: false,
			wheelDelta,
		});

		const first = modal.render(60);
		// At the top the wheel is still swallowed, so the transcript behind does not move.
		expect(modal.handleMouse(wheel(-3))).toEqual({ handled: true, render: false });

		expect(modal.handleMouse(wheel(3))).toEqual({ handled: true, render: true });
		expect(modal.render(60)).not.toEqual(first);

		expect(modal.handleMouse(wheel(-3))).toEqual({ handled: true, render: true });
		expect(modal.render(60)).toEqual(first);

		expect(modal.handleMouse({ ...wheel(3), type: "press", button: "left" })).toBeUndefined();
	});
});
