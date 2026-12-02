import { PROMPT_ID } from "../constants";
import type { ThinkingBudget } from "../llm/thinking";
import type {
	LLMModelSettings,
	ServiceSettings,
	ServicesSettings,
} from "./def";
import { PromptSettings, SettingsSchema } from "./def";
import {
	generateDebugSettings,
	generatePromptSettings,
	generateQueueControlSettings,
	generateSummarySettings,
	generateTranslateSettings,
	generateWebAdaptationSettings,
} from "./default";
import {
	getLegacyBuiltinPromptsById,
	LEGACY_WEB_ADAPTATION_PROMPT,
	LEGACY_WEB_ADAPTATION_PROMPT_V12_INITIAL,
} from "./legacy-web-adaptation-prompt";
import type { ModelSelectionSettings } from "./model-selection";
import { SETTINGS_VERSION } from "./version";

type LegacyLLMService = {
	name: string;
	baseUrl: string;
	apiSpec: "openai" | "anthropic" | "google";
	apiKey?: string;
	model: string;
	temperature?: number;
	maxOutputTokens?: number;
};

type LegacyTraditionalService = {
	name: string;
	baseUrl?: string;
	apiSpec: "microsoft" | "google" | "deepl" | "deeplx" | "browser";
	apiKey?: string;
	region?: string;
};

type LegacyServices = {
	llmServices?: Record<string, LegacyLLMService>;
	traditionalServices?: Record<string, LegacyTraditionalService>;
};

type LegacyTranslateSettings = {
	sourceLang: string;
	targetLang: string;
	filterInteractive: boolean;
	concurrentRequests: number;
	maxBatchSize: number;
	cacheSize: number;
	translationMode: "parallel" | "replace";
	inTextTranslateIconEnabled?: boolean;
	translateFullPage: boolean;
	inTextTranslateModel?: string;
	floatingTranslateModel?: string;
	floatingExplainModel?: string;
	inputTranslateModel?: string;
	inputTranslateLang: string;
};

type LegacyModelSelection = string | ModelSelectionSettings;

type LegacySettingsV14 = Omit<
	SettingsSchema,
	"translate" | "summary" | "websiteRules" | "webAdaptation"
> & {
	translate: Omit<
		SettingsSchema["translate"],
		| "inTextTranslateModel"
		| "floatingTranslateModel"
		| "floatingExplainModel"
		| "inputTranslateModel"
	> & {
		inTextTranslateModel?: LegacyModelSelection;
		floatingTranslateModel?: LegacyModelSelection;
		floatingExplainModel?: LegacyModelSelection;
		inputTranslateModel?: LegacyModelSelection;
	};
	summary?: Omit<
		SettingsSchema["summary"],
		"summaryModel" | "pageContextModel"
	> & {
		summaryModel?: LegacyModelSelection;
		pageContextModel?: LegacyModelSelection;
	};
	websiteRules: Array<
		Omit<SettingsSchema["websiteRules"][number], "inTextTranslateModel"> & {
			inTextTranslateModel?: LegacyModelSelection;
		}
	>;
	webAdaptation: Omit<SettingsSchema["webAdaptation"], "model"> & {
		model?: ModelSelectionSettings;
		modelId?: string;
	};
};

type SettingsV1 = Omit<LegacySettingsV14, "debug"> & { __v: 1 };

type LegacySettingsV0 = Omit<SettingsV1, "services" | "prompts" | "summary"> & {
	services?: LegacyServices;
	prompts?: SettingsSchema["prompts"];
	translate?: LegacyTranslateSettings;
	__v?: number;
};

type LegacyTranslateSettingsV8 = LegacySettingsV14["translate"] & {
	summaryModel?: string;
	summaryExcludedSites?: string[];
	summaryDefaultPinned?: boolean;
	summaryGeometryMaxEntries?: number;
};

type LegacySettingsV8 = Omit<LegacySettingsV14, "translate" | "summary"> & {
	translate: LegacyTranslateSettingsV8;
};

// v9 LLM service: provider config plus a single inline `model` and
// service-level generation params. v10 nests models under `models`.
type LegacyLLMServiceV9 = Omit<
	Extract<ServiceSettings, { type: "llm" }>,
	"models"
> & {
	model?: string;
	temperature?: number;
	maxOutputTokens?: number;
	thinkingBudget?: ThinkingBudget;
	extraBody?: Record<string, unknown>;
};

type LegacySettingsV9 = Omit<LegacySettingsV14, "services"> & {
	services: Record<string, LegacyLLMServiceV9 | ServiceSettings>;
};

export const migrateSettings = (raw: unknown): SettingsSchema => {
	if (!raw || typeof raw !== "object") {
		throw new Error("Cannot migrate invalid settings payload");
	}

	let working: unknown = raw;
	let version = getSettingsVersion(raw);

	while (version < SETTINGS_VERSION) {
		if (version === 0) {
			working = migrateV0ToV1(working as LegacySettingsV0);
			version = 1;
			continue;
		}
		if (version === 1) {
			working = migrateV1ToV2(working as SettingsV1);
			version = 2;
			continue;
		}
		if (version === 2) {
			working = migrateV2ToV3(working as LegacySettingsV14);
			version = 3;
			continue;
		}
		if (version === 3) {
			working = migrateV3ToV4(working as LegacySettingsV8);
			version = 4;
			continue;
		}
		if (version === 4) {
			working = migrateV4ToV5(working as LegacySettingsV8);
			version = 5;
			continue;
		}
		if (version === 5) {
			working = migrateV5ToV6(working as LegacySettingsV8);
			version = 6;
			continue;
		}
		if (version === 6) {
			working = migrateV6ToV7(working as LegacySettingsV8);
			version = 7;
			continue;
		}
		if (version === 7) {
			working = migrateV7ToV8(working as LegacySettingsV8);
			version = 8;
			continue;
		}
		if (version === 8) {
			working = migrateV8ToV9(working as LegacySettingsV8);
			version = 9;
			continue;
		}
		if (version === 9) {
			working = migrateV9ToV10(working as LegacySettingsV9);
			version = 10;
			continue;
		}
		if (version === 10) {
			working = migrateV10ToV11(working as LegacySettingsV14);
			version = 11;
			continue;
		}
		if (version === 11) {
			working = migrateV11ToV12(working as LegacySettingsV14);
			version = 12;
			continue;
		}
		if (version === 12) {
			working = migrateV12ToV13(working as LegacySettingsV14);
			version = 13;
			continue;
		}
		if (version === 13) {
			working = migrateV13ToV14(working as LegacySettingsV14);
			version = 14;
			continue;
		}
		if (version === 14) {
			working = migrateV14ToV15(working as LegacySettingsV14);
			version = 15;
			continue;
		}
		if (version === 15) {
			working = migrateV15ToV16(working as LegacySettingsV15);
			version = 16;
			continue;
		}

		throw new Error(`Unsupported settings version: ${version}`);
	}

	const parsed = SettingsSchema.safeParse(working);
	if (!parsed.success) {
		throw new Error(
			`Invalid settings after migration: ${parsed.error.message}`,
		);
	}
	return parsed.data;
};

function migrateV0ToV1(oldSettings: LegacySettingsV0): SettingsV1 {
	const services = convertLegacyServices(oldSettings.services);
	const translate = getModernTranslateSettings(oldSettings.translate);
	const queue = buildQueueSettings(oldSettings.translate);
	return {
		basic: oldSettings.basic,
		translate: translate,
		websiteRules: oldSettings.websiteRules ?? [],
		webAdaptation: generateWebAdaptationSettings(),
		queue,
		services,
		prompts: oldSettings.prompts ?? generatePromptSettings(),
		summary: generateSummarySettings(),
		__v: 1,
	};
}

function migrateV1ToV2(oldSettings: SettingsV1): LegacySettingsV14 {
	return {
		...oldSettings,
		debug: generateDebugSettings(),
		__v: 2,
	};
}

function migrateV2ToV3(oldSettings: LegacySettingsV14): LegacySettingsV14 {
	// For v3 we reset prompts to the new defaults. Keep other settings as-is.
	return {
		...oldSettings,
		prompts: generatePromptSettings(),
		__v: 3,
	};
}

function migrateV3ToV4(oldSettings: LegacySettingsV8): LegacySettingsV8 {
	return {
		...oldSettings,
		translate: {
			...oldSettings.translate,
			summaryModel: undefined,
		},
		basic: {
			...oldSettings.basic,
			keyboardShortcutSummarizes: false,
			keyboardShortcutForSummary: "Alt+T",
		},
		prompts: generatePromptSettings(),
		__v: 4,
	};
}

function convertLegacyServices(legacy?: LegacyServices): ServicesSettings {
	const next: ServicesSettings = {};
	const llmEntries = legacy?.llmServices ?? {};
	Object.entries(llmEntries).forEach(([id, service]) => {
		const models: Record<string, LLMModelSettings> = {};
		if (service.model) {
			// Reuse the service UUID as the model key so legacy references keep working.
			models[id] = {
				name: service.model,
				...(service.temperature !== undefined && {
					temperature: service.temperature,
				}),
				...(service.maxOutputTokens !== undefined && {
					maxOutputTokens: service.maxOutputTokens,
				}),
			};
		}
		next[id] = {
			type: "llm",
			name: service.name,
			baseUrl: service.baseUrl,
			apiSpec: service.apiSpec,
			apiKey: service.apiKey,
			models,
		};
	});

	const traditionalEntries = legacy?.traditionalServices ?? {};
	Object.entries(traditionalEntries).forEach(([id, service]) => {
		next[id] = {
			type: "traditional",
			name: service.name,
			baseUrl: service.baseUrl,
			apiSpec: service.apiSpec,
			apiKey: service.apiKey,
			region: service.region,
		};
	});

	return next;
}

function getModernTranslateSettings(
	legacy?: LegacyTranslateSettings,
): LegacySettingsV14["translate"] {
	if (!legacy) {
		return generateTranslateSettings();
	}

	const defaults = generateTranslateSettings();
	const { concurrentRequests, maxBatchSize, cacheSize, ...rest } = legacy;
	void concurrentRequests;
	void maxBatchSize;
	void cacheSize;
	return {
		...defaults,
		...rest,
	};
}

function buildQueueSettings(
	legacy?: LegacyTranslateSettings,
): SettingsSchema["queue"] {
	const defaults = generateQueueControlSettings();

	return {
		requestConcurrency:
			legacy?.concurrentRequests ?? defaults.requestConcurrency,
		tokensPerMinute: defaults.tokensPerMinute,
		maxBatchSize: legacy?.maxBatchSize ?? defaults.maxBatchSize,
		maxTokensPerBatch: defaults.maxTokensPerBatch,
		cacheSize: legacy?.cacheSize ?? defaults.cacheSize,
	};
}

function migrateV4ToV5(oldSettings: LegacySettingsV8): LegacySettingsV8 {
	return {
		...oldSettings,
		translate: {
			...oldSettings.translate,
			summaryExcludedSites: [],
		},
		__v: 5,
	};
}

function migrateV5ToV6(oldSettings: LegacySettingsV8): LegacySettingsV8 {
	return {
		...oldSettings,
		translate: {
			...oldSettings.translate,
			summaryDefaultPinned: false,
		},
		__v: 6,
	};
}

function migrateV6ToV7(oldSettings: LegacySettingsV8): LegacySettingsV8 {
	return {
		...oldSettings,
		basic: {
			...oldSettings.basic,
			restorePageState: true,
		},
		__v: 7,
	};
}

function migrateV7ToV8(oldSettings: LegacySettingsV8): LegacySettingsV8 {
	return {
		...oldSettings,
		translate: {
			...oldSettings.translate,
			summaryGeometryMaxEntries: 1000,
		},
		__v: 8,
	};
}

function migrateV8ToV9(oldSettings: LegacySettingsV8): LegacySettingsV14 {
	const {
		summaryModel,
		summaryDefaultPinned,
		summaryGeometryMaxEntries,
		summaryExcludedSites,
		...restTranslate
	} = oldSettings.translate;

	const summaryRules = (summaryExcludedSites ?? []).map((pattern) => ({
		urlPatterns: [pattern],
		enableSummary: false,
	}));

	return {
		...oldSettings,
		translate: restTranslate as LegacySettingsV14["translate"],
		summary: {
			summaryModel,
			summaryDefaultPinned: summaryDefaultPinned ?? false,
			summaryGeometryMaxEntries: summaryGeometryMaxEntries ?? 1000,
		},
		websiteRules: [...oldSettings.websiteRules, ...summaryRules],
		__v: 9,
	};
}

function migrateV9ToV10(oldSettings: LegacySettingsV9): LegacySettingsV14 {
	const services: ServicesSettings = {};
	for (const [id, service] of Object.entries(oldSettings.services)) {
		if (service.type !== "llm") {
			services[id] = service;
			continue;
		}
		// Already in the v10 shape (produced by convertLegacyServices on the v0 path).
		if ("models" in service) {
			services[id] = service;
			continue;
		}
		const {
			model,
			temperature,
			maxOutputTokens,
			thinkingBudget: _thinkingBudget,
			extraBody,
			...rest
		} = service;
		const models: Record<string, LLMModelSettings> = {};
		if (model) {
			// Reuse the service UUID as the model key so every existing reference
			// (translate.*, summary.summaryModel, websiteRules) keeps pointing at it.
			models[id] = {
				name: model,
				...(temperature !== undefined && { temperature }),
				...(maxOutputTokens !== undefined && { maxOutputTokens }),
				...(extraBody !== undefined && { extraBody }),
			};
		}
		services[id] = { ...rest, models };
	}
	return { ...oldSettings, services, __v: 10 };
}

function migrateV10ToV11(oldSettings: LegacySettingsV14): LegacySettingsV14 {
	const prompts = generatePromptSettings();
	return {
		...oldSettings,
		// Reset the prompts that gain the optional <context> block, following
		// the migrateV2ToV3 precedent. Other user-customized prompts are kept.
		prompts: {
			...oldSettings.prompts,
			[PROMPT_ID.batchTranslate]: prompts[PROMPT_ID.batchTranslate],
			[PROMPT_ID.translate]: prompts[PROMPT_ID.translate],
			[PROMPT_ID.explain]: prompts[PROMPT_ID.explain],
			[PROMPT_ID.pageContext]: prompts[PROMPT_ID.pageContext],
		},
		__v: 11,
	};
}

function migrateV11ToV12(oldSettings: LegacySettingsV14): LegacySettingsV14 {
	return {
		...oldSettings,
		webAdaptation: generateWebAdaptationSettings(),
		prompts: {
			...oldSettings.prompts,
			[PROMPT_ID.webAdaptation]:
				generatePromptSettings()[PROMPT_ID.webAdaptation],
		},
		__v: 12,
	};
}

function serializePromptDefinition(prompt: unknown): string | undefined {
	const parsed = PromptSettings.safeParse(prompt);
	if (!parsed.success) return undefined;
	// Schema parsing gives a stable field order and defaults. The display name
	// is user metadata; preserve it while comparing the entire prompt behavior.
	const { name: _name, ...definition } = parsed.data;
	return JSON.stringify(definition);
}

function matchesLegacyPrompt(
	saved: unknown,
	legacySnapshots: readonly unknown[],
): { matched: true; name: string } | { matched: false } {
	const parsed = PromptSettings.safeParse(saved);
	if (!parsed.success) return { matched: false };
	const { name, ...definition } = parsed.data;
	const serialized = JSON.stringify(definition);
	const matched = legacySnapshots.some(
		(snapshot) =>
			serializePromptDefinition({ name: "_", ...(snapshot as object) }) ===
			serialized,
	);
	return matched ? { matched: true, name } : { matched: false };
}

function migrateV12ToV13(oldSettings: LegacySettingsV14): LegacySettingsV14 {
	const match = matchesLegacyPrompt(
		oldSettings.prompts[PROMPT_ID.webAdaptation],
		[LEGACY_WEB_ADAPTATION_PROMPT_V12_INITIAL, LEGACY_WEB_ADAPTATION_PROMPT],
	);
	if (match.matched) {
		return {
			...oldSettings,
			prompts: {
				...oldSettings.prompts,
				[PROMPT_ID.webAdaptation]: {
					...generatePromptSettings()[PROMPT_ID.webAdaptation],
					name: match.name,
				},
			},
			__v: 13,
		};
	}
	return { ...oldSettings, __v: 13 };
}

function migrateV13ToV14(oldSettings: LegacySettingsV14): LegacySettingsV14 {
	const defaults = generatePromptSettings();
	const legacyById = getLegacyBuiltinPromptsById();
	let changed = false;
	const nextPrompts = { ...oldSettings.prompts };
	for (const [promptId, snapshots] of Object.entries(legacyById)) {
		const replacement = defaults[promptId];
		if (!replacement) continue;
		const match = matchesLegacyPrompt(oldSettings.prompts[promptId], snapshots);
		if (match.matched) {
			nextPrompts[promptId] = { ...replacement, name: match.name };
			changed = true;
		}
	}
	return {
		...oldSettings,
		...(changed ? { prompts: nextPrompts } : {}),
		__v: 14,
	};
}

function toModelSelection(
	value: LegacyModelSelection | undefined,
): ModelSelectionSettings | undefined {
	return typeof value === "string" ? { modelId: value } : value;
}

type LegacyLLMModelV15 = LLMModelSettings & {
	thinkingBudget?: ThinkingBudget;
};

type LegacySettingsV15 = Omit<SettingsSchema, "services"> & {
	services: Record<
		string,
		| Exclude<ServiceSettings, { type: "llm" }>
		| (Omit<Extract<ServiceSettings, { type: "llm" }>, "models"> & {
				models: Record<string, LegacyLLMModelV15>;
		  })
	>;
};

function stripSelectionThinkingBudget(
	selection: LegacyModelSelection | undefined,
): ModelSelectionSettings | undefined {
	if (!selection) return undefined;
	return typeof selection === "string"
		? { modelId: selection }
		: { modelId: selection.modelId };
}

function migrateV14ToV15(oldSettings: LegacySettingsV14): LegacySettingsV15 {
	const { model, modelId, ...webAdaptation } = oldSettings.webAdaptation;
	const adaptationModel = toModelSelection(model ?? modelId);
	const summary = oldSettings.summary ?? generateSummarySettings();
	return {
		...oldSettings,
		translate: {
			...oldSettings.translate,
			inTextTranslateModel: toModelSelection(
				oldSettings.translate.inTextTranslateModel,
			),
			floatingTranslateModel: toModelSelection(
				oldSettings.translate.floatingTranslateModel,
			),
			floatingExplainModel: toModelSelection(
				oldSettings.translate.floatingExplainModel,
			),
			inputTranslateModel: toModelSelection(
				oldSettings.translate.inputTranslateModel,
			),
		},
		summary: {
			...summary,
			summaryModel: toModelSelection(summary.summaryModel),
			pageContextModel: toModelSelection(summary.pageContextModel),
		},
		websiteRules: oldSettings.websiteRules.map((rule) => ({
			...rule,
			inTextTranslateModel: toModelSelection(rule.inTextTranslateModel),
		})),
		webAdaptation: {
			...webAdaptation,
			...(adaptationModel ? { model: adaptationModel } : {}),
		},
		__v: 15,
	};
}

function migrateV15ToV16(oldSettings: LegacySettingsV15): SettingsSchema {
	const services: ServicesSettings = {};
	for (const [serviceId, service] of Object.entries(oldSettings.services)) {
		if (service.type !== "llm") {
			services[serviceId] = service;
			continue;
		}
		const models: Record<string, LLMModelSettings> = {};
		for (const [modelId, model] of Object.entries(service.models ?? {})) {
			const { thinkingBudget: _legacyBudget, ...restModel } = model;
			models[modelId] = restModel;
		}
		services[serviceId] = { ...service, models };
	}

	return {
		...oldSettings,
		services,
		translate: {
			...oldSettings.translate,
			inTextTranslateModel: stripSelectionThinkingBudget(
				oldSettings.translate.inTextTranslateModel,
			),
			floatingTranslateModel: stripSelectionThinkingBudget(
				oldSettings.translate.floatingTranslateModel,
			),
			floatingExplainModel: stripSelectionThinkingBudget(
				oldSettings.translate.floatingExplainModel,
			),
			inputTranslateModel: stripSelectionThinkingBudget(
				oldSettings.translate.inputTranslateModel,
			),
		},
		summary: {
			...oldSettings.summary,
			summaryModel: stripSelectionThinkingBudget(
				oldSettings.summary.summaryModel,
			),
			pageContextModel: stripSelectionThinkingBudget(
				oldSettings.summary.pageContextModel,
			),
		},
		websiteRules: oldSettings.websiteRules.map((rule) => ({
			...rule,
			inTextTranslateModel: stripSelectionThinkingBudget(
				rule.inTextTranslateModel,
			),
		})),
		webAdaptation: {
			...oldSettings.webAdaptation,
			...(oldSettings.webAdaptation.model
				? {
						model: stripSelectionThinkingBudget(
							oldSettings.webAdaptation.model,
						),
					}
				: {}),
		},
		__v: 16,
	};
}

function getSettingsVersion(raw: unknown): number {
	if (raw && typeof raw === "object" && "__v" in raw) {
		const candidate = (raw as { __v?: unknown }).__v;
		if (typeof candidate === "number") {
			return candidate;
		}
	}
	return 0;
}
