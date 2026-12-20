import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { Container } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SessionTabManager, type TabSlot } from "../src/core/session-tab-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

type BlockingSession = {
	session: AgentSession;
	dir: string;
	sawAbort: () => boolean;
	signal: () => AbortSignal | undefined;
};

async function createBlockingSession(label: string): Promise<BlockingSession> {
	const dir = join(tmpdir(), `pi-tab-concurrent-${label}-${Date.now()}`);
	mkdirSync(dir, { recursive: true });
	const model = getModel("anthropic", "claude-sonnet-4-6")!;
	let abortSignal: AbortSignal | undefined;
	let sawAbort = false;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: "Test", tools: [] },
		streamFn: (_model, _context, options) => {
			abortSignal = options?.signal;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				const checkAbort = () => {
					if (abortSignal?.aborted) {
						sawAbort = true;
						stream.push({
							type: "error",
							reason: "aborted",
							error: { ...createAssistantMessage("Aborted"), stopReason: "aborted" as const },
						});
					} else {
						setTimeout(checkAbort, 5);
					}
				};
				checkAbort();
			});
			return stream;
		},
	});
	const authStorage = AuthStorage.create(join(dir, "auth.json"));
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settingsManager: SettingsManager.create(dir, dir),
		cwd: dir,
		modelRuntime: getModelRuntime(await createModelRegistry(authStorage, dir)),
		resourceLoader: createTestResourceLoader(),
	});
	return { session, dir, sawAbort: () => sawAbort, signal: () => abortSignal };
}

async function waitForStreaming(session: AgentSession): Promise<void> {
	const startedAt = Date.now();
	while (!session.isStreaming) {
		if (Date.now() > startedAt + 5_000) throw new Error("timeout waiting for streaming");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("InteractiveMode concurrent tabs with two real streaming sessions", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	it("switching tabs and pressing Escape in foreground tab does not abort background tab", async () => {
		const a = await createBlockingSession("a");
		const b = await createBlockingSession("b");
		cleanups.push(async () => {
			await a.session.abort().catch(() => {});
			await b.session.abort().catch(() => {});
			a.session.dispose();
			b.session.dispose();
			for (const dir of [a.dir, b.dir]) if (existsSync(dir)) rmSync(dir, { recursive: true });
		});

		// Minimal runtime wrapping a real session, shaped like AgentSessionRuntime enough
		// for SessionTabManager + createAgentSessionRuntime.
		const fakeRuntime = (blocking: BlockingSession, sessionManager: SessionManager) =>
			({
				session: blocking.session,
				services: {
					cwd: blocking.dir,
					agentDir: blocking.dir,
					modelRuntime: { settleCredentialWrites: async () => {} },
				},
				diagnostics: [],
				modelFallbackMessage: undefined,
				cwd: blocking.dir,
				_session: blocking.session,
				_services: { cwd: blocking.dir, agentDir: blocking.dir },
				// createAgentSessionRuntime reads result.session/result.services only.
				...({ sessionManager } as object),
			}) as unknown as { session: AgentSession; services: unknown };

		function createFactory() {
			return async () => fakeRuntime(b, SessionManager.inMemory(b.dir));
		}
		const factory = createFactory();

		const { AgentSessionRuntime } = await import("../src/core/agent-session-runtime.ts");
		const runtimeA = new AgentSessionRuntime(
			a.session,
			{ cwd: a.dir, agentDir: a.dir } as never,
			factory as never,
			[],
			undefined,
		);

		const host: Record<string, unknown> = {
			btw: undefined,
			btwBySession: new Map(),
			retryUiByTab: new Map(),
			compactionQueues: new Map(),
			pendingTools: new Map(),
			pendingBashComponents: [],
			chatContainer: new Container(),
			loadedResourcesContainer: new Container(),
			pendingMessagesContainer: new Container(),
			statusContainer: new Container(),
			activeStatusIndicator: undefined,
			activeWorkingIndicatorEmbedded: false,
			isBashMode: false,
			isRestoringTabs: false,
			unsubscribe: undefined,
			tabSelection: undefined,
			streamingComponent: undefined,
			streamingMessage: undefined,
			toolContract: undefined,
			subagentUi: undefined,
			commandPalette: undefined,
			reloadBox: undefined,
			editorContainer: new Container(),
			programStatus: { reset: () => {}, handleEvent: () => {} },
			footer: { invalidate: () => {}, setSession: () => {}, setAutoCompactEnabled: () => {} },
			footerDataProvider: { setCwd: () => {} },
			settingsManager: {
				getDoubleEscapeAction: () => "none",
				getTerminalCapabilityOverrides: () => undefined,
				getHttpIdleTimeoutMs: () => 300_000,
				getCodeBlockIndent: () => "  ",
				isProjectTrusted: () => true,
			},
			getMarkdownTransformers: () => [],
			ui: { requestRender: () => {}, onDebug: undefined },
			defaultEditor: {
				onEscape: undefined,
				onAction: () => {},
				onCtrlD: undefined,
				onChange: undefined,
				onPasteImage: undefined,
				resetText: () => {},
				getText: () => "",
				setText: () => {},
				addToHistory: () => {},
			},
			editor: {
				getText: () => "",
				setText: () => {},
				addToHistory: () => {},
				getExpandedText: () => "",
			},
			options: {},
			// UI-only stubs (not under test):
			applyRuntimeSettings: () => {},
			bindCurrentSessionExtensions: async () => {},
			renderInitialMessages: () => {},
			updateAvailableProviderCount: async () => {},
			updateEditorBorderColor: () => {},
			updateTerminalTitle: () => {},
			refreshTabBar: () => {},
			saveTabState: () => {},
			resetExtensionUI: () => {},
			handleEvent: vi.fn(async () => {}),
			flushCompactionQueue: async () => {},
			showStatusIndicator: () => {},
			clearStatusIndicator: () => {},
			setEditorWorkingStatusIndicator: () => false,
			showError: () => {},
			showWarning: () => {},
			showStatus: () => {},
		};
		const proto = InteractiveMode.prototype as unknown as Record<string, unknown>;
		for (const name of [
			"switchTab",
			"showTabDraft",
			"rebindCurrentSession",
			"subscribeToAgent",
			"setupTabListeners",
			"executeTabPrompt",
			"setupKeyHandlers",
			"restoreQueuedMessagesToEditor",
			"clearAllQueues",
			"getAllQueuedMessages",
			"updatePendingMessagesDisplay",
			"cancelBtw",
			"detachBtw",
			"attachBtw",
			"clearBtwStatus",
			"setBtwStatusIndicator",
			"detachTabRetryUi",
			"attachTabRetryUi",
			"resetTabRetryUi",
			"restoreTabEscape",
			"getTabRetryState",
			"retryStateKey",
			"addTab",
			"configureTabRuntime",
			"renderCurrentSessionState",
			"createStreamingComponent",
			"getMarkdownThemeWithSettings",
		]) {
			host[name] = proto[name];
		}
		Object.defineProperty(host, "session", {
			get(this: Record<string, unknown>) {
				const tm = this.tabManager as SessionTabManager;
				return tm.getActiveSession();
			},
		});
		Object.defineProperty(host, "sessionManager", {
			get(this: Record<string, unknown>) {
				return (this.session as AgentSession).sessionManager;
			},
		});

		const tabManager = new SessionTabManager({
			firstRuntime: runtimeA,
			createRuntimeFactory: factory as never,
			agentDir: a.dir,
			name: "Tab 1",
			onRuntimeCreated: (runtime, tabId) => {
				(host.configureTabRuntime as (r: AgentSessionRuntime, id: string) => void)(runtime, tabId);
			},
		});
		host.tabManager = tabManager;
		(host.configureTabRuntime as (r: AgentSessionRuntime, id: string) => void)(runtimeA, "tab-1");

		const slotA = tabManager.getActiveTab()!;
		(host.setupTabListeners as (slot: TabSlot) => void)(slotA);
		(host.subscribeToAgent as () => void)();
		(host.setupKeyHandlers as () => void)();

		// Tab A starts a long task in the foreground.
		const promptA = (host.executeTabPrompt as (s: TabSlot, t: string) => Promise<void>)(slotA, "task A");
		promptA.catch(() => {});
		await waitForStreaming(a.session);

		// Create tab B (real addTab -> switchTab -> rebind), then start its task.
		const slotB = await (host.addTab as (cwd?: string) => Promise<TabSlot>)(b.dir);
		const promptB = (host.executeTabPrompt as (s: TabSlot, t: string) => Promise<void>)(slotB, "task B");
		promptB.catch(() => {});
		await waitForStreaming(b.session);

		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(a.sawAbort()).toBe(false);
		expect(a.session.isStreaming).toBe(true);
		expect(b.session.isStreaming).toBe(true);

		// User presses Escape while looking at tab B: only B (foreground) should abort.
		(host.defaultEditor as { onEscape: () => void }).onEscape();
		await promptB.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(b.sawAbort()).toBe(true);
		expect(a.sawAbort()).toBe(false);
		expect(a.session.isStreaming).toBe(true);

		// Switch back to A: loop must still be alive (UI may have dropped the partial).
		await (host.switchTab as (id: string) => Promise<void>)(slotA.id);
		expect(a.session.isStreaming).toBe(true);
		expect(a.signal()?.aborted).toBe(false);

		await a.session.abort();
		await promptA.catch(() => {});
		expect(a.sawAbort()).toBe(true);
	}, 30_000);
});
