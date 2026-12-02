// A reload replaces the lifecycle extension instance, so the previous wake subscription must be released, not stacked.
import { describe, expect, it, vi } from "vitest";
import { createAgentLifecycle } from "../src/core/durable/lifecycle.ts";
import type { DurableAgentManager } from "../src/core/durable/manager.ts";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown>;

/** Attaches the factory the way the resource loader does, recording each handler for replay. */
function attach(factory: ExtensionFactory) {
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (event: string, handler: Handler) => {
			handlers.set(event, handler);
		},
		sendMessage: vi.fn(),
	} as unknown as ExtensionAPI;
	factory(pi);
	return handlers;
}

function createHost() {
	const listeners = new Set<() => void>();
	const close = vi.fn(async () => {});
	const host = {
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		reports: async () => [],
		acknowledge: async () => {},
		activeTask: async () => undefined,
		isTaskActive: () => false,
		restore: async () => {},
		close,
	} as unknown as DurableAgentManager;
	return { host, listeners, close };
}

const ctx = { isIdle: () => true, ui: { notify: vi.fn() } } as unknown as ExtensionContext;

describe("agent host lifecycle", () => {
	it("keeps one wake subscription when a reload replaces the extension", async () => {
		const { host, listeners, close } = createHost();
		// One factory, attached twice: exactly what withAgentLifecycle does on reload.
		const factory = createAgentLifecycle(host, SessionManager.inMemory());

		const first = attach(factory);
		await first.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
		expect(listeners.size).toBe(1);

		await first.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, ctx);
		expect(listeners.size).toBe(0);

		const second = attach(factory);
		await second.get("session_start")?.({ type: "session_start", reason: "reload" }, ctx);
		expect(listeners.size).toBe(1);
		// A reload keeps the host: only a real shutdown closes it.
		expect(close).not.toHaveBeenCalled();
	});

	it("closes the host on quit", async () => {
		const { host, listeners, close } = createHost();
		const handlers = attach(createAgentLifecycle(host, SessionManager.inMemory()));

		await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
		await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);

		expect(listeners.size).toBe(0);
		expect(close).toHaveBeenCalledTimes(1);
	});
});
