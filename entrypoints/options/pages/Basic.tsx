import { For, Show } from "solid-js";
import { reconcile } from "solid-js/store";
import { browser } from "#imports";
import { Button } from "~/components/Button";
import { ButtonGroup } from "~/components/settings/ButtonGroup";
import { FormField } from "~/components/settings/FormField";
import { FormGrid } from "~/components/settings/FormGrid";
import { OptionSelect } from "~/components/settings/OptionSelect";
import { SectionResetButton } from "~/components/settings/SectionResetButton";
import { SettingsCard } from "~/components/settings/SettingsCard";
import { SettingsToggle } from "~/components/settings/SettingsToggle";
import { TranslationStyleControls } from "~/components/settings/TranslationStyleControls";
import { useSettings } from "~/hooks/settings";
import { setUiLocale, t, UI_LOCALE_LABELS, type UiLocale } from "~/utils/i18n";
import {
	getDefaultModifierKey,
	getModifierOptions,
	type SelectionTranslateModifier,
} from "~/utils/modifier";
import { generateBasicSettings } from "~/utils/settings";
import ShortcutInput from "../components/ShortcutInput";

export default (props: { navId: string }) => {
	const { settings, setSettings } = useSettings();
	const handleReset = () => {
		setSettings("basic", () => generateBasicSettings());
		void setUiLocale("auto");
	};

	const languageOptions = () => [
		{ value: "auto", label: t("settings.basic.languageAuto") },
		...Object.entries(UI_LOCALE_LABELS).map(([value, label]) => ({
			value,
			label,
		})),
	];

	const themeOptions = () => [
		{ value: "light", label: t("settings.basic.themeLight") },
		{ value: "dark", label: t("settings.basic.themeDark") },
		{ value: "system", label: t("settings.basic.themeSystem") },
	];

	const positionOptions = () => [
		{ value: "left", label: t("common.positionLeft") },
		{ value: "right", label: t("common.positionRight") },
	];

	const openShortcutSettings = () => {
		const userAgent = navigator.userAgent.toLowerCase();
		const targetUrl = userAgent.includes("firefox")
			? "about:addons#/shortcuts"
			: "chrome://extensions/shortcuts";

		if (browser.tabs?.create) {
			browser.tabs
				.create({ url: targetUrl })
				.catch(() => window.open(targetUrl, "_blank", "noopener,noreferrer"));
			return;
		}

		window.open(targetUrl, "_blank", "noopener,noreferrer");
	};
	const modifierOptions = () => getModifierOptions();
	const selectionModifier = () =>
		settings.basic.selectionTranslateModifier ?? getDefaultModifierKey();

	return (
		<SettingsCard
			title={t("settings.basic.title")}
			navId={props.navId}
			actions={<SectionResetButton onReset={handleReset} />}
		>
			<FormGrid>
				<SettingsToggle
					label={t("settings.basic.enableExtension")}
					helperText={t("settings.basic.enableExtensionDesc")}
					checked={settings.basic.enabled}
					onChange={(e) => setSettings("basic", "enabled", e.target.checked)}
				/>

				<SettingsToggle
					label={t("settings.basic.selectionPopupEnabled")}
					helperText={t("settings.basic.selectionPopupEnabledDesc")}
					checked={settings.basic.selectionPopupEnabled}
					onChange={(e) =>
						setSettings("basic", "selectionPopupEnabled", e.target.checked)
					}
				/>

				<SettingsToggle
					label={t("settings.basic.floatingBallEnabled")}
					helperText={t("settings.basic.floatingBallEnabledDesc")}
					checked={settings.basic.floatingBallEnabled}
					onChange={(e) =>
						setSettings("basic", "floatingBallEnabled", e.target.checked)
					}
				/>
			</FormGrid>

			<div class="divider" />

			<FormGrid>
				<OptionSelect
					label={t("settings.basic.language")}
					helperText={t("settings.basic.languageDesc")}
					options={languageOptions()}
					value={settings.basic.language ?? "auto"}
					onChange={(e) => {
						const nextLocale = e.currentTarget.value as UiLocale;
						setSettings("basic", "language", nextLocale);
						void setUiLocale(nextLocale);
					}}
				/>

				<FormField
					label={t("settings.basic.theme")}
					helperText={t("settings.basic.themeDesc")}
				>
					<ButtonGroup
						options={themeOptions()}
						value={settings.basic.theme}
						onChange={(value) =>
							setSettings(
								"basic",
								"theme",
								value as "light" | "dark" | "system",
							)
						}
					/>
				</FormField>

				<FormField
					label={t("settings.basic.floatingBallPosition")}
					helperText={t("settings.basic.floatingBallPositionDesc")}
				>
					<ButtonGroup
						options={positionOptions()}
						value={settings.basic.floatingBallPosition.side}
						onChange={(value) =>
							setSettings(
								"basic",
								"floatingBallPosition",
								"side",
								value as "left" | "right",
							)
						}
					/>
				</FormField>

				<FormField
					label={t("settings.translation.styleTitle")}
					helperText={t("settings.translation.styleBackgroundDesc")}
				>
					<TranslationStyleControls
						value={settings.basic.translationStyle}
						onChange={(style) => {
							if (!style) return;
							setSettings("basic", "translationStyle", reconcile(style));
						}}
					/>
				</FormField>
			</FormGrid>

			<div class="divider" />

			<FormGrid>
				<SettingsToggle
					label={t("settings.basic.keyboardShortcutEnabled")}
					helperText={t("settings.basic.keyboardShortcutEnabledDesc")}
					checked={settings.basic.keyboardShortcutEnabled}
					onChange={(e) =>
						setSettings("basic", "keyboardShortcutEnabled", e.target.checked)
					}
				/>

				<ShortcutInput
					label={t("settings.basic.keyboardShortcut")}
					description={t("settings.basic.keyboardShortcutDesc")}
					value={settings.basic.keyboardShortcut}
					disabled={!settings.basic.keyboardShortcutEnabled}
					onChange={(shortcut) =>
						setSettings("basic", "keyboardShortcut", shortcut)
					}
				/>

				<FormField
					label={t("settings.basic.keyboardShortcutConfigure")}
					helperText={t("settings.basic.keyboardShortcutConfigureDesc")}
				>
					<Button size="sm" variant="ghost" on:click={openShortcutSettings}>
						{t("common.configure")}
					</Button>
				</FormField>

				<SettingsToggle
					label={t("settings.basic.autoPin")}
					helperText={t("settings.basic.autoPinDesc")}
					checked={settings.basic.autoPin}
					onChange={(e) => setSettings("basic", "autoPin", e.target.checked)}
				/>

				<SettingsToggle
					label={t("settings.basic.inputTranslateEnabled")}
					helperText={t("settings.basic.inputTranslateEnabledDesc")}
					checked={settings.basic.inputTranslateEnabled}
					onChange={(e) =>
						setSettings("basic", "inputTranslateEnabled", e.target.checked)
					}
				/>

				<SettingsToggle
					label={t("settings.basic.keyboardShortcutSummarizes")}
					helperText={t("settings.basic.keyboardShortcutSummarizesDesc")}
					checked={settings.basic.keyboardShortcutSummarizes}
					onChange={(e) =>
						setSettings("basic", "keyboardShortcutSummarizes", e.target.checked)
					}
				/>

				<ShortcutInput
					label={t("settings.basic.keyboardShortcutForSummary")}
					description={t("settings.basic.keyboardShortcutForSummaryDesc")}
					value={settings.basic.keyboardShortcutForSummary}
					disabled={!settings.basic.keyboardShortcutSummarizes}
					onChange={(shortcut) =>
						setSettings("basic", "keyboardShortcutForSummary", shortcut)
					}
				/>

				<SettingsToggle
					label={t("settings.basic.progressIndicationEnabled")}
					helperText={t("settings.basic.progressIndicationEnabledDesc")}
					checked={settings.basic.progressIndicationEnabled}
					onChange={(e) =>
						setSettings("basic", "progressIndicationEnabled", e.target.checked)
					}
				/>

				<SettingsToggle
					label={t("settings.basic.restorePageState")}
					helperText={t("settings.basic.restorePageStateDesc")}
					checked={settings.basic.restorePageState}
					onChange={(e) =>
						setSettings("basic", "restorePageState", e.target.checked)
					}
				/>

				<FormField
					label={t("settings.basic.selectionTranslateEnabled")}
					helperText={t("settings.basic.selectionTranslateEnabledDesc")}
				>
					<div class="flex flex-col gap-2">
						<input
							type="checkbox"
							checked={settings.basic.selectionTranslateEnabled}
							class="toggle toggle-success"
							onChange={(e) =>
								setSettings(
									"basic",
									"selectionTranslateEnabled",
									e.target.checked,
								)
							}
						/>
						<Show when={settings.basic.selectionTranslateEnabled}>
							<div class="flex flex-wrap items-center gap-2 text-sm">
								<select
									class="select select-xs"
									value={selectionModifier()}
									on:change={(e) =>
										setSettings(
											"basic",
											"selectionTranslateModifier",
											e.target.value as SelectionTranslateModifier,
										)
									}
								>
									<For each={modifierOptions()}>
										{(option) => (
											<option value={option.value}>{option.label}</option>
										)}
									</For>
								</select>
								<span class="text-xs text-base-content/70">
									{t("settings.translation.selectionTranslateHintSuffix")}
								</span>
							</div>
						</Show>
					</div>
				</FormField>
			</FormGrid>
		</SettingsCard>
	);
};
