import { createMemo, For } from "solid-js";
import { unwrap } from "solid-js/store";
import { t } from "~/utils/i18n";
import type { ServicesSettings } from "~/utils/settings/def";
import type { ModelSelectionSettings } from "~/utils/settings/model-selection";
import {
	selectLLMModelOptions,
	selectModelSelection,
	selectServicesByType,
} from "~/utils/settings/services";

export function QuickModelSelect(props: {
	services: ServicesSettings;
	value?: ModelSelectionSettings;
	label?: string;
	onChange: (selection: ModelSelectionSettings | undefined) => void;
}) {
	const options = createMemo(() => [
		{ value: "", label: t("settings.translation.noModel") },
		...selectLLMModelOptions(props.services),
		...Object.entries(selectServicesByType(props.services, "traditional")).map(
			([value, service]) => ({ value, label: service.name }),
		),
	]);
	const name = () =>
		options().find((option) => option.value === props.value?.modelId)?.label;
	return (
		<label class="flex min-w-0 flex-col gap-1">
			<span class="text-xs text-base-content/70">
				{props.label ?? t("common.selectModel")}
			</span>
			<select
				class="select select-sm w-full min-w-0"
				aria-label={props.label ?? t("common.selectModel")}
				title={name()}
				onChange={(event) =>
					props.onChange(
						selectModelSelection(
							unwrap(props.services),
							props.value,
							event.currentTarget.value || undefined,
						),
					)
				}
			>
				<For each={options()}>
					{(option) => (
						<option
							value={option.value}
							selected={option.value === (props.value?.modelId ?? "")}
						>
							{option.label}
						</option>
					)}
				</For>
			</select>
		</label>
	);
}
