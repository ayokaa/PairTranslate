import { expect, jest, test } from "bun:test";
import { TranslateErrorType } from "~/utils/errors";
import type { TranslateQueueStatus } from "~/utils/types";
import type { UnaryResult } from "./model-queue";
import {
	createModelQueue,
	FALLBACK_BACKOFF_MAX_MS,
	isQueueFallbackBypassError,
	RATE_LIMIT_COOLDOWN_MS,
} from "./model-queue";

const createLimits = () => ({
	requestConcurrency: 1,
	tokensPerMinute: 1000,
	maxBatchSize: 10,
});

test("runs unary tasks sequentially when concurrency is one", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	let releaseFirst: (() => void) | undefined;
	let firstDone = false;

	const first = queue.enqueueUnary(async (): Promise<UnaryResult<string>> => {
		return await new Promise((resolve) => {
			releaseFirst = () => {
				firstDone = true;
				resolve({ value: "first", completionTokens: 0 });
			};
		});
	}, 10);

	const second = queue.enqueueUnary(async (): Promise<UnaryResult<string>> => {
		if (!firstDone) {
			throw new Error("Second task started before first completed");
		}
		return { value: "second", completionTokens: 0 };
	}, 10);

	expect(releaseFirst).toBeDefined();
	releaseFirst?.();

	const firstValue = await first;
	expect(firstValue).toBe("first");
	const secondValue = await second;
	expect(secondValue).toBe("second");
});

test("handles stream tasks and completes after iterator finishes", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	const iterator = await queue.enqueueStream(async () => {
		async function* chunks() {
			yield { content: "a" };
			yield { content: "b" };
		}
		return { iterator: chunks(), completion: Promise.resolve(2) };
	}, 10);

	const first = await iterator.next();
	expect(first).toEqual({ value: { content: "a" }, done: false });
	const second = await iterator.next();
	expect(second).toEqual({ value: { content: "b" }, done: false });
	const end = await iterator.next();
	expect(end.done).toBe(true);
});

const unaryResult = (value = "ok"): UnaryResult<string> => ({
	value,
	completionTokens: 0,
});

test("cancelling a queued task removes it without spending tokens or running it", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	const first = Promise.withResolvers<UnaryResult<string>>();
	const running = queue.enqueueUnary(() => first.promise, 10);
	const controller = new AbortController();
	let called = false;
	const cancelled = queue
		.enqueueUnary(
			async () => {
				called = true;
				return unaryResult();
			},
			100,
			controller.signal,
		)
		.catch((error) => error);
	expect(queue.status()).toMatchObject({ running: 1, queued: 1 });
	controller.abort();
	expect((await cancelled).name).toBe("AbortError");
	expect(queue.status()).toMatchObject({ running: 1, queued: 0 });
	first.resolve(unaryResult());
	await running;
	expect(called).toBe(false);
	expect(queue.status().running).toBe(0);
	expect(queue.status().tokensAvailable).toBeGreaterThanOrEqual(990);
});

test("already aborted tasks never enter either queue", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	const controller = new AbortController();
	controller.abort();
	let called = false;
	const run = () => {
		called = true;
		throw new Error("unexpected execution");
	};
	await expect(
		queue.enqueueUnary(run, 10, controller.signal),
	).rejects.toThrow();
	await expect(
		queue.enqueueStream(run, 10, controller.signal),
	).rejects.toThrow();
	expect(called).toBe(false);
	expect(queue.status()).toMatchObject({ queued: 0, running: 0 });
});

test("cancelling a token-blocked head lets the next request run", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	const controller = new AbortController();
	const blocked = queue
		.enqueueStream(
			async () => {
				throw new Error("must not run");
			},
			2000,
			controller.signal,
		)
		.catch((error) => error);
	const next = queue.enqueueUnary(async () => unaryResult(), 10);
	expect(queue.status().queued).toBe(2);
	controller.abort();
	await blocked;
	expect(await next).toBe("ok");
	expect(queue.status()).toMatchObject({ queued: 0, running: 0 });
});

test.each(["unary", "stream"] as const)(
	"a synchronous %s runner error frees its slot",
	async (kind) => {
		const queue = createModelQueue("model", createLimits(), () => {});
		const run = () => {
			throw new Error("synchronous failure");
		};
		const failed =
			kind === "unary"
				? queue.enqueueUnary(run, 10)
				: queue.enqueueStream(run, 10);
		const next = queue.enqueueUnary(async () => unaryResult(), 10);
		await expect(failed).rejects.toThrow("synchronous failure");
		expect(await next).toBe("ok");
		expect(queue.status()).toMatchObject({ queued: 0, running: 0 });
	},
);

test("closing an unstarted stream frees its slot exactly once", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	const completion = Promise.withResolvers<number>();
	const iterator = await queue.enqueueStream(
		async () => ({
			iterator: (async function* () {
				yield { content: "unused" };
			})(),
			completion: completion.promise,
		}),
		10,
	);
	const second = Promise.withResolvers<UnaryResult<string>>();
	const next = queue.enqueueUnary(() => second.promise, 10);
	expect(queue.status()).toMatchObject({ queued: 1, running: 1 });
	await iterator.return(undefined);
	expect(queue.status()).toMatchObject({ queued: 0, running: 1 });
	completion.resolve(0);
	await completion.promise;
	expect(queue.status().running).toBe(1);
	second.resolve(unaryResult());
	await next;
	expect(queue.status().running).toBe(0);
});

test("mixed unary and stream tasks share slots until streaming completes", async () => {
	const queue = createModelQueue(
		"model",
		{ ...createLimits(), requestConcurrency: 2 },
		() => {},
	);
	const completion = Promise.withResolvers<number>();
	const iterator = await queue.enqueueStream(
		async () => ({
			iterator: (async function* () {
				yield { content: "stream" };
			})(),
			completion: completion.promise,
		}),
		10,
	);
	const first = Promise.withResolvers<UnaryResult<string>>();
	const unary = queue.enqueueUnary(() => first.promise, 10);
	let started = false;
	const next = queue.enqueueUnary(async () => {
		started = true;
		return unaryResult();
	}, 10);
	expect(queue.status()).toMatchObject({ queued: 1, running: 2 });
	await iterator.next();
	expect(started).toBe(false);
	completion.resolve(0);
	await next;
	expect(queue.status().running).toBe(1);
	await iterator.return(undefined);
	expect(queue.status().running).toBe(1);
	first.resolve(unaryResult());
	await unary;
	expect(queue.status().running).toBe(0);
});

test("lowering concurrency waits for existing tasks without freeing them early", async () => {
	const queue = createModelQueue(
		"model",
		{ ...createLimits(), requestConcurrency: 2 },
		() => {},
	);
	const gates = [
		Promise.withResolvers<UnaryResult<string>>(),
		Promise.withResolvers<UnaryResult<string>>(),
	];
	const running = gates.map((gate) =>
		queue.enqueueUnary(() => gate.promise, 10),
	);
	queue.updateLimits(createLimits());
	let started = false;
	const next = queue.enqueueUnary(async () => {
		started = true;
		return unaryResult();
	}, 10);
	gates[0].resolve(unaryResult());
	await running[0];
	expect(started).toBe(false);
	expect(queue.status()).toMatchObject({ queued: 1, running: 1 });
	gates[1].resolve(unaryResult());
	await Promise.all([...running, next]);
	expect(started).toBe(true);
	expect(queue.status()).toMatchObject({ queued: 0, running: 0 });
});

const rateLimited = () => ({
	type: TranslateErrorType.QUOTA_EXCEEDED,
	message: "rate limited",
});

const flush = async () => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("a rate limited request holds the queue for the cooldown, then one request probes", async () => {
	jest.useFakeTimers();
	try {
		const queue = createModelQueue(
			"model",
			{ requestConcurrency: 2, tokensPerMinute: 1000 },
			() => {},
		);
		const started: string[] = [];
		const gates = new Map<string, PromiseWithResolvers<UnaryResult<string>>>();
		const add = (name: string) => {
			const gate = Promise.withResolvers<UnaryResult<string>>();
			gates.set(name, gate);
			const result = queue.enqueueUnary(() => {
				started.push(name);
				return gate.promise;
			}, 1);
			result.catch(() => {});
			return result;
		};
		const results = ["a", "b", "c", "d", "e"].map(add);
		expect(started).toEqual(["a", "b"]);

		gates.get("a")?.reject(rateLimited());
		await flush();
		// The limited request fails; its free slot starts nothing.
		await expect(results[0]).rejects.toMatchObject({ message: "rate limited" });
		expect(started).toEqual(["a", "b"]);

		// A request that was already in flight does not end the recovery.
		gates.get("b")?.resolve(unaryResult("b"));
		await flush();
		expect(started).toEqual(["a", "b"]);

		jest.advanceTimersByTime(RATE_LIMIT_COOLDOWN_MS - 1);
		await flush();
		expect(started).toEqual(["a", "b"]);
		jest.advanceTimersByTime(1);
		await flush();
		// One probe, although two slots are free.
		expect(started).toEqual(["a", "b", "c"]);

		// A probe that is limited again restarts the cooldown.
		gates.get("c")?.reject(rateLimited());
		await flush();
		expect(started).toEqual(["a", "b", "c"]);
		jest.advanceTimersByTime(RATE_LIMIT_COOLDOWN_MS);
		await flush();
		expect(started).toEqual(["a", "b", "c", "d"]);

		// An accepted probe restores the configured concurrency.
		gates.get("d")?.resolve(unaryResult("d"));
		await flush();
		expect(await results[3]).toBe("d");
		expect(started).toEqual(["a", "b", "c", "d", "e"]);
	} finally {
		jest.useRealTimers();
	}
});

test("other failures do not hold the queue", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	const failed = queue.enqueueUnary(async () => {
		throw { type: TranslateErrorType.API_ERROR, message: "bad request" };
	}, 1);
	const next = queue.enqueueUnary(async () => unaryResult("next"), 1);
	await expect(failed).rejects.toMatchObject({ message: "bad request" });
	expect(await next).toBe("next");
});

test("channel failure ejects queued fallback tasks in FIFO order while keeping non-fallback tasks", async () => {
	jest.useFakeTimers();
	try {
		const updates: TranslateQueueStatus[] = [];
		const queue = createModelQueue(
			"model",
			{ requestConcurrency: 1, tokensPerMinute: 1000 },
			(status) => updates.push(status),
		);
		const firstGate = Promise.withResolvers<UnaryResult<string>>();
		const first = queue.enqueueUnary(() => firstGate.promise, 10, undefined, {
			hasFallback: true,
		});
		const order: string[] = [];
		const fb1 = queue
			.enqueueUnary(async () => unaryResult("fb1"), 10, undefined, {
				hasFallback: true,
			})
			.catch((error) => {
				order.push("fb1");
				return error;
			});
		let plainStarted = false;
		const plain = queue.enqueueUnary(async () => {
			plainStarted = true;
			return unaryResult("plain");
		}, 10);
		const fb2 = queue
			.enqueueUnary(async () => unaryResult("fb2"), 10, undefined, {
				hasFallback: true,
			})
			.catch((error) => {
				order.push("fb2");
				return error;
			});

		firstGate.reject(rateLimited());
		await flush();

		await expect(first).rejects.toMatchObject({ message: "rate limited" });
		expect(isQueueFallbackBypassError(await fb1)).toBe(true);
		expect(isQueueFallbackBypassError(await fb2)).toBe(true);
		expect(order).toEqual(["fb1", "fb2"]);
		expect(plainStarted).toBe(false);
		expect(queue.status()).toMatchObject({
			queued: 1,
			running: 0,
			fallbackDegraded: true,
		});
		expect(updates.some((s) => s.fallbackDegraded === true)).toBe(true);

		// Incoming fallback-capable request during cooldown bypasses immediately.
		const bypassed = await queue
			.enqueueUnary(async () => unaryResult("never"), 10, undefined, {
				hasFallback: true,
			})
			.catch((error) => error);
		expect(isQueueFallbackBypassError(bypassed)).toBe(true);

		// After cooldown, the queued non-fallback task runs and clears degradation on success.
		jest.advanceTimersByTime(RATE_LIMIT_COOLDOWN_MS);
		await flush();
		expect(await plain).toBe("plain");
		expect(queue.status().fallbackDegraded).toBeUndefined();
	} finally {
		jest.useRealTimers();
	}
});

test("exponential backoff caps at 30s (2s -> 4s -> 8s -> 16s -> 30s) and resets on probe success", async () => {
	jest.useFakeTimers();
	try {
		const queue = createModelQueue(
			"model",
			{ requestConcurrency: 2, tokensPerMinute: 1000 },
			() => {},
		);

		// Two concurrent in-flight failures from the same period only count as one step (2s).
		const g1 = Promise.withResolvers<UnaryResult<string>>();
		const g2 = Promise.withResolvers<UnaryResult<string>>();
		const r1 = queue.enqueueUnary(() => g1.promise, 1, undefined, {
			hasFallback: true,
		});
		const r2 = queue.enqueueUnary(() => g2.promise, 1, undefined, {
			hasFallback: true,
		});
		g1.reject(rateLimited());
		g2.reject(rateLimited());
		await flush();
		await expect(r1).rejects.toMatchObject({ message: "rate limited" });
		await expect(r2).rejects.toMatchObject({ message: "rate limited" });

		const expectedDelays = [2000, 4000, 8000, 16000, FALLBACK_BACKOFF_MAX_MS];
		for (const delay of expectedDelays) {
			jest.advanceTimersByTime(delay - 1);
			await flush();
			const stillBypassed = await queue
				.enqueueUnary(async () => unaryResult("nope"), 1, undefined, {
					hasFallback: true,
				})
				.catch((error) => error);
			expect(isQueueFallbackBypassError(stillBypassed)).toBe(true);

			jest.advanceTimersByTime(1);
			await flush();
			const probeGate = Promise.withResolvers<UnaryResult<string>>();
			let probeRan = false;
			const probe = queue.enqueueUnary(
				() => {
					probeRan = true;
					return probeGate.promise;
				},
				1,
				undefined,
				{ hasFallback: true },
			);
			expect(probeRan).toBe(true);

			// Concurrent fallback request while probe is in flight bypasses immediately.
			const concurrent = await queue
				.enqueueUnary(async () => unaryResult("nope"), 1, undefined, {
					hasFallback: true,
				})
				.catch((error) => error);
			expect(isQueueFallbackBypassError(concurrent)).toBe(true);

			probeGate.reject(rateLimited());
			await flush();
			await expect(probe).rejects.toMatchObject({ message: "rate limited" });
		}

		// After capping at 30s, a successful probe clears degradation and resets backoff.
		jest.advanceTimersByTime(FALLBACK_BACKOFF_MAX_MS);
		await flush();
		const recovered = await queue.enqueueUnary(
			async () => unaryResult("ok"),
			1,
			undefined,
			{ hasFallback: true },
		);
		expect(recovered).toBe("ok");
		expect(queue.status().fallbackDegraded).toBeUndefined();
	} finally {
		jest.useRealTimers();
	}
});

test("localized validation errors do not degrade the primary queue or eject queued fallback tasks", async () => {
	const queue = createModelQueue(
		"model",
		{ requestConcurrency: 1, tokensPerMinute: 1000 },
		() => {},
	);
	const firstGate = Promise.withResolvers<UnaryResult<string>>();
	const first = queue.enqueueUnary(() => firstGate.promise, 10, undefined, {
		hasFallback: true,
	});
	const second = queue.enqueueUnary(
		async () => unaryResult("second-ok"),
		10,
		undefined,
		{ hasFallback: true },
	);

	firstGate.reject({
		type: TranslateErrorType.VALIDATION_ERROR,
		message: "segment count mismatch",
	});
	await expect(first).rejects.toMatchObject({
		type: TranslateErrorType.VALIDATION_ERROR,
	});
	expect(await second).toBe("second-ok");
	expect(queue.status().fallbackDegraded).toBeUndefined();
});

test("content-moderation API errors do not degrade the primary queue or eject queued fallback tasks", async () => {
	const queue = createModelQueue(
		"model",
		{ requestConcurrency: 1, tokensPerMinute: 1000 },
		() => {},
	);
	const firstGate = Promise.withResolvers<UnaryResult<string>>();
	const first = queue.enqueueUnary(() => firstGate.promise, 10, undefined, {
		hasFallback: true,
	});
	const second = queue.enqueueUnary(
		async () => unaryResult("second-ok"),
		10,
		undefined,
		{ hasFallback: true },
	);

	firstGate.reject({
		type: TranslateErrorType.API_ERROR,
		message: "input_sensitive: content rejected",
	});
	await expect(first).rejects.toMatchObject({
		type: TranslateErrorType.API_ERROR,
	});
	expect(await second).toBe("second-ok");
	expect(queue.status().fallbackDegraded).toBeUndefined();
});

test("connection refused and account blocked API errors still degrade the primary queue", async () => {
	for (const message of [
		"upstream connect error: connection refused",
		"Your account has been blocked",
	]) {
		const queue = createModelQueue(
			"model",
			{ requestConcurrency: 1, tokensPerMinute: 1000 },
			() => {},
		);
		const firstGate = Promise.withResolvers<UnaryResult<string>>();
		const first = queue.enqueueUnary(() => firstGate.promise, 10, undefined, {
			hasFallback: true,
		});
		const second = queue
			.enqueueUnary(async () => unaryResult("never"), 10, undefined, {
				hasFallback: true,
			})
			.catch((error) => error);

		firstGate.reject({
			type: TranslateErrorType.API_ERROR,
			message,
		});
		await expect(first).rejects.toMatchObject({
			type: TranslateErrorType.API_ERROR,
		});
		expect(isQueueFallbackBypassError(await second)).toBe(true);
		expect(queue.status().fallbackDegraded).toBe(true);
	}
});

test("lowering tokensPerMinute re-clamps queued head so smaller tasks are not starved", async () => {
	const queue = createModelQueue(
		"model",
		{ requestConcurrency: 1, tokensPerMinute: 1000 },
		() => {},
	);
	const runningGate = Promise.withResolvers<UnaryResult<string>>();
	const running = queue.enqueueUnary(() => runningGate.promise, 100);
	const bigQueued = queue.enqueueUnary(async () => unaryResult("big"), 800);
	const smallQueued = queue.enqueueUnary(async () => unaryResult("small"), 10);

	queue.updateLimits({ requestConcurrency: 1, tokensPerMinute: 500 });
	runningGate.resolve(unaryResult("first"));
	await running;

	expect(await bigQueued).toBe("big");
	expect(await smallQueued).toBe("small");
});

test("late stream completion rejection after consumer return does not trigger cooldown", async () => {
	const queue = createModelQueue("model", createLimits(), () => {});
	const completion = Promise.withResolvers<number>();
	const iterator = await queue.enqueueStream(
		async () => ({
			iterator: (async function* () {
				yield { content: "chunk" };
			})(),
			completion: completion.promise,
		}),
		10,
	);
	await iterator.return(undefined);
	completion.reject(rateLimited());
	await flush();

	expect(queue.status().fallbackDegraded).toBeUndefined();
	expect(
		await queue.enqueueUnary(async () => unaryResult("immediate"), 10),
	).toBe("immediate");
});
