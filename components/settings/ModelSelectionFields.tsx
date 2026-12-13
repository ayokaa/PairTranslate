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
	selectFallbackModelSelection,
	selectFallbackModelThinkingBudget,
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
	fallbackOptions?: SelectOption[];
	value: ModelSelectionSettings | undefined;
	services: ServicesSettings;
	onChange: (value: ModelSelectionSettings | undefined) => void;
	error?: string;
	thinkingError?: string;
	fallbackError?: string;
	fallbackThinkingError?: string;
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
	const fallbackOptions = createMemo<SelectOption[]>(() => {
		const primaryId = props.value?.modelId;
		const source = props.fallbackOptions ?? props.options;
		return [
			{ value: "", label: t("settings.modelSelection.noFallback") },
			...source.filter(
				(option) => option.value !== "" && option.value !== primaryId,
			),
		];
	});
	const fallbackSupportedLevels = createMemo(() =>
		getSupportedThinkingBudgets(
			resolveLLMModel(props.services, props.value?.fallback?.modelId)?.model,
		),
	);
	const effectiveFallbackThinkingBudget = createMemo(() =>
		resolveThinkingBudget(props.services, props.value?.fallback),
	);

	return (
		<div class="flex flex-col gap-3" data-setting-group={props.label}>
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
			<Show when={Boolean(props.value?.modelId)}>
				<div class="flex flex-col gap-3 border-l-2 border-base-300 pl-3">
					<OptionSelect
						label={t("settings.modelSelection.fallbackModel")}
						helperText={t("settings.modelSelection.fallbackModelDesc")}
						options={fallbackOptions()}
						value={props.value?.fallback?.modelId ?? ""}
						error={props.fallbackError}
						onChange={(event) => {
							const fallbackModelId = event.currentTarget.value || undefined;
							props.onChange(
								selectFallbackModelSelection(
									props.services,
									props.value,
									fallbackModelId,
								),
							);
						}}
					/>
					<Show when={fallbackSupportedLevels().length > 0}>
						<OptionSelect
							label={t("settings.modelSelection.fallbackThinkingBudget")}
							options={thinkingBudgetOptions(fallbackSupportedLevels())}
							value={
								effectiveFallbackThinkingBudget() ??
								fallbackSupportedLevels()[0] ??
								""
							}
							error={props.fallbackThinkingError}
							onChange={(event) => {
								const value = event.currentTarget.value as ThinkingBudget;
								if (!value) return;
								props.onChange(
									selectFallbackModelThinkingBudget(props.value, value),
								);
							}}
						/>
					</Show>
				</div>
			</Show>
		</div>
	);
};
