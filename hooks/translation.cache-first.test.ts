import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { PROMPT_ID } from "~/utils/constants";
import type { ModelSelectionSettings } from "~/utils/settings/model-selection";
import type {
	TranslationResponse,
	TranslationStreamChunk,
} from "~/utils/translation-result";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
mock.module("~/hooks/progress-indicator", () => ({
	mightUseProgressIndicator: () => undefined,
}));

const { createBatchTranslation, createTranslation } = await import(
	"./translation"
);
const disposers: (() => void)[] = [];
const cachedUnary = mock(async (..._args: unknown[]): Promise<unknown> => null);
const unary = mock(
	async (..._args: unknown[]): Promise<TranslationResponse<string[]>> => ({
		output: ["fresh translation"],
		skipped: false,
	}),
);
const stream = mock(
	(
		..._args: unknown[]
	): AsyncGenerator<TranslationStreamChunk, void, unknown> =>
		(async function* () {
			yield { content: "stream translation" };
		})(),
);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	cachedUnary.mockReset();
	cachedUnary.mockResolvedValue(null);
	unary.mockReset();
	unary.mockResolvedValue({ output: ["fresh translation"], skipped: false });
	stream.mockClear();
	Object.assign(globalThis, {
		window: { rpc: { cachedUnary, unary, stream } },
	});
});

afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
});

const start = (
	beforeTranslate: () => Promise<unknown>,
	overrides: Partial<Parameters<typeof createBatchTranslation>[1]> = {},
) => {
	let result!: ReturnType<typeof createBatchTranslation>;
	createRoot((dispose) => {
		disposers.push(dispose);
		result = createBatchTranslation(() => ["Original paragraph"], {
			promptId: PROMPT_ID.batchTranslate,
			model: () => ({ modelId: "model-1" }),
			srcLang: () => "en",
			dstLang: () => "zh-CN",
			ctx: () => ({ page: { domain: "example.com" } }),
			beforeTranslate,
			...overrides,
		});
	});
	return result;
};

test("cached translations render without starting or waiting for context", async () => {
	cachedUnary.mockResolvedValue({
		output: ["cached translation"],
		skipped: false,
	});
	const prepare = mock(() => new Promise(() => {}));
	const [read] = start(prepare);
	await flush();

	expect(read()[0]()).toBe("cached translation");
	expect(read()[0].loading).toBe(false);
	expect(cachedUnary).toHaveBeenCalledTimes(1);
	expect(prepare).not.toHaveBeenCalled();
	expect(unary).not.toHaveBeenCalled();
});

test("a preloaded miss and disabled cache do not repeat the cache preflight", async () => {
	const prepare = mock(async () => {});
	const [read] = start(prepare, { takeCached: () => null });
	await flush();
	expect(read()[0]()).toBe("fresh translation");
	expect(cachedUnary).not.toHaveBeenCalled();
	expect(prepare).toHaveBeenCalledTimes(1);
	const [uncached] = start(prepare, { cacheEnabled: () => false });
	await flush();
	expect(uncached()[0]()).toBe("fresh translation");
	expect(cachedUnary).not.toHaveBeenCalled();
});

test("a failed cache preflight continues through ordinary translation", async () => {
	cachedUnary.mockRejectedValue(new Error("cache unavailable"));
	const prepare = mock(async () => {});
	const [read] = start(prepare);
	await flush();
	expect(read()[0]()).toBe("fresh translation");
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(unary).toHaveBeenCalledTimes(1);
});

test("automatic same-language checks avoid context generation when result caching is disabled", async () => {
	cachedUnary.mockResolvedValue({
		output: ["Original paragraph"],
		skipped: [true],
	});
	unary.mockResolvedValue({ output: ["Original paragraph"], skipped: [true] });
	const prepare = mock(async () => {});
	const [, retry] = start(prepare, {
		srcLang: () => "auto",
		dstLang: () => "en",
		cacheEnabled: () => false,
	});
	await flush();
	await flush();
	expect(prepare).not.toHaveBeenCalled();
	expect(unary).not.toHaveBeenCalled();
	retry();
	await flush();
	await flush();
	expect(prepare).not.toHaveBeenCalled();
	expect(unary).not.toHaveBeenCalled();
});

test("invalid prompt preflights cannot generate context or enqueue translation", async () => {
	cachedUnary.mockRejectedValue({
		type: "INVALID_PROMPT",
		message: "synthetic invalid prompt",
	});
	const prepare = mock(async () => {});
	const [read] = start(prepare);
	await flush();
	expect(read()[0].error).toBeDefined();
	expect(prepare).not.toHaveBeenCalled();
	expect(unary).not.toHaveBeenCalled();
});

test("a miss waits for context and sends it with the actual translation", async () => {
	const context = Promise.withResolvers<void>();
	const [hint, setHint] = createSignal<string>();
	const prepare = mock(async () => {
		await context.promise;
		setHint("prepared page context");
	});
	const [read] = start(prepare, {
		ctx: () => ({ pageContext: hint() }),
	});
	await flush();
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(unary).not.toHaveBeenCalled();
	expect(read()[0].loading).toBe(true);

	context.resolve();
	await flush();
	expect(read()[0]()).toBe("fresh translation");
	expect(unary).toHaveBeenCalledTimes(1);
	expect(unary.mock.calls[0][0]).toEqual({
		pageContext: "prepared page context",
	});
	// Publishing the context does not restart the batch or erase its result.
	setHint("updated hint");
	await flush();
	expect(cachedUnary).toHaveBeenCalledTimes(1);
	expect(unary).toHaveBeenCalledTimes(1);
	expect(read()[0]()).toBe("fresh translation");
});

test("same-language batches skip both the cache RPC and context generation", async () => {
	const prepare = mock(async () => {});
	const [read] = start(prepare, { srcLang: () => "zh-CN" });
	await flush();
	expect(read()[0].skipped).toBe(true);
	expect(read()[0].loading).toBe(false);
	expect(cachedUnary).not.toHaveBeenCalled();
	expect(prepare).not.toHaveBeenCalled();
	expect(unary).not.toHaveBeenCalled();
});

test("preloaded batch results validate only items that were translated", async () => {
	const validateOutput = mock(
		(_source: string, output: string, _index: number) =>
			output.includes("[[PT0]]") ? undefined : "Missing placeholder",
	);
	let result!: ReturnType<typeof createBatchTranslation>;
	createRoot((dispose) => {
		disposers.push(dispose);
		result = createBatchTranslation(() => ["原段落 [[PT0]]", "Other [[PT0]]"], {
			promptId: PROMPT_ID.batchTranslate,
			model: () => ({ modelId: "model-1" }),
			srcLang: () => "auto",
			dstLang: () => "zh-CN",
			takeCached: () => ({ output: ["", "另一段"], skipped: [true, false] }),
			validateOutput,
		});
	});
	await flush();

	const [skipped, failed] = result[0]();
	expect(skipped.skipped).toBe(true);
	expect(skipped.error).toBeUndefined();
	expect(failed.error?.message).toBe("Missing placeholder");
	expect(validateOutput.mock.calls).toEqual([["Other [[PT0]]", "另一段", 1]]);
	expect(unary).not.toHaveBeenCalled();
});

test("retrying a cached batch prepares context and forces a fresh translation", async () => {
	cachedUnary.mockResolvedValue({
		output: ["cached translation"],
		skipped: false,
	});
	const prepare = mock(async () => {});
	const [read, retry] = start(prepare);
	await flush();
	retry();
	await flush();
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(cachedUnary).toHaveBeenCalledTimes(2);
	expect(cachedUnary.mock.calls[1][1]).toMatchObject({ cleanCache: true });
	expect(unary).toHaveBeenCalledTimes(1);
	expect(unary.mock.calls[0][1]).toMatchObject({ cleanCache: true });
	expect(read()[0]()).toBe("fresh translation");
});

test("retrying one cached segment also prepares context before retranslation", async () => {
	cachedUnary.mockResolvedValue({
		output: ["cached translation"],
		skipped: false,
	});
	const context = Promise.withResolvers<void>();
	const prepare = mock(() => context.promise);
	const [read, retry] = start(prepare);
	await flush();
	retry(0);
	await flush();
	expect(prepare).toHaveBeenCalledTimes(1);
	expect(unary).not.toHaveBeenCalled();
	context.resolve();
	await flush();
	expect(unary.mock.calls[0][1]).toMatchObject({
		cleanCache: true,
		thinCache: true,
	});
	expect(unary.mock.calls[0][2]).toEqual(["Original paragraph"]);
	expect(read()[0]()).toBe("fresh translation");
});

test("partial batch errors render aligned translations and report only failed slots", async () => {
	unary.mockResolvedValue({
		output: ["第一段", ""],
		skipped: [false, false],
		errors: [undefined, "Expected 2 translations, but got 1"],
	});
	let result!: ReturnType<typeof createBatchTranslation>;
	createRoot((dispose) => {
		disposers.push(dispose);
		result = createBatchTranslation(() => ["First", "Second"], {
			promptId: PROMPT_ID.batchTranslate,
			model: () => ({ modelId: "model-1" }),
			srcLang: () => "en",
			dstLang: () => "zh-CN",
			ctx: () => ({ page: { domain: "example.com" } }),
		});
	});
	await flush();
	const [read] = result;
	expect(read()[0]()).toBe("第一段");
	expect(read()[0].error).toBeUndefined();
	expect(read()[1]()).toBeUndefined();
	expect(read()[1].error?.message).toBe("Expected 2 translations, but got 1");
});

test("unmounting while context is pending prevents a late translation", async () => {
	const context = Promise.withResolvers<void>();
	const prepare = mock(() => context.promise);
	start(prepare);
	await flush();
	expect(prepare).toHaveBeenCalledTimes(1);
	disposers.pop()?.();
	context.resolve();
	await flush();
	expect(unary).not.toHaveBeenCalled();
});

test("a late cache response cannot overwrite a new target language", async () => {
	const first = Promise.withResolvers<unknown>();
	cachedUnary.mockImplementationOnce(() => first.promise);
	cachedUnary.mockResolvedValue({
		output: ["French translation"],
		skipped: false,
	});
	const [language, setLanguage] = createSignal("zh-CN");
	const [read] = start(async () => {}, { dstLang: language });
	await flush();
	setLanguage("fr");
	await flush();
	expect(read()[0]()).toBe("French translation");
	first.resolve({ output: ["Chinese translation"], skipped: false });
	await flush();
	expect(read()[0]()).toBe("French translation");
	expect(cachedUnary).toHaveBeenCalledTimes(2);
});

test("changing only feature effort cancels stale cache results and forwards off on retries", async () => {
	const first = Promise.withResolvers<unknown>();
	cachedUnary.mockImplementationOnce(() => first.promise);
	cachedUnary.mockResolvedValue({
		output: ["off translation"],
		skipped: false,
	});
	const [model, setModel] = createSignal<ModelSelectionSettings>({
		modelId: "model-1",
		thinkingBudget: "high",
	});
	const [read, retry] = start(async () => {}, { model });
	await flush();
	setModel({ modelId: "model-1", thinkingBudget: "off" });
	await flush();
	expect(cachedUnary.mock.calls[1][1]).toMatchObject({ thinkingBudget: "off" });
	first.resolve({ output: ["high translation"], skipped: false });
	await flush();
	expect(read()[0]()).toBe("off translation");
	retry(0);
	await flush();
	expect(unary.mock.calls[0][1]).toMatchObject({
		thinkingBudget: "off",
		cleanCache: true,
	});
});

test.each([
	["streaming translation and explanation", "modelId", true],
	["streaming translation and explanation", "thinkingBudget", true],
	["unary summary", "modelId", false],
	["unary summary", "thinkingBudget", false],
] as const)(
	"%s reruns when reconcile changes only %s",
	async (_name, field, streaming) => {
		const [state, setState] = createStore<{
			selection: ModelSelectionSettings;
		}>({
			selection: { modelId: "model-1", thinkingBudget: "high" },
		});
		createRoot((dispose) => {
			disposers.push(dispose);
			const options = {
				promptId: streaming ? PROMPT_ID.translate : PROMPT_ID.summary,
				model: () => state.selection,
				srcLang: () => "en",
				dstLang: () => "zh-CN",
			};
			if (streaming) {
				createTranslation(() => "Original", { ...options, stream: true });
			} else {
				createTranslation(() => "Original", { ...options, stream: false });
			}
		});
		await flush();
		const requests = streaming ? stream.mock.calls : unary.mock.calls;
		expect(requests).toHaveLength(1);

		const selection = state.selection;
		const nextSelection: ModelSelectionSettings =
			field === "modelId"
				? { modelId: "model-2", thinkingBudget: "high" }
				: { modelId: "model-1", thinkingBudget: "off" };
		setState(reconcile({ selection: nextSelection }));
		expect(state.selection).toBe(selection);
		await flush();

		expect(requests).toHaveLength(2);
		expect(requests[1][1]).toMatchObject(nextSelection);
	},
);

test("a response rejected by the output validator becomes a per-item error", async () => {
	const [read] = start(() => Promise.resolve(), {
		validateOutput: () => "dropped inline placeholder",
	});
	await flush();

	expect(read()[0].error?.message).toBe("dropped inline placeholder");
	expect(read()[0]()).toBeUndefined();
	expect(read()[0].loading).toBe(false);
});

test("forwards fallback selection and resets streamed content on mid-stream fallback", async () => {
	stream.mockImplementationOnce(async function* () {
		yield { content: "partial primary", reasoning: "primary thought" };
		yield { reset: true };
		yield { content: "clean fallback", reasoning: "fallback thought" };
	});
	let read!: ReturnType<typeof createTranslation<string>>[0];
	createRoot((dispose) => {
		disposers.push(dispose);
		[read] = createTranslation<string>(() => "Original", {
			stream: true,
			promptId: PROMPT_ID.translate,
			model: () => ({
				modelId: "model-1",
				thinkingBudget: "high",
				fallback: { modelId: "model-2", thinkingBudget: "low" },
			}),
			srcLang: () => "en",
			dstLang: () => "zh-CN",
		});
	});
	await flush();

	expect(stream.mock.calls[0][1]).toMatchObject({
		modelId: "model-1",
		thinkingBudget: "high",
		fallback: { modelId: "model-2", thinkingBudget: "low" },
	});
	expect(read()).toBe("clean fallback");
	expect(read.reasoning).toBe("fallback thought");
});

test("errored batch and single retries stay cache-first and classify Closed as NETWORK_ERROR", async () => {
	const { TranslateErrorType } = await import("~/utils/errors");
	const { Closed } = await import("~/utils/rpc/core");
	unary.mockRejectedValueOnce(new Closed("SW terminated"));
	const [read, retry] = start(async () => {}, { takeCached: () => null });
	await flush();

	expect(read()[0].error?.type).toBe(TranslateErrorType.NETWORK_ERROR);
	expect(read()[0].error?.code).toBe("RPC_CLOSED");

	// Retrying an errored batch must NOT cleanCache.
	unary.mockResolvedValueOnce({
		output: ["recovered from cache"],
		skipped: false,
	});
	retry();
	await flush();
	expect(unary.mock.calls[1][1]).toMatchObject({ cleanCache: false });
	expect(read()[0]()).toBe("recovered from cache");

	// Retrying an errored single segment must NOT cleanCache either.
	unary.mockRejectedValueOnce(new Closed("SW terminated again"));
	retry(0);
	await flush();
	expect(read()[0].error?.type).toBe(TranslateErrorType.NETWORK_ERROR);

	unary.mockResolvedValueOnce({ output: ["single recovered"], skipped: false });
	retry(0);
	await flush();
	expect(unary.mock.calls[3][1]).toMatchObject({ cleanCache: false });
	expect(read()[0]()).toBe("single recovered");
});

test("createTranslation cancels in-flight requests on cleanup after async preflight", async () => {
	let capturedSignal: AbortSignal | undefined;
	unary.mockImplementationOnce((...args: unknown[]) => {
		const signal = args[3] as AbortSignal | undefined;
		return new Promise((_resolve, reject) => {
			capturedSignal = signal;
			signal?.addEventListener("abort", () =>
				reject(new DOMException("Aborted", "AbortError")),
			);
		});
	});
	createRoot((dispose) => {
		disposers.push(dispose);
		createTranslation<string>(() => "Original", {
			stream: false,
			promptId: PROMPT_ID.summary,
			model: () => ({ modelId: "model-1" }),
			srcLang: () => "en",
			dstLang: () => "zh-CN",
		});
	});
	await flush();
	expect(capturedSignal).toBeDefined();
	expect(capturedSignal?.aborted).toBe(false);
	disposers.pop()?.();
	expect(capturedSignal?.aborted).toBe(true);
});

test("single retry honors an explicit cache policy and keeps default error recovery cache-first", async () => {
	let read!: ReturnType<typeof createTranslation<string>>[0];
	let retry!: ReturnType<typeof createTranslation<string>>[1];
	createRoot((dispose) => {
		disposers.push(dispose);
		[read, retry] = createTranslation<string>(() => "Original", {
			promptId: PROMPT_ID.summary,
			model: () => ({ modelId: "model-1" }),
			srcLang: () => "en",
			dstLang: () => "zh-CN",
		});
	});
	await flush();
	expect(unary).toHaveBeenCalledTimes(1);
	expect(
		(unary.mock.calls[0][1] as { cleanCache?: boolean }).cleanCache,
	).toBeUndefined();

	retry({ cleanCache: false });
	await flush();
	expect(unary).toHaveBeenCalledTimes(2);
	expect(unary.mock.calls[1][1]).toMatchObject({ cleanCache: false });

	retry({ cleanCache: true });
	await flush();
	expect(unary).toHaveBeenCalledTimes(3);
	expect(unary.mock.calls[2][1]).toMatchObject({ cleanCache: true });

	// Without an explicit policy, a succeeded result still forces a refresh...
	retry();
	await flush();
	expect(unary).toHaveBeenCalledTimes(4);
	expect(unary.mock.calls[3][1]).toMatchObject({ cleanCache: true });

	// ...while recovering from an error stays cache-first.
	unary.mockRejectedValueOnce(new Error("model unavailable"));
	retry({ cleanCache: true });
	await flush();
	expect(read.error).toBeDefined();
	expect(unary).toHaveBeenCalledTimes(5);

	retry();
	await flush();
	expect(unary).toHaveBeenCalledTimes(6);
	expect(unary.mock.calls[5][1]).toMatchObject({ cleanCache: false });
});
