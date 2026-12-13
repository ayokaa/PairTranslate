import {
	normalizeSupportedThinkingBudgets,
	type ThinkingBudget,
} from "~/utils/llm/thinking";
import type {
	LLMModelSettings,
	QueueControlSettings,
	QueueOverride,
	ServiceSettings,
} from "~/utils/settings";
import type {
	FallbackModelSelectionSettings,
	ModelSelectionSettings,
} from "~/utils/settings/model-selection";

export type ServiceByType<TType extends ServiceSettings["type"]> = Extract<
	ServiceSettings,
	{ type: TType }
>;

export type LLMServiceSettings = ServiceByType<"llm">;

export interface ResolvedLLMModel {
	serviceId: string;
	service: LLMServiceSettings;
	modelId: string;
	model: LLMModelSettings;
}

/**
 * Look up an LLM model by its UUID across all services. Model references
 * (translate.*, summary.summaryModel, websiteRules) point at model UUIDs.
 */
export function resolveLLMModel(
	services: Record<string, ServiceSettings>,
	modelId: string | undefined,
): ResolvedLLMModel | undefined {
	if (!modelId) return undefined;
	for (const [serviceId, service] of Object.entries(services)) {
		if (service.type !== "llm") continue;
		// Tolerate pre-migration (v9) data that still lacks `models`: a page
		// can read storage before the background worker finishes migrating.
		const models: Record<string, LLMModelSettings> | undefined = service.models;
		const model = models?.[modelId];
		if (model) {
			return { serviceId, service, modelId, model };
		}
	}
	return undefined;
}

/**
 * Find the owning service for a model reference: a traditional service UUID
 * resolves directly, an LLM model UUID resolves to its parent service.
 */
export function findServiceForModelRef(
	services: Record<string, ServiceSettings>,
	modelId: string | undefined,
): ServiceSettings | undefined {
	if (!modelId) return undefined;
	const direct = services[modelId];
	if (direct) return direct;
	return resolveLLMModel(services, modelId)?.service;
}

/** The four flow-control limits a queue override can set, fully resolved. */
export type EffectiveQueueSettings = Required<QueueOverride>;

/**
 * Resolve flow-control limits for a model reference. Precedence is model
 * override -> owning service override -> global defaults; unknown or missing
 * references fall through to the global defaults.
 */
export function resolveQueueSettings(
	services: Record<string, ServiceSettings>,
	defaults: QueueControlSettings,
	modelId: string | undefined,
): EffectiveQueueSettings {
	const resolved = resolveLLMModel(services, modelId);
	const service =
		resolved?.service ?? findServiceForModelRef(services, modelId);
	const serviceQueue = service?.queue;
	const modelQueue = resolved?.model.queue;
	const pick = (key: keyof QueueOverride): number =>
		modelQueue?.[key] ?? serviceQueue?.[key] ?? defaults[key];

	return {
		requestConcurrency: pick("requestConcurrency"),
		tokensPerMinute: pick("tokensPerMinute"),
		maxBatchSize: pick("maxBatchSize"),
		maxTokensPerBatch: pick("maxTokensPerBatch"),
	};
}

export interface SelectionQueuePlan {
	primaryModelId: string | undefined;
	fallbackModelId: string | undefined;
	hasPrimary: boolean;
	hasFallback: boolean;
	primaryLimits: EffectiveQueueSettings;
	fallbackLimits: EffectiveQueueSettings | undefined;
	initialLimits: EffectiveQueueSettings;
}

/**
 * Resolve content-side scheduling limits for a model selection with an optional
 * fallback. Uses primary limits while primary exists and is healthy; switches
 * to fallback limits when primary is degraded or has been removed from settings.
 */
export function resolveSelectionQueuePlan(
	services: Record<string, ServiceSettings>,
	defaults: QueueControlSettings,
	selection: ModelSelectionSettings | undefined,
): SelectionQueuePlan {
	const primaryModelId = selection?.modelId;
	const rawFallbackId = selection?.fallback?.modelId;
	const hasPrimary = Boolean(
		primaryModelId && findServiceForModelRef(services, primaryModelId),
	);
	const hasFallback = Boolean(
		rawFallbackId &&
			rawFallbackId !== primaryModelId &&
			findServiceForModelRef(services, rawFallbackId),
	);
	const fallbackModelId = hasFallback ? rawFallbackId : undefined;
	const primaryLimits = resolveQueueSettings(
		services,
		defaults,
		primaryModelId,
	);
	const fallbackLimits = fallbackModelId
		? resolveQueueSettings(services, defaults, fallbackModelId)
		: undefined;
	const initialLimits =
		!hasPrimary && fallbackLimits ? fallbackLimits : primaryLimits;

	return {
		primaryModelId,
		fallbackModelId,
		hasPrimary,
		hasFallback,
		primaryLimits,
		fallbackLimits,
		initialLimits,
	};
}

export function getSupportedThinkingBudgets(
	model: LLMModelSettings | undefined,
): ThinkingBudget[] {
	return (
		normalizeSupportedThinkingBudgets(model?.supportedThinkingBudgets) ?? []
	);
}

function buildSelectionForModel(
	services: Record<string, ServiceSettings>,
	current: FallbackModelSelectionSettings | undefined,
	modelId: string,
): FallbackModelSelectionSettings {
	const history: Record<string, ThinkingBudget> = {
		...(current?.thinkingBudgetsByModel ?? {}),
	};
	if (current?.modelId && current.thinkingBudget) {
		history[current.modelId] = current.thinkingBudget;
	}

	const supported = getSupportedThinkingBudgets(
		resolveLLMModel(services, modelId)?.model,
	);

	if (supported.length === 0) {
		return Object.keys(history).length > 0
			? { modelId, thinkingBudget: undefined, thinkingBudgetsByModel: history }
			: { modelId, thinkingBudget: undefined };
	}

	const remembered = history[modelId];
	const thinkingBudget =
		remembered && supported.includes(remembered) ? remembered : supported[0];

	return {
		modelId,
		thinkingBudget,
		thinkingBudgetsByModel: {
			...history,
			[modelId]: thinkingBudget,
		},
	};
}

/**
 * Create a bound model selection when switching models in a feature slot.
 * Preserves the previous model's configured thinking effort in
 * `thinkingBudgetsByModel`, restores the target model's last configured effort
 * if still supported, or falls back to the target model's first supported level
 * (omitting thinking effort when the target model has none configured).
 * Existing fallback configuration is preserved unless it points to the newly
 * selected primary model.
 */
export function selectModelSelection(
	services: Record<string, ServiceSettings>,
	current: ModelSelectionSettings | undefined,
	modelId: string | undefined,
): ModelSelectionSettings | undefined {
	if (!modelId) return undefined;

	const base = buildSelectionForModel(services, current, modelId);
	const fallback =
		current?.fallback && current.fallback.modelId !== modelId
			? current.fallback
			: undefined;

	if (fallback) {
		return { ...base, fallback };
	}
	if (current?.fallback) {
		return { ...base, fallback: undefined };
	}
	return base;
}

/**
 * Update the thinking effort for the currently selected model and remember it
 * for that model in `thinkingBudgetsByModel`.
 */
export function selectModelThinkingBudget(
	current: ModelSelectionSettings | undefined,
	thinkingBudget: ThinkingBudget,
): ModelSelectionSettings | undefined {
	if (!current) return undefined;
	return {
		...current,
		thinkingBudget,
		thinkingBudgetsByModel: {
			...(current.thinkingBudgetsByModel ?? {}),
			[current.modelId]: thinkingBudget,
		},
	};
}

/**
 * Set or clear the optional fallback model on an existing model selection.
 * Clears fallback explicitly with `fallback: undefined` so Solid store shallow
 * merges cannot retain a stale fallback object.
 */
export function selectFallbackModelSelection(
	services: Record<string, ServiceSettings>,
	current: ModelSelectionSettings | undefined,
	fallbackModelId: string | undefined,
): ModelSelectionSettings | undefined {
	if (!current) return undefined;
	if (!fallbackModelId || fallbackModelId === current.modelId) {
		return { ...current, fallback: undefined };
	}
	return {
		...current,
		fallback: buildSelectionForModel(
			services,
			current.fallback,
			fallbackModelId,
		),
	};
}

/**
 * Update the thinking effort for the configured fallback model and remember it
 * in the fallback's `thinkingBudgetsByModel`.
 */
export function selectFallbackModelThinkingBudget(
	current: ModelSelectionSettings | undefined,
	thinkingBudget: ThinkingBudget,
): ModelSelectionSettings | undefined {
	if (!current?.fallback) return current;
	return {
		...current,
		fallback: {
			...current.fallback,
			thinkingBudget,
			thinkingBudgetsByModel: {
				...(current.fallback.thinkingBudgetsByModel ?? {}),
				[current.fallback.modelId]: thinkingBudget,
			},
		},
	};
}

export function resolveThinkingBudget(
	services: Record<string, ServiceSettings>,
	selection: FallbackModelSelectionSettings | undefined,
): ThinkingBudget | undefined {
	if (!selection) return undefined;
	const supported = getSupportedThinkingBudgets(
		resolveLLMModel(services, selection.modelId)?.model,
	);
	if (supported.length === 0) return undefined;
	if (
		selection.thinkingBudget &&
		supported.includes(selection.thinkingBudget)
	) {
		return selection.thinkingBudget;
	}
	return supported[0];
}

export function formatLLMModelLabel(
	serviceName: string,
	modelName: string,
): string {
	return `${serviceName} / ${modelName}`;
}

/** Enumerate every (service, model) pair as picker options. */
export function selectLLMModelOptions(
	services: Record<string, ServiceSettings>,
): Array<{ value: string; label: string }> {
	const options: Array<{ value: string; label: string }> = [];
	for (const service of Object.values(services)) {
		if (service.type !== "llm") continue;
		// See resolveLLMModel: pre-migration data may lack `models`.
		const models: Record<string, LLMModelSettings> | undefined = service.models;
		for (const [modelId, model] of Object.entries(models ?? {})) {
			options.push({
				value: modelId,
				label: formatLLMModelLabel(service.name, model.name),
			});
		}
	}
	return options;
}

export function selectTranslationModelOptions(
	services: Record<string, ServiceSettings>,
): Array<{ value: string; label: string }> {
	return [
		...selectLLMModelOptions(services),
		...Object.entries(selectServicesByType(services, "traditional")).map(
			([value, service]) => ({ value, label: service.name }),
		),
	];
}

export function selectServicesByType<TType extends ServiceSettings["type"]>(
	services: Record<string, ServiceSettings>,
	type: TType,
): Record<string, ServiceByType<TType>> {
	const subset: Record<string, ServiceByType<TType>> = {};
	Object.entries(services).forEach(([id, service]) => {
		if (service.type === type) {
			subset[id] = service as ServiceByType<TType>;
		}
	});
	return subset;
}

export function replaceServicesOfType<TType extends ServiceSettings["type"]>(
	services: Record<string, ServiceSettings>,
	type: TType,
	replacements: Record<string, ServiceByType<TType>>,
): Record<string, ServiceSettings> {
	const retained: Record<string, ServiceSettings> = {};
	Object.entries(services).forEach(([id, service]) => {
		if (service.type !== type) {
			retained[id] = service;
		}
	});
	return { ...retained, ...replacements };
}
