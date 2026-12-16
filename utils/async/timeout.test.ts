import { expect, test } from "bun:test";
import {
	createTimeoutSignal,
	RequestTimeoutError,
	withIdleTimeout,
} from "./timeout";

test("createTimeoutSignal marks internal timeouts separately from caller aborts", async () => {
	const parent = new AbortController();
	const timed = createTimeoutSignal(parent.signal, 15, "Unit call");
	try {
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(timed.signal.aborted).toBe(true);
		expect(timed.isTimedOut()).toBe(true);
		expect(timed.signal.reason).toBeInstanceOf(RequestTimeoutError);
	} finally {
		timed.cleanup();
	}

	const caller = new AbortController();
	const cancelled = createTimeoutSignal(caller.signal, 5_000, "Unit call");
	try {
		caller.abort(new DOMException("Cancelled", "AbortError"));
		expect(cancelled.signal.aborted).toBe(true);
		expect(cancelled.isTimedOut()).toBe(false);
	} finally {
		cancelled.cleanup();
	}
});

test("withIdleTimeout preserves return value when chunks arrive on time and aborts when stalled", async () => {
	async function* fastStream(): AsyncGenerator<string, { total: number }> {
		yield "a";
		await new Promise((resolve) => setTimeout(resolve, 5));
		yield "b";
		return { total: 2 };
	}

	let fastTimedOut = false;
	const wrapped = withIdleTimeout(
		fastStream(),
		100,
		() => {
			fastTimedOut = true;
		},
		undefined,
		"Fast stream",
	);
	const items: string[] = [];
	let endVal: { total: number } | undefined;
	while (true) {
		const step = await wrapped.next();
		if (step.done) {
			endVal = step.value;
			break;
		}
		items.push(step.value);
	}
	expect(items).toEqual(["a", "b"]);
	expect(endVal).toEqual({ total: 2 });
	expect(fastTimedOut).toBe(false);

	async function* stalledStream(): AsyncGenerator<string, void> {
		yield "first";
		await new Promise(() => {});
	}

	let abortedOnTimeout = false;
	const stalled = withIdleTimeout(
		stalledStream(),
		20,
		() => {
			abortedOnTimeout = true;
		},
		undefined,
		"Stalled stream",
	);
	expect((await stalled.next()).value).toBe("first");
	await expect(stalled.next()).rejects.toBeInstanceOf(RequestTimeoutError);
	expect(abortedOnTimeout).toBe(true);
});

test("createTimeoutSignal.disarm stops timer while keeping parent abort forwarding active", async () => {
	const parent = new AbortController();
	const handle = createTimeoutSignal(parent.signal, 15, "Stream open");
	try {
		handle.disarm();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(handle.signal.aborted).toBe(false);
		expect(handle.isTimedOut()).toBe(false);

		const cancelReason = new DOMException("Cancelled mid-stream", "AbortError");
		parent.abort(cancelReason);
		expect(handle.signal.aborted).toBe(true);
		expect(handle.isTimedOut()).toBe(false);
		expect(handle.signal.reason).toBe(cancelReason);
	} finally {
		handle.cleanup();
	}
});

test("withIdleTimeout aborts immediately when parentSignal aborts while waiting for next chunk", async () => {
	async function* hungStream(): AsyncGenerator<string, void> {
		yield "first";
		await new Promise(() => {});
	}

	const parent = new AbortController();
	let timedOut = false;
	const wrapped = withIdleTimeout(
		hungStream(),
		5_000,
		() => {
			timedOut = true;
		},
		parent.signal,
		"Hung stream",
	);

	expect((await wrapped.next()).value).toBe("first");
	const startedAt = Date.now();
	const nextStep = wrapped.next();
	setTimeout(
		() => parent.abort(new DOMException("User aborted", "AbortError")),
		15,
	);
	await expect(nextStep).rejects.toThrow("User aborted");
	expect(Date.now() - startedAt).toBeLessThan(500);
	expect(timedOut).toBe(false);
});
