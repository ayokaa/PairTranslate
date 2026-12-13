import { CircleX } from "lucide-solid";
import {
	createEffect,
	createMemo,
	createSignal,
	For,
	Index,
	type JSX,
	on,
	onCleanup,
	Show,
	untrack,
} from "solid-js";
import { usePageContext } from "@/hooks/page-context";
import {
	createIdleDebounce,
	createRequestAnimationFrame,
} from "@/hooks/throttle";
import { Md } from "~/components/MD/Md";
import { TranslateNodePortal } from "~/components/MPortal";
import { useSettings } from "~/hooks/settings";
import { createBatchTranslation } from "~/hooks/translation";
import { useWebsiteRule } from "~/hooks/website-rule";
import { DATA_TRANSLATION_TEXT, PROMPT_ID } from "~/utils/constants";
import { copyToClipboard } from "~/utils/copy";
import { t } from "~/utils/i18n";
import {
	getTokenizedMarkdownFromSection,
	type InlineTokenMap,
	restoreInlineMarkdown,
	restoreInlineTokens,
	validateInlineTokens,
} from "~/utils/markdown";
import { getPageContext } from "~/utils/page-context";
import type { DOMSection } from "~/utils/parser/types";
import { resolveSelectionQueuePlan } from "~/utils/settings/services";
import { estimateTokens } from "~/utils/token-estimate";
import InTextTooltip from "../components/InTextTooltip";
import type { FullPageBatch, SectionTextPair } from "../full-page-batches";
import {
	recordTranslationObservation,
	removeTranslationObservation,
} from "../web-adaptation/observations";
import { ICON_STYLE, NativeLanguageIcon } from "./LanguageIcon";
import { NativeLoading } from "./Loading";

const NEW_LINE_THRESHOLD = 10;

let closeActiveTooltip: (() => void) | undefined;

/**
 * Where to anchor the action menu for a trigger event.
 *
 * Uses duck typing rather than `instanceof`: `TouchEvent` is undefined on
 * desktop Firefox, so an `instanceof TouchEvent` test throws a ReferenceError
 * for every non-mouse event and leaves the menu unopenable. Keyboard-driven
 * clicks report (0, 0), so those fall back to the trigger's own box.
 */
const pointerPosition = (e: MouseEvent | TouchEvent | FocusEvent) => {
	const touch = "changedTouches" in e ? e.changedTouches[0] : undefined;
	if (touch) return { x: touch.clientX, y: touch.clientY };

	if ("clientX" in e && (e.clientX !== 0 || e.clientY !== 0)) {
		return { x: e.clientX, y: e.clientY };
	}

	const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
	return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
};

interface BatchProps {
	sections: Set<DOMSection>;
	onDelete?: (section: DOMSection) => void;
}
export const BatchInTextTranslation = (props: BatchProps) => {
	const { settings } = useSettings();
	const websiteRule = useWebsiteRule();
	const [renderList, setRenderList] = createSignal([] as SectionTextPair[][], {
		equals: false,
	});

	const pageContext = useInTextPageContext(() => renderList().length > 0);

	const batchIds = new Map<DOMSection, number>();
	let dispatched = false;

	const clear = () => {
		setRenderList([]);
		batchIds.clear();
		dispatched = false;
	};

	createEffect(
		on(
			[() => props.sections],
			([currentSections]) => {
				if (currentSections.size === 0) {
					clear();
					return;
				}

				const dispatch = () => {
					dispatched = true;
					const model =
						websiteRule.inTextTranslateModel ??
						settings.translate.inTextTranslateModel;
					const queueSettings = resolveSelectionQueuePlan(
						settings.services,
						settings.queue,
						model,
					).initialLimits;
					const maxBatchSize = queueSettings.maxBatchSize;

					setRenderList((prev) => {
						const maxTokensPerBatch = queueSettings.maxTokensPerBatch;

						let last = prev.length; // Force a new batch
						for (const section of currentSections) {
							const batchId = batchIds.get(section);
							if (batchId === undefined) {
								const extracted = getTokenizedMarkdownFromSection(section);
								const current: SectionTextPair = [
									section,
									extracted.text,
									extracted.tokens,
								];
								const lastBatch = prev[last];
								if (lastBatch !== undefined) {
									const estimatedTokens = estimateTokens([
										...lastBatch.map(([, text]) => text),
										current[1],
									]);
									if (
										lastBatch.length < maxBatchSize &&
										estimatedTokens <= maxTokensPerBatch
									) {
										prev[last] = [...lastBatch, current];
									} else {
										prev.push([current]);
										last++;
									}
								} else {
									prev.push([current]);
								}
								batchIds.set(section, last);
							}
						}

						for (const [section, batchId] of batchIds.entries()) {
							if (!currentSections.has(section)) {
								const batch = prev[batchId];
								if (!batch) {
									batchIds.delete(section);
									continue;
								}
								const index = batch.findIndex(([el]) => el === section);
								if (index !== -1) {
									prev[batchId] = [
										...batch.slice(0, index),
										...batch.slice(index + 1),
									];
								}
								batchIds.delete(section);
							}
						}

						return prev;
					});
				};
				// The initial visible set is already coalesced by the observer's
				// frame. Dispatch it next frame; later scrolling retains its debounce.
				dispatched
					? createIdleDebounce(dispatch)
					: createRequestAnimationFrame(dispatch);
			},
			{ defer: true },
		),
	);

	return (
		<Index each={renderList()}>
			{(sections) => (
				<BatchRender
					pageContext={pageContext}
					sections={sections()}
					onDelete={props.onDelete}
				/>
			)}
		</Index>
	);
};

export function useInTextPageContext(active: () => boolean) {
	const { settings } = useSettings();
	const websiteRule = useWebsiteRule();
	const srcLang = () => websiteRule.sourceLang || settings.translate.sourceLang;
	const dstLang = () => websiteRule.targetLang || settings.translate.targetLang;
	return usePageContext({
		model: () => settings.summary?.pageContextModel,
		services: () => settings.services,
		srcLang,
		dstLang,
		active: createMemo(active),
		// Capture before translation UI alters extraction, but generate only
		// after the batch has missed the translation cache.
		generate: () => false,
	});
}

interface BatchRenderProps {
	pageContext: ReturnType<typeof useInTextPageContext>;
	onSettled?: () => void;
	takeCached?: FullPageBatch["takeCached"];
	sections: SectionTextPair[];
	onDelete?: (section: DOMSection) => void;
}
export const BatchRender = (props: BatchRenderProps) => {
	const { settings } = useSettings();
	const websiteRule = useWebsiteRule();
	// A batch never gains members after it is dispatched, it only loses them as
	// sections leave the viewport. Freeze the members it was created with so a
	// removal re-renders without re-requesting translations for the survivors.
	// Keep request indices and primitive input stable; removed DOM pairs must be released.
	const snapshot = untrack(() =>
		props.sections.map(([, text, tokens]) => ({
			text,
			keys: new Set(tokens?.keys()),
		})),
	);
	const indices = untrack(
		() => new Map(props.sections.map((pair, index) => [pair, index])),
	);
	onCleanup(() => indices.clear());
	createEffect(() => {
		const active = new Set(props.sections);
		for (const pair of indices.keys())
			if (!active.has(pair)) indices.delete(pair);
	});
	const members = createMemo(
		() =>
			new Map(props.sections.map((pair) => [indices.get(pair) ?? -1, pair])),
	);
	const texts = () => snapshot.map(({ text }) => text);
	const [getter, retry] = createBatchTranslation(texts, {
		promptId: PROMPT_ID.batchTranslate,
		takeCached: props.takeCached,
		model: () =>
			websiteRule.inTextTranslateModel ??
			settings.translate.inTextTranslateModel,
		srcLang: () => websiteRule.sourceLang || settings.translate.sourceLang,
		dstLang: () => websiteRule.targetLang || settings.translate.targetLang,
		get beforeTranslate() {
			return settings.summary?.pageContextModel
				? props.pageContext.ensure
				: undefined;
		},
		ctx: () => ({
			page: getPageContext(),
			pageContext: props.pageContext.text(),
		}),
		validateOutput: (source, output, index) => {
			const errorKey = validateInlineTokens(
				source,
				output,
				snapshot[index]?.keys,
			);
			return errorKey ? t(errorKey) : undefined;
		},
	});

	if (props.onSettled) {
		let settled = false;
		createEffect(() => {
			if (!settled && getter().every((item) => !item.loading)) {
				settled = true;
				props.onSettled?.();
			}
		});
	}

	const hideOriginal = createMemo(
		() =>
			(websiteRule.translateMode ?? settings.translate.translationMode) ===
			"replace",
	);
	const showLanguageIcon = createMemo(
		() => settings.translate.inTextTranslateIconEnabled ?? true,
	);
	const showTranslationActions = createMemo(
		() => settings.translate.inTextTranslationActionsEnabled,
	);

	return (
		<For each={[...members().keys()]}>
			{(index) => {
				const pair = members().get(index);
				if (!pair) return null;
				const item = () => getter()[index];
				return (
					<TranslationRender
						text={item()?.()}
						loading={item()?.loading ?? true}
						skipped={item()?.skipped ?? false}
						error={item()?.error?.message}
						section={pair[0]}
						source={pair[1]}
						tokens={pair[2]}
						hideOriginal={hideOriginal()}
						showLanguageIcon={showLanguageIcon()}
						showTranslationActions={showTranslationActions()}
						onRetry={() =>
							getter().every((result) => result.error) ? retry() : retry(index)
						}
						onDelete={() => props.onDelete?.(pair[0])}
					/>
				);
			}}
		</For>
	);
};

interface TranslationRenderProps {
	source?: string;
	text?: string;
	loading?: boolean;
	skipped: boolean;
	error?: string;
	hideOriginal: boolean;
	section: DOMSection;
	tokens?: InlineTokenMap;
	showLanguageIcon: boolean;
	showTranslationActions: boolean;
	onRetry?: () => void;
	onDelete?: () => void;
}
export const TranslationRender = (props: TranslationRenderProps) => {
	onCleanup(() => removeTranslationObservation(props.section[0]));
	createEffect(() => {
		if (
			!props.loading &&
			!props.error &&
			!props.skipped &&
			props.text &&
			props.source
		) {
			recordTranslationObservation(
				props.section,
				restoreInlineTokens(props.source, props.tokens),
				restoreInlineTokens(props.text, props.tokens),
			);
			return;
		}
		// A settled failure or skip invalidates the pair previously observed for
		// this section, which would otherwise keep feeding the adaptation model.
		if (!props.loading && (props.error || props.skipped || !props.text)) {
			removeTranslationObservation(props.section[0]);
		}
	});
	const [tooltipPos, setTooltipPos] = createSignal<{ x: number; y: number }>();
	// A long page holds thousands of results and almost none of their menus are
	// ever opened, so the menu is mounted on first use. It then stays mounted so
	// closing it still plays its exit animation.
	const [menuUsed, setMenuUsed] = createSignal(false);
	const shouldRender = () =>
		!props.skipped &&
		(props.loading ||
			!!props.error ||
			(props.text !== undefined && props.text !== ""));
	const hasLeadingContent = createMemo(
		() => props.loading || !!props.error || props.showLanguageIcon,
	);
	// The action menu is normally opt-in, but an errored translation always keeps
	// its menu so the cause stays visible and retry/delete stay reachable.
	const canOpenMenu = createMemo(
		() =>
			(props.showTranslationActions || !!props.error) && hasLeadingContent(),
	);
	const closeTooltip = () => {
		setTooltipPos(undefined);
		if (closeActiveTooltip === closeTooltip) closeActiveTooltip = undefined;
	};
	const createTooltip = (e: MouseEvent | TouchEvent | FocusEvent) => {
		e.preventDefault();
		e.stopPropagation();

		// Loading never pops a menu (avoid covering the loading state).
		if (props.loading || !canOpenMenu()) return;
		if (tooltipPos()) return;
		const { x, y } = pointerPosition(e);
		closeActiveTooltip?.();
		setMenuUsed(true);
		setTooltipPos({
			x,
			y,
		});
		closeActiveTooltip = closeTooltip;
	};
	createEffect(() => {
		// Keep the open menu in sync with the condition that renders it, so a
		// dangling position can never block the trigger from opening it again.
		if (!canOpenMenu()) closeTooltip();
	});
	onCleanup(closeTooltip);

	const swapLine = createMemo(
		() =>
			!props.loading &&
			!props.error &&
			!props.hideOriginal &&
			((props.text || "").length > NEW_LINE_THRESHOLD ||
				props.text?.includes("\n")),
	);
	const leadingContent = createMemo(() => {
		if (props.loading) return <NativeLoading />;
		if (props.error) return <CircleX style={ERROR_ICON_STYLE} size="12px" />;
		if (props.showLanguageIcon) {
			return <NativeLanguageIcon />;
		}
		return null;
	});

	return (
		<Show when={shouldRender()}>
			<Show when={canOpenMenu() && menuUsed()}>
				<InTextTooltip
					pos={tooltipPos()}
					error={props.error}
					onClose={closeTooltip}
					onCopyMarkdown={() => {
						if (props.text) {
							copyToClipboard(restoreInlineMarkdown(props.text, props.tokens));
						}
						closeTooltip();
					}}
					onRetry={() => {
						props.onRetry?.();
						closeTooltip();
					}}
					onDelete={() => {
						props.onDelete?.();
						closeTooltip();
					}}
				/>
			</Show>
			<TranslateNodePortal
				section={props.section}
				hideOriginal={props.hideOriginal && !props.loading && !props.error}
			>
				{swapLine() && <br />}
				<Show when={hasLeadingContent()}>
					<Show
						when={canOpenMenu()}
						fallback={
							<span style={{ display: "inline-block" }}>
								{leadingContent()}
							</span>
						}
					>
						<button
							type="button"
							aria-label={t("actions.translationActions")}
							disabled={props.loading}
							on:mouseenter={createTooltip}
							on:click={createTooltip}
							on:touchend={createTooltip}
							on:focus={createTooltip}
							on:keydown={(event) => {
								if (event.key === "Escape") closeTooltip();
							}}
							style={ACTION_TRIGGER_STYLE}
						>
							{leadingContent()}
						</button>
					</Show>
				</Show>
				{!props.loading && !props.error && (
					<span {...{ [DATA_TRANSLATION_TEXT]: "" }}>
						<Md text={props.text || ""} tokens={props.tokens} />
					</span>
				)}
			</TranslateNodePortal>
		</Show>
	);
};

const ERROR_ICON_STYLE = {
	...ICON_STYLE,
	background: "rgba(255, 0, 0, 0.1)",
};

const ACTION_TRIGGER_STYLE: JSX.CSSProperties = {
	display: "inline-block",
	appearance: "none" as const,
	padding: "0",
	margin: "0",
	border: "0",
	background: "transparent",
	color: "inherit",
	font: "inherit",
	"line-height": "inherit",
	"min-width": "0",
	"min-height": "0",
	"box-shadow": "none",
	cursor: "pointer",
};
