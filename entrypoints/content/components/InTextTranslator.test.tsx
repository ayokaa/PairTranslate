import { expect, mock, test } from "bun:test";
import { createStore, reconcile } from "solid-js/store";
import type { DOMSection } from "~/utils/parser/types";
import type { ModelSelectionSettings } from "~/utils/settings/model-selection";
import type { TranslationResponse } from "~/utils/translation-result";

const [settings] = createStore({
	basic: { translationStyle: {} },
	translate: {
		inTextTranslateModel: {
			modelId: "fallback-model",
		} as ModelSelectionSettings,
		sourceLang: "en",
		targetLang: "zh-CN",
		filterInteractive: true,
		translateFullPage: true,
	},
	services: {},
	queue: {},
	webAdaptation: { rules: [] },
	debug: { disableCache: false },
});
const [websiteRule, setWebsiteRule] = createStore<{
	inTextTranslateModel?: ModelSelectionSettings;
	sourceLang?: string;
	targetLang?: string;
	filterInteractive?: boolean;
	translateFullPage?: boolean;
}>({
	inTextTranslateModel: { modelId: "model-1", thinkingBudget: "high" },
});

let currentSections: DOMSection[] = [];
let displayed: string[] = [];
let publishedBatches: Array<Array<[DOMSection, string]>> = [];
let settledCallbacks: Array<() => void> = [];
const scanControl: { onActivity?: (active: boolean) => void } = {};
const resetScanActivity = () => {
	scanControl.onActivity = undefined;
};
const emitScanActivity = (active: boolean) => {
	scanControl.onActivity?.(active);
};
let domListenCount = 0;

mock.module("~/hooks/settings", () => ({
	useSettings: () => ({ settings }),
}));
mock.module("~/hooks/website-rule", () => ({
	useWebsiteRule: () => websiteRule,
}));
mock.module("@/hooks/observer", () => ({
	createNodeObserver: () => ({
		stats: () => ({ sections: 0, detached: 0, waitingVisibility: 0 }),
		observe: (_section: DOMSection, enter: () => void) => {
			enter();
			return () => {};
		},
	}),
}));
mock.module("~/utils/page-context", () => ({
	getPageContext: () => ({ url: "https://example.com/article" }),
}));
mock.module("~/utils/settings/services", () => ({
	resolveQueueSettings: (
		_services: unknown,
		_defaults: unknown,
		id?: string,
	) =>
		id === "fallback-model"
			? {
					requestConcurrency: 3,
					tokensPerMinute: 10000,
					maxBatchSize: 1,
					maxTokensPerBatch: 1000,
				}
			: {
					requestConcurrency: 1,
					tokensPerMinute: 1000,
					maxBatchSize: 1,
					maxTokensPerBatch: 1000,
				},
	resolveSelectionQueuePlan: (
		_services: unknown,
		_defaults: unknown,
		selection?: ModelSelectionSettings,
	) => {
		const primaryLimits = {
			requestConcurrency: 1,
			tokensPerMinute: 1000,
			maxBatchSize: 1,
			maxTokensPerBatch: 1000,
		};
		const fallbackModelId =
			selection?.fallback?.modelId &&
			selection.fallback.modelId !== selection.modelId
				? selection.fallback.modelId
				: undefined;
		const fallbackLimits = fallbackModelId
			? {
					requestConcurrency: 3,
					tokensPerMinute: 10000,
					maxBatchSize: 1,
					maxTokensPerBatch: 1000,
				}
			: undefined;
		return {
			primaryModelId: selection?.modelId,
			fallbackModelId,
			hasPrimary: Boolean(selection?.modelId),
			hasFallback: Boolean(fallbackModelId),
			primaryLimits,
			fallbackLimits,
			initialLimits: primaryLimits,
		};
	},
}));
mock.module("../parser", () => ({
	getDomListener: async (
		_hostname: string,
		options?: { onScanActivity?: (active: boolean) => void },
	) => {
		domListenCount += 1;
		scanControl.onActivity = options?.onScanActivity;
		return (async function* () {
			for (const s of currentSections) {
				yield s;
			}
		})();
	},
}));
mock.module("../web-adaptation/observations", () => ({
	clearTranslationObservations: () => {},
}));
mock.module("../native-components/InTextTranslate", () => ({
	BatchInTextTranslation: () => null,
	BatchRender: (props: {
		sections: Array<[DOMSection, string]>;
		takeCached?: () => TranslationResponse<string[]> | undefined;
		onSettled?: () => void;
	}) => {
		publishedBatches.push(props.sections);
		if (props.onSettled) settledCallbacks.push(props.onSettled);
		const cached = props.takeCached?.();
		if (cached) displayed.push(...cached.output);
		return null;
	},
	useInTextPageContext: () => ({}),
}));

const { render } = await import("solid-js/web");
const { default: InTextTranslator } = await import("./InTextTranslator");
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("changing in-text effort aborts a pending probe and rebuilds the queue", async () => {
	const firstStarted = Promise.withResolvers<AbortSignal>();
	const secondStarted = Promise.withResolvers<AbortSignal>();
	const firstReply = Promise.withResolvers<TranslationResponse<string[]>>();
	const secondReply = Promise.withResolvers<TranslationResponse<string[]>>();
	const cachedUnary = mock(
		(
			_ctx: unknown,
			options: { thinkingBudget?: string },
			_texts: string[],
			signal: AbortSignal,
		) => {
			if (options.thinkingBudget === "high") {
				firstStarted.resolve(signal);
				return firstReply.promise;
			}
			secondStarted.resolve(signal);
			return secondReply.promise;
		},
	);
	const originalWindow = globalThis.window;
	Object.assign(globalThis, {
		window: {
			document,
			location: { hostname: "example.com" },
			rpc: { cachedUnary },
		},
	});
	displayed = [];
	publishedBatches = [];
	domListenCount = 0;
	setWebsiteRule(
		reconcile({
			inTextTranslateModel: { modelId: "model-1", thinkingBudget: "high" },
		}),
	);
	const paragraph = document.createElement("p");
	const source = document.createTextNode("Paragraph");
	paragraph.append(source);
	document.body.append(paragraph);
	currentSections = [[source, source]];
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(() => <InTextTranslator />, host);

	try {
		const firstSignal = await firstStarted.promise;
		const selection = websiteRule.inTextTranslateModel;
		setWebsiteRule(
			reconcile({
				inTextTranslateModel: { modelId: "model-1", thinkingBudget: "off" },
			}),
		);
		expect(websiteRule.inTextTranslateModel).toBe(selection);
		await flush();

		expect(firstSignal.aborted).toBe(true);
		expect(cachedUnary).toHaveBeenCalledTimes(2);
		expect(cachedUnary.mock.calls[1][1]).toMatchObject({
			thinkingBudget: "off",
		});
		const secondSignal = await secondStarted.promise;
		expect(secondSignal.aborted).toBe(false);

		firstReply.resolve({ output: ["stale high"], skipped: false });
		await flush();
		expect(displayed).toEqual([]);

		secondReply.resolve({ output: ["fresh off"], skipped: false });
		await flush();
		expect(displayed).toEqual(["fresh off"]);
	} finally {
		firstReply.resolve({ output: ["stale high"], skipped: false });
		secondReply.resolve({ output: ["fresh off"], skipped: false });
		dispose();
		host.remove();
		paragraph.remove();
		Object.assign(globalThis, { window: originalWindow });
		await flush();
	}
});

test("primary degradation updates full-page concurrency in place without restarting DOM scanning", async () => {
	const originalWindow = globalThis.window;
	const statusControl: {
		push?: (status: { fallbackDegraded?: boolean }) => void;
	} = {};
	let queueStatusAborted = false;
	const queueStatus = mock((_modelId: string, signal?: AbortSignal) => {
		signal?.addEventListener("abort", () => {
			queueStatusAborted = true;
		});
		return (async function* () {
			yield {
				modelId: "model-1",
				queued: 0,
				running: 1,
				tokensAvailable: 1000,
				tokensPerMinute: 1000,
				requestConcurrency: 1,
			};
			while (!signal?.aborted) {
				const next = await new Promise<{ fallbackDegraded?: boolean } | null>(
					(resolve) => {
						const onAbort = () => resolve(null);
						signal?.addEventListener("abort", onAbort, { once: true });
						statusControl.push = (value) => {
							signal?.removeEventListener("abort", onAbort);
							resolve(value);
						};
					},
				);
				if (!next) break;
				yield {
					modelId: "model-1",
					queued: 0,
					running: 0,
					tokensAvailable: 1000,
					tokensPerMinute: 1000,
					requestConcurrency: 1,
					...next,
				};
			}
		})();
	});
	const cachedUnary = mock(async () => null);
	Object.assign(globalThis, {
		window: {
			document,
			location: { hostname: "example.com" },
			rpc: { cachedUnary, queueStatus },
		},
	});

	displayed = [];
	publishedBatches = [];
	domListenCount = 0;
	setWebsiteRule(
		reconcile({
			inTextTranslateModel: {
				modelId: "model-1",
				fallback: { modelId: "fallback-model" },
			},
		}),
	);

	const paragraphs = ["One", "Two", "Three"].map((text) => {
		const p = document.createElement("p");
		const node = document.createTextNode(text);
		p.append(node);
		document.body.append(p);
		return { p, section: [node, node] as DOMSection };
	});
	currentSections = paragraphs.map((item) => item.section);
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(() => <InTextTranslator />, host);

	try {
		await flush();
		await flush();
		// Healthy primary concurrency=1: only 1 batch is mounted.
		expect(publishedBatches).toHaveLength(1);
		expect(domListenCount).toBe(1);

		// Primary degrades -> hot-switch to fallback concurrency=3 without rebuilding.
		statusControl.push?.({ fallbackDegraded: true });
		await flush();
		await flush();
		await flush();

		expect(publishedBatches).toHaveLength(3);
		expect(domListenCount).toBe(1);
	} finally {
		dispose();
		expect(queueStatusAborted).toBe(true);
		host.remove();
		for (const item of paragraphs) item.p.remove();
		Object.assign(globalThis, { window: originalWindow });
		await flush();
	}
});

test("re-subscribes queueStatus and rebuilds cacheSnapshot lease after Closed disconnect", async () => {
	const { Closed } = await import("~/utils/rpc/core");
	const originalWindow = globalThis.window;
	let queueOpens = 0;
	let snapshotOpens = 0;
	const seenSnapshots: Array<string | undefined> = [];

	const queueStatus = mock((_modelId: string, signal?: AbortSignal) => {
		queueOpens++;
		const attempt = queueOpens;
		return (async function* () {
			if (attempt === 1) {
				yield {
					modelId: "model-1",
					queued: 0,
					running: 1,
					tokensAvailable: 1000,
					tokensPerMinute: 1000,
					requestConcurrency: 1,
				};
				throw new Closed("SW recycled");
			}
			yield {
				modelId: "model-1",
				queued: 0,
				running: 0,
				tokensAvailable: 1000,
				tokensPerMinute: 1000,
				requestConcurrency: 1,
				fallbackDegraded: true,
			};
			await new Promise<void>((resolve) => {
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
		})();
	});

	const cacheSnapshot = mock((signal?: AbortSignal) => {
		snapshotOpens++;
		const attempt = snapshotOpens;
		return (async function* () {
			if (attempt === 1) {
				yield "lease-1";
				await new Promise((resolve) => setTimeout(resolve, 10));
				throw new Closed("SW recycled");
			}
			yield "lease-2";
			await new Promise<void>((resolve) => {
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
		})();
	});

	const cachedUnary = mock(
		async (_ctx: unknown, options: { cacheSnapshot?: string }) => {
			seenSnapshots.push(options.cacheSnapshot);
			return null;
		},
	);

	Object.assign(globalThis, {
		window: {
			document,
			location: { hostname: "example.com" },
			rpc: { cachedUnary, queueStatus, cacheSnapshot },
		},
	});

	displayed = [];
	publishedBatches = [];
	domListenCount = 0;
	setWebsiteRule(
		reconcile({
			inTextTranslateModel: {
				modelId: "model-1",
				fallback: { modelId: "fallback-model" },
			},
		}),
	);

	const paragraphs = ["One", "Two", "Three"].map((text) => {
		const p = document.createElement("p");
		const node = document.createTextNode(text);
		p.append(node);
		document.body.append(p);
		return { p, section: [node, node] as DOMSection };
	});
	currentSections = paragraphs.map((item) => item.section);
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(() => <InTextTranslator />, host);

	try {
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(queueOpens).toBeGreaterThanOrEqual(2);
		expect(snapshotOpens).toBeGreaterThanOrEqual(2);
		// Reconnected queueStatus reported fallbackDegraded -> expanded to 3 batches
		// without restarting DOM scanning.
		expect(publishedBatches).toHaveLength(3);
		expect(domListenCount).toBe(1);
	} finally {
		dispose();
		host.remove();
		for (const item of paragraphs) item.p.remove();
		Object.assign(globalThis, { window: originalWindow });
		await flush();
	}
});

test("stops queueStatus subscription once scanning completes and all batches settle", async () => {
	const originalWindow = globalThis.window;
	let queueStatusAborted = false;
	let queueOpens = 0;
	const queueStatus = mock((_modelId: string, signal?: AbortSignal) => {
		queueOpens++;
		signal?.addEventListener("abort", () => {
			queueStatusAborted = true;
		});
		return (async function* () {
			yield {
				modelId: "model-1",
				queued: 0,
				running: 1,
				tokensAvailable: 1000,
				tokensPerMinute: 1000,
				requestConcurrency: 1,
			};
			await new Promise<void>((resolve) => {
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
		})();
	});
	const cachedUnary = mock(async () => null);
	Object.assign(globalThis, {
		window: {
			document,
			location: { hostname: "example.com" },
			rpc: { cachedUnary, queueStatus },
		},
	});

	displayed = [];
	publishedBatches = [];
	settledCallbacks = [];
	resetScanActivity();
	domListenCount = 0;
	setWebsiteRule(
		reconcile({
			inTextTranslateModel: {
				modelId: "model-1",
				fallback: { modelId: "fallback-model" },
			},
		}),
	);

	const p = document.createElement("p");
	const node = document.createTextNode("Idle test paragraph");
	p.append(node);
	document.body.append(p);
	currentSections = [[node, node]];
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(() => <InTextTranslator />, host);

	try {
		await flush();
		await flush();
		expect(queueOpens).toBe(1);
		expect(queueStatusAborted).toBe(false);
		expect(settledCallbacks).toHaveLength(1);

		emitScanActivity(false);
		settledCallbacks[0]?.();
		await flush();
		expect(queueStatusAborted).toBe(true);
	} finally {
		dispose();
		host.remove();
		p.remove();
		Object.assign(globalThis, { window: originalWindow });
		await flush();
	}
});
