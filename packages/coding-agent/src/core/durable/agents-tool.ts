// Agent-only orchestration commands; presentation code receives no mutation capability.
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "../extensions/types.ts";
import type { SessionManager } from "../session-manager.ts";
import type { DurableAgentManager } from "./manager.ts";

const requestSchema = Type.Object({
	name: Type.String({ minLength: 1 }),
	task: Type.String({ minLength: 1 }),
	profile: Type.Optional(Type.String({ minLength: 1, description: "Name of a user Markdown agent profile" })),
	model: Type.Optional(Type.Object({ provider: Type.String(), modelId: Type.String() })),
	thinkingLevel: Type.Optional(
		Type.Union([
			Type.Literal("off"),
			Type.Literal("minimal"),
			Type.Literal("low"),
			Type.Literal("medium"),
			Type.Literal("high"),
			Type.Literal("xhigh"),
			Type.Literal("max"),
		]),
	),
	cwd: Type.Optional(Type.String()),
	ownedFiles: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description: "Literal repository-root-relative files (use /); opts into a retained private Git worktree",
		}),
	),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description: "Durable tool names; parent extensions and MCP tools are not installed in children",
		}),
	),
	instructions: Type.Optional(Type.String()),
});
// Provider function declarations require an object root. Conditional required fields are checked at tool admission.
const agentsSchema = Type.Object({
	action: Type.Union([
		Type.Literal("run"),
		Type.Literal("spawn"),
		Type.Literal("send"),
		Type.Literal("stop"),
		Type.Literal("archive"),
		Type.Literal("status"),
		Type.Literal("answer"),
	]),
	agents: Type.Optional(
		Type.Array(requestSchema, { minItems: 1, maxItems: 8, description: "Required for run/spawn" }),
	),
	id: Type.Optional(Type.String({ minLength: 1, description: "Required for send/stop/archive/answer" })),
	message: Type.Optional(Type.String({ minLength: 1, description: "Required for send" })),
	delivery: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])),
});

export type DurableAgentsToolDeps = {
	readonly host: DurableAgentManager;
	readonly sessionManager: SessionManager;
};

/** Registers an opt-in tool whose children live only until the owning task's successful final answer. */
export function createDurableAgentsTool({ host, sessionManager }: DurableAgentsToolDeps): ToolDefinition {
	return defineTool({
		name: "agents",
		label: "Agents",
		description:
			"Run or spawn up to eight independent coding agents. run waits for answers; spawn returns IDs immediately. " +
			"Use send (steer/followUp), stop, archive, status and answer during this task. Only you control children; their screens are read only. " +
			"Your final answer cancels remaining child work and expires every child ID. Children use Durable coding tools with an optional user Markdown profile and model, thinkingLevel, cwd, tools and instructions overrides.",
		parameters: agentsSchema,
		defaultActive: false,
		executionMode: "sequential",
		execute: async (toolCallId, params, signal, onUpdate) => {
			// Trust boundary: the schema cannot express action-specific requirements with an object-only provider declaration.
			const id = params.id ?? "";
			if (params.action !== "run" && params.action !== "spawn" && params.action !== "status" && !id)
				throw new Error("A child id is required");
			const branch = sessionManager.getBranch();
			const owner = await host.activeTask();
			if (owner?.branchId && !branch.some((entry) => entry.id === owner.branchId))
				throw new Error("Children belong to another parent branch");
			let value: unknown;
			switch (params.action) {
				case "run":
				case "spawn": {
					if (!params.agents) throw new Error("Agents are required for run/spawn");
					const requests = params.agents.map(({ name, task, profile, tools, ownedFiles, ...agent }) => ({
						name,
						task,
						profile,
						tools,
						ownedFiles,
						agent,
					}));
					if (params.action === "run") {
						value = (
							await host.run(toolCallId, requests, signal, (result) => {
								onUpdate?.({
									content: [
										{
											type: "text",
											text: `${result.name}: ${result.status}\n${result.answer ?? result.error ?? ""}`,
										},
									],
									details: {},
								});
							})
						).results;
					} else {
						const ids = await host.spawn(
							owner?.id ?? `task:${toolCallId}`,
							owner?.branchId ?? sessionManager.getLeafId() ?? "",
							toolCallId,
							requests,
							signal,
						);
						value = await host.spawnResults(ids);
					}
					break;
				}
				case "send":
					await host.send(id, toolCallId, params.message ?? "", params.delivery === "followUp");
					value = "Message admitted";
					break;
				case "stop":
					await host.stop(id, toolCallId);
					value = "Stopped";
					break;
				case "archive":
					await host.archive(id, toolCallId);
					value = "Archived";
					break;
				case "status":
					value = await host.list();
					break;
				case "answer":
					value = (await host.answer(id)) ?? { status: "working" };
					break;
			}
			return { content: [{ type: "text", text: JSON.stringify(value) }], details: { action: params.action } };
		},
	});
}
