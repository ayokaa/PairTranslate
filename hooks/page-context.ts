import { createEffect, createSignal, onCleanup } from "solid-js";
import { PROMPT_ID } from "~/utils/constants";
import { isRetryableTransportError } from "~/utils/errors";
import { getPageContext } from "~/utils/page-context";
import { createLogger } from "~/utils/rpc/logger";
import type { ServicesSettings } from "~/utils/settings/def";
import {
	type ModelSelectionSettings,
	snapshotModelSelection,
} from "~/utils/settings/model-selection";
import { resolveThinkingBudget } from "~/utils/settings/services";
import { extractPageContent } from "~/utils/summary/extract";
import type { TranslateContext } from "~/utils/types";

const logger = createLogger(
	import.meta.env.DEV ? "debug" : "error",
	"PageContext",
);

export const MAX_PAGE_CONTEXT_CHARS = 20000;

type CacheEntry = {
	text: string;
};

type InflightEntry = {
	controller: AbortController;
	subscribers: number;
	promise: Promise<string | undefined>;
};

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, InflightEntry>();
const failed = new Set<string>();
// Text captured from the document, kept for a request that has not been made
// yet. The capture has to happen before this extension's own translation
// containers exist: they mark the section they belong to data-pt-translated,
// which the content extractor excludes, so capturing afterwards reads nothing.
const captured = new Map<string, string>();
const [cacheVersion, setCacheVersion] = createSignal(0);

// Same-page fragment navigation (footnote refs, heading anchors, TOC links)
// changes only location.hash; the page content — and thus its context — is
// identical. Keying the cache by the bare URL prevents a hash click from
// invalidating the context and re-requesting every in-text translation.
const stripFragment = (url: string): string => {
	const i = url.indexOf("#");
	return i === -1 ? url : url.slice(0, i);
};

const cacheKey = (
	url: string,
	model: ModelSelectionSettings,
	services: ServicesSettings,
	srcLang: string,
	dstLang: string,
) => {
	const thinkingBudget = resolveThinkingBudget(services, model);
	const fallback = model.fallback;
	const fallbackThinking = resolveThinkingBudget(services, fallback);
	return `url:${stripFragment(url)} model:${model.modelId} thinking:${thinkingBudget ?? ""} fallback:${fallback?.modelId ?? ""}:${fallbackThinking ?? ""} src:${srcLang} dst:${dstLang}`;
};

const truncateToLength = (content: string, maxLength: number): string => {
	if (content.length <= maxLength) return content;
	const truncated = content.slice(0, maxLength);
	const lastBreak = truncated.lastIndexOf("\n\n");
	if (lastBreak > maxLength * 0.8) return truncated.slice(0, lastBreak);
	return truncated;
};

export const getCachedPageContext = (
	url: string,
	model: ModelSelectionSettings | undefined,
	services: ServicesSettings,
	srcLang: string,
	dstLang: string,
): string | undefined => {
	if (!model) return undefined;
	cacheVersion();
	return cache.get(cacheKey(url, model, services, srcLang, dstLang))?.text;
};

/** Read the page content now, or record that there is nothing to read. */
const capturePageContent = (key: string): boolean => {
	if (captured.has(key)) return true;
	if (failed.has(key)) return false;
	const { content } = extractPageContent();
	const text = truncateToLength(content, MAX_PAGE_CONTEXT_CHARS).trim();
	if (!text) {
		failed.add(key);
		return false;
	}
	captured.set(key, text);
	return true;
};

export const ensurePageContext = async (options: {
	model: ModelSelectionSettings;
	services: ServicesSettings;
	srcLang: string;
	dstLang: string;
	url?: string;
	signal?: AbortSignal;
}): Promise<string | undefined> => {
	if (options.signal?.aborted) return undefined;
	const url = options.url ?? window.location.href;
	const modelRequest = snapshotModelSelection(options.model);
	const key = cacheKey(
		url,
		modelRequest,
		options.services,
		options.srcLang,
		options.dstLang,
	);
	const hit = cache.get(key);
	if (hit) return hit.text;
	if (failed.has(key)) return undefined;

	const attachSignal = (entry: InflightEntry) => {
		entry.subscribers += 1;
		const signal = options.signal;
		if (!signal) {
			return entry.promise.finally(() => {
				entry.subscribers = Math.max(0, entry.subscribers - 1);
			});
		}
		return new Promise<string | undefined>((resolve) => {
			let settled = false;
			const release = () => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				entry.subscribers = Math.max(0, entry.subscribers - 1);
				if (entry.subscribers === 0 && inflight.get(key) === entry) {
					inflight.delete(key);
					entry.controller.abort();
				}
			};
			const onAbort = () => {
				release();
				resolve(undefined);
			};
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
			void entry.promise.then((value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				entry.subscribers = Math.max(0, entry.subscribers - 1);
				resolve(value);
			});
		});
	};

	const running = inflight.get(key);
	if (running) return attachSignal(running);
	if (!capturePageContent(key)) return undefined;

	const controller = new AbortController();
	const entry: InflightEntry = {
		controller,
		subscribers: 0,
		promise: Promise.resolve(undefined),
	};
	entry.promise = (async () => {
		try {
			const text = captured.get(key) ?? "";
			if (!text) {
				failed.add(key);
				return undefined;
			}
			const ctx: TranslateContext = { page: getPageContext() };
			const resp = await window.rpc.unary(
				ctx,
				{
					...modelRequest,
					promptId: PROMPT_ID.pageContext,
					srcLang: options.srcLang,
					dstLang: options.dstLang,
				},
				text,
				controller.signal,
			);
			if (controller.signal.aborted) return undefined;
			const output = Array.isArray(resp.output)
				? resp.output.join("\n")
				: (resp.output ?? "");
			const trimmed = output.trim();
			if (!trimmed) {
				failed.add(key);
				return undefined;
			}
			cache.set(key, { text: trimmed });
			setCacheVersion((v) => v + 1);
			return trimmed;
		} catch (error) {
			const aborted =
				controller.signal.aborted ||
				(error instanceof Error && error.name === "AbortError");
			if (!aborted) {
				logger.warn("Failed to generate page context:", error);
				// Never permanently blacklist a page due to a transient SW/transport
				// disconnect so subsequent batches can retry once the worker recovers.
				if (!isRetryableTransportError(error)) {
					failed.add(key);
				}
			}
			return undefined;
		} finally {
			if (inflight.get(key) === entry) {
				inflight.delete(key);
			}
		}
	})();

	inflight.set(key, entry);
	return attachSignal(entry);
};

export function usePageContext(options: {
	model: () => ModelSelectionSettings | undefined;
	services: () => ServicesSettings;
	srcLang: () => string;
	dstLang: () => string;
	active: () => boolean;
	/**
	 * Whether the model call is wanted yet. The content is captured as soon as
	 * the hook runs — it has to be, before the translation containers exist — but
	 * a batch that is going to be skipped never reaches the model the context
	 * exists for, so it can hold the call until it knows.
	 */
	generate?: () => boolean;
}) {
	const [url, setUrl] = createSignal("");
	let sessionController = new AbortController();

	createEffect(() => {
		if (!options.active()) {
			sessionController.abort();
			sessionController = new AbortController();
			return;
		}
		const currentSession = sessionController;
		setUrl(stripFragment(window.location.href));
		const timer = window.setInterval(() => {
			const current = stripFragment(window.location.href);
			if (current !== url()) setUrl(current);
		}, 2000);
		onCleanup(() => {
			window.clearInterval(timer);
			currentSession.abort();
			if (sessionController === currentSession) {
				sessionController = new AbortController();
			}
		});
	});

	createEffect(() => {
		const model = options.model();
		if (!model || !options.active()) return;
		const currentUrl = url();
		if (!currentUrl) return;
		const services = options.services();
		const srcLang = options.srcLang();
		const dstLang = options.dstLang();
		const key = cacheKey(currentUrl, model, services, srcLang, dstLang);
		if (cache.has(key) || failed.has(key)) return;
		// Capture while the document is still free of this extension's own
		// translation containers; afterwards there is nothing left to read.
		if (!capturePageContent(key)) return;
		if (!(options.generate?.() ?? true)) return;
		if (inflight.has(key)) return;
		void ensurePageContext({
			model,
			services,
			srcLang,
			dstLang,
			url: currentUrl,
			signal: sessionController.signal,
		});
	});

	const text = () =>
		getCachedPageContext(
			url(),
			options.model(),
			options.services(),
			options.srcLang(),
			options.dstLang(),
		);

	const ready = () => {
		const model = options.model();
		if (!model) return true;
		cacheVersion();
		const key = cacheKey(
			url(),
			model,
			options.services(),
			options.srcLang(),
			options.dstLang(),
		);
		return cache.has(key) || failed.has(key);
	};

	// Callers can capture content immediately, but defer generation until a
	// translation cache miss actually needs the context.
	const ensure = () => {
		const model = options.model();
		if (!model || !options.active()) return Promise.resolve(undefined);
		return ensurePageContext({
			model,
			services: options.services(),
			srcLang: options.srcLang(),
			dstLang: options.dstLang(),
			url: url() || stripFragment(window.location.href),
			signal: sessionController.signal,
		});
	};

	return { text, ready, ensure };
}
