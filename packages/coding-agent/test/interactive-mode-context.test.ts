import { Container } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");

const handleContextMessage = Reflect.get(InteractiveMode.prototype, "handleContextMessage") as (this: {
	editor: {
		getExpandedText?: () => string;
		getText: () => string;
		setText: (text: string) => void;
		addToHistory?: (text: string) => void;
		onSubmit?: (text: string) => void;
	};
	session: { isStreaming: boolean; isCompacting: boolean; prompt: (text: string, options?: unknown) => Promise<void> };
	isExtensionCommand: (text: string) => boolean;
	handleBtwCommand: (text: string) => boolean;
	queueCompactionMessage: (text: string, mode: "steer" | "followUp") => void;
	showStatus: (text: string) => void;
	updatePendingMessagesDisplay: () => void;
	ui: { requestRender: () => void };
	submitWhileEditing: (this: unknown, mode: "followUp" | "context") => Promise<void>;
}) => Promise<void>;

// handleContextMessage only delegates, so the stub needs the real shared body it delegates to.
const submitWhileEditing = Reflect.get(InteractiveMode.prototype, "submitWhileEditing") as (
	this: unknown,
	mode: "followUp" | "context",
) => Promise<void>;

function createContextHost(options: { text: string; streaming: boolean; compacting?: boolean }) {
	const editor = {
		getExpandedText: () => options.text,
		getText: () => options.text,
		setText: vi.fn(),
		addToHistory: vi.fn(),
		onSubmit: vi.fn(),
	};
	const host = {
		editor,
		session: {
			isStreaming: options.streaming,
			isCompacting: options.compacting ?? false,
			prompt: vi.fn(async () => {}),
		},
		isExtensionCommand: vi.fn(() => false),
		handleBtwCommand: vi.fn(() => false),
		queueCompactionMessage: vi.fn(),
		showStatus: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		ui: { requestRender: vi.fn() },
		submitWhileEditing,
	};
	return { host, editor };
}

describe("InteractiveMode.handleContextMessage", () => {
	test("sends a context note while streaming and clears the editor", async () => {
		const { host, editor } = createContextHost({ text: "the dev database", streaming: true });

		await handleContextMessage.call(host);

		expect(host.session.prompt).toHaveBeenCalledWith("the dev database", { streamingBehavior: "context" });
		expect(editor.setText).toHaveBeenCalledWith("");
		expect(host.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
	});

	test("behaves like Enter when idle", async () => {
		const { host, editor } = createContextHost({ text: "hello", streaming: false });

		await handleContextMessage.call(host);

		expect(host.session.prompt).not.toHaveBeenCalled();
		expect(editor.onSubmit).toHaveBeenCalledWith("hello");
		expect(editor.setText).toHaveBeenCalledWith("");
	});

	test("queues a follow-up when it compacts", async () => {
		const { host } = createContextHost({ text: "the dev database", streaming: true, compacting: true });

		await handleContextMessage.call(host);

		expect(host.session.prompt).not.toHaveBeenCalled();
		expect(host.queueCompactionMessage).toHaveBeenCalledWith("the dev database", "followUp");
		// queueCompactionMessage owns the status line, which is true for auto-compaction mid-run too.
		expect(host.showStatus).not.toHaveBeenCalled();
	});

	test("does nothing when the editor is empty", async () => {
		const { host, editor } = createContextHost({ text: "  ", streaming: true });

		await handleContextMessage.call(host);

		expect(host.session.prompt).not.toHaveBeenCalled();
		expect(host.queueCompactionMessage).not.toHaveBeenCalled();
		expect(editor.setText).not.toHaveBeenCalled();
	});

	test("returns the session's context notes from the real clearAllQueues", () => {
		const clearAllQueues = Reflect.get(InteractiveMode.prototype, "clearAllQueues") as (this: {
			session: { clearQueue: () => { steering: string[]; followUp: string[]; context: string[] } };
			compactionQueuedMessages: Array<{ text: string; mode: "steer" | "followUp" }>;
		}) => { steering: string[]; followUp: string[]; context: string[] };

		const host = {
			session: { clearQueue: () => ({ steering: ["steer"], followUp: ["follow"], context: ["note"] }) },
			compactionQueuedMessages: [{ text: "after compaction", mode: "followUp" as const }],
		};

		expect(clearAllQueues.call(host)).toEqual({
			steering: ["steer"],
			followUp: ["follow", "after compaction"],
			context: ["note"],
		});
		expect(host.compactionQueuedMessages).toEqual([]);
	});

	test("shows context notes in the queue panel and restores them to the editor", () => {
		const pendingMessagesContainer = new Container();
		const panelHost = {
			pendingMessagesContainer,
			pendingBashComponents: [],
			compactionQueuedMessages: [],
			session: { getSteeringMessages: () => [], getFollowUpMessages: () => [], getContextMessages: () => ["note"] },
			getAppKeyDisplay: () => "alt+q",
		};
		const updatePendingMessagesDisplay = Reflect.get(InteractiveMode.prototype, "updatePendingMessagesDisplay") as (
			this: typeof panelHost,
		) => void;
		const getAllQueuedMessages = Reflect.get(InteractiveMode.prototype, "getAllQueuedMessages") as () => unknown;

		updatePendingMessagesDisplay.call({ ...panelHost, getAllQueuedMessages });

		expect(stripAnsi(pendingMessagesContainer.render(120).join("\n"))).toContain("Context: note");

		const editor = { getText: () => "draft", getExpandedText: () => "draft", setText: vi.fn() };
		const restoreHost = {
			editor,
			clearAllQueues: () => ({ steering: [], followUp: [], context: ["note"] }),
			updatePendingMessagesDisplay: vi.fn(),
			session: { abort: vi.fn(async () => {}) },
		};
		const restoreQueuedMessagesToEditor = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
			this: typeof restoreHost,
		) => number;

		expect(restoreQueuedMessagesToEditor.call(restoreHost)).toBe(1);
		expect(editor.setText).toHaveBeenCalledWith("note\n\ndraft");
	});

	test("binds app.message.context to the context handler", () => {
		const setupKeyHandlers = Reflect.get(InteractiveMode.prototype, "setupKeyHandlers") as (this: {
			defaultEditor: { onAction: (id: string, handler: () => void) => void };
			ui: { onDebug?: () => void };
			handleFollowUp: () => void;
			handleContextMessage: () => void;
		}) => void;
		const actions = new Map<string, () => void>();
		const host = {
			defaultEditor: { onAction: (id: string, handler: () => void) => actions.set(id, handler) },
			ui: {},
			handleFollowUp: vi.fn(),
			handleContextMessage: vi.fn(),
		};

		setupKeyHandlers.call(host);
		actions.get("app.message.context")?.();
		actions.get("app.message.followUp")?.();

		expect(host.handleContextMessage).toHaveBeenCalledTimes(1);
		expect(host.handleFollowUp).toHaveBeenCalledTimes(1);
	});
});
