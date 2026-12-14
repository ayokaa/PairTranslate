import { beforeEach, expect, mock, test } from "bun:test";
import { PROMPT_ID } from "~/utils/constants";
import { TranslateErrorType } from "~/utils/errors";
import type {
	ChatRequest,
	ChatResponse,
	EndResponse,
	LLMClient,
	StreamChunk,
} from "~/utils/llm";
import { LLMError, LLMErrorType } from "~/utils/llm/types";
import type { SettingsSchema } from "~/utils/settings";
import type { TranslationParams } from "~/utils/translate";
import type { TranslateContext } from "~/utils/types";

const PRIMARY_MODEL_ID = "11111111-1111-4111-8111-111111111111";
const FALLBACK_MODEL_ID = "22222222-2222-4222-8222-222222222222";
const SERVICE_ID = "33333333-3333-4333-8333-333333333333";
const DELETED_MODEL_ID = "44444444-4444-4444-8444-444444444444";
const TRADITIONAL_SERVICE_ID = "55555555-5555-4555-8555-555555555555";
const SRC = "en";
const DST = "zh-CN";
const ctx: TranslateContext = {
	page: { url: "https://example.com/a", domain: "example.com", title: "t" },
};

const statsStore: Record<string, unknown> = {};
const cacheEntries = new Map<string, { output: unknown; reasoning?: string }>();
let failCacheWrites = false;
const keyOf = (key: ArrayBuffer) =>
	Array.from(new Uint8Array(key))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
const fakeCache = {
	getMany: async (keys: ArrayBuffer[]) =>
		keys.map((key) => cacheEntries.get(keyOf(key))),
	get: async (key: ArrayBuffer) => cacheEntries.get(keyOf(key)),
	set: async (key: ArrayBuffer, value: { output: unknown }) => {
		if (failCacheWrites) throw new Error("Synthetic cache write failure");
		cacheEntries.set(keyOf(key), value);
	},
	setMany: async (
		entries: Array<{ key: ArrayBuffer; value: { output: unknown } }>,
	) => {
		if (failCacheWrites) throw new Error("Synthetic cache write failure");
		for (const entry of entries)
			cacheEntries.set(keyOf(entry.key), entry.value);
	},
	del: async (key: ArrayBuffer) => {
		cacheEntries.delete(keyOf(key));
	},
	clear: async () => cacheEntries.clear(),
	close: () => {},
	resize: () => {},
	stats: async () => ({
		entries: cacheEntries.size,
		bytes: 0,
		maxSize: 0,
		oldestUsedAt: 0,
	}),
};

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
					for (const key of Array.isArray(keys) ? keys : [keys]) {
						delete statsStore[key];
					}
				},
			},
		},
	},
}));
mock.module("~/utils/i18n", () => ({
	i18n: { t: (key: string) => key },
	t: (key: string) => key,
}));
mock.module("~/utils/storage", () => ({
	createLRUStorage: () => fakeCache,
}));

type ChatHandler = (
	request: ChatRequest,
	schema?: unknown,
	signal?: AbortSignal,
) => Promise<ChatResponse<unknown>>;
type StreamHandler = (
	request: ChatRequest,
	schema?: unknown,
	signal?: AbortSignal,
) => AsyncGenerator<StreamChunk, EndResponse>;

let chatHandler: ChatHandler = async () => ({
	output: "ok",
	content: "ok",
	usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
});
let streamHandler: StreamHandler = async function* () {
	yield { content: "ok" };
	return { usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
};

const fakeClient: LLMClient = {
	listModels: async () => [],
	chat: (request, schema, signal) =>
		chatHandler(request, schema, signal) as Promise<ChatResponse<never>>,
	chatStream: (request, schema, signal) =>
		streamHandler(request, schema, signal),
};
mock.module("~/utils/llm", () => ({ createLLMClient: () => fakeClient }));

const translateTraditional = mock(
	async (_service: string, _config: unknown, params: TranslationParams) => ({
		translatedText: params.text.map((text) => `备译:${text}`),
	}),
);
mock.module("~/utils/translate", () => ({ translate: translateTraditional }));

const { generateDefaultSettings } = await import("~/utils/settings/default");

function makeSettings(): SettingsSchema {
	const base = generateDefaultSettings();
	base.services = {
		[SERVICE_ID]: {
			type: "llm",
			name: "OpenAI",
			apiSpec: "openai",
			baseUrl: "https://api.example.com/v1",
			apiKey: "test-key",
			models: {
				[PRIMARY_MODEL_ID]: {
					name: "primary-model",
					supportedThinkingBudgets: ["low", "high"],
				},
				[FALLBACK_MODEL_ID]: {
					name: "fallback-model",
					supportedThinkingBudgets: ["off", "medium"],
				},
			},
		},
	};
	return base;
}

let activeSettings = makeSettings();
const settingsListeners = new Set<(next: SettingsSchema) => void>();
const notifySettings = (next: SettingsSchema) => {
	activeSettings = next;
	for (const listener of settingsListeners) {
		listener(next);
	}
};
mock.module("~/utils/settings/helper", () => ({
	getSettings: async () => activeSettings,
	listenSettings: (listener: (next: SettingsSchema) => void) => {
		settingsListeners.add(listener);
		return () => settingsListeners.delete(listener);
	},
}));

const { createTranslateService } = await import("./translate");
const { getTranslationStats } = await import("~/utils/translation-stats");

beforeEach(() => {
	failCacheWrites = false;
	activeSettings = makeSettings();
	settingsListeners.clear();
	cacheEntries.clear();
	translateTraditional.mockClear();
	for (const key of Object.keys(statsStore)) delete statsStore[key];
});

for (const thinCache of [true, false]) {
	test(`cache write failure does not invoke the configured fallback (${thinCache ? "segments" : "scalar"})`, async () => {
		failCacheWrites = true;
		const seen: string[] = [];
		chatHandler = async (request) => {
			seen.push(request.model);
			return {
				output: "successful translation",
				content: "successful translation",
			};
		};
		const { unary } = await createTranslateService();
		const response = await unary(
			ctx,
			{
				modelId: PRIMARY_MODEL_ID,
				fallback: { modelId: FALLBACK_MODEL_ID },
				promptId: thinCache ? PROMPT_ID.batchTranslate : PROMPT_ID.translate,
				srcLang: SRC,
				dstLang: DST,
				thinCache,
			},
			thinCache ? ["Original paragraph"] : "Original paragraph",
		);
		expect(response.output).toEqual(
			thinCache ? ["successful translation"] : "successful translation",
		);
		expect(response.errors).toBeUndefined();
		expect(seen).toEqual(["primary-model"]);
		expect(cacheEntries.size).toBe(0);
	});
}

test("unary falls back on primary error, uses fallback effort, records fallback stats, and does not poison primary cache", async () => {
	const seen: ChatRequest[] = [];
	chatHandler = async (request) => {
		seen.push(request);
		if (request.model === "primary-model") {
			throw new LLMError(
				LLMErrorType.RATE_LIMIT_ERROR,
				"429 too many",
				"openai",
			);
		}
		return {
			output: "备用译文",
			content: "备用译文",
			usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
		};
	};

	const { unary, cachedUnary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		thinkingBudget: "high" as const,
		fallback: {
			modelId: FALLBACK_MODEL_ID,
			thinkingBudget: "medium" as const,
		},
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};

	const resp = await unary(ctx, options, "Hello world");
	expect(resp.output).toBe("备用译文");
	expect(resp.modelId).toBe(FALLBACK_MODEL_ID);
	expect(seen).toHaveLength(2);
	expect(seen[0]).toMatchObject({
		model: "primary-model",
		thinkingBudget: "high",
	});
	expect(seen[1]).toMatchObject({
		model: "fallback-model",
		thinkingBudget: "medium",
	});

	// Stats are recorded under the fallback model, not the failed primary.
	const stats = await getTranslationStats();
	expect(stats.llmRequests).toBe(1);
	expect(stats.models[PRIMARY_MODEL_ID]).toBeUndefined();
	expect(stats.models[FALLBACK_MODEL_ID]?.requests).toBe(1);
	expect(stats.models[FALLBACK_MODEL_ID]?.totalTokens).toBe(18);

	// Primary's cache was not poisoned by fallback's output.
	expect(await cachedUnary(ctx, options, "Hello world")).toBeNull();
	// Primary is in fallback cooldown, so a second request immediately bypasses
	// primary and hits fallback's own cache without waiting 2s or re-hitting primary.
	const secondResp = await unary(ctx, options, "Hello world");
	expect(secondResp.output).toBe("备用译文");
	expect(secondResp.modelId).toBe(FALLBACK_MODEL_ID);
	expect(seen).toHaveLength(2);
	expect(seen[0].maxRetries).toBe(0);
	expect(seen[1].maxRetries).toBeUndefined();
});

test("unary falls back when primary model was deleted but fallback still exists", async () => {
	const seen: string[] = [];
	chatHandler = async (request) => {
		seen.push(request.model);
		return {
			output: "recovered",
			content: "recovered",
			usage: { promptTokens: 5, completionTokens: 3, totalTokens: 8 },
		};
	};

	const { unary, cachedUnary } = await createTranslateService();
	const options = {
		modelId: DELETED_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.summary,
		srcLang: SRC,
		dstLang: DST,
	};

	// cachedUnary does not throw MODEL_NOT_FOUND when a valid fallback is configured.
	expect(await cachedUnary(ctx, options, "Article")).toBeNull();
	const resp = await unary(ctx, options, "Article");
	expect(resp.output).toBe("recovered");
	expect(seen).toEqual(["fallback-model"]);
	expect((await cachedUnary(ctx, options, "Article"))?.output).toBe(
		"recovered",
	);
	expect(seen).toEqual(["fallback-model"]);
});

test("a missing primary cannot bypass fallback prompt validation during cache preflight", async () => {
	const { cachedUnary } = await createTranslateService();
	await expect(
		cachedUnary(
			ctx,
			{
				modelId: DELETED_MODEL_ID,
				fallback: { modelId: FALLBACK_MODEL_ID },
				promptId: "missing-prompt",
				srcLang: SRC,
				dstLang: DST,
			},
			"Article",
		),
	).rejects.toMatchObject({ type: TranslateErrorType.INVALID_PROMPT });
});

test("unary does not fall back on AbortError", async () => {
	const controller = new AbortController();
	const seen: string[] = [];
	chatHandler = async (request) => {
		seen.push(request.model);
		controller.abort(new DOMException("Aborted", "AbortError"));
		throw new DOMException("Aborted", "AbortError");
	};

	const { unary } = await createTranslateService();
	const unaryWithSignal = unary as (
		context: TranslateContext,
		options: Parameters<typeof unary>[1],
		text?: string | string[],
		meta?: unknown,
		signal?: AbortSignal,
	) => ReturnType<typeof unary>;
	await expect(
		unaryWithSignal(
			ctx,
			{
				modelId: PRIMARY_MODEL_ID,
				fallback: { modelId: FALLBACK_MODEL_ID },
				promptId: PROMPT_ID.translate,
				srcLang: SRC,
				dstLang: DST,
			},
			"Hello",
			undefined,
			controller.signal,
		),
	).rejects.toThrow("Aborted");
	expect(seen).toEqual(["primary-model"]);
});

test("cancelling a unary request does not degrade a healthy primary queue", async () => {
	const controller = new AbortController();
	const reason = new DOMException("Aborted", "AbortError");
	let cancelled = false;
	chatHandler = async (request) => {
		if (!cancelled) {
			cancelled = true;
			controller.abort(reason);
			throw new LLMError(
				LLMErrorType.API_ERROR,
				"Request was aborted",
				"openai",
			);
		}
		return { output: request.model, content: request.model };
	};
	const { unary } = await createTranslateService();
	const unaryWithSignal = unary as (
		context: TranslateContext,
		options: Parameters<typeof unary>[1],
		text?: string | string[],
		meta?: unknown,
		signal?: AbortSignal,
	) => ReturnType<typeof unary>;
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};

	await expect(
		unaryWithSignal(ctx, options, "Cancelled", undefined, controller.signal),
	).rejects.toBe(reason);
	expect((await unary(ctx, options, "Next request")).output).toBe(
		"primary-model",
	);
});

test("deleted fallback preserves the primary model's real error", async () => {
	chatHandler = async () => {
		throw new LLMError(
			LLMErrorType.API_ERROR,
			"primary upstream 503",
			"openai",
		);
	};

	const { unary } = await createTranslateService();
	await expect(
		unary(
			ctx,
			{
				modelId: PRIMARY_MODEL_ID,
				fallback: { modelId: DELETED_MODEL_ID },
				promptId: PROMPT_ID.translate,
				srcLang: SRC,
				dstLang: DST,
			},
			"Hello",
		),
	).rejects.toMatchObject({ message: "primary upstream 503" });
});

test("thin-cache partial hit keeps primary cached items and only falls back for missing items", async () => {
	const seen: Array<{ model: string; content: string }> = [];
	let failPrimary = false;
	chatHandler = async (request) => {
		const lastUser = request.messages.at(-1)?.content ?? "";
		seen.push({ model: request.model, content: lastUser });
		if (request.model === "primary-model") {
			if (failPrimary) {
				throw new LLMError(LLMErrorType.NETWORK_ERROR, "timeout", "openai");
			}
			return {
				output: "==== 1\n主译A",
				content: "==== 1\n主译A",
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
			};
		}
		return {
			output: "==== 1\n备译B",
			content: "==== 1\n备译B",
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};

	const { unary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.batchTranslate,
		thinCache: true,
		srcLang: SRC,
		dstLang: DST,
	};

	// Prime thin cache with first item using primary.
	const first = await unary(ctx, options, ["Item A"]);
	expect(first.output).toEqual(["主译A"]);
	expect(first.modelId).toBe(PRIMARY_MODEL_ID);

	// Now primary fails for a batch containing cached "Item A" and uncached "Item B".
	failPrimary = true;
	const merged = await unary(ctx, options, ["Item A", "Item B"]);
	expect(merged.output).toEqual(["主译A", "备译B"]);
	expect(merged.modelId).toBe(FALLBACK_MODEL_ID);
	// Fallback only received "Item B", not "Item A".
	const fallbackCall = seen.find((entry) => entry.model === "fallback-model");
	expect(fallbackCall?.content).toContain("Item B");
	expect(fallbackCall?.content).not.toContain("Item A");
});

test("stream falls back seamlessly before first chunk", async () => {
	const seen: ChatRequest[] = [];
	streamHandler = async function* (request) {
		seen.push(request);
		if (request.model === "primary-model") {
			throw new LLMError(LLMErrorType.API_ERROR, "stream failed", "openai");
		}
		yield { content: "fallback " };
		yield { content: "result" };
		return { usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 } };
	};

	const { stream } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		thinkingBudget: "low" as const,
		fallback: {
			modelId: FALLBACK_MODEL_ID,
			thinkingBudget: "medium" as const,
		},
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};

	const preChunks = [];
	for await (const chunk of stream(ctx, options, "First text")) {
		preChunks.push(chunk);
	}
	expect(preChunks).toEqual([{ content: "fallback " }, { content: "result" }]);
	expect(seen[0].maxRetries).toBe(0);
	expect(seen[1]).toMatchObject({
		model: "fallback-model",
		thinkingBudget: "medium",
	});
	expect(seen[1].maxRetries).toBeUndefined();
});

test("stream emits reset chunk on mid-stream primary failure before streaming fallback", async () => {
	streamHandler = async function* (request) {
		if (request.model === "primary-model") {
			yield { content: "half " };
			throw new LLMError(LLMErrorType.API_ERROR, "stream failed", "openai");
		}
		yield { content: "fallback " };
		yield { content: "result" };
		return { usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 } };
	};

	const { stream } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		thinkingBudget: "low" as const,
		fallback: {
			modelId: FALLBACK_MODEL_ID,
			thinkingBudget: "medium" as const,
		},
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};

	const midChunks = [];
	for await (const chunk of stream(ctx, options, "Second text")) {
		midChunks.push(chunk);
	}
	expect(midChunks).toEqual([
		{ content: "half " },
		{ reset: true },
		{ content: "fallback " },
		{ content: "result" },
	]);
});

test("primary 429 ejects queued requests onto fallback channel at fallback's own concurrency without waiting for primary cooldown", async () => {
	const s = makeSettings();
	const svc = s.services[SERVICE_ID];
	if (svc.type === "llm") {
		svc.models[PRIMARY_MODEL_ID].queue = { requestConcurrency: 1 };
		svc.models[FALLBACK_MODEL_ID].queue = { requestConcurrency: 4 };
	}
	activeSettings = s;

	let primaryCalls = 0;
	let fallbackInFlight = 0;
	let maxFallbackInFlight = 0;
	const primaryGate = Promise.withResolvers<void>();
	const fallbackGate = Promise.withResolvers<void>();

	chatHandler = async (request) => {
		if (request.model === "primary-model") {
			primaryCalls += 1;
			await primaryGate.promise;
			throw new LLMError(
				LLMErrorType.RATE_LIMIT_ERROR,
				"429 insufficient balance",
				"openai",
			);
		}
		fallbackInFlight += 1;
		maxFallbackInFlight = Math.max(maxFallbackInFlight, fallbackInFlight);
		try {
			await fallbackGate.promise;
			const message = request.messages.at(-1)?.content ?? "";
			const text = message.match(/<target>(.*?)<\/target>/)?.[1];
			const translation = `译-${text}`;
			return {
				output: translation,
				content: translation,
				usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
			};
		} finally {
			fallbackInFlight -= 1;
		}
	};

	const { unary, queueStatus } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};

	const promises = ["A", "B", "C", "D"].map((text) =>
		unary(ctx, options, text),
	);

	for await (const status of queueStatus(PRIMARY_MODEL_ID)) {
		if (status.running === 1 && status.queued === promises.length - 1) break;
	}
	primaryGate.resolve();

	// Wait briefly until all 4 requests reach the fallback channel concurrently.
	for (let i = 0; i < 20 && fallbackInFlight < promises.length; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}

	fallbackGate.resolve();
	expect(primaryCalls).toBe(1);
	expect(maxFallbackInFlight).toBe(4);

	const results = await Promise.all(promises);
	expect(results.map((r) => r.output)).toEqual([
		"译-A",
		"译-B",
		"译-C",
		"译-D",
	]);
});

test("fallback sub-batches oversized arrays by fallback maxBatchSize and maxTokensPerBatch and preserves partial failures", async () => {
	const s = makeSettings();
	const svc = s.services[SERVICE_ID];
	if (svc.type === "llm") {
		svc.models[PRIMARY_MODEL_ID].queue = {
			maxBatchSize: 6,
			maxTokensPerBatch: 8000,
		};
		svc.models[FALLBACK_MODEL_ID].queue = {
			requestConcurrency: 1,
			maxBatchSize: 2,
			maxTokensPerBatch: 8000,
		};
	}
	activeSettings = s;

	const fallbackBatchSizes: number[] = [];
	let failSecondSubBatch = false;

	chatHandler = async (request) => {
		if (request.model === "primary-model") {
			throw new LLMError(LLMErrorType.RATE_LIMIT_ERROR, "429", "openai");
		}
		const content = request.messages.at(-1)?.content ?? "";
		const parsedSegments = Array.from(
			content.matchAll(/^==== (\d+)\n+([^\n]+)/gm),
			(match) => match[2].trim(),
		);
		fallbackBatchSizes.push(parsedSegments.length);
		if (failSecondSubBatch && parsedSegments.includes("N3")) {
			throw new LLMError(
				LLMErrorType.API_ERROR,
				"sub-batch 2 failed",
				"openai",
			);
		}
		const lines = parsedSegments.map(
			(seg, idx) => `==== ${idx + 1}\n备译:${seg}`,
		);
		const joined = lines.join("\n");
		return {
			output: joined,
			content: joined,
			usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
		};
	};

	const { unary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.batchTranslate,
		thinCache: true,
		srcLang: SRC,
		dstLang: DST,
	};

	// Even with fallback concurrency=1, outer splitting before enqueueing must not deadlock.
	const resp = await unary(ctx, options, ["S1", "S2", "S3", "S4", "S5"]);
	expect(resp.modelId).toBe(FALLBACK_MODEL_ID);
	expect([...fallbackBatchSizes].sort()).toEqual([1, 2, 2]);
	expect(resp.output).toEqual([
		"备译:S1",
		"备译:S2",
		"备译:S3",
		"备译:S4",
		"备译:S5",
	]);
	expect(resp.errors).toBeUndefined();

	// Partial sub-batch failure keeps successful sub-batches and marks failed positions.
	fallbackBatchSizes.length = 0;
	failSecondSubBatch = true;
	const partial = await unary(ctx, options, ["N1", "N2", "N3", "N4"]);
	expect(fallbackBatchSizes).toEqual([2, 2]);
	expect(partial.output).toEqual(["备译:N1", "备译:N2", "", ""]);
	expect(partial.errors?.[0]).toBeUndefined();
	expect(partial.errors?.[1]).toBeUndefined();
	expect(partial.errors?.[2]).toContain("sub-batch 2 failed");
	expect(partial.errors?.[3]).toContain("sub-batch 2 failed");
});

test("traditional fallback sub-batches inherit the whole-batch language decision", async () => {
	const settings = makeSettings();
	settings.services[TRADITIONAL_SERVICE_ID] = {
		type: "traditional",
		name: "Traditional fallback",
		apiSpec: "google",
		queue: { maxBatchSize: 1 },
	};
	activeSettings = settings;
	chatHandler = async () => {
		throw new LLMError(LLMErrorType.RATE_LIMIT_ERROR, "429", "openai");
	};
	const { unary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: TRADITIONAL_SERVICE_ID },
		promptId: PROMPT_ID.batchTranslate,
		thinCache: true,
		srcLang: "auto",
		dstLang: DST,
	};
	const english =
		"This browser extension translates the contents of web pages. It displays translations next to the original text so readers can compare both versions.";
	const chinese = "读者可以同时查看原文和译文。";
	const texts = [english, chinese];

	const result = await unary(ctx, options, texts);
	expect(result.output).toEqual(texts.map((text) => `备译:${text}`));
	expect(translateTraditional).toHaveBeenCalledTimes(2);
	for (const [, , params] of translateTraditional.mock.calls) {
		expect(params.text).toHaveLength(1);
		expect(params.sourceLang).toBe("auto");
	}
});

test("updating primary service credentials resets fallback cooldown while unrelated settings do not", async () => {
	let primaryCalls = 0;
	let failPrimary = true;
	chatHandler = async (request) => {
		if (request.model === "primary-model") {
			primaryCalls += 1;
			if (failPrimary) {
				throw new LLMError(LLMErrorType.API_ERROR, "401 invalid key", "openai");
			}
			return {
				output: "主译恢复",
				content: "主译恢复",
				usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
			};
		}
		return {
			output: "备译",
			content: "备译",
			usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
		};
	};

	const { unary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};

	expect((await unary(ctx, options, "First")).output).toBe("备译");
	expect(primaryCalls).toBe(1);

	// Unrelated UI setting update must NOT reset primary's backoff cooldown.
	failPrimary = false;
	const uiChanged = structuredClone(activeSettings);
	uiChanged.basic.progressIndicationEnabled =
		!uiChanged.basic.progressIndicationEnabled;
	notifySettings(uiChanged);
	expect((await unary(ctx, options, "Second")).output).toBe("备译");
	expect(primaryCalls).toBe(1);

	// Updating primary's API key resets cooldown so primary is probed immediately.
	const keyChanged = structuredClone(activeSettings);
	const svc = keyChanged.services[SERVICE_ID];
	if (svc.type === "llm") {
		svc.apiKey = "new-valid-key";
	}
	notifySettings(keyChanged);
	expect((await unary(ctx, options, "Third")).output).toBe("主译恢复");
	expect(primaryCalls).toBe(2);
});

test("an in-flight failure does not degrade the primary connection after its credentials change", async () => {
	const primaryStarted = Promise.withResolvers<void>();
	const releasePrimary = Promise.withResolvers<void>();
	let primaryCalls = 0;
	chatHandler = async (request) => {
		const isPrimary = request.model === "primary-model";
		if (isPrimary && ++primaryCalls === 1) {
			primaryStarted.resolve();
			await releasePrimary.promise;
			throw new LLMError(LLMErrorType.RATE_LIMIT_ERROR, "429", "openai");
		}
		const output = isPrimary ? "主译恢复" : "备译";
		return {
			output,
			content: output,
			usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
		};
	};

	const { unary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};
	const first = unary(ctx, options, "First");
	await primaryStarted.promise;
	const changedSettings = structuredClone(activeSettings);
	const service = changedSettings.services[SERVICE_ID];
	if (service.type === "llm") service.apiKey = "new-valid-key";
	notifySettings(changedSettings);
	releasePrimary.resolve();

	expect((await first).output).toBe("备译");
	expect((await unary(ctx, options, "Second")).output).toBe("主译恢复");
	expect(primaryCalls).toBe(2);
});

test("aborting a stream does not degrade primary for subsequent fallback-capable requests", async () => {
	const controller = new AbortController();
	let primaryCalls = 0;
	streamHandler = async function* (request) {
		if (request.model === "primary-model") {
			primaryCalls += 1;
			if (primaryCalls === 1) {
				controller.abort(new DOMException("Aborted", "AbortError"));
				throw new DOMException("Aborted", "AbortError");
			}
			yield { content: "primary ok" };
			return {
				usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
			};
		}
		yield { content: "fallback" };
		return { usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 } };
	};

	const { stream } = await createTranslateService();
	const streamWithSignal = stream as (
		context: TranslateContext,
		options: Parameters<typeof stream>[1],
		text?: string | string[],
		meta?: unknown,
		signal?: AbortSignal,
	) => ReturnType<typeof stream>;
	const options = {
		modelId: PRIMARY_MODEL_ID,
		fallback: { modelId: FALLBACK_MODEL_ID },
		promptId: PROMPT_ID.translate,
		srcLang: SRC,
		dstLang: DST,
	};

	const gen = streamWithSignal(
		ctx,
		options,
		"Cancel me",
		undefined,
		controller.signal,
	);
	await expect(gen.next()).rejects.toThrow("Aborted");

	const chunks = [];
	for await (const chunk of stream(ctx, options, "After cancel")) {
		chunks.push(chunk);
	}
	expect(chunks).toEqual([{ content: "primary ok" }]);
	expect(primaryCalls).toBe(2);
});
