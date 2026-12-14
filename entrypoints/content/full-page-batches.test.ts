import { expect, test } from "bun:test";
import { createRoot } from "solid-js";
import type { DOMSection } from "~/utils/parser/types";
import type { TranslationResponse } from "~/utils/translation-result";
import { createFullPageBatches, type FullPageBatch } from "./full-page-batches";

function section(text: string): DOMSection {
	const p = document.createElement("p");
	const source = document.createTextNode(text);
	p.append(source);
	document.body.append(p);
	return [source, source];
}

const limits = {
	requestConcurrency: 1,
	maxBatchSize: 2,
	maxTokensPerBatch: 4,
	tokensPerMinute: 1000,
};

test("idle waits for pending cache probes and outstanding model batches", async () => {
	const first = Promise.withResolvers<null>();
	const hit = Promise.withResolvers<FullPageBatch>();
	const idle = Promise.withResolvers<void>();
	const published: FullPageBatch[] = [];
	let queue!: ReturnType<typeof createFullPageBatches>;
	const stop = createRoot((dispose) => {
		queue = createFullPageBatches(
			{ ...limits, maxBatchSize: 1 },
			(batch) => {
				published.push(batch);
				if (published.length === 2) hit.resolve(batch);
			},
			() => {},
			async (texts) =>
				texts[0] === "missing"
					? first.promise
					: { output: ["cached"], skipped: false },
			() => idle.resolve(),
		);
		queue.add(section("missing"));
		queue.add(section("hit"));
		return dispose;
	});
	try {
		expect(queue.isIdle).toBe(false);
		first.resolve(null);
		await hit.promise;
		expect(queue.isIdle).toBe(false);
		published[0].settled();
		await idle.promise;
		expect(queue.isIdle).toBe(true);
	} finally {
		stop();
	}
});

test("a cache miss uses an available model slot before another scan task", async () => {
	const tasks: (() => void)[] = [];
	const realMessageChannel = globalThis.MessageChannel;
	class ManualMessageChannel {
		private closed = false;
		port1 = {
			onmessage: undefined as (() => void) | undefined,
			close: () => {
				this.closed = true;
			},
		};
		port2 = {
			postMessage: () =>
				tasks.push(() => {
					if (!this.closed) this.port1.onmessage?.();
				}),
		};
	}
	globalThis.MessageChannel =
		ManualMessageChannel as unknown as typeof MessageChannel;
	const published: FullPageBatch[] = [];
	let stop: (() => void) | undefined;
	try {
		stop = createRoot((dispose) => {
			const queue = createFullPageBatches(
				limits,
				(batch) => published.push(batch),
				() => {},
				async () => null,
			);
			queue.add(section("first source"));
			return dispose;
		});
		expect(tasks).toHaveLength(1);
		tasks.shift()?.();
		// Drain the lookup promises without running another posted scan task.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(published).toHaveLength(1);
		expect(published[0].takeCached()).toBeNull();
	} finally {
		stop?.();
		globalThis.MessageChannel = realMessageChannel;
	}
});

test("later cache hits render while a model slot is busy, then misses resume in order", async () => {
	const cached = Promise.withResolvers<FullPageBatch>();
	const resumed = Promise.withResolvers<FullPageBatch>();
	const published: FullPageBatch[] = [];
	const stop = createRoot((dispose) => {
		const queue = createFullPageBatches(
			limits,
			(batch) => {
				published.push(batch);
				if (published.length === 2) cached.resolve(batch);
				if (published.length === 3) resumed.resolve(batch);
			},
			() => {},
			async (texts) =>
				texts[0] === "hit" ? { output: ["cached"], skipped: false } : null,
		);
		for (const text of ["aaaaaaaa", "bbbbbbbb", "longer-than-budget", "hit"])
			queue.add(section(text));
		return dispose;
	});
	try {
		const hit = await cached.promise;
		expect(published[0].sections().map((pair) => pair[1])).toEqual([
			"aaaaaaaa",
			"bbbbbbbb",
		]);
		expect(hit.takeCached()?.output).toEqual(["cached"]);
		expect(hit.takeCached()).toBeUndefined();
		published[0].settled();
		expect((await resumed.promise).sections().map((pair) => pair[1])).toEqual([
			"longer-than-budget",
		]);
	} finally {
		stop();
	}
});

test("disposing during a cache probe cancels it and discards its late response", async () => {
	const started = Promise.withResolvers<AbortSignal>();
	const reply = Promise.withResolvers<TranslationResponse<string[]>>();
	const published: FullPageBatch[] = [];
	const stop = createRoot((dispose) => {
		const queue = createFullPageBatches(
			{ ...limits, maxBatchSize: 1 },
			(batch) => published.push(batch),
			() => {},
			async (texts, signal) => {
				if (texts[0] === "first") return null;
				started.resolve(signal);
				return reply.promise;
			},
		);
		for (const text of ["first", "pending", "next"]) queue.add(section(text));
		return dispose;
	});
	const signal = await started.promise;
	stop();
	expect(signal.aborted).toBe(true);
	reply.resolve({ output: ["late"], skipped: false });
	await reply.promise;
	expect(published).toHaveLength(1);
});

test("configuration errors are published without entering a model slot", async () => {
	const ready = Promise.withResolvers<FullPageBatch>();
	let queue!: ReturnType<typeof createFullPageBatches>;
	const stop = createRoot((dispose) => {
		queue = createFullPageBatches(
			limits,
			(batch) => ready.resolve(batch),
			() => {},
			async () => {
				throw { type: "INVALID_PROMPT", message: "synthetic invalid prompt" };
			},
		);
		queue.add(section("source"));
		return dispose;
	});
	try {
		expect((await ready.promise).takeCached()?.errors).toEqual([
			"synthetic invalid prompt",
		]);
		expect(queue.stats().running).toBe(0);
	} finally {
		stop();
	}
});

test("the first hit publishes alone and later rounds use the full request concurrency", async () => {
	const texts = ["a", "b", "c", "d", "e"];
	const updates: string[][] = [];
	let mounted: string[] = [];
	let inFlight = 0;
	let widest = 0;
	const done = Promise.withResolvers<void>();
	const stop = createRoot((dispose) => {
		const queue = createFullPageBatches(
			{ ...limits, requestConcurrency: 2, maxBatchSize: 1 },
			(batch) => {
				// Publications of one round share a task; group them by microtask.
				if (!mounted.length)
					queueMicrotask(() => {
						updates.push(mounted);
						mounted = [];
						if (updates.flat().length === texts.length) done.resolve();
					});
				mounted.push(batch.sections()[0][1]);
			},
			() => {},
			async (batchTexts) => {
				widest = Math.max(widest, ++inFlight);
				await new Promise((resolve) => setTimeout(resolve, 1));
				inFlight--;
				return { output: batchTexts, skipped: false };
			},
		);
		for (const text of texts) queue.add(section(text));
		return dispose;
	});
	try {
		await done.promise;
		expect(widest).toBe(2);
		expect(updates).toEqual([["a"], ["b", "c"], ["d", "e"]]);
	} finally {
		stop();
	}
});

test("batches advance without timers, which a hidden page delays", async () => {
	const texts = ["a", "b", "c", "d", "e", "f"];
	const published: string[] = [];
	const done = Promise.withResolvers<void>();
	const realSetTimeout = globalThis.setTimeout;
	// Whatever is scheduled with a timer from here on never runs.
	globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
	let stop: (() => void) | undefined;
	try {
		stop = createRoot((dispose) => {
			const queue = createFullPageBatches(
				{ ...limits, maxBatchSize: 1 },
				(batch) => {
					published.push(batch.sections()[0][1]);
					// Misses hold the single model slot until they settle.
					queueMicrotask(batch.settled);
					if (published.length === texts.length) done.resolve();
				},
				() => {},
				async (batchTexts) =>
					batchTexts[0] < "d" ? { output: batchTexts, skipped: false } : null,
			);
			for (const text of texts) queue.add(section(text));
			return dispose;
		});
		await done.promise;
		expect(published).toEqual(texts);
	} finally {
		globalThis.setTimeout = realSetTimeout;
		stop?.();
	}
});

test("updateLimits raises concurrency and changes batch size in place without discarding active batches", async () => {
	const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
	const published: FullPageBatch[] = [];
	const discarded: FullPageBatch[] = [];
	let queue!: ReturnType<typeof createFullPageBatches>;
	const stop = createRoot((dispose) => {
		queue = createFullPageBatches(
			{
				requestConcurrency: 1,
				tokensPerMinute: 1000,
				maxBatchSize: 2,
				maxTokensPerBatch: 100,
			},
			(batch) => published.push(batch),
			(batch) => discarded.push(batch),
		);
		for (const label of ["s1", "s2", "s3", "s4", "s5"]) {
			queue.add(section(label));
		}
		return dispose;
	});

	try {
		await flush();
		// Concurrency 1 publishes a single 2-item batch first.
		expect(published).toHaveLength(1);
		expect(published[0].sections().map(([, text]) => text)).toEqual([
			"s1",
			"s2",
		]);
		expect(queue.scanWindow).toBe(2);

		// Hot-switch to fallback limits: higher concurrency (3) and smaller maxBatchSize (1).
		queue.updateLimits({
			requestConcurrency: 3,
			tokensPerMinute: 10000,
			maxBatchSize: 1,
			maxTokensPerBatch: 100,
		});
		await flush();
		await flush();

		expect(discarded).toHaveLength(0);
		expect(published).toHaveLength(3);
		expect(published[0].sections().map(([, text]) => text)).toEqual([
			"s1",
			"s2",
		]);
		expect(published[1].sections().map(([, text]) => text)).toEqual(["s3"]);
		expect(published[2].sections().map(([, text]) => text)).toEqual(["s4"]);
		expect(queue.scanWindow).toBe(3);
	} finally {
		stop();
	}
});
