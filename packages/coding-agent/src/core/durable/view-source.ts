// Adapts Durable's read-only child host to the engine-independent subagent view contract.

import type { ImageContent, TextContent, ThinkingContent, ToolCall } from "@earendil-works/pi-ai";
import type { ConversationView, LiveState } from "@earendil-works/pi-durable";
import type {
	ReadonlySubagentSource,
	SubagentViewMessage,
	SubagentViewSnapshot,
	SubagentViewState,
	SubagentViewSummary,
	SubagentViewTool,
} from "../subagent-views.ts";
import type { ChildSummary, DurableAgentManager } from "./manager.ts";

/** The three manager calls a read-only source needs; no mutation method is reachable from it. */
export type DurableViewHost = Pick<DurableAgentManager, "list" | "subscribe" | "observe">;

const DURABLE_ID = "durable";

/** Maps the manager's children and conversation documents into the shared presentation contract. */
export function createDurableSubagentSource(host: DurableViewHost): ReadonlySubagentSource {
	return {
		id: DURABLE_ID,
		list: async () => (await host.list()).map(summary),
		subscribe: (listener) => host.subscribe(listener),
		observe: async (id, observer) => {
			const childId = id.startsWith(`${DURABLE_ID}/`) ? id.slice(DURABLE_ID.length + 1) : id;
			const observation = await host.observe(childId, {
				// Durable's watch calls carry operation metadata; the shared contract forwards values only.
				advance: (call) => {
					if (call.kind === "value") observer.advance(snapshot(call.value));
				},
				end: () => observer.end(),
			});
			return { value: snapshot(observation.value), detach: () => observation.detach() };
		},
	};
}

function summary(child: ChildSummary): SubagentViewSummary {
	return {
		id: `${DURABLE_ID}/${child.id}`,
		source: DURABLE_ID,
		group: child.groupId,
		name: child.name,
		cwd: child.cwd,
		followsCwd: child.followsCwd,
		state: state(child),
		detail: detail(child),
	};
}

function state(child: ChildSummary): SubagentViewState {
	if (child.state === "working") return "working";
	if (child.state === "answered") return "answered";
	// `idle` means the child settled without answering; its outcome says how.
	return child.outcome?.status === "failed" ? "failed" : child.outcome?.status === "aborted" ? "aborted" : "pending";
}

function detail(child: ChildSummary): string | undefined {
	return child.outcome?.status === "failed"
		? child.outcome.error
		: child.outcome?.status === "aborted"
			? "stopped"
			: undefined;
}

function snapshot(view: ConversationView): SubagentViewSnapshot {
	const live = view.docs["pi.live"] as LiveState | undefined;
	const messages: SubagentViewMessage[] = [];
	const tools = new Map<string, SubagentViewTool>();
	for (const entry of view.entries) {
		for (const message of entry.model ?? []) {
			if (message.role === "toolResult") {
				const previous = tools.get(message.toolCallId);
				tools.set(message.toolCallId, {
					...previous,
					callId: message.toolCallId,
					name: message.toolName,
					status: message.isError ? "error" : "done",
					started: true,
					output: text(message.content),
					result: message,
				});
				continue;
			}
			if (message.role === "assistant") {
				for (const part of message.content) {
					if (part.type === "toolCall") {
						tools.set(part.id, {
							callId: part.id,
							name: part.name,
							status: "pending",
							args: part.arguments,
							messageIndex: messages.length,
						});
					}
				}
			}
			messages.push({
				role: message.role,
				text: text(message.content),
				...(message.role !== "system" && { message }),
			});
		}
	}
	for (const slot of live?.tools ?? []) {
		const previous = tools.get(slot.callId);
		if (previous?.result) continue;
		const diagnostics = slot.diagnostics?.map(({ severity, message }) => `[${severity}] ${message}`).join("\n");
		const output = [slot.output, diagnostics].filter(Boolean).join("\n") || slot.output;
		tools.set(slot.callId, {
			...previous,
			callId: slot.callId,
			name: slot.name,
			status: slot.status,
			started: slot.status !== "pending",
			output,
			...(slot.status === "done" && {
				result: {
					content: output ? [{ type: "text", text: output }] : [],
					details: slot.details,
					isError: slot.entry === undefined && (slot.taskId !== undefined || slot.unoffered === true),
				},
			}),
		});
	}
	return {
		messages,
		live: live?.generation?.message ? text(live.generation.message.content) : undefined,
		liveMessage: live?.generation?.message,
		tools: [...tools.values()],
	};
}

function text(content: string | readonly (TextContent | ImageContent | ThinkingContent | ToolCall)[]): string {
	if (typeof content === "string") return content;
	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}
