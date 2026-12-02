import { describe, expect, mock, test } from "bun:test";
import {
	LEGACY_BATCH_TRANSLATE_PROMPT_V13,
	LEGACY_PAGE_CONTEXT_PROMPT_V13,
	LEGACY_WEB_ADAPTATION_PROMPT,
	LEGACY_WEB_ADAPTATION_PROMPT_V12_INITIAL,
} from "./legacy-web-adaptation-prompt";
import { SETTINGS_VERSION } from "./version";

mock.module("~/utils/i18n", () => ({
	t: (key: string) => key,
	i18n: { t: (key: string) => key },
}));

const mockBrowser = {
	i18n: {
		getMessage: (key: string) => key,
		getUILanguage: () => "en",
	},
	runtime: { getBrowserInfo: async () => ({}) },
};
mock.module("#imports", () => ({ browser: mockBrowser }));
mock.module("@wxt-dev/browser", () => ({ browser: mockBrowser }));

const { migrateSettings } = await import("./migration");
const { generateDefaultSettings } = await import("./default");
const { PromptSettings } = await import("./def");
const { PROMPT_ID } = await import("~/utils/constants");

describe("migrateSettings", () => {
	test("rejects null/undefined payload", () => {
		expect(() => migrateSettings(null)).toThrow();
		expect(() => migrateSettings(undefined)).toThrow();
	});

	test("migrates from v4 to v5 to final state", () => {
		const v4Settings = {
			__v: 4,
			basic: {
				enabled: true,
				theme: "system",
				selectionPopupEnabled: true,
				autoPin: false,
				floatingBallEnabled: true,
				floatingBallPosition: { side: "right", top: 20 },
				keyboardShortcutEnabled: true,
				keyboardShortcut: "Alt+T",
				selectionTranslateEnabled: true,
				selectionTranslateModifier: "Alt",
				inputTranslateEnabled: true,
				progressIndicationEnabled: true,
				translationStyle: {},
				keyboardShortcutSummarizes: false,
				keyboardShortcutForSummary: "Alt+T",
			},
			translate: {
				sourceLang: "auto",
				targetLang: "en",
				filterInteractive: true,
				translationMode: "parallel",
				inTextTranslateIconEnabled: true,
				translateFullPage: false,
				inputTranslateLang: "en",
				summaryModel: undefined,
			},
			services: {},
			queue: {
				requestConcurrency: 4,
				tokensPerMinute: 80000,
				maxBatchSize: 8,
				maxTokensPerBatch: 8000,
				cacheSize: 1000,
			},
			prompts: {},
			websiteRules: [],
			debug: {
				verboseLogging: false,
				traceLlms: false,
				traceTraditional: false,
				disableCache: false,
				simulateLatencyMs: 0,
			},
		};

		const result = migrateSettings(v4Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.basic.restorePageState).toBe(true);
		expect(result.summary.summaryDefaultPinned).toBe(false);
		expect(result.summary.summaryGeometryMaxEntries).toBe(1000);
		expect(result.translate.inTextTranslationActionsEnabled).toBe(true);
		expect(result.websiteRules).toEqual([]);
		expect(result.translate).not.toHaveProperty("summaryModel");
		expect(result.translate).not.toHaveProperty("summaryExcludedSites");
		expect(result.translate).not.toHaveProperty("summaryDefaultPinned");
		expect(result.translate).not.toHaveProperty("summaryGeometryMaxEntries");
	});

	test("migrates from v5 to v6 to final state", () => {
		const v5Settings = {
			__v: 5,
			basic: {
				enabled: true,
				theme: "system",
				selectionPopupEnabled: true,
				autoPin: false,
				floatingBallEnabled: true,
				floatingBallPosition: { side: "right", top: 20 },
				keyboardShortcutEnabled: true,
				keyboardShortcut: "Alt+T",
				selectionTranslateEnabled: true,
				selectionTranslateModifier: "Alt",
				inputTranslateEnabled: true,
				progressIndicationEnabled: true,
				translationStyle: {},
				keyboardShortcutSummarizes: false,
				keyboardShortcutForSummary: "Alt+T",
			},
			translate: {
				sourceLang: "auto",
				targetLang: "en",
				filterInteractive: true,
				translationMode: "parallel",
				inTextTranslateIconEnabled: true,
				translateFullPage: false,
				inputTranslateLang: "en",
				summaryModel: undefined,
				summaryExcludedSites: [],
			},
			services: {},
			queue: {
				requestConcurrency: 4,
				tokensPerMinute: 80000,
				maxBatchSize: 8,
				maxTokensPerBatch: 8000,
				cacheSize: 1000,
			},
			prompts: {},
			websiteRules: [],
			debug: {
				verboseLogging: false,
				traceLlms: false,
				traceTraditional: false,
				disableCache: false,
				simulateLatencyMs: 0,
			},
		};

		const result = migrateSettings(v5Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.basic.restorePageState).toBe(true);
		expect(result.summary.summaryDefaultPinned).toBe(false);
		expect(result.summary.summaryGeometryMaxEntries).toBe(1000);
		expect(result.websiteRules).toEqual([]);
		expect(result.translate).not.toHaveProperty("summaryExcludedSites");
		expect(result.translate).not.toHaveProperty("summaryDefaultPinned");
		expect(result.translate).not.toHaveProperty("summaryGeometryMaxEntries");
	});

	test("migrates from v6 to v7 to final state", () => {
		const v6Settings = {
			__v: 6,
			basic: {
				enabled: true,
				theme: "system",
				selectionPopupEnabled: true,
				autoPin: false,
				floatingBallEnabled: true,
				floatingBallPosition: { side: "right", top: 20 },
				keyboardShortcutEnabled: true,
				keyboardShortcut: "Alt+T",
				selectionTranslateEnabled: true,
				selectionTranslateModifier: "Alt",
				inputTranslateEnabled: true,
				progressIndicationEnabled: true,
				translationStyle: {},
				keyboardShortcutSummarizes: false,
				keyboardShortcutForSummary: "Alt+T",
			},
			translate: {
				sourceLang: "auto",
				targetLang: "en",
				filterInteractive: true,
				translationMode: "parallel",
				inTextTranslateIconEnabled: true,
				translateFullPage: false,
				inputTranslateLang: "en",
				summaryModel: undefined,
				summaryExcludedSites: [],
				summaryDefaultPinned: false,
			},
			services: {},
			queue: {
				requestConcurrency: 4,
				tokensPerMinute: 80000,
				maxBatchSize: 8,
				maxTokensPerBatch: 8000,
				cacheSize: 1000,
			},
			prompts: {},
			websiteRules: [],
			debug: {
				verboseLogging: false,
				traceLlms: false,
				traceTraditional: false,
				disableCache: false,
				simulateLatencyMs: 0,
			},
		};

		const result = migrateSettings(v6Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.basic.restorePageState).toBe(true);
		expect(result.summary.summaryDefaultPinned).toBe(false);
		expect(result.summary.summaryGeometryMaxEntries).toBe(1000);
		expect(result.websiteRules).toEqual([]);
		expect(result.translate).not.toHaveProperty("summaryExcludedSites");
		expect(result.translate).not.toHaveProperty("summaryDefaultPinned");
		expect(result.translate).not.toHaveProperty("summaryGeometryMaxEntries");
	});

	test("migrates from v7 to v8 to final state", () => {
		const v7Settings = {
			__v: 7,
			basic: {
				enabled: true,
				theme: "system",
				selectionPopupEnabled: true,
				autoPin: false,
				floatingBallEnabled: true,
				floatingBallPosition: { side: "right", top: 20 },
				keyboardShortcutEnabled: true,
				keyboardShortcut: "Alt+T",
				selectionTranslateEnabled: true,
				selectionTranslateModifier: "Alt",
				inputTranslateEnabled: true,
				progressIndicationEnabled: true,
				translationStyle: {},
				keyboardShortcutSummarizes: false,
				keyboardShortcutForSummary: "Alt+T",
				restorePageState: true,
			},
			translate: {
				sourceLang: "auto",
				targetLang: "en",
				filterInteractive: true,
				translationMode: "parallel",
				inTextTranslateIconEnabled: true,
				translateFullPage: false,
				inputTranslateLang: "en",
				summaryModel: undefined,
				summaryExcludedSites: [],
				summaryDefaultPinned: false,
			},
			services: {},
			queue: {
				requestConcurrency: 4,
				tokensPerMinute: 80000,
				maxBatchSize: 8,
				maxTokensPerBatch: 8000,
				cacheSize: 1000,
			},
			prompts: {},
			websiteRules: [],
			debug: {
				verboseLogging: false,
				traceLlms: false,
				traceTraditional: false,
				disableCache: false,
				simulateLatencyMs: 0,
			},
		};

		const result = migrateSettings(v7Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.summary.summaryDefaultPinned).toBe(false);
		expect(result.summary.summaryGeometryMaxEntries).toBe(1000);
		expect(result.websiteRules).toEqual([]);
		expect(result.translate).not.toHaveProperty("summaryGeometryMaxEntries");
		expect(result.translate).not.toHaveProperty("summaryExcludedSites");
		expect(result.translate).not.toHaveProperty("summaryDefaultPinned");
	});

	test("migrates from v8 to v9 converting summary excluded sites to website rules", () => {
		const v8Settings = {
			__v: 8,
			basic: {
				enabled: true,
				theme: "system",
				selectionPopupEnabled: true,
				autoPin: false,
				floatingBallEnabled: true,
				floatingBallPosition: { side: "right", top: 20 },
				keyboardShortcutEnabled: true,
				keyboardShortcut: "Alt+T",
				selectionTranslateEnabled: true,
				selectionTranslateModifier: "Alt",
				inputTranslateEnabled: true,
				progressIndicationEnabled: true,
				translationStyle: {},
				keyboardShortcutSummarizes: false,
				keyboardShortcutForSummary: "Alt+T",
				restorePageState: true,
			},
			translate: {
				sourceLang: "auto",
				targetLang: "en",
				filterInteractive: true,
				translationMode: "parallel",
				inTextTranslateIconEnabled: true,
				translateFullPage: false,
				inputTranslateLang: "en",
				summaryModel: "550e8400-e29b-41d4-a716-446655440000",
				summaryExcludedSites: ["*.example.com", "test.org"],
				summaryDefaultPinned: true,
				summaryGeometryMaxEntries: 500,
			},
			services: {},
			queue: {
				requestConcurrency: 4,
				tokensPerMinute: 80000,
				maxBatchSize: 8,
				maxTokensPerBatch: 8000,
				cacheSize: 1000,
			},
			prompts: {},
			websiteRules: [
				{
					urlPatterns: ["existing.com"],
					enableTranslation: true,
				},
			],
			debug: {
				verboseLogging: false,
				traceLlms: false,
				traceTraditional: false,
				disableCache: false,
				simulateLatencyMs: 0,
			},
		};

		const result = migrateSettings(v8Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.summary.summaryDefaultPinned).toBe(true);
		expect(result.summary.summaryGeometryMaxEntries).toBe(500);
		expect(result.summary.summaryModel).toEqual({
			modelId: "550e8400-e29b-41d4-a716-446655440000",
		});
		expect(result.translate).not.toHaveProperty("summaryExcludedSites");
		expect(result.websiteRules).toHaveLength(3);
		expect(result.websiteRules[1]).toEqual({
			urlPatterns: ["*.example.com"],
			enableSummary: false,
		});
		expect(result.websiteRules[2]).toEqual({
			urlPatterns: ["test.org"],
			enableSummary: false,
		});
	});

	test("migrates from v9 to v10 nesting LLM models under services", () => {
		const v9Settings = {
			__v: 9,
			basic: {
				enabled: true,
				theme: "system",
				selectionPopupEnabled: true,
				autoPin: false,
				floatingBallEnabled: true,
				floatingBallPosition: { side: "right", top: 20 },
				keyboardShortcutEnabled: true,
				keyboardShortcut: "Alt+T",
				selectionTranslateEnabled: true,
				selectionTranslateModifier: "Alt",
				inputTranslateEnabled: true,
				progressIndicationEnabled: true,
				translationStyle: {},
				keyboardShortcutSummarizes: false,
				keyboardShortcutForSummary: "Alt+T",
				restorePageState: true,
			},
			translate: {
				sourceLang: "auto",
				targetLang: "en",
				filterInteractive: true,
				translationMode: "parallel",
				inTextTranslateIconEnabled: true,
				inTextTranslationActionsEnabled: true,
				translateFullPage: false,
				inputTranslateLang: "en",
				inTextTranslateModel: "11111111-1111-4111-8111-111111111111",
			},
			summary: {
				summaryModel: "11111111-1111-4111-8111-111111111111",
				summaryDefaultPinned: false,
				summaryGeometryMaxEntries: 1000,
			},
			services: {
				"11111111-1111-4111-8111-111111111111": {
					type: "llm",
					name: "OpenAI",
					apiSpec: "openai",
					baseUrl: "https://api.openai.com/v1",
					apiKey: "sk-test",
					model: "gpt-5",
					temperature: 0.7,
					maxOutputTokens: 2048,
					thinkingBudget: "high",
					extraBody: { top_k: 3 },
				},
				"33333333-3333-4333-8333-333333333333": {
					type: "llm",
					name: "NoModel",
					apiSpec: "anthropic",
					baseUrl: "https://api.anthropic.com",
				},
				"44444444-4444-4444-8444-444444444444": {
					type: "traditional",
					name: "DeepL",
					apiSpec: "deepl",
					apiKey: "deepl-key",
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
			debug: {
				verboseLogging: false,
				traceLlms: false,
				traceTraditional: false,
				disableCache: false,
				simulateLatencyMs: 0,
			},
		};

		const result = migrateSettings(v9Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);

		const service = result.services["11111111-1111-4111-8111-111111111111"];
		expect(service.type).toBe("llm");
		if (service.type !== "llm") throw new Error("unreachable");
		// Model key reuses the service UUID so existing references keep working.
		expect(Object.keys(service.models)).toEqual([
			"11111111-1111-4111-8111-111111111111",
		]);
		expect(service.models["11111111-1111-4111-8111-111111111111"]).toEqual({
			name: "gpt-5",
			temperature: 0.7,
			maxOutputTokens: 2048,
			extraBody: { top_k: 3 },
		});
		expect(service).not.toHaveProperty("model");
		expect(service).not.toHaveProperty("temperature");

		const emptyService =
			result.services["33333333-3333-4333-8333-333333333333"];
		expect(emptyService.type).toBe("llm");
		if (emptyService.type !== "llm") throw new Error("unreachable");
		expect(emptyService.models).toEqual({});

		const traditional = result.services["44444444-4444-4444-8444-444444444444"];
		expect(traditional.type).toBe("traditional");
		expect(traditional).not.toHaveProperty("models");

		// References pointing at the old service UUID remain valid.
		expect(result.translate.inTextTranslateModel).toEqual({
			modelId: "11111111-1111-4111-8111-111111111111",
		});
		expect(result.summary.summaryModel).toEqual({
			modelId: "11111111-1111-4111-8111-111111111111",
		});
	});

	test("migrates from v10 to v11 adding the page-context prompt", () => {
		const defaults = generateDefaultSettings();
		const v10Settings = {
			...defaults,
			__v: 10,
			prompts: {
				...defaults.prompts,
				[PROMPT_ID.summary]: {
					...defaults.prompts[PROMPT_ID.summary],
					systemPrompt: "custom summary prompt",
				},
			},
		};
		delete (v10Settings.prompts as Record<string, unknown>)[
			PROMPT_ID.pageContext
		];

		const result = migrateSettings(v10Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.prompts[PROMPT_ID.pageContext]).toEqual(
			defaults.prompts[PROMPT_ID.pageContext],
		);
		expect(result.prompts[PROMPT_ID.batchTranslate].systemPrompt).toContain(
			"<context>",
		);
		expect(result.prompts[PROMPT_ID.translate].systemPrompt).toContain(
			"<context>",
		);
		expect(result.prompts[PROMPT_ID.explain].systemPrompt).toContain(
			"<context>",
		);
		expect(result.prompts[PROMPT_ID.summary].systemPrompt).toBe(
			"custom summary prompt",
		);
		expect(result.summary.pageContextModel).toBeUndefined();
	});

	test("migrates from v11 to v12 with an opt-in adaptation model and prompt", () => {
		const defaults = generateDefaultSettings();
		const v11Settings = {
			...defaults,
			__v: 11,
			prompts: { ...defaults.prompts },
		};
		delete (v11Settings as Record<string, unknown>).webAdaptation;
		delete (v11Settings.prompts as Record<string, unknown>)[
			PROMPT_ID.webAdaptation
		];
		const result = migrateSettings(v11Settings);
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.webAdaptation).toEqual({ autoEnabled: false, rules: [] });
		expect(result.prompts[PROMPT_ID.webAdaptation]).toEqual(
			defaults.prompts[PROMPT_ID.webAdaptation],
		);
	});

	test("upgrades unchanged saved adaptation prompts while preserving rules and names", () => {
		const defaults = generateDefaultSettings();
		const oldPrompt = {
			name: "Configured adaptation",
			...LEGACY_WEB_ADAPTATION_PROMPT,
		};
		const webAdaptation = {
			...defaults.webAdaptation,
			autoEnabled: true,
			rules: [
				{
					id: "00000000-0000-4000-8000-000000000001",
					hostname: "example.com",
					pathPatterns: ["/blog/*"],
					structureKey: "abc12345",
					enabled: false,
					source: "manual" as const,
					patch: {
						roots: ["main"],
						excludes: ["nav"],
						includes: [],
						promoteTags: [],
					},
					createdAt: 1,
					updatedAt: 1,
				},
			],
		};
		const result = migrateSettings({
			...defaults,
			__v: 12,
			webAdaptation,
			prompts: { ...defaults.prompts, [PROMPT_ID.webAdaptation]: oldPrompt },
		});
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.prompts[PROMPT_ID.webAdaptation]).toEqual({
			...defaults.prompts[PROMPT_ID.webAdaptation],
			name: oldPrompt.name,
		});
		expect(result.prompts[PROMPT_ID.webAdaptation].systemPrompt).toContain(
			"removeExcludes",
		);
		expect(result.webAdaptation).toEqual(webAdaptation);
		expect(migrateSettings(result)).toEqual(result);
	});

	test.each([
		[
			"system",
			{
				systemPrompt: `${LEGACY_WEB_ADAPTATION_PROMPT.systemPrompt}\nCustom instruction.`,
			},
		],
		[
			"user message",
			{ steps: [{ message: "Custom page analysis", output: "string" }] },
		],
		[
			"multiple steps",
			{
				steps: [
					...LEGACY_WEB_ADAPTATION_PROMPT.steps,
					{ message: "Custom follow-up", output: "string" },
				],
			},
		],
		["input/output", { input: "stringArray", output: "structured" }],
	] as const)(
		"keeps customized adaptation prompt behavior during v12 migration: %s",
		(_name, change) => {
			const defaults = generateDefaultSettings();
			const prompt = {
				name: "Custom adaptation",
				...LEGACY_WEB_ADAPTATION_PROMPT,
				...change,
			};
			const result = migrateSettings({
				...defaults,
				__v: 12,
				prompts: { ...defaults.prompts, [PROMPT_ID.webAdaptation]: prompt },
			});
			expect(result.prompts[PROMPT_ID.webAdaptation]).toEqual(
				PromptSettings.parse(prompt),
			);
			expect(result.__v).toBe(SETTINGS_VERSION);
		},
	);

	test("v13 to v14 upgrades initial v12 adaptation prompts missed by v13 and unchanged v13 defaults", () => {
		const defaults = generateDefaultSettings();
		const result = migrateSettings({
			...defaults,
			__v: 13,
			prompts: {
				...defaults.prompts,
				[PROMPT_ID.webAdaptation]: {
					name: "网页适配",
					...LEGACY_WEB_ADAPTATION_PROMPT_V12_INITIAL,
				},
				[PROMPT_ID.batchTranslate]: {
					name: "批量翻译",
					...LEGACY_BATCH_TRANSLATE_PROMPT_V13,
				},
				[PROMPT_ID.pageContext]: {
					name: "页面语境",
					...LEGACY_PAGE_CONTEXT_PROMPT_V13,
				},
			},
		});

		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.prompts[PROMPT_ID.webAdaptation]).toEqual({
			...defaults.prompts[PROMPT_ID.webAdaptation],
			name: "网页适配",
		});
		expect(result.prompts[PROMPT_ID.batchTranslate]).toEqual({
			...defaults.prompts[PROMPT_ID.batchTranslate],
			name: "批量翻译",
		});
		expect(result.prompts[PROMPT_ID.pageContext]).toEqual({
			...defaults.prompts[PROMPT_ID.pageContext],
			name: "页面语境",
		});
	});

	test("v13 to v14 preserves customized batchTranslate prompts", () => {
		const defaults = generateDefaultSettings();
		const customBatch = {
			name: "Custom Batch",
			...LEGACY_BATCH_TRANSLATE_PROMPT_V13,
			systemPrompt: `${LEGACY_BATCH_TRANSLATE_PROMPT_V13.systemPrompt}\nCustom rule.`,
		};
		const result = migrateSettings({
			...defaults,
			__v: 13,
			prompts: {
				...defaults.prompts,
				[PROMPT_ID.batchTranslate]: customBatch,
			},
		});
		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.prompts[PROMPT_ID.batchTranslate]).toEqual(
			PromptSettings.parse(customBatch),
		);
	});

	test("v14 to v15 wraps every model reference without adding overrides", () => {
		const defaults = generateDefaultSettings();
		const modelId = "11111111-1111-4111-8111-111111111111";
		const result = migrateSettings({
			...defaults,
			__v: 14,
			translate: {
				...defaults.translate,
				inTextTranslateModel: modelId,
				floatingTranslateModel: modelId,
				floatingExplainModel: modelId,
				inputTranslateModel: modelId,
			},
			summary: {
				...defaults.summary,
				summaryModel: modelId,
				pageContextModel: modelId,
			},
			websiteRules: [
				{ urlPatterns: ["example.com"], inTextTranslateModel: modelId },
			],
			webAdaptation: { autoEnabled: true, rules: [], modelId },
		});

		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.translate.inTextTranslateModel).toEqual({ modelId });
		expect(result.translate.floatingTranslateModel).toEqual({ modelId });
		expect(result.translate.floatingExplainModel).toEqual({ modelId });
		expect(result.translate.inputTranslateModel).toEqual({ modelId });
		expect(result.summary.summaryModel).toEqual({ modelId });
		expect(result.summary.pageContextModel).toEqual({ modelId });
		expect(result.websiteRules[0].inTextTranslateModel).toEqual({ modelId });
		expect(result.webAdaptation).toEqual({
			autoEnabled: true,
			rules: [],
			model: { modelId },
		});
	});

	test("v15 to v16 migration strips legacy per-model and feature thinkingBudget and repairs mixed references", () => {
		const defaults = generateDefaultSettings();
		const serviceId = "22222222-2222-4222-8222-222222222222";
		const modelId = "11111111-1111-4111-8111-111111111111";
		const input = { modelId, thinkingBudget: "low" } as const;
		const context = { modelId, thinkingBudget: "off" } as const;
		const result = migrateSettings({
			...defaults,
			__v: 15,
			services: {
				[serviceId]: {
					type: "llm",
					name: "OpenAI",
					apiSpec: "openai",
					baseUrl: "https://api.openai.com/v1",
					models: {
						[modelId]: {
							name: "gpt-5",
							thinkingBudget: "high",
						},
					},
				},
			},
			translate: {
				...defaults.translate,
				inTextTranslateModel: modelId,
				floatingTranslateModel: modelId,
				inputTranslateModel: input,
			},
			summary: {
				...defaults.summary,
				summaryModel: modelId,
				pageContextModel: context,
			},
			websiteRules: [
				{ urlPatterns: ["example.com"], inTextTranslateModel: modelId },
			],
			webAdaptation: { ...defaults.webAdaptation, model: modelId },
		});

		expect(result.__v).toBe(16);
		const llmService = result.services[serviceId];
		if (llmService?.type !== "llm") throw new Error("unreachable");
		expect(llmService.models[modelId]).toEqual({ name: "gpt-5" });
		expect(result.translate.inTextTranslateModel).toEqual({ modelId });
		expect(result.translate.floatingTranslateModel).toEqual({ modelId });
		expect(result.translate.inputTranslateModel).toEqual({ modelId });
		expect(result.summary.summaryModel).toEqual({ modelId });
		expect(result.summary.pageContextModel).toEqual({ modelId });
		expect(result.websiteRules[0].inTextTranslateModel).toEqual({ modelId });
		expect(result.webAdaptation.model).toEqual({ modelId });
		expect(migrateSettings(result)).toEqual(result);
	});

	test("v14 migration clears legacy feature effort during v16 upgrade and preserves absent references", () => {
		const defaults = generateDefaultSettings();
		const modelId = "11111111-1111-4111-8111-111111111111";
		const model = {
			modelId,
			thinkingBudget: "off",
		} as const;
		const result = migrateSettings({
			...defaults,
			__v: 14,
			translate: {
				...defaults.translate,
				inTextTranslateModel: model,
				floatingExplainModel: undefined,
			},
			webAdaptation: { ...defaults.webAdaptation, model },
		});
		expect(result.translate.inTextTranslateModel).toEqual({ modelId });
		expect(result.translate.floatingExplainModel).toBeUndefined();
		expect(result.webAdaptation.model).toEqual({ modelId });
		expect(migrateSettings(result)).toEqual(result);
	});

	test("v14 migration applies summary defaults when the section is absent", () => {
		const defaults = generateDefaultSettings();
		const v14Settings = { ...defaults, __v: 14 };
		delete (v14Settings as Record<string, unknown>).summary;

		const result = migrateSettings(v14Settings);

		expect(result.__v).toBe(SETTINGS_VERSION);
		expect(result.summary).toEqual(defaults.summary);
	});
});
