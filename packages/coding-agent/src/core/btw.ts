import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type AgentMessage,
	type AgentTool,
	agentLoop,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import { contentText, normalizeContext, type RetryPolicy } from "@earendil-works/pi-ai";
import {
	type Api,
	type AssistantMessage,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import {
	DEFAULT_TOOL_SEARCH_LIMIT,
	rankToolCandidates,
	TOOL_SEARCH_DESCRIPTION,
	TOOL_SEARCH_TOOL_NAME,
	toolSearchSchema,
} from "../extensions/tool-search/tool.ts";
import { completeSummarization, getSummarizationFailure, selectMessages } from "./compaction/compaction.ts";
import { serializeConversation } from "./compaction/utils.ts";
import { convertToLlm } from "./messages.ts";

const BTW_SYSTEM_PROMPT = `You answer a side question about a coding session. The conversation so far is shown below as reference. Do not continue the conversation, do not call tools, and do not summarize the transcript unless the question asks for it. Answer in Markdown.`;

const BTW_TOOLS_SYSTEM_PROMPT = `You answer a side question about a coding session. The conversation so far is shown below as reference. Use the available tools to inspect the codebase when the answer is not in the conversation. Do not continue the conversation and do not change files. Answer in Markdown.`;

const BTW_INSTRUCTIONS = `Answer the question above using the conversation. Keep it short unless the question needs detail.`;

const MAX_ANSWER_TOKENS = 4096;

export interface GenerateBtwAnswerOptions {
	question: string;
	messages: readonly AgentMessage[];
	model: Model<Api>;
	apiKey?: string;
	headers?: Record<string, string>;
	env?: Record<string, string>;
	signal: AbortSignal;
	thinkingLevel?: ThinkingLevel;
	streamFn?: StreamFn;
	retry?: RetryPolicy;
	/** Tools a side loop may execute; when empty the one-shot path is used. */
	tools?: AgentTool[];
	/**
	 * Deferred tools a side loop can load through its own `tool_search`. Loading adds them to this run
	 * only, so the session's active tools and transcript stay untouched.
	 */
	searchableTools?: readonly AgentTool[];
	/** Session tool hooks, so extension gating and MCP readiness apply to the side run as well. */
	beforeToolCall?: (context: BeforeToolCallContext) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext) => Promise<AfterToolCallResult | undefined>;
}

/**
 * A `tool_search` bound to one side loop: matches are pushed into `loopTools`, which the loop re-reads
 * before every request, so the next call declares them without changing the session.
 */
function createSideToolSearch(
	loopTools: AgentTool[],
	searchableTools: readonly AgentTool[],
): AgentTool<typeof toolSearchSchema, { loaded: string[] }> | undefined {
	if (searchableTools.length === 0) return undefined;
	const remaining = () => {
		const loaded = new Set(loopTools.map((tool) => tool.name));
		return searchableTools.filter((tool) => !loaded.has(tool.name));
	};
	return {
		name: TOOL_SEARCH_TOOL_NAME,
		label: TOOL_SEARCH_TOOL_NAME,
		description: TOOL_SEARCH_DESCRIPTION,
		parameters: toolSearchSchema,
		execute: async (_toolCallId, { query, limit }) => {
			if (query.trim() === "") throw new Error("query must not be empty");
			const max = limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
			if (!Number.isInteger(max) || max <= 0) throw new Error("limit must be a positive integer");
			const candidates = remaining();
			const byName = new Map(candidates.map((tool) => [tool.name, tool]));
			const loaded = rankToolCandidates(candidates, query, max).flatMap((match) => {
				const tool = byName.get(match.name);
				return tool ? [tool] : [];
			});
			loopTools.push(...loaded);
			const text =
				loaded.length === 0
					? "No matching tools found."
					: `Loaded ${loaded.length} tool${loaded.length === 1 ? "" : "s"}. They are available from your next call:\n${loaded
							.map((tool) => `- ${tool.name}: ${tool.description.trim().split(/\r?\n/)[0]}`)
							.join("\n")}`;
			return { content: [{ type: "text", text }], details: { loaded: loaded.map((tool) => tool.name) } };
		},
	};
}

/**
 * Ask the model a one-off question about the messages it is given. With caller-supplied tools it
 * runs an isolated agent loop; otherwise one request. Neither path has a session id or writes state.
 */
export async function generateBtwAnswer(options: GenerateBtwAnswerOptions): Promise<string> {
	const { model } = options;
	const loopTools = options.tools ? [...options.tools] : [];
	const searchTool = createSideToolSearch(loopTools, options.searchableTools ?? []);
	if (searchTool) loopTools.push(searchTool);
	const usesTools = loopTools.length > 0;
	const systemPrompt = usesTools ? BTW_TOOLS_SYSTEM_PROMPT : BTW_SYSTEM_PROMPT;
	const contextWindow = model.contextWindow > 0 ? model.contextWindow : 128_000;
	// Leave the rest of the window for the question, the answer, and the system prompt.
	const tokenBudget = Math.floor(contextWindow * 0.6);
	const messages = selectMessages(options.messages, tokenBudget);
	const serialized = serializeConversation(convertToLlm(messages));
	const maxChars = tokenBudget * 4;
	// A single message can exceed the budget; keep the newest tail so the request still fits.
	let tailStart = Math.max(0, serialized.length - maxChars);
	// Do not start the tail on the lone low half of a surrogate pair.
	const firstCode = serialized.charCodeAt(tailStart);
	if (firstCode >= 0xdc00 && firstCode <= 0xdfff) tailStart++;
	const transcript =
		serialized.length > maxChars ? `[...earlier transcript truncated]\n${serialized.slice(tailStart)}` : serialized;
	const prompt = [
		messages.length < options.messages.length
			? `Note: only the last ${messages.length} of ${options.messages.length} messages are shown.`
			: undefined,
		`<conversation>\n${transcript}\n</conversation>`,
		`<question>\n${options.question}\n</question>`,
		BTW_INSTRUCTIONS,
	]
		.filter((part) => part !== undefined)
		.join("\n\n");
	const requestOptions: SimpleStreamOptions = {
		maxTokens: Math.min(MAX_ANSWER_TOKENS, model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY),
		signal: options.signal,
		apiKey: options.apiKey,
		headers: options.headers,
		env: options.env,
		...(model.reasoning && options.thinkingLevel && options.thinkingLevel !== "off"
			? { reasoning: options.thinkingLevel }
			: {}),
	};
	let response: AssistantMessage;
	if (usesTools) {
		const loopMessages: AgentMessage[] = [
			{ role: "system", content: systemPrompt, timestamp: Date.now() },
			{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() },
		];
		const stream = agentLoop(
			loopMessages,
			{ messages: [], tools: loopTools },
			{
				...requestOptions,
				model,
				convertToLlm,
				beforeToolCall: options.beforeToolCall,
				afterToolCall: options.afterToolCall,
			},
			options.signal,
			options.streamFn ?? streamSimple,
		);
		// agentLoop queues events until someone consumes them; discard them so the side run stays invisible.
		void (async () => {
			for await (const event of stream) void event;
		})();
		const loopResult = await stream.result();
		const final = loopResult.at(-1);
		if (!final || final.role !== "assistant") throw new Error("Side question returned no answer");
		response = final;
	} else {
		response = await completeSummarization(
			model,
			normalizeContext({
				systemPrompt,
				messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
			}),
			requestOptions,
			options.streamFn,
			options.retry,
		);
	}
	if (response.stopReason === "aborted") throw new Error("Side question was cancelled");
	const failure = getSummarizationFailure(response, "Side question");
	if (failure) throw new Error(failure);
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Side question attempted to call a tool");
	}
	if (response.stopReason !== "stop") {
		throw new Error(`Side question ended with ${response.stopReason}`);
	}
	const text = contentText(response.content).trim();
	if (!text) throw new Error("Side question returned no answer");
	return text;
}
