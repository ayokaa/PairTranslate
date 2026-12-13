import { expect, test } from "bun:test";
import {
	createSharedTranslationRequests,
	type TranslationRequest,
} from "./translation-requests";
import type { TranslationResponse } from "./translation-result";

const request: TranslationRequest = {
	context: {
		pageContext: "context",
		page: { domain: "example.test", title: "Page" },
	},
	options: {
		modelId: "primary",
		fallback: { modelId: "fallback", thinkingBudget: "high" },
		thinkingBudget: "medium",
		promptId: "batch",
		srcLang: "en",
		dstLang: "zh-CN",
	},
	texts: ["Source"],
	scope: "prompt and connection revision",
};
const response: TranslationResponse<string[]> = {
	output: ["译文"],
	skipped: false,
};

test("equivalent pending requests share one execution and cancel independently", async () => {
	const run = createSharedTranslationRequests();
	const result = Promise.withResolvers<TranslationResponse<string[]>>();
	const signals: AbortSignal[] = [];
	const execute = (_request: TranslationRequest, signal: AbortSignal) => {
		signals.push(signal);
		return result.promise;
	};
	const first = new AbortController(),
		second = new AbortController();
	const a = run(request, first.signal, execute).catch((error) => error);
	const b = run(
		{
			...request,
			context: {
				page: { title: "Page", domain: "example.test" },
				pageContext: "context",
			},
		},
		second.signal,
		execute,
	);
	expect(signals).toHaveLength(1);
	first.abort("first canceled");
	expect(await a).toBe("first canceled");
	expect(signals[0].aborted).toBe(false);
	result.resolve(response);
	expect(await b).toEqual(response);
});

test("last cancellation releases the key and a late result cannot release a newer execution", async () => {
	const run = createSharedTranslationRequests();
	const results = [
		Promise.withResolvers<TranslationResponse<string[]>>(),
		Promise.withResolvers<TranslationResponse<string[]>>(),
	];
	const signals: AbortSignal[] = [];
	const execute = (_request: TranslationRequest, signal: AbortSignal) => {
		signals.push(signal);
		return results[signals.length - 1].promise;
	};
	const first = new AbortController();
	const a = run(request, first.signal, execute).catch((error) => error);
	first.abort("last canceled");
	expect(await a).toBe("last canceled");
	expect(signals[0].aborted).toBe(true);
	const b = run(request, new AbortController().signal, execute);
	results[0].resolve({ output: ["old"], skipped: false });
	await Promise.resolve();
	const c = run(request, new AbortController().signal, execute);
	expect(signals).toHaveLength(2);
	results[1].resolve(response);
	expect(await b).toEqual(response);
	expect(await c).toEqual(response);
});

test("different request semantics and forced retries stay independent", async () => {
	const run = createSharedTranslationRequests();
	const pending: ReturnType<
		typeof Promise.withResolvers<TranslationResponse<string[]>>
	>[] = [];
	const execute = () => {
		const result = Promise.withResolvers<TranslationResponse<string[]>>();
		pending.push(result);
		return result.promise;
	};
	const variations: TranslationRequest[] = [
		request,
		{ ...request, texts: ["Other source"] },
		{ ...request, context: { pageContext: "other context" } },
		{ ...request, context: { page: { domain: "other.test", title: "Page" } } },
		{ ...request, scope: "new prompt revision" },
		{ ...request, options: { ...request.options, modelId: "other model" } },
		{ ...request, options: { ...request.options, thinkingBudget: "high" } },
		{
			...request,
			options: { ...request.options, fallback: { modelId: "other fallback" } },
		},
		{ ...request, options: { ...request.options, dstLang: "ja" } },
		{ ...request, options: { ...request.options, promptId: "another prompt" } },
		{ ...request, options: { ...request.options, cleanCache: true } },
		{ ...request, options: { ...request.options, cleanCache: true } },
	];
	const promises = variations.map((value) =>
		run(value, new AbortController().signal, execute),
	);
	expect(pending).toHaveLength(variations.length);
	for (const result of pending) result.resolve(response);
	expect(await Promise.all(promises)).toEqual(variations.map(() => response));
});

test("a failed shared execution releases its subscribers and permits retry", async () => {
	const run = createSharedTranslationRequests();
	let calls = 0;
	const execute = async () => {
		if (++calls === 1) throw new Error("failure");
		return response;
	};
	const a = run(request, new AbortController().signal, execute);
	const b = run(request, new AbortController().signal, execute);
	const outcomes = await Promise.allSettled([a, b]);
	for (const outcome of outcomes) {
		expect(outcome.status).toBe("rejected");
		if (outcome.status === "rejected")
			expect(outcome.reason.message).toBe("failure");
	}
	expect(calls).toBe(1);
	expect(await run(request, new AbortController().signal, execute)).toEqual(
		response,
	);
	expect(calls).toBe(2);
});
