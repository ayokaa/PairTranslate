import { trackDeep } from "@solid-primitives/deep";
import { createEffect, createSignal, For, onCleanup } from "solid-js";
import { createNodeObserver } from "@/hooks/observer";
import { TranslationStyle } from "~/components/Style";
import { useSettings } from "~/hooks/settings";
import { useWebsiteRule } from "~/hooks/website-rule";
import { PROMPT_ID } from "~/utils/constants";
import { areLanguagesSame } from "~/utils/language";
import { nextTask } from "~/utils/next-task";
import { getPageContext } from "~/utils/page-context";
import { isDisplayOnlySection } from "~/utils/parser/math-section";
import type { DOMSection } from "~/utils/parser/types";
import { snapshotModelSelection } from "~/utils/settings/model-selection";
import { resolveSelectionQueuePlan } from "~/utils/settings/services";
import { reportTranslationLifecycle } from "~/utils/translation-lifecycle";
import {
	createFullPageBatches,
	type FullPageBatch,
} from "../full-page-batches";
import {
	BatchRender,
	useInTextPageContext,
} from "../native-components/InTextTranslate";
import { getDomListener } from "../parser";
import { clearTranslationObservations } from "../web-adaptation/observations";

export default () => {
	const { settings } = useSettings();
	const rule = useWebsiteRule();
	const [batches, setBatches] = createSignal<FullPageBatch[]>([]);
	const pageContext = useInTextPageContext(() => batches().length > 0);
	let removeSection: (section: DOMSection) => void = () => {};
	createEffect(() => {
		const registry = createNodeObserver();
		const fullPage =
			rule.translateFullPage ?? settings.translate.translateFullPage;
		const filterInteractive =
			rule.filterInteractive ?? settings.translate.filterInteractive;
		const adaptationRules = trackDeep(settings.webAdaptation.rules);
		const selection =
			rule.inTextTranslateModel ?? settings.translate.inTextTranslateModel;
		const request = selection ? snapshotModelSelection(selection) : undefined;
		const plan = resolveSelectionQueuePlan(
			settings.services,
			settings.queue,
			selection,
		);
		const srcLang = rule.sourceLang || settings.translate.sourceLang || "auto";
		const dstLang = rule.targetLang || settings.translate.targetLang;
		const probe =
			request &&
			!settings.debug?.disableCache &&
			(srcLang === "auto" || !areLanguagesSame(srcLang, dstLang))
				? (texts: string[], signal: AbortSignal) =>
						window.rpc.cachedUnary(
							{ page: getPageContext() },
							{
								...request,
								srcLang,
								dstLang,
								promptId: PROMPT_ID.batchTranslate,
								thinCache: true,
							},
							texts,
							signal,
						)
				: undefined;
		const queue = createFullPageBatches(
			plan.initialLimits,
			(batch) => setBatches((current) => [...current, batch]),
			(batch) =>
				setBatches((current) => current.filter((item) => item !== batch)),
			probe,
		);
		const watches = new Map<DOMSection, () => void>();
		reportTranslationLifecycle(() => ({
			...registry.stats(),
			...queue.stats(),
			batches: batches().length,
			emptyBatches: batches().filter((batch) => batch.sections().length === 0)
				.length,
		}));
		const controller = new AbortController();
		if (
			plan.hasPrimary &&
			plan.primaryModelId &&
			plan.fallbackLimits &&
			typeof window.rpc?.queueStatus === "function"
		) {
			const primaryModelId = plan.primaryModelId;
			const fallbackLimits = plan.fallbackLimits;
			void (async () => {
				const subscription = window.rpc.queueStatus(
					primaryModelId,
					controller.signal,
				);
				let fallback = false;
				try {
					for await (const status of subscription) {
						if (controller.signal.aborted) break;
						if (Boolean(status.fallbackDegraded) !== fallback) {
							fallback = Boolean(status.fallbackDegraded);
							queue.updateLimits(
								fallback ? fallbackLimits : plan.primaryLimits,
							);
						}
					}
				} catch {
					/* The request transport owns reconnect and cancellation. */
				} finally {
					void subscription.return?.();
				}
			})();
		}
		void (async () => {
			const listener = await getDomListener(
				window.location.hostname,
				{
					filterInteractive,
					includeTranslated: true,
					signal: controller.signal,
				},
				adaptationRules,
			);
			if (controller.signal.aborted) return;
			let scanned = 0;
			const iterator = listener[Symbol.asyncIterator]();
			let next: IteratorResult<DOMSection> | undefined;
			const register = (section: DOMSection) => {
				if (isDisplayOnlySection(section)) return;
				const release = registry.observe(
					section,
					() => queue.add(section),
					() => {
						watches.delete(section);
						queue.remove(section);
					},
					fullPage,
				);
				if (release) watches.set(section, release);
			};
			try {
				while (!controller.signal.aborted) {
					next = await iterator.next();
					if (next.done) break;
					register(next.value);
					next = undefined;

					// Yield full-page scans between complete input batches. Carrying the
					// scan counter across small DOM updates must not split an eight-item
					// update into separate model requests. Visible scans keep the entire
					// registration pass together before their intersection callback.
					if (
						fullPage &&
						++scanned >= queue.scanWindow &&
						queue.stats().pending % queue.batchSize === 0
					) {
						scanned = 0;
						await new Promise<void>((ready) => nextTask(ready));
					}
				}
			} finally {
				next = undefined;
				await iterator.return?.(undefined);
			}
		})().catch((error) => {
			if (!controller.signal.aborted)
				console.error("Unable to scan translation paragraphs", error);
		});
		onCleanup(() => {
			controller.abort();
			for (const release of watches.values()) release();
			watches.clear();
			setBatches([]);
			clearTranslationObservations();
		});
		const remove = (section: DOMSection) => {
			watches.get(section)?.();
			watches.delete(section);
			queue.remove(section);
		};
		removeSection = remove;
	});
	return (
		<>
			<TranslationStyle />
			<For each={batches()}>
				{(batch) => (
					<BatchRender
						sections={batch.sections()}
						pageContext={pageContext}
						onSettled={batch.settled}
						takeCached={batch.takeCached}
						onDelete={(section) => removeSection(section)}
					/>
				)}
			</For>
		</>
	);
};
