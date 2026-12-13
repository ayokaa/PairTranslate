import { trackStore } from "@solid-primitives/deep";
import { ArrowRight } from "lucide-solid";
import { createEffect, createMemo, createSignal, on } from "solid-js";
import { reconcile, unwrap } from "solid-js/store";
import type z from "zod";
import { ButtonGroup } from "~/components/settings/ButtonGroup";
import { FormField } from "~/components/settings/FormField";
import { FormGrid } from "~/components/settings/FormGrid";
import { ModelSelectionFields } from "~/components/settings/ModelSelectionFields";
import type { SelectOption } from "~/components/settings/OptionSelect";
import { SectionResetButton } from "~/components/settings/SectionResetButton";
import { SettingsCard } from "~/components/settings/SettingsCard";
import { SettingsToggle } from "~/components/settings/SettingsToggle";
import { useSettings } from "~/hooks/settings";
import { useSettingsSection } from "~/hooks/settings-section";
import { SUPPORTED_LANGUAGES } from "~/utils/constants";
import { t } from "~/utils/i18n";
import { generateTranslateSettings } from "~/utils/settings";
import * as s from "~/utils/settings/def";
import {
	selectLLMModelOptions,
	selectServicesByType,
} from "~/utils/settings/services";

export default (props: { navId: string }) => {
	const { settings } = useSettings();
	const { localSettings, setLocalSettings, saveSettings } =
		useSettingsSection("translate");

	const [lLMOptions, setLLMOptions] = createSignal<SelectOption[]>([]);
	const [allOptions, setAllOptions] = createSignal<SelectOption[]>([]);

	const [validationErrors, setValidationErrors] =
		createSignal<z.ZodError | null>(null);

	createEffect(
		on(
			() => unwrap(trackStore(localSettings)),
			(current) => {
				const result = s.TranslateSettings.safeParse(current);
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

	createEffect(() => {
		trackStore(settings.services);
		const services = unwrap(settings.services);
		const traditionalServices = selectServicesByType(services, "traditional");

		const options: SelectOption[] = [
			{ value: "", label: t("settings.translation.noModel"), disabled: false },
		];
		const lLMOptions = [...options];

		for (const option of selectLLMModelOptions(services)) {
			lLMOptions.push({ ...option, disabled: false });
		}

		const allOptions = [...lLMOptions];

		Object.entries(traditionalServices).forEach(([uuid, service]) => {
			allOptions.push({
				value: uuid,
				label: service.name,
				disabled: false,
			});
		});

		setLLMOptions(lLMOptions);
		setAllOptions(allOptions);
	});

	const getFieldError = (fieldPath: string[]) => {
		if (!validationErrors()) return null;
		return validationErrors()?.issues.find(
			(issue) =>
				issue.path.length === fieldPath.length &&
				issue.path.every((segment, index) => segment === fieldPath[index]),
		);
	};

	const sourceLanguageOptions = createMemo<SelectOption[]>(() => [
		{ value: "auto", label: t("settings.translation.autoDetect") },
		...SUPPORTED_LANGUAGES.map((lang) => ({
			value: lang.code,
			label: lang.nativeName,
		})),
	]);

	const targetLanguageOptions = createMemo<SelectOption[]>(() =>
		SUPPORTED_LANGUAGES.map((lang) => ({
			value: lang.code,
			label: lang.nativeName,
		})),
	);

	const handleReset = () => {
		const defaults = generateTranslateSettings();
		setLocalSettings(reconcile(defaults));
	};

	return (
		<SettingsCard
			title={t("settings.translation.title")}
			navId={props.navId}
			actions={<SectionResetButton onReset={handleReset} />}
		>
			<FormGrid gap="lg">
				<FormField
					label={t("settings.translation.translationMode")}
					helperText={t("settings.translation.translationModeDesc")}
				>
					<ButtonGroup
						options={[
							{
								value: "parallel",
								label: t("settings.translation.modeParallel"),
							},
							{
								value: "replace",
								label: t("settings.translation.modeReplace"),
							},
						]}
						value={localSettings.translationMode}
						onChange={(value) =>
							setLocalSettings(
								"translationMode",
								value as "parallel" | "replace",
							)
						}
					/>
				</FormField>

				<SettingsToggle
					label={t("settings.translation.filterInteractive")}
					helperText={t("settings.translation.filterInteractiveDesc")}
					checked={localSettings.filterInteractive}
					onChange={(e) =>
						setLocalSettings("filterInteractive", e.target.checked)
					}
				/>

				<SettingsToggle
					label={t("settings.translation.translateFullPage")}
					helperText={t("settings.translation.translateFullPageDesc")}
					checked={localSettings.translateFullPage}
					onChange={(e) =>
						setLocalSettings("translateFullPage", e.target.checked)
					}
				/>

				<SettingsToggle
					label={t("settings.translation.inTextTranslateIcon")}
					helperText={t("settings.translation.inTextTranslateIconDesc")}
					checked={localSettings.inTextTranslateIconEnabled ?? true}
					onChange={(e) =>
						setLocalSettings("inTextTranslateIconEnabled", e.target.checked)
					}
				/>

				<SettingsToggle
					label={t("settings.translation.inTextTranslationActions")}
					helperText={t("settings.translation.inTextTranslationActionsDesc")}
					checked={localSettings.inTextTranslationActionsEnabled}
					onChange={(e) =>
						setLocalSettings(
							"inTextTranslationActionsEnabled",
							e.target.checked,
						)
					}
				/>
			</FormGrid>
			<div class="divider m-0" />
			<FormGrid gap="lg">
				<div class="col-span-full rounded-2xl border border-dashed border-base-300 bg-base-50 p-4">
					<p class="text-xs font-semibold uppercase tracking-wide text-base-content/60">
						{t("settings.translation.sourceLanguage")} →{" "}
						{t("settings.translation.targetLanguage")}
					</p>
					<div class="mt-3 flex flex-wrap items-center gap-3">
						<select
							class="select select-bordered w-full flex-1"
							data-setting-label={t("settings.translation.sourceLanguage")}
							aria-label={t("settings.translation.sourceLanguage")}
							value={localSettings.sourceLang}
							onChange={(e) =>
								setLocalSettings("sourceLang", e.currentTarget.value)
							}
						>
							{sourceLanguageOptions().map((option) => (
								<option value={option.value} disabled={option.disabled}>
									{option.label}
								</option>
							))}
						</select>
						<div class="rounded-full bg-base-200 p-2">
							<ArrowRight size={16} />
						</div>
						<select
							class="select select-bordered w-full flex-1"
							data-setting-label={t("settings.translation.targetLanguage")}
							aria-label={t("settings.translation.targetLanguage")}
							value={localSettings.targetLang}
							onChange={(e) =>
								setLocalSettings("targetLang", e.currentTarget.value)
							}
						>
							{targetLanguageOptions().map((option) => (
								<option value={option.value} disabled={option.disabled}>
									{option.label}
								</option>
							))}
						</select>
					</div>
				</div>

				<ModelSelectionFields
					label={t("settings.translation.inTextTranslateModel")}
					options={allOptions()}
					value={localSettings.inTextTranslateModel}
					services={settings.services}
					error={getFieldError(["inTextTranslateModel"])?.message}
					thinkingError={
						getFieldError(["inTextTranslateModel", "thinkingBudget"])?.message
					}
					fallbackError={
						getFieldError(["inTextTranslateModel", "fallback"])?.message
					}
					fallbackThinkingError={
						getFieldError([
							"inTextTranslateModel",
							"fallback",
							"thinkingBudget",
						])?.message
					}
					onChange={(value) => setLocalSettings("inTextTranslateModel", value)}
				/>

				<ModelSelectionFields
					label={t("settings.translation.floatingTranslateModel")}
					options={allOptions()}
					value={localSettings.floatingTranslateModel}
					services={settings.services}
					error={getFieldError(["floatingTranslateModel"])?.message}
					thinkingError={
						getFieldError(["floatingTranslateModel", "thinkingBudget"])?.message
					}
					fallbackError={
						getFieldError(["floatingTranslateModel", "fallback"])?.message
					}
					fallbackThinkingError={
						getFieldError([
							"floatingTranslateModel",
							"fallback",
							"thinkingBudget",
						])?.message
					}
					onChange={(value) =>
						setLocalSettings("floatingTranslateModel", value)
					}
				/>

				<ModelSelectionFields
					label={t("settings.translation.floatingExplainModel")}
					options={lLMOptions()}
					value={localSettings.floatingExplainModel}
					services={settings.services}
					error={getFieldError(["floatingExplainModel"])?.message}
					thinkingError={
						getFieldError(["floatingExplainModel", "thinkingBudget"])?.message
					}
					fallbackError={
						getFieldError(["floatingExplainModel", "fallback"])?.message
					}
					fallbackThinkingError={
						getFieldError([
							"floatingExplainModel",
							"fallback",
							"thinkingBudget",
						])?.message
					}
					onChange={(value) => setLocalSettings("floatingExplainModel", value)}
				/>

				<ModelSelectionFields
					label={t("settings.translation.inputTranslateModel")}
					options={allOptions()}
					value={localSettings.inputTranslateModel}
					services={settings.services}
					error={getFieldError(["inputTranslateModel"])?.message}
					thinkingError={
						getFieldError(["inputTranslateModel", "thinkingBudget"])?.message
					}
					fallbackError={
						getFieldError(["inputTranslateModel", "fallback"])?.message
					}
					fallbackThinkingError={
						getFieldError(["inputTranslateModel", "fallback", "thinkingBudget"])
							?.message
					}
					onChange={(value) => setLocalSettings("inputTranslateModel", value)}
				/>
				<FormField label={t("settings.translation.inputTargetLanguage")}>
					<select
						class="select select-bordered w-full"
						aria-label={t("settings.translation.inputTargetLanguage")}
						data-setting-label={t("settings.translation.inputTargetLanguage")}
						onChange={(event) =>
							setLocalSettings("inputTranslateLang", event.currentTarget.value)
						}
					>
						{SUPPORTED_LANGUAGES.map((language) => (
							<option
								value={language.code}
								selected={language.code === localSettings.inputTranslateLang}
							>
								{language.nativeName}
							</option>
						))}
					</select>
				</FormField>
			</FormGrid>
		</SettingsCard>
	);
};
