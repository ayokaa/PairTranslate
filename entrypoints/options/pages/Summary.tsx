import { trackStore } from "@solid-primitives/deep";
import { createEffect, createSignal, on } from "solid-js";
import { reconcile, unwrap } from "solid-js/store";
import type z from "zod";
import { FormGrid } from "~/components/settings/FormGrid";
import { ModelSelectionFields } from "~/components/settings/ModelSelectionFields";
import { NumberInput } from "~/components/settings/NumberInput";
import type { SelectOption } from "~/components/settings/OptionSelect";
import { SectionResetButton } from "~/components/settings/SectionResetButton";
import { SettingsCard } from "~/components/settings/SettingsCard";
import { SettingsToggle } from "~/components/settings/SettingsToggle";
import { useSettings } from "~/hooks/settings";
import { useSettingsSection } from "~/hooks/settings-section";
import { t } from "~/utils/i18n";
import { generateSummarySettings } from "~/utils/settings";
import * as s from "~/utils/settings/def";
import { selectLLMModelOptions } from "~/utils/settings/services";

export default (props: { navId: string }) => {
	const { settings } = useSettings();
	const { localSettings, setLocalSettings, saveSettings } =
		useSettingsSection("summary");
	const [validationErrors, setValidationErrors] =
		createSignal<z.ZodError | null>(null);

	createEffect(
		on(
			() => unwrap(trackStore(localSettings)),
			(current) => {
				const result = s.SummarySettings.safeParse(current);
				if (!result.success) {
					setValidationErrors(result.error);
				} else {
					setValidationErrors(null);
					void saveSettings(result.data);
				}
			},
			{ defer: true },
		),
	);

	const [lLMOptions, setLLMOptions] = createSignal<SelectOption[]>([]);

	createEffect(() => {
		trackStore(settings.services);
		const services = unwrap(settings.services);

		const options: SelectOption[] = [
			{ value: "", label: t("settings.translation.noModel"), disabled: false },
		];

		for (const option of selectLLMModelOptions(services)) {
			options.push({ ...option, disabled: false });
		}

		setLLMOptions(options);
	});

	const getFieldError = (fieldPath: string[]) => {
		if (!validationErrors()) return null;
		return validationErrors()?.issues.find(
			(issue) =>
				issue.path.length === fieldPath.length &&
				issue.path.every((segment, index) => segment === fieldPath[index]),
		);
	};

	const handleReset = () => {
		const defaults = generateSummarySettings();
		setLocalSettings(reconcile(defaults));
	};

	return (
		<SettingsCard
			title={t("settings.summary.title")}
			navId={props.navId}
			actions={<SectionResetButton onReset={handleReset} />}
		>
			<FormGrid gap="lg">
				<ModelSelectionFields
					label={t("settings.summary.summaryModel")}
					helperText={t("settings.summary.summaryModelDesc")}
					options={lLMOptions()}
					value={localSettings.summaryModel}
					services={settings.services}
					error={getFieldError(["summaryModel"])?.message}
					thinkingError={
						getFieldError(["summaryModel", "thinkingBudget"])?.message
					}
					fallbackError={getFieldError(["summaryModel", "fallback"])?.message}
					fallbackThinkingError={
						getFieldError(["summaryModel", "fallback", "thinkingBudget"])
							?.message
					}
					onChange={(value) => setLocalSettings("summaryModel", value)}
				/>
				<ModelSelectionFields
					label={t("settings.summary.pageContextModel")}
					helperText={t("settings.summary.pageContextModelDesc")}
					options={lLMOptions()}
					value={localSettings.pageContextModel}
					services={settings.services}
					error={getFieldError(["pageContextModel"])?.message}
					thinkingError={
						getFieldError(["pageContextModel", "thinkingBudget"])?.message
					}
					fallbackError={
						getFieldError(["pageContextModel", "fallback"])?.message
					}
					fallbackThinkingError={
						getFieldError(["pageContextModel", "fallback", "thinkingBudget"])
							?.message
					}
					onChange={(value) => setLocalSettings("pageContextModel", value)}
				/>
				<SettingsToggle
					label={t("settings.summary.summaryDefaultPinned")}
					helperText={t("settings.summary.summaryDefaultPinnedDesc")}
					checked={localSettings.summaryDefaultPinned ?? false}
					onChange={(e) =>
						setLocalSettings("summaryDefaultPinned", e.target.checked)
					}
				/>
				<NumberInput
					label={t("settings.summary.summaryGeometryMaxEntries")}
					helperText={t("settings.summary.summaryGeometryMaxEntriesDesc")}
					value={localSettings.summaryGeometryMaxEntries ?? 1000}
					min={1}
					onChange={(e) =>
						setLocalSettings(
							"summaryGeometryMaxEntries",
							Number(e.target.value),
						)
					}
				/>
			</FormGrid>
		</SettingsCard>
	);
};
