import { describe, expect, it } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import azure from "../catalog/providers/azure.ts";
import deepseek from "../catalog/providers/deepseek.ts";
import openai from "../catalog/providers/openai.ts";
import type { ModelsDevV2Model } from "../catalog/sources/models-dev.ts";

const incompleteModel: Omit<ModelsDevV2Model, "id"> = {
	type: "chat",
	name: "Incomplete upstream entry",
	modalities: { input: ["text"], output: ["text"] },
	capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ["none"] } },
	api: { responses: { base_url: "https://api.openai.com/v1" } },
};

const specializedModels = [
	{ id: "gpt-6.3-astra-healthcare", off: null, inputCost: 8 },
	{ id: "gpt-6.1-terra-healthcare", off: "none", inputCost: 1 },
	{ id: "gpt-6-luna-healthcare", off: "none", inputCost: 0.1 },
	{ id: "gpt-6.2-astra-law", off: null, inputCost: 8 },
];

const catalog = buildCatalog(
	[openai, azure, deepseek],
	{
		modelsDev: {
			openai: {
				models: Object.fromEntries(specializedModels.map(({ id }) => [id, { ...incompleteModel, id }])),
			},
		},
		modelsDevDecisions: {},
		openRouter: { chat: [], images: [], classifiers: [] },
		aiGateway: { chat: [], classifiers: [] },
		nvidiaModelIds: new Map(),
		radius: [],
	},
	false,
);

describe("OpenAI catalog", () => {
	it("keeps the retired GPT-5 Chat Latest alias on Azure only", () => {
		const id = "gpt-5-chat-latest";
		expect(catalog.openai.chat.some((model) => model.id === id)).toBe(false);
		expect(catalog.azure.chat.find((model) => model.id === id)).toMatchObject({
			provider: "azure",
			api: "azure-openai-responses",
			contextWindow: 128000,
			maxTokens: 16384,
		});
	});

	it.each(specializedModels)(
		"keeps authored settings for $id despite incomplete upstream data",
		({ id, off, inputCost }) => {
			expect(catalog.openai.chat.find((model) => model.id === id)).toMatchObject({
				reasoning: true,
				input: ["text", "image"],
				thinkingLevelMap: { off, minimal: null },
				contextWindow: 272000,
				maxTokens: 128000,
				cost: { input: inputCost },
			});
			expect(catalog.azure.chat.some((model) => model.id === id)).toBe(false);
		},
	);
});
