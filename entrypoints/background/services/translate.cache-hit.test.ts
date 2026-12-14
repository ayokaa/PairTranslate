import { beforeEach, expect, mock, test } from "bun:test";
import { MS_TRANSLATOR_ID, PROMPT_ID } from "~/utils/constants";
import type { TranslateOptions, TranslateService } from "~/utils/rpc";
import type { TranslateContext } from "~/utils/types";

/**
 * Regression tests for "translation cache hits are slow".
 *
 * A cache hit costs no tokens and no concurrency, so it must not enter the model
 * queue: the queue throttles by tokens-per-minute, and once a page of real
 * requests has spent that budget, a page served entirely from cache would wait
 * for the refill before anything renders.
 *
 * These tests replace the model queue with a spy that never runs the task it is
 * handed. A hit that still goes through the queue is therefore visible twice:
 * as an enqueue attempt, and as the sentinel it answers with.
 */

const MODEL = MS_TRANSLATOR_ID;
const PROMPT = PROMPT_ID.batchTranslate;
const SRC = "en";
const DST = "zh-CN";
const ctx: TranslateContext = {
	page: { url: "https://example.com/a", domain: "example.com", title: "t" },
	pageContext: "[zh] page context",
};

const section = (i: number) =>
	`${i} — ${"The quick brown fox. ".repeat(6).trim()}`;
const segments = Array.from({ length: 8 }, (_, i) => section(i));
/** What the cache holds after a first visit. */
const cached = (text: string) => `[cached] ${text.slice(0, 24)}`;
/** What the (stubbed) translator returns. */
const fresh = (text: string) => `[fresh] ${text.slice(0, 24)}`;

type CacheEntry = { output: unknown; reasoning?: string };

/** In-memory stand-in for the IndexedDB result cache. */
const entries = new Map<string, CacheEntry>();
const keyOf = (key: ArrayBuffer) =>
	Array.from(new Uint8Array(key))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");

const cacheCalls = { get: 0, getMany: 0, del: 0 };
let failReads = false;
let failWrites = false;
let failDeletes = false;
let beforeEvict:
	| ((key: ArrayBuffer) => ((value: CacheEntry) => void) | undefined)
	| undefined;
const evictEntries = () => {
	for (const [encoded, value] of entries) {
		const key = new Uint8Array(
			encoded.match(/../g)!.map((byte) => Number.parseInt(byte, 16)),
		).buffer;
		const retain = beforeEvict?.(key);
		entries.delete(encoded);
		retain?.(value);
	}
};
const fakeCache = {
	getMany: async (keys: ArrayBuffer[]) => {
		cacheCalls.getMany++;
		if (failReads) throw new Error("Synthetic cache read failure");
		return keys.map((key) => entries.get(keyOf(key)));
	},
	get: async (key: ArrayBuffer) => {
		cacheCalls.get++;
		if (failReads) throw new Error("Synthetic cache read failure");
		return entries.get(keyOf(key));
	},
	set: async (key: ArrayBuffer, value: CacheEntry) => {
		if (failWrites) throw new Error("Synthetic cache write failure");
		entries.set(keyOf(key), value);
	},
	setMany: async (
		values: readonly { key: ArrayBuffer; value: CacheEntry }[],
	) => {
		if (failWrites) throw new Error("Synthetic cache write failure");
		for (const { key, value } of values) entries.set(keyOf(key), value);
	},
	del: async (key: ArrayBuffer) => {
		cacheCalls.del++;
		if (failDeletes) throw new Error("Synthetic cache deletion failure");
		entries.delete(keyOf(key));
	},
	clear: async () => entries.clear(),
	close: () => {},
	resize: () => {},
	stats: async () => ({
		entries: entries.size,
		bytes: 0,
		maxSize: 0,
		oldestUsedAt: 0,
	}),
};

/** Records enqueue attempts, then runs the task like the real queue does. */
const enqueued: string[] = [];
const spyQueue = {
	modelId: MODEL,
	updateLimits: () => {},
	status: () => ({
		modelId: MODEL,
		queued: 0,
		running: 0,
		tokensAvailable: 0,
		tokensPerMinute: 0,
		requestConcurrency: 0,
	}),
	enqueueUnary: async (runner: () => Promise<{ value: unknown }>) => {
		enqueued.push("unary");
		return (await runner()).value;
	},
	enqueueStream: async () => {
		enqueued.push("stream");
		throw new Error("not used by this test");
	},
};

const statsStore: Record<string, unknown> = {};
let settings: Awaited<ReturnType<typeof buildSettings>>;

mock.module("#imports", () => ({
	browser: {
		i18n: { getUILanguage: () => "en-US", getMessage: (key: string) => key },
		storage: {
			local: {
				get: async (keys: string | string[]) => {
					const names = Array.isArray(keys) ? keys : [keys];
					const result: Record<string, unknown> = {};
					for (const name of names) result[name] = statsStore[name];
					return result;
				},
				set: async (values: Record<string, unknown>) => {
					Object.assign(statsStore, values);
				},
				remove: async (keys: string | string[]) => {
					for (const key of Array.isArray(keys) ? keys : [keys])
						delete statsStore[key];
				},
			},
		},
	},
}));
mock.module("~/utils/i18n", () => ({
	i18n: { t: (key: string) => key },
	t: (key: string) => key,
}));
mock.module("~/utils/settings/helper", () => ({
	getSettings: async () => settings,
	listenSettings: () => () => {},
}));
mock.module("~/utils/storage", () => ({
	createLRUStorage: (
		_db: string,
		_store: string,
		_size: number,
		retain: typeof beforeEvict,
	) => {
		beforeEvict = retain;
		return fakeCache;
	},
}));
mock.module("~/utils/async/queue-hub", () => ({
	createQueueHub: () => ({
		queue: () => spyQueue,
		refresh: () => {},
		subscribe: async function* subscribe() {},
	}),
}));
// No network in tests: a missing segment is "translated" by a stub.
mock.module("~/utils/translate", () => ({
	translate: async (
		_apiSpec: string,
		_config: unknown,
		params: { text: string[] },
	) => ({ translatedText: params.text.map(fresh) }),
}));

const { createTranslateService } = await import(
	"~/entrypoints/background/services/translate"
);
const { computeCacheKey } = await import("~/utils/hasher");
const { generateDefaultSettings } = await import("~/utils/settings/default");

const buildSettings = () => {
	const next = generateDefaultSettings();
	next.queue.cacheSize = entries.size;
	return next;
};

let unary: Awaited<ReturnType<typeof createTranslateService>>["unary"];
let service: TranslateService;
let cachedUnary: Awaited<
	ReturnType<typeof createTranslateService>
>["cachedUnary"];
const statDeltas: { cacheHits?: number; chars?: number }[] = [];
mock.module("~/utils/translation-stats", () => ({
	recordTranslationStats: (delta: { cacheHits?: number; chars?: number }) =>
		statDeltas.push(delta),
}));
const seed = async (texts: string[]) => {
	for (const text of texts) {
		const key = await computeCacheKey(PROMPT, MODEL, text, ctx, SRC, DST);
		await fakeCache.set(key, { output: cached(text) });
	}
};
const options = (overrides: Partial<TranslateOptions> = {}) => ({
	modelId: MODEL,
	promptId: PROMPT,
	srcLang: SRC,
	dstLang: DST,
	thinCache: true,
	...overrides,
});

beforeEach(async () => {
	failReads = false;
	failWrites = false;
	failDeletes = false;
	enqueued.length = 0;
	cacheCalls.get = 0;
	cacheCalls.getMany = 0;
	cacheCalls.del = 0;
	statDeltas.length = 0;
	await fakeCache.clear();
	settings = buildSettings();
	service = await createTranslateService();
	({ unary, cachedUnary } = service);
});

const capture = async () => {
	const controller = new AbortController();
	const lease = (
		service.cacheSnapshot as (
			metadata: unknown,
			signal: AbortSignal,
		) => AsyncGenerator<string>
	)(undefined, controller.signal);
	return { controller, lease, id: (await lease.next()).value };
};

test("a progressive scan keeps initial hits after eviction and prefers live updates", async () => {
	await seed(segments);
	const { controller, lease, id } = await capture();
	evictEntries();
	const key = await computeCacheKey(PROMPT, MODEL, segments[0], ctx, SRC, DST);
	await fakeCache.set(key, { output: "newer cached translation" });
	expect(
		(await cachedUnary(ctx, options({ cacheSnapshot: id }), segments))?.output,
	).toEqual(["newer cached translation", ...segments.slice(1).map(cached)]);
	expect(enqueued).toEqual([]);
	controller.abort();
	await lease.return(undefined);
	entries.clear();
	expect(
		await cachedUnary(ctx, options({ cacheSnapshot: id }), segments),
	).toBeNull();
});

test("a partly evicted batch translates only its original misses", async () => {
	await seed(segments.slice(0, 7));
	const { controller, lease, id } = await capture();
	evictEntries();
	expect(
		await cachedUnary(ctx, options({ cacheSnapshot: id }), segments),
	).toBeNull();
	expect(
		(await unary(ctx, options({ cacheSnapshot: id }), segments)).output,
	).toEqual([...segments.slice(0, 7).map(cached), fresh(segments[7])]);
	expect(enqueued).toEqual(["unary"]);
	controller.abort();
	await lease.return(undefined);
});

test("force translation and clear cannot revive a snapshot after failed cache deletion", async () => {
	await seed(segments);
	const { controller, lease, id } = await capture();
	evictEntries();
	failDeletes = true;
	expect(
		(
			await unary(
				ctx,
				options({ cacheSnapshot: id, cleanCache: true }),
				segments,
			)
		).output,
	).toEqual(segments.map(fresh));
	entries.clear();
	expect(
		await cachedUnary(ctx, options({ cacheSnapshot: id }), segments),
	).toBeNull();
	controller.abort();
	await lease.return(undefined);
	await seed(segments);
	const second = await capture();
	evictEntries();
	await service.clearCache();
	expect(
		await cachedUnary(ctx, options({ cacheSnapshot: second.id }), segments),
	).toBeNull();
	second.controller.abort();
	await second.lease.return(undefined);
});

test("a cache-only hit needs neither page context nor the model queue", async () => {
	await seed(segments);
	const response = await cachedUnary(
		{ ...ctx, pageContext: undefined },
		options(),
		segments,
	);
	expect(response?.output).toEqual(segments.map(cached));
	expect(response?.modelId).toBe(MODEL);
	expect(enqueued).toEqual([]);
	expect(statDeltas).toEqual([
		{ cacheHits: segments.length, chars: segments.join("").length },
	]);
});

test("a cache-only partial miss never translates or double-counts hits", async () => {
	await seed(segments.slice(0, 7));
	const before = entries.size;
	expect(await cachedUnary(ctx, options(), segments)).toBeNull();
	expect(enqueued).toEqual([]);
	expect(entries.size).toBe(before);
	expect(statDeltas).toEqual([]);
	const response = await unary(ctx, options(), segments);
	expect(response.output).toEqual([
		...segments.slice(0, 7).map(cached),
		fresh(segments[7]),
	]);
	expect(
		statDeltas.reduce((sum, delta) => sum + (delta.cacheHits ?? 0), 0),
	).toBe(7);
});

test("cache-only reads respect disabled caching and forced retranslation", async () => {
	await seed(segments);
	expect(
		await cachedUnary(ctx, options({ cleanCache: true }), segments),
	).toBeNull();
	expect(entries.size).toBe(segments.length);
	settings.debug.disableCache = true;
	expect(await cachedUnary(ctx, options(), segments)).toBeNull();
	expect(enqueued).toEqual([]);
});

test("disabled and forced automatic-language preflights skip without touching stored translations", async () => {
	await seed(segments);
	const original = [...entries.entries()];
	const english = Array.from(
		{ length: 8 },
		(_, index) =>
			`Article ${index} contains a short paragraph for the translation benchmark.`,
	);
	for (const cleanCache of [false, true]) {
		settings.debug.disableCache = !cleanCache;
		const response = await cachedUnary(
			ctx,
			{ ...options(), srcLang: "auto", dstLang: "en", cleanCache },
			english,
		);
		expect(response?.skipped).toEqual(segments.map(() => true));
		expect([...entries.entries()]).toEqual(original);
	}
	expect(enqueued).toEqual([]);
	expect(statDeltas).toEqual([]);
	expect(cacheCalls).toEqual({ get: 0, getMany: 0, del: 0 });
});

test("a fully cached batch never enters the model queue", async () => {
	await seed(segments);

	const response = await unary(ctx, options(), segments);

	expect(response.output).toEqual(segments.map(cached));
	expect(enqueued).toEqual([]);
});

test("a batch with any uncached segment goes through the queue", async () => {
	await seed(segments.slice(0, 7));

	const response = await unary(ctx, options(), segments);

	expect(enqueued).toEqual(["unary"]);
	// The cached positions are kept, the missing one is translated.
	expect(response.output).toEqual([
		...segments.slice(0, 7).map(cached),
		fresh(segments[7]),
	]);
	// ...and the freshly translated position is now cached as well.
	const key = await computeCacheKey(PROMPT, MODEL, segments[7], ctx, SRC, DST);
	expect(await fakeCache.get(key)).toEqual({ output: fresh(segments[7]) });
});

test("cleanCache always goes through the queue and re-translates", async () => {
	await seed(segments);

	const response = await unary(ctx, options({ cleanCache: true }), segments);

	expect(enqueued).toEqual(["unary"]);
	expect(response.output).toEqual(segments.map(fresh));

	// The re-translation replaced the cached entries, so the next visit is a
	// plain hit that never touches the queue again.
	const again = await unary(ctx, options(), segments);
	expect(again.output).toEqual(segments.map(fresh));
	expect(enqueued).toEqual(["unary"]);
});

test("a whole-batch cache hit is served without the queue too", async () => {
	// The non-thin shape: a single payload, one cache entry.
	const key = await computeCacheKey(
		PROMPT_ID.summary,
		MODEL,
		"text",
		ctx,
		SRC,
		DST,
	);
	await fakeCache.set(key, { output: "cached summary", reasoning: "thought" });

	const response = await unary(
		ctx,
		{ modelId: MODEL, promptId: PROMPT_ID.summary, srcLang: SRC, dstLang: DST },
		"text",
	);

	expect(response.output).toBe("cached summary");
	expect(response.reasoning).toBe("thought");
	expect(enqueued).toEqual([]);
});

test("a cache written during context preparation is reused by the formal request", async () => {
	expect(await cachedUnary(ctx, options(), segments)).toBeNull();
	await seed(segments);
	const response = await unary(ctx, options(), segments);
	expect(response.output).toEqual(segments.map(cached));
	expect(cacheCalls.getMany).toBe(2);
	expect(enqueued).toEqual([]);
	expect(statDeltas).toEqual([
		{ cacheHits: segments.length, chars: segments.join("").length },
	]);
});

for (const thinCache of [true, false]) {
	const kind = thinCache ? "segment" : "whole-batch";
	test(`a ${kind} cache read failure still translates every source once`, async () => {
		failReads = true;
		const requestOptions = { ...options(), thinCache };
		expect(await cachedUnary(ctx, requestOptions, segments)).toBeNull();
		const response = await unary(ctx, requestOptions, segments);
		expect(response.output).toEqual(segments.map(fresh));
		expect(response.errors).toBeUndefined();
		expect(enqueued).toEqual(["unary"]);
		expect(
			statDeltas.reduce((sum, delta) => sum + (delta.cacheHits ?? 0), 0),
		).toBe(0);
	});

	test(`a ${kind} cache write failure preserves successful output without retrying the model`, async () => {
		failWrites = true;
		const response = await unary(ctx, { ...options(), thinCache }, segments);
		expect(response.output).toEqual(segments.map(fresh));
		expect(response.errors).toBeUndefined();
		expect(enqueued).toEqual(["unary"]);
		expect(entries.size).toBe(0);
	});
	test(`a ${kind} cache deletion failure cannot block forced retranslation`, async () => {
		failDeletes = true;
		const response = await unary(
			ctx,
			{ ...options({ cleanCache: true }), thinCache },
			segments,
		);
		expect(response.output).toEqual(segments.map(fresh));
		expect(response.errors).toBeUndefined();
		expect(enqueued).toEqual(["unary"]);
		const again = await unary(ctx, { ...options(), thinCache }, segments);
		expect(again.output).toEqual(segments.map(fresh));
		expect(enqueued).toEqual(["unary"]);
	});
}
