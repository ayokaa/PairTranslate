import {
	ArrowLeft,
	ExternalLink,
	FileText,
	Globe,
	Languages,
	LayoutPanelLeft,
	Power,
	RotateCcw,
	Settings2,
	ShieldCheck,
	ShieldOff,
	WandSparkles,
} from "lucide-solid";
import {
	createEffect,
	createMemo,
	createResource,
	createSignal,
	onCleanup,
	Show,
} from "solid-js";
import { unwrap } from "solid-js/store";
import { browser } from "#imports";
import { Button } from "~/components/Button";
import { SettingsRecoveryBanner } from "~/components/SettingsRecoveryBanner";
import { SettingsSaveStatus } from "~/components/SettingsSaveStatus";
import { ButtonGroup } from "~/components/settings/ButtonGroup";
import { QuickModelSelect } from "~/components/settings/QuickModelSelect";
import { SettingsProvider, useSettings } from "~/hooks/settings";
import { createTheme } from "~/hooks/theme";
import { SUPPORTED_LANGUAGES, WEB_ADAPTATION_MESSAGE } from "~/utils/constants";
import { t } from "~/utils/i18n";
import { generateId } from "~/utils/rpc/core";
import type { WebsiteRuleSettings } from "~/utils/settings/def";
import {
	findServiceForModelRef,
	selectLLMModelOptions,
} from "~/utils/settings/services";
import { getThemeClass } from "~/utils/theme";
import { openTranslatorPopup } from "~/utils/translator-window";
import { findWebsiteRuleIndex } from "~/utils/website-rules";
import {
	PAGE_TRANSLATION_MESSAGE,
	PAGE_TRANSLATION_PORT,
	type PageTranslationStatus,
} from "../content/runtime-api";
import Website from "./pages/Website";

const Popup = () => {
	const state = useSettings();
	const theme = createTheme();
	const [editingSite, setEditingSite] = createSignal(false);
	const [working, setWorking] = createSignal(false);
	const [feedback, setFeedback] = createSignal("");
	const [pageState, setPageState] = createSignal<PageTranslationStatus>();
	const [tab] = createResource(async () => {
		const [current] = await browser.tabs.query({
			active: true,
			currentWindow: true,
		});
		try {
			return {
				id: current?.id,
				domain: new URL(current?.url ?? "").hostname,
				supported: /^https?:/.test(current?.url ?? ""),
			};
		} catch {
			return { id: current?.id, domain: "", supported: false };
		}
	});
	const rule = createMemo(() => {
		const index = findWebsiteRuleIndex(
			state.settings.websiteRules,
			tab()?.domain ?? "",
		);
		return index === null ? undefined : state.settings.websiteRules[index];
	});
	const model = () =>
		rule()?.inTextTranslateModel ??
		state.settings.translate.inTextTranslateModel;
	const modelAvailable = () =>
		Boolean(
			findServiceForModelRef(state.settings.services, model()?.modelId) ||
				findServiceForModelRef(
					state.settings.services,
					model()?.fallback?.modelId,
				),
		);
	const displayMode = () =>
		rule()?.translateMode ?? state.settings.translate.translationMode;
	const fullPage = () =>
		rule()?.translateFullPage ?? state.settings.translate.translateFullPage;
	const targetLang = () =>
		rule()?.targetLang ?? state.settings.translate.targetLang;
	const statusText = () =>
		!state.settings.basic.enabled
			? t("popup.page.disabled")
			: !tab()?.supported
				? t("popup.page.unavailable")
				: (pageState()?.running ?? 0) > 0
					? t("popup.page.translating")
					: pageState()?.translated
						? t(
								displayMode() === "parallel"
									? "popup.page.bilingual"
									: "popup.page.translated",
							)
						: t("popup.page.ready");
	createEffect(() =>
		document.documentElement.setAttribute(
			"data-theme",
			getThemeClass(theme()) ?? "",
		),
	);
	createEffect(() => {
		const current = tab();
		if (current?.id === undefined || !current.supported) return;
		const port = browser.tabs.connect(current.id, {
			name: PAGE_TRANSLATION_PORT,
			frameId: 0,
		});
		port.onMessage.addListener((message: PageTranslationStatus) =>
			setPageState(message),
		);
		port.onDisconnect.addListener(() => setPageState(undefined));
		onCleanup(() => port.disconnect());
	});
	const updateSite = (changes: Partial<WebsiteRuleSettings>) => {
		const current = rule();
		if (current?.id)
			return state.setSettingsPatch(
				["websiteRules", { id: current.id }],
				unwrap(current),
				{ ...unwrap(current), ...changes },
			);
		const domain = tab()?.domain;
		if (!domain) return Promise.resolve();
		return Promise.resolve(
			state.setSettings("websiteRules", (items) => [
				...items,
				{ id: generateId(), urlPatterns: [domain], ...changes },
			]),
		);
	};
	const sendPage = async (action: "toggle" | "summary", enabled?: boolean) => {
		const tabId = tab()?.id;
		if (tabId === undefined) return;
		setWorking(true);
		setFeedback("");
		try {
			if (!state.settings.basic.enabled)
				await state.setSettings("basic", "enabled", true);
			const result = (await browser.tabs.sendMessage(
				tabId,
				{ type: PAGE_TRANSLATION_MESSAGE, action, enabled },
				{ frameId: 0 },
			)) as PageTranslationStatus;
			if (!result?.enabled || result.error) throw new Error("Page unavailable");
			setPageState(result);
		} catch {
			setFeedback(t("popup.page.failed"));
		} finally {
			setWorking(false);
		}
	};
	const adapt = async () => {
		const tabId = tab()?.id;
		if (tabId === undefined) return;
		setWorking(true);
		setFeedback("");
		try {
			const result = await browser.tabs.sendMessage(
				tabId,
				{ type: WEB_ADAPTATION_MESSAGE },
				{ frameId: 0 },
			);
			const keys = [
				"added",
				"updated",
				"unchanged",
				"disabled",
				"noModel",
				"unavailable",
				"failed",
				"stale",
			] as const;
			setFeedback(
				t(
					`popup.webAdaptation.${keys.find((key) => key === result) ?? "failed"}`,
				),
			);
		} catch {
			setFeedback(t("popup.webAdaptation.unavailable"));
		} finally {
			setWorking(false);
		}
	};
	const actualModelName = () => {
		const current = model();
		const active = pageState()?.modelId;
		const id =
			active !== undefined &&
			(active === current?.modelId || active === current?.fallback?.modelId)
				? active
				: findServiceForModelRef(state.settings.services, current?.modelId)
					? current?.modelId
					: current?.fallback?.modelId;
		return (
			selectLLMModelOptions(state.settings.services).find(
				(option) => option.value === id,
			)?.label ?? findServiceForModelRef(state.settings.services, id)?.name
		);
	};
	return (
		<div class="flex h-full min-h-0 flex-1 flex-col gap-3 overflow-x-clip bg-base-100 p-3 text-base-content">
			<header class="flex shrink-0 items-center gap-2">
				<Globe size={18} class="shrink-0 text-primary" />
				<div class="min-w-0 flex-1">
					<h1 class="text-sm font-semibold">{t("popup.page.title")}</h1>
					<p
						class="truncate text-xs text-base-content/65"
						title={tab()?.domain}
					>
						{tab()?.domain || "PairTranslate"}
					</p>
				</div>
				<label class="flex items-center gap-2 text-xs">
					<Power size={14} />
					<span>{t("popup.page.extension")}</span>
					<input
						type="checkbox"
						class="toggle toggle-primary toggle-sm"
						aria-label={t("popup.page.extension")}
						checked={state.settings.basic.enabled}
						onChange={(event) =>
							state.setSettings("basic", "enabled", event.currentTarget.checked)
						}
					/>
				</label>
			</header>
			<Show
				when={editingSite()}
				fallback={
					<>
						<section class="rounded-box border border-base-300 bg-base-200/50 p-3">
							<p class="mb-2 text-xs font-medium" role="status">
								{statusText()}
							</p>
							<Button
								class="w-full"
								variant="primary"
								disabled={
									working() ||
									!tab()?.supported ||
									(!pageState()?.translated && !modelAvailable())
								}
								loading={working()}
								data-testid="page-translation"
								onClick={() =>
									void sendPage("toggle", !pageState()?.translated)
								}
							>
								{pageState()?.translated ? (
									<RotateCcw size={16} />
								) : (
									<Languages size={16} />
								)}
								{pageState()?.translated
									? t("popup.page.restore")
									: state.settings.basic.enabled
										? t("popup.page.translate")
										: t("popup.page.enableAndTranslate")}
							</Button>
						</section>
						<div class="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] gap-2">
							<QuickModelSelect
								services={state.settings.services}
								value={model()}
								onChange={(selection) =>
									rule()
										? void updateSite({ inTextTranslateModel: selection })
										: state.setSettings(
												"translate",
												"inTextTranslateModel",
												selection,
											)
								}
							/>
							<label class="flex min-w-0 flex-col gap-1">
								<span class="text-xs text-base-content/70">
									{t("settings.translation.targetLanguage")}
								</span>
								<select
									class="select select-sm w-full min-w-0"
									aria-label={t("settings.translation.targetLanguage")}
									onChange={(event) =>
										rule()
											? void updateSite({
													targetLang: event.currentTarget.value,
												})
											: state.setSettings(
													"translate",
													"targetLang",
													event.currentTarget.value,
												)
									}
								>
									{SUPPORTED_LANGUAGES.map((language) => (
										<option
											value={language.code}
											selected={targetLang() === language.code}
										>
											{language.nativeName}
										</option>
									))}
								</select>
							</label>
						</div>
						<Show when={pageState()?.translated && actualModelName()}>
							<p
								class="truncate text-xs text-base-content/65"
								title={actualModelName()}
							>
								{actualModelName()}
								<Show
									when={
										Boolean(model()?.fallback?.modelId) &&
										pageState()?.modelId === model()?.fallback?.modelId
									}
								>
									{" "}
									· {t("popup.page.usingFallback")}
								</Show>
							</p>
						</Show>
						<div class="grid shrink-0 grid-cols-2 gap-2">
							<div class="min-w-0">
								<p class="mb-1 text-xs text-base-content/70">
									{t("settings.translation.translateFullPage")}
								</p>
								<ButtonGroup
									size="xs"
									stretch
									options={[
										{
											value: "visible",
											label: t("settings.translation.visible"),
										},
										{
											value: "full",
											label: t("settings.translation.fullPage"),
										},
									]}
									value={fullPage() ? "full" : "visible"}
									onChange={(value) =>
										rule()
											? void updateSite({ translateFullPage: value === "full" })
											: state.setSettings(
													"translate",
													"translateFullPage",
													value === "full",
												)
									}
								/>
							</div>
							<div class="min-w-0">
								<p class="mb-1 text-xs text-base-content/70">
									{t("settings.translation.displayMode")}
								</p>
								<ButtonGroup
									size="xs"
									stretch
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
									value={displayMode()}
									onChange={(value) =>
										rule()
											? void updateSite({
													translateMode: value as "parallel" | "replace",
												})
											: state.setSettings(
													"translate",
													"translationMode",
													value as "parallel" | "replace",
												)
									}
								/>
							</div>
						</div>
						<label class="flex shrink-0 items-center justify-between gap-2 rounded-box border border-base-300 px-3 py-2 text-sm">
							<span>{t("popup.page.autoTranslate")}</span>
							<input
								type="checkbox"
								class="toggle toggle-primary toggle-sm"
								aria-label={t("popup.page.autoTranslate")}
								checked={rule()?.enableTranslation === true}
								disabled={!tab()?.supported}
								onChange={(event) =>
									void updateSite({
										enableTranslation: event.currentTarget.checked,
									})
								}
							/>
						</label>
						<Show when={!modelAvailable()}>
							<button
								type="button"
								class="text-left text-xs text-primary underline"
								onClick={() => browser.runtime.openOptionsPage()}
							>
								{t("popup.page.configureModel")}
							</button>
						</Show>
						<Show when={(pageState()?.failed ?? 0) > 0}>
							<p class="text-xs text-error" role="alert">
								{t("popup.page.partialError")}
							</p>
						</Show>
					</>
				}
			>
				<div class="min-h-0 flex-1 overflow-y-auto">
					<Button
						size="sm"
						variant="ghost"
						onClick={() => setEditingSite(false)}
					>
						<ArrowLeft size={14} />
						{t("popup.page.back")}
					</Button>
					<Website />
				</div>
			</Show>
			<div class="min-h-0 overflow-y-auto text-xs">
				<SettingsRecoveryBanner class="text-xs" />
				<SettingsSaveStatus compact />
				<Show when={feedback()}>
					<p class="wrap-break-word" role="status">
						{feedback()}
					</p>
				</Show>
			</div>
			<footer class="mt-auto grid shrink-0 grid-cols-3 gap-2 border-t border-base-300 pt-2">
				<Button
					size="sm"
					variant="ghost"
					disabled={
						working() ||
						!tab()?.supported ||
						!state.settings.summary.summaryModel ||
						!state.settings.basic.enabled
					}
					onClick={() => void sendPage("summary")}
				>
					<FileText size={14} />
					{t("summary.generate")}
				</Button>
				<Button
					size="sm"
					variant="ghost"
					onClick={openTranslatorPopup}
					title={t("popup.navigation.openTranslatorWindow")}
					aria-label={t("popup.navigation.openTranslatorWindow")}
				>
					<LayoutPanelLeft size={14} />
					{t("translatorWindow.actions.translate")}
				</Button>
				<Button size="sm" variant="ghost" onClick={() => setEditingSite(true)}>
					<Settings2 size={14} />
					{t("popup.page.siteSettings")}
				</Button>
				<Button
					size="xs"
					variant="ghost"
					disabled={
						working() || !state.settings.basic.enabled || !tab()?.supported
					}
					onClick={() => void adapt()}
				>
					<WandSparkles size={12} />
					{t("popup.webAdaptation.run")}
				</Button>
				<Button
					size="xs"
					variant="ghost"
					disabled={!tab()?.supported}
					title={
						rule()?.enableSummary === false
							? t("summary.removeFromExclusion")
							: t("summary.addToExclusion")
					}
					aria-label={
						rule()?.enableSummary === false
							? t("summary.removeFromExclusion")
							: t("summary.addToExclusion")
					}
					onClick={() =>
						void updateSite({
							enableSummary:
								rule()?.enableSummary === false ? undefined : false,
						})
					}
				>
					{rule()?.enableSummary === false ? (
						<ShieldOff size={12} />
					) : (
						<ShieldCheck size={12} />
					)}
					{t("nav.summary")}
				</Button>
				<Button
					size="xs"
					variant="ghost"
					onClick={() => browser.runtime.openOptionsPage()}
				>
					<ExternalLink size={12} />
					{t("popup.navigation.openOptions")}
				</Button>
			</footer>
		</div>
	);
};

export default () => (
	<SettingsProvider>
		<Popup />
	</SettingsProvider>
);
