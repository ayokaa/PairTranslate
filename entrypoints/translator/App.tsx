import { trackStore } from "@solid-primitives/deep";
import {
	Copy,
	FileText,
	History,
	Languages,
	LayoutPanelLeft,
	TextCursorInput,
} from "lucide-solid";
import {
	batch,
	createEffect,
	createMemo,
	createSignal,
	For,
	type JSX,
	onMount,
	Show,
} from "solid-js";
import { unwrap } from "solid-js/store";
import { Button } from "~/components/Button";
import { Loading } from "~/components/Loading";
import { MdStyled } from "~/components/MD";
import { ScrollableReasoning } from "~/components/Reasoning";
import { Select, type SelectOption } from "~/components/Select";
import { SettingsRecoveryBanner } from "~/components/SettingsRecoveryBanner";
import { thinkingBudgetOptions } from "~/components/settings/ModelSelectionFields";
import { QuickModelSelect } from "~/components/settings/QuickModelSelect";
import { SettingsProvider, useSettings } from "~/hooks/settings";
import { createTheme } from "~/hooks/theme";
import { createTranslation } from "~/hooks/translation";
import {
	getNativeName,
	PROMPT_ID,
	SUPPORTED_LANGUAGES,
} from "~/utils/constants";
import { t } from "~/utils/i18n";
import { isApple } from "~/utils/isapple";
import type { ThinkingBudget } from "~/utils/llm/thinking";
import type { ModelSelectionSettings } from "~/utils/settings/model-selection";
import {
	getSupportedThinkingBudgets,
	resolveLLMModel,
	resolveThinkingBudget,
	selectLLMModelOptions,
	selectModelSelection,
	selectModelThinkingBudget,
	selectServicesByType,
} from "~/utils/settings/services";
import {
	addSidebarHistoryEntry,
	clearSidebarHistory,
	loadSidebarHistory,
	loadSidebarSettings,
	type SidebarHistoryItem,
	saveSidebarSettings,
} from "~/utils/sidebar-storage";
import { getThemeClass } from "~/utils/theme";

const SidebarContent = () => {
	const settingsCtx = useSettings();
	const theme = createTheme();
	const isAppleDevice = isApple();
	const submitShortcutKeys = isAppleDevice ? ["⌘", "⏎"] : ["Ctrl", "⏎"];

	createEffect(() => {
		document.documentElement.setAttribute(
			"data-theme",
			getThemeClass(theme()) || "",
		);
	});

	const [inputText, setInputText] = createSignal("");
	navigator.clipboard
		?.readText()
		.then((clipText) => {
			if (inputText().trim().length === 0 && clipText.trim().length > 0) {
				setInputText(clipText);
			}
		})
		.catch(() => {});

	const [submittedText, setSubmittedText] = createSignal("");
	const [error, setError] = createSignal<string>();
	const initialTargetLang = settingsCtx.settings.translate?.targetLang ?? "en";
	const [history, setHistory] = createSignal<SidebarHistoryItem[]>([]);
	const [selectedModel, setSelectedModel] =
		createSignal<ModelSelectionSettings>();
	const [targetLang, setTargetLang] = createSignal(initialTargetLang);
	const [lastHistoryKey, setLastHistoryKey] = createSignal<string>();
	const [renderMarkdown, setRenderMarkdown] = createSignal(false);
	const [historyOpen, setHistoryOpen] = createSignal(false);
	const toggleHistory = async () => {
		const next = !historyOpen();
		setHistoryOpen(next);
		if (next) setHistory(await loadSidebarHistory());
	};

	const modelOptions = createMemo<SelectOption[]>(() => {
		trackStore(settingsCtx.settings.services);
		const services = unwrap(settingsCtx.settings.services);
		const traditionalServices = selectServicesByType(services, "traditional");

		const options: SelectOption[] = [];
		for (const option of selectLLMModelOptions(services)) {
			options.push(option);
		}
		Object.entries(traditionalServices).forEach(([uuid, service]) => {
			options.push({
				value: uuid,
				label: service.name,
			});
		});

		return options;
	});

	const modelNameLookup = createMemo(() => {
		const map = new Map<string, string>();
		modelOptions().forEach((option) => {
			map.set(String(option.value), String(option.label));
		});
		return map;
	});

	const resolvedModel = () =>
		selectedModel() ?? settingsCtx.settings.translate.floatingTranslateModel;
	const resolvedModelId = () => resolvedModel()?.modelId;
	const resolvedLLMModel = createMemo(() =>
		resolveLLMModel(settingsCtx.settings.services, resolvedModelId()),
	);

	const [translateResult, retry] = createTranslation(submittedText, {
		stream: true,
		promptId: PROMPT_ID.translate,
		model: resolvedModel,
		srcLang: () => settingsCtx.settings.translate?.sourceLang,
		dstLang: targetLang,
		ctx: () => ({}),
	});
	const translation = () => translateResult() || "";
	const reasoning = () => translateResult.reasoning;

	const languageLabel = createMemo(() => {
		const source = settingsCtx.settings.translate?.sourceLang ?? "auto";
		const target = targetLang();
		const sourceName = getNativeName(source);
		const targetName = getNativeName(target);
		return `${sourceName} -> ${targetName}`;
	});

	createEffect(() => {
		if (translateResult.error) {
			setError(translateResult.error.message);
		}
	});

	onMount(async () => {
		const storedSettings = await loadSidebarSettings();
		if (storedSettings.model) {
			setSelectedModel(storedSettings.model);
		}
		if (storedSettings.targetLang) {
			setTargetLang(storedSettings.targetLang);
		}
	});

	const persistModel = async (
		selection: ModelSelectionSettings | undefined,
	) => {
		setSelectedModel(selection);
		await saveSidebarSettings({
			model: selection,
			targetLang: targetLang(),
		});
	};

	const persistThinkingBudget = async (value: string) => {
		const current = resolvedModel();
		if (!current || !value) return;
		await persistModel(
			selectModelThinkingBudget(current, value as ThinkingBudget),
		);
	};

	const persistTargetLang = async (value: string) => {
		setTargetLang(value);
		await saveSidebarSettings({
			model: resolvedModel(),
			targetLang: value,
		});
	};

	const handleTranslate = () => {
		const text = inputText().trim();
		if (text.length === 0) {
			setError(t("translatorWindow.errors.emptyInput"));
			return;
		}

		const modelId = resolvedModelId();
		if (!modelId) {
			setError(t("errors.translationModelRequired"));
			return;
		}

		setError(undefined);

		if (text === submittedText()) {
			// Same content: rerun and clear cache via retry
			retry();
		} else {
			setSubmittedText(text);
		}
	};

	const loadHistoryItem = (item: SidebarHistoryItem) =>
		batch(() => {
			setInputText(item.text);
			setSubmittedText(item.text);
			setLastHistoryKey(
				`${item.text}|${item.modelId ?? ""}|${item.targetLang ?? targetLang()}`,
			);
			setError(undefined);
			if (item.modelId) {
				setSelectedModel(
					selectModelSelection(
						settingsCtx.settings.services,
						resolvedModel(),
						item.modelId,
					),
				);
			}
			if (item.targetLang) {
				setTargetLang(item.targetLang);
			}
		});

	const clearHistoryState = async () => {
		await clearSidebarHistory();
		setHistory([]);
	};

	createEffect(() => {
		const text = translation();
		if (!text) return;
		if (
			translateResult.loading ||
			translateResult.streaming ||
			translateResult.error
		)
			return;
		const submitted = submittedText();
		if (!submitted) return;
		const historyKey = `${submitted}|${resolvedModelId() || ""}|${targetLang()}`;
		if (lastHistoryKey() === historyKey) return;
		setLastHistoryKey(historyKey);
		void (async () => {
			const updatedHistory = await addSidebarHistoryEntry({
				text: submitted,
				translation: text,
				modelId: resolvedModelId(),
				targetLang: targetLang(),
			});
			setHistory(updatedHistory);
		})().catch(() => setError(t("translatorWindow.messages.historyFailed")));
	});

	const handleInputKeyDown: JSX.EventHandlerUnion<
		HTMLTextAreaElement,
		KeyboardEvent
	> = (event) => {
		const modifierPressed = isAppleDevice ? event.metaKey : event.ctrlKey;
		if (!modifierPressed) return;
		if (event.key !== "Enter") return;
		if (translateResult.streaming || inputText().trim().length === 0) return;
		event.preventDefault();
		handleTranslate();
	};

	return (
		<div class="relative flex h-dvh min-h-0 flex-col gap-3 overflow-hidden bg-base-200 p-3 text-base-content">
			<SettingsRecoveryBanner class="text-xs" />
			<header class="flex shrink-0 items-center justify-between gap-2">
				<h1 class="flex items-center gap-2 text-base font-semibold">
					<LayoutPanelLeft size={18} />
					{t("translatorWindow.title.main")}
				</h1>
				<span class="min-w-0 truncate text-xs text-base-content/65">
					{languageLabel()}
				</span>
			</header>
			<div class="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,0.7fr)] gap-2">
				<QuickModelSelect
					services={settingsCtx.settings.services}
					value={resolvedModel()}
					onChange={(selection) => void persistModel(selection)}
				/>
				<label class="flex min-w-0 flex-col gap-1">
					<span class="text-xs text-base-content/70">
						{t("settings.translation.targetLanguage")}
					</span>
					<Select
						class="w-full min-w-0"
						aria-label={t("settings.translation.targetLanguage")}
						options={SUPPORTED_LANGUAGES.map((lang) => ({
							value: lang.code,
							label: lang.nativeName,
						}))}
						value={targetLang()}
						onChange={(event) =>
							void persistTargetLang(event.currentTarget.value)
						}
						size="sm"
					/>
				</label>
				<Show
					when={
						getSupportedThinkingBudgets(resolvedLLMModel()?.model).length > 0
					}
				>
					<label class="col-span-2 flex items-center justify-between gap-2 text-xs">
						<span>{t("settings.modelSelection.thinkingBudget")}</span>
						<Select
							class="w-36"
							aria-label={t("settings.modelSelection.thinkingBudget")}
							options={thinkingBudgetOptions(
								getSupportedThinkingBudgets(resolvedLLMModel()?.model),
							)}
							value={
								resolveThinkingBudget(
									settingsCtx.settings.services,
									resolvedModel(),
								) ?? ""
							}
							onChange={(event) =>
								void persistThinkingBudget(event.currentTarget.value)
							}
							size="xs"
						/>
					</label>
				</Show>
			</div>
			<Show when={error()}>
				<p
					class="max-h-20 shrink-0 overflow-y-auto wrap-break-word text-sm text-error"
					role="alert"
				>
					{error()}
				</p>
			</Show>
			<div class="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-3 md:grid-cols-2 md:grid-rows-1">
				<section class="flex min-h-0 flex-col gap-2 rounded-box border border-base-300 bg-base-100 p-3">
					<label
						for="translator-input"
						class="flex items-center gap-2 text-sm font-medium"
					>
						<TextCursorInput size={14} />
						{t("translatorWindow.title.inputBox")}
					</label>
					<textarea
						id="translator-input"
						class="textarea min-h-0 w-full flex-1 resize-none border-base-300 bg-base-100 text-sm focus:outline-primary"
						value={inputText()}
						placeholder={t("translatorWindow.placeholders.input")}
						onInput={(event) => setInputText(event.currentTarget.value)}
						onKeyDown={handleInputKeyDown}
						autofocus
					/>
					<Button
						class="shrink-0"
						variant="primary"
						size="sm"
						onClick={handleTranslate}
						disabled={
							translateResult.streaming || inputText().trim().length === 0
						}
						data-testid="translator-submit"
					>
						<Languages size={16} />
						{translateResult.streaming ? (
							<Loading size="xs" />
						) : (
							t("translatorWindow.actions.translate")
						)}
						{submitShortcutKeys.map((key) => (
							<span class="kbd kbd-xs border-none">{key}</span>
						))}
					</Button>
				</section>
				<section
					class="flex min-h-0 flex-col gap-2 rounded-box border border-base-300 bg-base-100 p-3"
					aria-busy={translateResult.loading}
				>
					<div class="flex shrink-0 items-center justify-between gap-2">
						<h2 class="text-sm font-medium">
							{t("translatorWindow.layout.result")}
						</h2>
						<div class="flex items-center gap-1">
							<Button
								size="xs"
								variant="ghost"
								disabled={!submittedText() || translateResult.loading}
								title={t("translatorWindow.layout.retry")}
								aria-label={t("translatorWindow.layout.retry")}
								onClick={() => retry()}
							>
								<Languages size={14} />
							</Button>
							<Button
								size="xs"
								variant={renderMarkdown() ? "primary" : "ghost"}
								title={t("translatorWindow.controls.toggleMarkdown")}
								aria-label={t("translatorWindow.controls.toggleMarkdown")}
								aria-pressed={renderMarkdown()}
								onClick={() => setRenderMarkdown((current) => !current)}
							>
								<FileText size={14} />
							</Button>
							<Button
								size="xs"
								variant="ghost"
								disabled={!translation()}
								title={t("translatorWindow.controls.copy")}
								aria-label={t("translatorWindow.controls.copy")}
								data-testid="translator-copy"
								onClick={() => {
									void navigator.clipboard
										?.writeText(translation())
										.catch(() =>
											setError(t("translatorWindow.messages.copyFailed")),
										);
								}}
							>
								<Copy size={14} />
							</Button>
						</div>
					</div>
					<div
						class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap wrap-break-word rounded-box bg-base-200/60 p-3 text-sm"
						data-testid="translator-result"
						aria-live="polite"
					>
						<Show
							when={renderMarkdown() && translation()}
							fallback={
								translation() || (
									<span class="text-base-content/60">
										{t("translatorWindow.placeholders.result")}
									</span>
								)
							}
						>
							<MdStyled text={translation()} />
						</Show>
					</div>
					<Show when={reasoning()}>
						{(text) => (
							<details class="max-h-32 shrink-0 overflow-auto rounded-box bg-base-200/50 p-2 text-xs">
								<summary class="cursor-pointer font-medium">
									{t("translatorWindow.thinking.title")}
								</summary>
								<ScrollableReasoning text={text()} />
							</details>
						)}
					</Show>
				</section>
			</div>
			<Button
				class="shrink-0"
				size="sm"
				variant="ghost"
				aria-expanded={historyOpen()}
				aria-controls="translator-history"
				onClick={() => void toggleHistory()}
			>
				<History size={14} />
				{t(
					historyOpen()
						? "translatorWindow.layout.hideHistory"
						: "translatorWindow.layout.history",
				)}
			</Button>
			<Show when={historyOpen()}>
				<section
					id="translator-history"
					class="absolute inset-x-3 bottom-14 z-10 max-h-[70dvh] overflow-auto rounded-box border border-base-300 bg-base-100 p-3 shadow-lg"
				>
					<header class="mb-3 flex items-center justify-between gap-2">
						<h2 class="text-sm font-semibold">
							{t("translatorWindow.history.title")}
						</h2>
						<Button
							size="xs"
							variant="ghost"
							disabled={history().length === 0}
							onClick={clearHistoryState}
						>
							{t("translatorWindow.history.clear")}
						</Button>
					</header>
					<Show
						when={history().length}
						fallback={
							<p class="text-sm text-base-content/60">
								{t("translatorWindow.history.empty")}
							</p>
						}
					>
						<div class="grid gap-2 md:grid-cols-2">
							<For each={history()}>
								{(item) => (
									<button
										type="button"
										class="rounded-box bg-base-200 p-3 text-left hover:bg-primary/10 focus-visible:outline-primary"
										onClick={() => {
											loadHistoryItem(item);
											setHistoryOpen(false);
										}}
									>
										<p
											class="truncate text-xs text-base-content/65"
											title={modelNameLookup().get(item.modelId ?? "")}
										>
											{modelNameLookup().get(item.modelId ?? "") ||
												t("settings.translation.noModel")}
										</p>
										<p class="line-clamp-2 text-sm font-medium">{item.text}</p>
										<p class="mt-1 line-clamp-2 text-sm text-primary">
											{item.translation}
										</p>
									</button>
								)}
							</For>
						</div>
					</Show>
				</section>
			</Show>
		</div>
	);
};

export default () => {
	return (
		<SettingsProvider>
			<SidebarContent />
		</SettingsProvider>
	);
};
