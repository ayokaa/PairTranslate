import { createMemo, Show } from "solid-js";
import {
	OptionSelect,
	type SelectOption,
} from "~/components/settings/OptionSelect";
import { t } from "~/utils/i18n";
import type { ThinkingBudget } from "~/utils/llm/thinking";
import type { ServicesSettings } from "~/utils/settings/def";
import type { ModelSelectionSettings } from "~/utils/settings/model-selection";
import {
	getSupportedThinkingBudgets,
	resolveLLMModel,
	resolveThinkingBudget,
	selectModelSelection,
	selectModelThinkingBudget,
} from "~/utils/settings/services";

export const thinkingBudgetOptions = (
	supported: readonly ThinkingBudget[],
): SelectOption[] =>
	supported.map((level) => ({
		value: level,
		label: t(`settings.llmModal.thinkingBudgetOptions.${level}`),
	}));

interface ModelSelectionFieldsProps {
	label: string;
	helperText?: string;
	options: SelectOption[];
	value: ModelSelectionSettings | undefined;
	services: ServicesSettings;
	onChange: (value: ModelSelectionSettings | undefined) => void;
	error?: string;
	thinkingError?: string;
}

export const ModelSelectionFields = (props: ModelSelectionFieldsProps) => {
	const supportedLevels = createMemo(() =>
		getSupportedThinkingBudgets(
			resolveLLMModel(props.services, props.value?.modelId)?.model,
		),
	);
	const effectiveThinkingBudget = createMemo(() =>
		resolveThinkingBudget(props.services, props.value),
	);

	return (
		<>
			<OptionSelect
				label={props.label}
				helperText={props.helperText}
				options={props.options}
				value={props.value?.modelId ?? ""}
				error={props.error}
				onChange={(event) => {
					const modelId = event.currentTarget.value || undefined;
					props.onChange(
						selectModelSelection(props.services, props.value, modelId),
					);
				}}
			/>
			<Show when={supportedLevels().length > 0}>
				<OptionSelect
					label={t("settings.modelSelection.thinkingBudget")}
					options={thinkingBudgetOptions(supportedLevels())}
					value={effectiveThinkingBudget() ?? supportedLevels()[0] ?? ""}
					error={props.thinkingError}
					onChange={(event) => {
						const value = event.currentTarget.value as ThinkingBudget;
						if (!value) return;
						props.onChange(selectModelThinkingBudget(props.value, value));
					}}
				/>
			</Show>
		</>
	);
};
