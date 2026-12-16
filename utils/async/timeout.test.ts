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
