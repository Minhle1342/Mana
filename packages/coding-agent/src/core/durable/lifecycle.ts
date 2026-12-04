// Bind task completion and report admission through the existing extension boundary protocol.

import type { AgentSession } from "../agent-session.ts";
import type { ExtensionFactory } from "../extensions/types.ts";
import type { SessionManager } from "../session-manager.ts";
import type { DurableAgentManager } from "./manager.ts";
import { AgentReportBridge } from "./report-bridge.ts";

/** Hosts follow their parent session's lifetime without adding another AgentSession implementation. */
export const agentHosts = new WeakMap<AgentSession, DurableAgentManager>();

/** The last boundary handler closes child work only when no handler or queued input requests continuation. */
export function createAgentLifecycle(host: DurableAgentManager, parent: SessionManager): ExtensionFactory {
	return (pi) => {
		const bridge = new AgentReportBridge(parent, host);
		let unsubscribe: (() => void) | undefined;
		let wakePending = false;
		pi.on("turn_start", async () => {
			wakePending = false;
			await bridge.collect();
		});
		pi.on("turn_end", async (event) => {
			if (event.message.role !== "assistant" || event.message.stopReason !== "toolUse") return;
			const entries = await bridge.collect();
			return entries.length ? { entries, continue: true } : undefined;
		});
		pi.on("agent_before_settle", async (event) => {
			// Pending reports are dropped here on purpose: the final answer cancels remaining child work (plan §1).
			await bridge.collect();
			const owner = await host.activeTask();
			if (owner?.branchId && !parent.getBranch().some((entry) => entry.id === owner.branchId)) return;
			const last = event.context.contextMessages.findLast((message) => message.role === "assistant");
			if (
				event.outcome === "completed" &&
				(!event.continue || !event.context.canContinue) &&
				!event.context.pendingMessages.length &&
				last?.role === "assistant" &&
				last.stopReason === "stop"
			) {
				await host.finalize();
			}
		});
		pi.on("session_start", async (_event, ctx) => {
			const wake = async () => {
				if (!ctx.isIdle() || wakePending) return;
				// Latch before the first await: a report and a tree navigation can both call wake() before either
				// collects, and collect() returns the same unpersisted draft to both.
				wakePending = true;
				let sent = false;
				try {
					const owner = await host.activeTask();
					if (!owner || (owner.branchId && !parent.getBranch().some((entry) => entry.id === owner.branchId)))
						return;
					const entries = await bridge.collect();
					if (!ctx.isIdle() || !host.isTaskActive(owner.id)) return;
					if (owner.branchId && !parent.getBranch().some((entry) => entry.id === owner.branchId)) return;
					// sendMessage can queue in memory. The bridge acknowledges only a later observed JSONL append.
					const messages = entries.filter((entry) => entry.type === "custom_message");
					if (messages.length) {
						// Append the whole ready batch before its last message starts the parent turn.
						for (const [index, message] of messages.entries())
							pi.sendMessage(message, { triggerTurn: index === messages.length - 1, deliverAs: "followUp" });
						sent = true;
					} else if (bridge.needsContinuation()) {
						pi.sendMessage(
							{
								customType: "agents-resume",
								content: "Continue the unfinished task using the restored child results.",
								display: false,
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						);
						sent = true;
					}
				} finally {
					// Only an admitted batch waits for its turn; an empty or failed wake must not block later reports.
					if (!sent) wakePending = false;
				}
			};
			unsubscribe?.();
			unsubscribe = host.subscribe(() => {
				void wake().catch((error) => ctx.ui.notify(String(error), "error"));
			});
			await host.restore();
			await wake();
		});
		pi.on("session_tree", () => {
			host.changed();
		});
		pi.on("session_shutdown", async (event) => {
			unsubscribe?.();
			unsubscribe = undefined;
			if (event.reason !== "reload") await host.close();
		});
	};
}
