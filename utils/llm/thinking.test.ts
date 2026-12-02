import { expect, test } from "bun:test";
import { ThinkingLevel } from "@google/genai";
import { SettingsSchema } from "~/utils/settings/def";
import {
	getAnthropicThinkingConfig,
	getGoogleThinkingConfig,
	getMinimaxReasoningConfig,
	getOpenAIReasoningConfig,
	getSiliconFlowReasoningConfig,
	isGemini3Model,
} from "./thinking";

test("settings schema accepts missing and configured thinkingBudget", () => {
	const withoutThinkingBudget = SettingsSchema.safeParse({
		__v: 3,
		basic: {
			enabled: true,
			theme: "system",
			selectionPopupEnabled: true,
			autoPin: false,
			floatingBallEnabled: true,
			floatingBallPosition: {
				side: "right",
				top: 20,
			},
			keyboardShortcutEnabled: true,
			keyboardShortcut: "Alt+T",
			selectionTranslateEnabled: true,
			selectionTranslateModifier: "Alt",
			inputTranslateEnabled: true,
			progressIndicationEnabled: true,
			translationStyle: {},
		},
		translate: {
			sourceLang: "auto",
			targetLang: "en",
			filterInteractive: true,
			translationMode: "parallel",
			inTextTranslateIconEnabled: true,
			translateFullPage: false,
			inputTranslateLang: "en",
		},
		services: {
			"11111111-1111-4111-8111-111111111111": {
				type: "llm",
				name: "OpenAI",
				apiSpec: "openai",
				baseUrl: "https://api.openai.com/v1",
				models: {
					"22222222-2222-4222-8222-222222222222": {
						name: "gpt-5",
					},
				},
			},
		},
		queue: {
			requestConcurrency: 4,
			tokensPerMinute: 80000,
			maxBatchSize: 8,
			maxTokensPerBatch: 8000,
			cacheSize: 1000,
		},
		prompts: {},
		websiteRules: [],
		webAdaptation: { autoEnabled: false, rules: [] },
		debug: {
			verboseLogging: false,
			traceLlms: false,
			traceTraditional: false,
			disableCache: false,
			simulateLatencyMs: 0,
		},
	});
	expect(withoutThinkingBudget.success).toBe(true);

	const withThinkingBudget = SettingsSchema.safeParse({
		...withoutThinkingBudget.data,
		services: {
			"11111111-1111-4111-8111-111111111111": {
				type: "llm",
				name: "OpenAI",
				apiSpec: "openai",
				baseUrl: "https://api.openai.com/v1",
				models: {
					"22222222-2222-4222-8222-222222222222": {
						name: "gpt-5",
						supportedThinkingBudgets: ["xhigh", "low", "xhigh"],
					},
				},
			},
		},
	});
	expect(withThinkingBudget.success).toBe(true);
	if (withThinkingBudget.success) {
		const service =
			withThinkingBudget.data.services["11111111-1111-4111-8111-111111111111"];
		if (service?.type !== "llm") throw new Error("unreachable");
		expect(
			service.models["22222222-2222-4222-8222-222222222222"]
				.supportedThinkingBudgets,
		).toEqual(["low", "xhigh"]);
	}
});

test("openai reasoning config includes all combined fields", () => {
	expect(getOpenAIReasoningConfig("off")).toEqual({
		reasoningEffort: "none",
		extraBody: {
			reasoning: {
				effort: "none",
			},
			thinking: {
				type: "disabled",
			},
		},
	});

	expect(getOpenAIReasoningConfig("high")).toEqual({
		reasoningEffort: "high",
		extraBody: {
			reasoning: {
				effort: "high",
			},
			thinking: {
				type: "enabled",
			},
		},
	});

	expect(getOpenAIReasoningConfig("max")).toEqual({
		reasoningEffort: "max",
		extraBody: {
			reasoning: {
				effort: "max",
			},
			thinking: {
				type: "enabled",
			},
		},
	});
});

test("minimax reasoning config uses adaptive thinking type", () => {
	expect(getMinimaxReasoningConfig("off")).toEqual({
		reasoningEffort: "none",
		extraBody: {
			reasoning: {
				effort: "none",
			},
			thinking: {
				type: "disabled",
			},
		},
	});

	expect(getMinimaxReasoningConfig("high")).toEqual({
		reasoningEffort: "high",
		extraBody: {
			reasoning: {
				effort: "high",
			},
			thinking: {
				type: "adaptive",
			},
		},
	});

	expect(getMinimaxReasoningConfig("max")).toEqual({
		reasoningEffort: "max",
		extraBody: {
			reasoning: {
				effort: "max",
			},
			thinking: {
				type: "adaptive",
			},
		},
	});
});

test("siliconflow reasoning config uses enable_thinking and thinking_budget", () => {
	expect(getSiliconFlowReasoningConfig(undefined)).toEqual({});

	expect(getSiliconFlowReasoningConfig("off")).toEqual({
		extraBody: {
			enable_thinking: false,
		},
	});

	expect(getSiliconFlowReasoningConfig("low")).toEqual({
		extraBody: {
			enable_thinking: true,
			thinking_budget: 1024,
		},
	});

	expect(getSiliconFlowReasoningConfig("medium")).toEqual({
		extraBody: {
			enable_thinking: true,
			thinking_budget: 4096,
		},
	});

	expect(getSiliconFlowReasoningConfig("max")).toEqual({
		extraBody: {
			enable_thinking: true,
			thinking_budget: 32768,
		},
	});
});

test("anthropic thinking config clamps budget and omits off", () => {
	expect(getAnthropicThinkingConfig(undefined, 4096)).toBeUndefined();
	expect(getAnthropicThinkingConfig("off", 4096)).toBeUndefined();
	expect(getAnthropicThinkingConfig("low", 4096)).toEqual({
		type: "enabled",
		budget_tokens: 1024,
	});
	expect(getAnthropicThinkingConfig("xhigh", 2048)).toEqual({
		type: "enabled",
		budget_tokens: 1945,
	});
	expect(getAnthropicThinkingConfig("max", 2048)).toEqual({
		type: "enabled",
		budget_tokens: 2047,
	});
});

test("gemini 3 models use thinkingLevel", () => {
	expect(isGemini3Model("gemini-3-pro")).toBe(true);
	expect(getGoogleThinkingConfig("gemini-3-pro", "low", 4096)).toEqual({
		includeThoughts: true,
		thinkingLevel: ThinkingLevel.LOW,
	});
	expect(getGoogleThinkingConfig("gemini-3-flash", "medium", 4096)).toEqual({
		includeThoughts: true,
		thinkingLevel: ThinkingLevel.MEDIUM,
	});
	expect(getGoogleThinkingConfig("gemini-3-pro", "max", 4096)).toEqual({
		includeThoughts: true,
		thinkingLevel: ThinkingLevel.HIGH,
	});
});

test("gemini 2.5 models use thinkingBudget", () => {
	expect(getGoogleThinkingConfig("gemini-2.5-pro", "off", 4096)).toEqual({
		includeThoughts: true,
		thinkingBudget: 128,
	});
	expect(getGoogleThinkingConfig("gemini-2.5-flash", "high", 12000)).toEqual({
		includeThoughts: true,
		thinkingBudget: 9600,
	});
	expect(getGoogleThinkingConfig("gemini-2.5-flash", "max", 12000)).toEqual({
		includeThoughts: true,
		thinkingBudget: 11999,
	});
});
