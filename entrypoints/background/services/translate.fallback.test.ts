import { beforeEach, expect, mock, test } from "bun:test";
import { PROMPT_ID } from "~/utils/constants";
import type {
	ChatRequest,
	ChatResponse,
	EndResponse,
	LLMClient,
	StreamChunk,
} from "~/utils/llm";
import { LLMError, LLMErrorType } from "~/utils/llm/types";
import type { SettingsSchema } from "~/utils/settings";
import type { TranslateContext } from "~/utils/types";

const PRIMARY_MODEL_ID = "11111111-1111-4111-8111-111111111111";
const FALLBACK_MODEL_ID = "22222222-2222-4222-8222-222222222222";
const SERVICE_ID = "33333333-3333-4333-8333-333333333333";
const DELETED_MODEL_ID = "44444444-4444-4444-8444-444444444444";
const SRC = "en";
const DST = "zh-CN";
const ctx: TranslateContext = {
	page: { url: "https://example.com/a", domain: "example.com", title: "t" },
};

const statsStore: Record<string, unknown> = {};
const cacheEntries = new Map<string, { output: unknown; reasoning?: string }>();
const keyOf = (key: ArrayBuffer) =>
	Array.from(new Uint8Array(key))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
const fakeCache = {
	getMany: async (keys: ArrayBuffer[]) =>
		keys.map((key) => cacheEntries.get(keyOf(key))),
	get: async (key: ArrayBuffer) => cacheEntries.get(keyOf(key)),
	set: async (key: ArrayBuffer, value: { output: unknown }) => {
		cacheEntries.set(keyOf(key), value);
	},
	setMany: async (
		entries: Array<{ key: ArrayBuffer; value: { output: unknown } }>,
	) => {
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
mock.module("~/utils/settings/helper", () => ({
	getSettings: async () => activeSettings,
	listenSettings: () => () => {},
}));

const { createTranslateService } = await import("./translate");
const { getTranslationStats } = await import("~/utils/translation-stats");

beforeEach(() => {
	activeSettings = makeSettings();
	cacheEntries.clear();
	for (const key of Object.keys(statsStore)) delete statsStore[key];
});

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
	// Fallback's own cache was populated, so a second primary failure hits fallback cache.
	const secondResp = await unary(ctx, options, "Hello world");
	expect(secondResp.output).toBe("备用译文");
	expect(seen).toHaveLength(3);
	expect(seen[2].model).toBe("primary-model");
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

	// Now primary fails for a batch containing cached "Item A" and uncached "Item B".
	failPrimary = true;
	const merged = await unary(ctx, options, ["Item A", "Item B"]);
	expect(merged.output).toEqual(["主译A", "备译B"]);
	// Fallback only received "Item B", not "Item A".
	const fallbackCall = seen.find((entry) => entry.model === "fallback-model");
	expect(fallbackCall?.content).toContain("Item B");
	expect(fallbackCall?.content).not.toContain("Item A");
});

test("stream falls back seamlessly before first chunk and emits reset on mid-stream failure", async () => {
	const seen: ChatRequest[] = [];
	let mode: "pre-chunk" | "mid-stream" = "pre-chunk";
	streamHandler = async function* (request) {
		seen.push(request);
		if (request.model === "primary-model") {
			if (mode === "mid-stream") {
				yield { content: "half " };
			}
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

	// Case 1: failure before first chunk -> no reset chunk.
	const preChunks = [];
	for await (const chunk of stream(ctx, options, "First text")) {
		preChunks.push(chunk);
	}
	expect(preChunks).toEqual([{ content: "fallback " }, { content: "result" }]);
	expect(seen[1]).toMatchObject({
		model: "fallback-model",
		thinkingBudget: "medium",
	});

	// Case 2: failure after yielding partial chunk -> emits reset chunk before fallback.
	mode = "mid-stream";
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
