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
import { subscribeWithReconnect } from "~/utils/rpc/resilience";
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

export default () => {
	const { settings } = useSettings();
	const rule = useWebsiteRule();
	const [batches, setBatches] = createSignal<FullPageBatch[]>([]);
	const pageContext = useInTextPageContext(() => batches().length > 0);
	const [cacheSnapshot, setCacheSnapshot] = createSignal<string | undefined>();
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
		const controller = new AbortController();
		setCacheSnapshot(undefined);
		let snapshotReady: Promise<void> | undefined;
		let leaseController: AbortController | undefined;
		let queueStatusController: AbortController | undefined;
		let fallback = false;
		let scanning = fullPage;
		const protectCacheHits = () =>
			(snapshotReady ??= (async () => {
				if (typeof window.rpc?.cacheSnapshot !== "function") return;
				const lease = new AbortController();
				leaseController = lease;
				const signal = AbortSignal.any([controller.signal, lease.signal]);
				const firstLease = Promise.withResolvers<void>();
				let resolvedFirst = false;
				const markReady = () => {
					if (resolvedFirst) return;
					resolvedFirst = true;
					firstLease.resolve();
				};
				// Keep the cache-eviction lease alive across MV3 SW restarts: if the
				// port drops, invalidate the stale UUID immediately and re-acquire a
				// fresh lease once the worker is back.
				void subscribeWithReconnect(
					(subSignal) => window.rpc.cacheSnapshot(subSignal),
					(snapshotId) => {
						if (!signal.aborted) {
							setCacheSnapshot(snapshotId);
						}
						markReady();
					},
					{
						signal,
						onDisconnect: () => {
							setCacheSnapshot(undefined);
							markReady();
						},
						onFatalError: () => {
							setCacheSnapshot(undefined);
							markReady();
						},
					},
				).finally(markReady);
				await firstLease.promise;
			})());
		const probe =
			request &&
			!settings.debug?.disableCache &&
			(srcLang === "auto" || !areLanguagesSame(srcLang, dstLang))
				? async (texts: string[], signal: AbortSignal) => {
						await snapshotReady;
						signal.throwIfAborted();
						const cached = await window.rpc.cachedUnary(
							{ page: getPageContext() },
							{
								...request,
								srcLang,
								dstLang,
								promptId: PROMPT_ID.batchTranslate,
								thinCache: true,
								cacheSnapshot: cacheSnapshot(),
							},
							texts,
							signal,
						);
						// Pure cache hits cannot evict later entries. Capture only
						// before the first miss is allowed to write model results.
						if (fullPage && !cached) await protectCacheHits();
						signal.throwIfAborted();
						return cached;
					}
				: undefined;
		const queue = createFullPageBatches(
			plan.initialLimits,
			(batch) => setBatches((current) => [...current, batch]),
			(batch) =>
				setBatches((current) => current.filter((item) => item !== batch)),
			probe,
			() => releaseIdleResources(),
		);
		const stopQueueStatus = () => {
			queueStatusController?.abort();
			queueStatusController = undefined;
		};
		const startQueueStatus = () => {
			if (
				queueStatusController ||
				controller.signal.aborted ||
				!plan.hasPrimary ||
				!plan.primaryModelId ||
				!plan.fallbackLimits ||
				typeof window.rpc?.queueStatus !== "function"
			) {
				return;
			}
			const primaryModelId = plan.primaryModelId;
			const fallbackLimits = plan.fallbackLimits;
			const sub = new AbortController();
			queueStatusController = sub;
			const signal = AbortSignal.any([controller.signal, sub.signal]);
			void subscribeWithReconnect(
				(subSignal) => window.rpc.queueStatus(primaryModelId, subSignal),
				(status) => {
					if (signal.aborted) return;
					if (Boolean(status.fallbackDegraded) !== fallback) {
						fallback = Boolean(status.fallbackDegraded);
						queue.updateLimits(fallback ? fallbackLimits : plan.primaryLimits);
					}
				},
				{ signal },
			);
		};
		const releaseIdleResources = () => {
			if (scanning || !queue.isIdle) return;
			if (snapshotReady) {
				leaseController?.abort();
				leaseController = undefined;
				snapshotReady = undefined;
				setCacheSnapshot(undefined);
			}
			stopQueueStatus();
		};
		const watches = new Map<DOMSection, () => void>();
		reportTranslationLifecycle(() => ({
			...registry.stats(),
			...queue.stats(),
			batches: batches().length,
			emptyBatches: batches().filter((batch) => batch.sections().length === 0)
				.length,
		}));
		void (async () => {
			const listener = await getDomListener(
				window.location.hostname,
				{
					filterInteractive,
					includeTranslated: true,
					signal: controller.signal,
					onScanActivity: fullPage
						? (active) => {
								scanning = active;
								if (!active) releaseIdleResources();
							}
						: undefined,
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
					() => {
						startQueueStatus();
						queue.add(section);
					},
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
			leaseController?.abort();
			stopQueueStatus();
			setCacheSnapshot(undefined);
			for (const release of watches.values()) release();
			watches.clear();
			setBatches([]);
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
						cacheSnapshot={cacheSnapshot()}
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
