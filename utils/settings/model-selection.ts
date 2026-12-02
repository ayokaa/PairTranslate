import z from "zod";
import { THINKING_BUDGET_LEVELS } from "../llm/thinking";

// An older extension page can write a model ID into settings already marked v15.
// Normalize each reference independently while validating the current shape.
export const ModelSelectionSettings = z.preprocess(
	(value) => (typeof value === "string" ? { modelId: value } : value),
	z.object({
		modelId: z.uuid(),
		thinkingBudget: z.enum(THINKING_BUDGET_LEVELS).optional(),
	}),
);
export type ModelSelectionSettings = z.infer<typeof ModelSelectionSettings>;

export function withModelId(
	selection: ModelSelectionSettings | undefined,
	modelId: string | undefined,
): ModelSelectionSettings | undefined {
	return modelId ? { ...selection, modelId } : undefined;
}
