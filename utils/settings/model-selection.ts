import z from "zod";
import { THINKING_BUDGET_LEVELS } from "../llm/thinking";

const BaseModelSelectionSettings = z.object({
	modelId: z.uuid(),
	thinkingBudget: z.enum(THINKING_BUDGET_LEVELS).optional(),
	thinkingBudgetsByModel: z
		.record(z.uuid(), z.enum(THINKING_BUDGET_LEVELS))
		.optional(),
});

export const FallbackModelSelectionSettings = z.preprocess(
	(value) => (typeof value === "string" ? { modelId: value } : value),
	BaseModelSelectionSettings,
);
export type FallbackModelSelectionSettings = z.infer<
	typeof FallbackModelSelectionSettings
>;

// An older extension page can write a model ID into settings already marked v15.
// Normalize each reference independently while validating the current shape.
export const ModelSelectionSettings = z.preprocess(
	(value) => (typeof value === "string" ? { modelId: value } : value),
	BaseModelSelectionSettings.extend({
		fallback: FallbackModelSelectionSettings.optional(),
	}),
);
export type ModelSelectionSettings = z.infer<typeof ModelSelectionSettings>;

/**
 * Snapshot only the request-relevant fields of a ModelSelectionSettings into a
 * plain object. Reading every nested field synchronously before any `await`
 * keeps Solid's reactive tracking intact and avoids passing store proxies over
 * structured-clone RPC.
 */
export function snapshotModelSelection(
	selection: ModelSelectionSettings,
): Pick<ModelSelectionSettings, "modelId" | "thinkingBudget" | "fallback"> {
	const fallback = selection.fallback;
	return {
		modelId: selection.modelId,
		thinkingBudget: selection.thinkingBudget,
		...(fallback?.modelId
			? {
					fallback: {
						modelId: fallback.modelId,
						thinkingBudget: fallback.thinkingBudget,
					},
				}
			: {}),
	};
}
