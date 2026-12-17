import { expect, it } from "vitest";
import { buildCatalog } from "../catalog/build.ts";
import zai from "../catalog/providers/zai.ts";
import { getBuiltinModel } from "../src/providers/all.ts";

it("exposes GLM-5.3-Flash on the China Coding Plan catalog", () => {
	const model = getBuiltinModel("zai-coding-cn", "glm-5.3-flash");

	expect(model).toMatchObject({
		id: "glm-5.3-flash",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		for (const id of ["glm-5.3", "glm-5.4"] as const) {
			expect(getBuiltinModel(provider, id).cost).toEqual({
				input: 1.4,
				output: 4.4,
				cacheRead: 0.26,
				cacheWrite: 0,
			});
		}
	}
});

it("preserves legacy GLM-5.2 effort and zero costs without a matching API price", () => {
	const id = "glm-5.2-highspeed";
	const catalog = buildCatalog(
		[zai],
		{
			modelsDev: {
				"zai-coding-plan": {
					models: {
						[id]: {
							id,
							name: "GLM-5.2 Highspeed",
							type: "chat",
							modalities: { input: ["text"], output: ["text"] },
							capabilities: {
								tools: { supported: true },
								reasoning: { supported: true, effort: ["high", "max"] },
							},
							api: {},
						},
					},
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

	expect(catalog.zai.chat).toMatchObject([
		{
			id,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat: { supportsReasoningEffort: true, zaiToolStream: true },
			thinkingLevelMap: {
				off: "none",
				minimal: null,
				low: null,
				medium: null,
				high: "high",
				xhigh: null,
				max: "max",
			},
		},
	]);
});
