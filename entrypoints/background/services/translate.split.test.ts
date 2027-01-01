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
import type { TranslationStreamChunk } from "~/utils/translation-result";
import type { TranslateContext } from "~/utils/types";

const PRIMARY_MODEL_ID = "11111111-1111-4111-8111-111111111111";
const FALLBACK_MODEL_ID = "22222222-2222-4222-8222-222222222222";
const SERVICE_ID = "33333333-3333-4333-8333-333333333333";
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
	yield { content: "stream" };
	return { usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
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
					supportedThinkingBudgets: ["off"],
				},
				[FALLBACK_MODEL_ID]: {
					name: "fallback-model",
					supportedThinkingBudgets: ["off"],
				},
			},
		},
	};
	return base;
}

let activeSettings = makeSettings();
const settingsListeners = new Set<(next: SettingsSchema) => void>();
mock.module("~/utils/settings/helper", () => ({
	getSettings: async () => activeSettings,
	listenSettings: (listener: (next: SettingsSchema) => void) => {
		settingsListeners.add(listener);
		return () => settingsListeners.delete(listener);
	},
}));

const { createTranslateService } = await import("./translate");

const lastUserMessage = (request: ChatRequest): string =>
	request.messages.at(-1)?.content ?? "";

/** Read back the `==== n` numbered segments a batch prompt sent. */
const batchTexts = (request: ChatRequest): string[] => {
	const message = lastUserMessage(request);
	const dividers = [...message.matchAll(/^==== (\d+)[ \t]*$/gm)];
	if (dividers.length === 0) return [message];
	return dividers.map((divider, index) => {
		const start = (divider.index ?? 0) + divider[0].length;
		const end =
			index + 1 < dividers.length ? dividers[index + 1].index : message.length;
		return message.slice(start, end).trim();
	});
};

const translatedBatch = (texts: string[], prefix = "[译]") =>
	texts.map((text, index) => `==== ${index}\n${prefix}${text}`).join("\n");

const contentRejection = () =>
	new LLMError(
		LLMErrorType.VALIDATION_ERROR,
		"400 content policy violation",
		"openai",
	);

beforeEach(() => {
	activeSettings = makeSettings();
	settingsListeners.clear();
	cacheEntries.clear();
	streamHandler = async function* () {
		yield { content: "stream" };
		return { usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
	};
	chatHandler = async (request) => ({
		output: translatedBatch(batchTexts(request)),
		content: translatedBatch(batchTexts(request)),
		usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
	});
});

test("a rejected batch segment no longer fails its unflagged batchmates", async () => {
	const calls: string[][] = [];
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		calls.push(texts);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw contentRejection();
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};

	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			promptId: PROMPT_ID.batchTranslate,
			srcLang: SRC,
			dstLang: DST,
		},
		[
			"Alpha paragraph without issues.",
			"Beta paragraph mentions REJECT content.",
			"Gamma paragraph without issues.",
		],
	);

	expect(response.output).toEqual([
		"[译]Alpha paragraph without issues.",
		"",
		"[译]Gamma paragraph without issues.",
	]);
	expect(response.errors?.[1]).toBeTruthy();
	expect(response.errors?.[0]).toBeUndefined();
	expect(response.modelId).toBe(PRIMARY_MODEL_ID);
	// Root plus a halving tree over three segments: never more than 2N-1.
	expect(calls.length).toBe(5);
	expect(calls[0]).toHaveLength(3);
	expect(
		calls.some((texts) => texts.length === 1 && texts[0].includes("REJECT")),
	).toBe(true);
});

test("a rejected sentence inside a long segment is isolated and the rest translated", async () => {
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw contentRejection();
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const sentences = Array.from({ length: 16 }, (_, index) =>
		index === 7
			? "This sentence contains REJECT and must stay in the source."
			: `Sentence ${index} explains a neutral detail about the topic.`,
	);
	const segment = sentences.join(" ");

	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			promptId: PROMPT_ID.batchTranslate,
			thinCache: true,
			srcLang: SRC,
			dstLang: DST,
		},
		[segment],
	);

	const translated = response.output[0] as string;
	expect(response.errors).toBeUndefined();
	expect(translated.startsWith("[译]Sentence 0 ")).toBe(true);
	expect(translated).toContain("This sentence contains REJECT");
	expect(translated).toContain("Sentence 15 explains a neutral detail");
	expect(translated).not.toBe(segment);
});

test("a model's batch token limit controls retry pieces", async () => {
	activeSettings = makeSettings();
	const service = activeSettings.services[SERVICE_ID];
	if (service.type !== "llm") throw new Error("expected an LLM service");
	service.models[PRIMARY_MODEL_ID].queue = { maxTokensPerBatch: 64 };
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw contentRejection();
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};

	const sentences = Array.from({ length: 10 }, (_, index) =>
		index === 4
			? "This sentence has REJECT inside."
			: `Sentence ${index} is short and neutral.`,
	);
	const segment = sentences.join(" ");
	// Above the model's 256-character budget, below the 800-character default.
	expect(segment.length).toBeGreaterThan(64 * 4);
	expect(segment.length).toBeLessThan(800);

	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			promptId: PROMPT_ID.batchTranslate,
			srcLang: SRC,
			dstLang: DST,
		},
		[segment],
	);

	const translated = response.output[0] as string;
	expect(translated).toContain("[译]Sentence 0");
	expect(translated).toContain("REJECT");
	expect(translated).not.toBe(segment);
	expect(response.errors).toBeUndefined();
});

test("a successful batch is never split and pays no extra request", async () => {
	const calls: string[][] = [];
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		calls.push(texts);
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			promptId: PROMPT_ID.batchTranslate,
			srcLang: SRC,
			dstLang: DST,
		},
		["First paragraph.", "Second paragraph."],
	);
	expect(response.output).toEqual([
		"[译]First paragraph.",
		"[译]Second paragraph.",
	]);
	expect(calls).toHaveLength(1);
});

test("an API error whose message reports a policy block is split", async () => {
	const calls: string[][] = [];
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		calls.push(texts);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw new LLMError(
				LLMErrorType.API_ERROR,
				"Request blocked by safety system",
				"openai",
			);
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			promptId: PROMPT_ID.batchTranslate,
			srcLang: SRC,
			dstLang: DST,
		},
		["Alpha paragraph.", "Beta mentions REJECT.", "Gamma paragraph."],
	);
	expect(response.output[0]).toBe("[译]Alpha paragraph.");
	expect(response.output[2]).toBe("[译]Gamma paragraph.");
	expect(response.errors?.[1]).toBeTruthy();
	expect(calls.length).toBeGreaterThan(1);
});

test("systemic API errors are not split", async () => {
	let calls = 0;
	chatHandler = async () => {
		calls++;
		throw new LLMError(LLMErrorType.API_ERROR, "primary upstream 503");
	};
	const { unary } = await createTranslateService();
	await expect(
		unary(
			ctx,
			{
				modelId: PRIMARY_MODEL_ID,
				promptId: PROMPT_ID.batchTranslate,
				srcLang: SRC,
				dstLang: DST,
			},
			["First paragraph.", "Second paragraph."],
		),
	).rejects.toMatchObject({ message: "primary upstream 503" });
	expect(calls).toBe(1);
});

test("rate limits are not split", async () => {
	let calls = 0;
	chatHandler = async () => {
		calls++;
		throw new LLMError(LLMErrorType.RATE_LIMIT_ERROR, "429 too many");
	};
	const { unary } = await createTranslateService();
	await expect(
		unary(
			ctx,
			{
				modelId: PRIMARY_MODEL_ID,
				promptId: PROMPT_ID.batchTranslate,
				srcLang: SRC,
				dstLang: DST,
			},
			["First paragraph.", "Second paragraph."],
		),
	).rejects.toMatchObject({ type: TranslateErrorType.QUOTA_EXCEEDED });
	expect(calls).toBe(1);
});

test("a 400 content rejection stays on primary and splits instead of switching to fallback", async () => {
	const models: string[] = [];
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		models.push(request.model);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw contentRejection();
		}
		return {
			output: translatedBatch(
				texts,
				request.model === "fallback-model" ? "[备]" : "[主]",
			),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			fallback: { modelId: FALLBACK_MODEL_ID },
			promptId: PROMPT_ID.batchTranslate,
			srcLang: SRC,
			dstLang: DST,
		},
		["Alpha paragraph.", "Beta mentions REJECT.", "Gamma paragraph."],
	);
	expect(response.output).toEqual([
		"[主]Alpha paragraph.",
		"",
		"[主]Gamma paragraph.",
	]);
	expect(response.modelId).toBe(PRIMARY_MODEL_ID);
	expect(response.errors?.[1]).toBeTruthy();
	expect(models.every((model) => model === "primary-model")).toBe(true);
});

test("channel failures still fall back, and a 400 rejection in a fallback sub-batch splits without failing sibling segments", async () => {
	activeSettings = makeSettings();
	const service = activeSettings.services[SERVICE_ID];
	if (service.type !== "llm") throw new Error("expected an LLM service");
	service.models[PRIMARY_MODEL_ID].queue = {
		maxBatchSize: 100,
		maxTokensPerBatch: 8192,
	};
	service.models[FALLBACK_MODEL_ID].queue = {
		maxBatchSize: 3,
		maxTokensPerBatch: 2048,
	};

	const models: string[] = [];
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		models.push(request.model);
		if (request.model === "primary-model") {
			throw new LLMError(LLMErrorType.RATE_LIMIT_ERROR, "429", "openai");
		}
		if (texts.some((text) => text.includes("REJECT"))) {
			throw contentRejection();
		}
		return {
			output: translatedBatch(texts, "[备]"),
			content: translatedBatch(texts, "[备]"),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			fallback: { modelId: FALLBACK_MODEL_ID },
			promptId: PROMPT_ID.batchTranslate,
			thinCache: true,
			srcLang: SRC,
			dstLang: DST,
		},
		[
			"Sub1 first paragraph.",
			"Sub1 second paragraph.",
			"Sub1 third paragraph.",
			"Sub2 alpha paragraph.",
			"Sub2 neutral intro. Sub2 sentence with REJECT inside. Sub2 closing thought.",
			"Sub2 gamma paragraph.",
		],
	);
	expect(response.modelId).toBe(FALLBACK_MODEL_ID);
	expect(response.errors).toBeUndefined();
	expect(response.output[0]).toBe("[备]Sub1 first paragraph.");
	expect(response.output[3]).toBe("[备]Sub2 alpha paragraph.");
	expect(response.output[4]).toContain("[备]Sub2 neutral intro.");
	expect(response.output[4]).toContain("Sub2 sentence with REJECT inside.");
	expect(response.output[4]).toContain("[备]Sub2 closing thought.");
	expect(response.output[5]).toBe("[备]Sub2 gamma paragraph.");
	expect(models[0]).toBe("primary-model");
	expect(models.slice(1).every((model) => model === "fallback-model")).toBe(
		true,
	);
});

test("partial thin-cache hits do not suppress split recovery on an empty 200 refusal", async () => {
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		if (texts.some((text) => text.includes("REJECT"))) {
			return { output: "", content: "" };
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		promptId: PROMPT_ID.batchTranslate,
		thinCache: true,
		srcLang: SRC,
		dstLang: DST,
	};
	// Warm thinCache with two repeated UI counters (like Substack Likes/Restacks).
	await unary(ctx, options, ["415 Likes", "78 Restacks"]);

	const response = await unary(ctx, options, [
		"Alpha paragraph.",
		"Beta opening sentence. Beta REJECT sentence. Beta closing sentence.",
		"415 Likes",
		"78 Restacks",
		"Gamma paragraph.",
	]);
	expect(response.errors).toBeUndefined();
	expect(response.output[0]).toBe("[译]Alpha paragraph.");
	expect(response.output[1]).toContain("[译]Beta opening sentence.");
	expect(response.output[1]).toContain("Beta REJECT sentence.");
	expect(response.output[1]).toContain("[译]Beta closing sentence.");
	expect(response.output[2]).toBe("[译]415 Likes");
	expect(response.output[3]).toBe("[译]78 Restacks");
	expect(response.output[4]).toBe("[译]Gamma paragraph.");
});

test("large skewed batches with high token limits still isolate the rejected sentence", async () => {
	activeSettings = makeSettings();
	const service = activeSettings.services[SERVICE_ID];
	if (service.type !== "llm") throw new Error("expected an LLM service");
	service.models[PRIMARY_MODEL_ID].queue = {
		maxBatchSize: 100,
		maxTokensPerBatch: 8192,
	};

	chatHandler = async (request) => {
		const texts = batchTexts(request);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw contentRejection();
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	// 3 long paragraphs plus 32 short paragraphs where the flagged sentence sits
	// deep in the short-paragraph tail (beyond the legacy depth-4 ceiling).
	const longIntro = Array.from(
		{ length: 3 },
		(_, idx) =>
			`Long paragraph ${idx}. ${"Neutral prose detail. ".repeat(45).trim()}`,
	);
	const shortTail = Array.from({ length: 32 }, (_, idx) =>
		idx === 23
			? "Before sentence. Sensitive REJECT phrase. After sentence."
			: `Short comment ${idx}.`,
	);
	const payload = [...longIntro, ...shortTail];

	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			fallback: { modelId: FALLBACK_MODEL_ID },
			promptId: PROMPT_ID.batchTranslate,
			thinCache: true,
			srcLang: SRC,
			dstLang: DST,
		},
		payload,
	);

	expect(response.modelId).toBe(PRIMARY_MODEL_ID);
	expect(response.errors).toBeUndefined();
	for (let index = 0; index < payload.length; index++) {
		if (index === 3 + 23) {
			expect(response.output[index]).toContain("[译]Before sentence.");
			expect(response.output[index]).toContain("Sensitive REJECT phrase.");
			expect(response.output[index]).toContain("[译]After sentence.");
		} else {
			expect(response.output[index]).toBe(`[译]${payload[index]}`);
		}
	}
});

test("non-400 provider moderation messages split on primary without falling back", async () => {
	const models: string[] = [];
	const messages = [
		"Content Exists Risk",
		"Input data may contain inappropriate content",
		"input_sensitive",
		"系统检测到输入或生成内容可能包含不安全或敏感内容",
	];
	for (const message of messages) {
		models.length = 0;
		chatHandler = async (request) => {
			const texts = batchTexts(request);
			models.push(request.model);
			if (texts.some((text) => text.includes("REJECT"))) {
				throw new LLMError(LLMErrorType.API_ERROR, message, "openai");
			}
			return {
				output: translatedBatch(texts),
				content: translatedBatch(texts),
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
			};
		};
		const { unary } = await createTranslateService();
		const response = await unary(
			ctx,
			{
				modelId: PRIMARY_MODEL_ID,
				fallback: { modelId: FALLBACK_MODEL_ID },
				promptId: PROMPT_ID.batchTranslate,
				srcLang: SRC,
				dstLang: DST,
			},
			["Clean first.", "Contains REJECT.", "Clean last."],
		);
		expect(response.output).toEqual([
			"[译]Clean first.",
			"",
			"[译]Clean last.",
		]);
		expect(response.errors?.[1]).toBeTruthy();
		expect(models.every((model) => model === "primary-model")).toBe(true);
	}
});

test("gateway connection refusals and account blocks still fall back instead of splitting primary", async () => {
	for (const message of [
		"upstream connect error: connection refused",
		"Your account has been blocked",
	]) {
		cacheEntries.clear();
		const models: string[] = [];
		chatHandler = async (request) => {
			const texts = batchTexts(request);
			models.push(request.model);
			if (request.model === "primary-model") {
				throw new LLMError(LLMErrorType.API_ERROR, message, "openai");
			}
			return {
				output: translatedBatch(texts, "[备]"),
				content: translatedBatch(texts, "[备]"),
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
			};
		};
		const { unary } = await createTranslateService();
		const response = await unary(
			ctx,
			{
				modelId: PRIMARY_MODEL_ID,
				fallback: { modelId: FALLBACK_MODEL_ID },
				promptId: PROMPT_ID.batchTranslate,
				srcLang: SRC,
				dstLang: DST,
			},
			["First paragraph.", "Second paragraph."],
		);
		expect(response.modelId).toBe(FALLBACK_MODEL_ID);
		expect(response.output).toEqual([
			"[备]First paragraph.",
			"[备]Second paragraph.",
		]);
		expect(models).toEqual(["primary-model", "fallback-model"]);
	}
});

test("a partially recovered thin-cache batch is served from cache next time", async () => {
	let calls = 0;
	chatHandler = async (request) => {
		calls++;
		const texts = batchTexts(request);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw contentRejection();
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const options = {
		modelId: PRIMARY_MODEL_ID,
		promptId: PROMPT_ID.batchTranslate,
		thinCache: true,
		srcLang: SRC,
		dstLang: DST,
	};
	const payload = [
		"Alpha paragraph.",
		"Beta mentions REJECT.",
		"Gamma paragraph.",
	];
	const first = await unary(ctx, options, payload);
	expect(first.output).toEqual([
		"[译]Alpha paragraph.",
		"",
		"[译]Gamma paragraph.",
	]);
	const callsAfterFirst = calls;
	const second = await unary(ctx, options, payload);
	expect(second.output).toEqual(first.output);
	expect(second.errors?.[1]).toBeTruthy();
	// Only the uncached, rejected segment is retried; it cannot be split, so
	// no other request is made and the cached neighbours are reused.
	expect(calls).toBe(callsAfterFirst + 1);
});

test("empty batch output from a 200 refusal is retried by splitting", async () => {
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		if (texts.some((text) => text.includes("REJECT"))) {
			return { output: "", content: "" };
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			promptId: PROMPT_ID.batchTranslate,
			srcLang: SRC,
			dstLang: DST,
		},
		["Alpha paragraph.", "Beta mentions REJECT.", "Gamma paragraph."],
	);
	expect(response.output).toEqual([
		"[译]Alpha paragraph.",
		"",
		"[译]Gamma paragraph.",
	]);
	expect(response.errors?.[1]).toBeTruthy();
});

test("a rejected streamed text splits on primary without invoking fallback", async () => {
	const models: string[] = [];
	const segment = Array.from({ length: 16 }, (_, index) =>
		index === 6
			? "This sentence mentions REJECT and stays in the source."
			: `Sentence ${index} contains a neutral fact about the topic.`,
	).join(" ");
	streamHandler = async function* (request) {
		models.push(request.model);
		if (lastUserMessage(request).includes("REJECT")) {
			throw contentRejection();
		}
		yield { content: "[流]" };
		return { usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
	};
	chatHandler = async (request) => {
		models.push(request.model);
		const content = lastUserMessage(request);
		if (content.includes("REJECT")) throw contentRejection();
		return {
			output: `[译]${content}`,
			content: `[译]${content}`,
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { stream } = await createTranslateService();
	const chunks: TranslationStreamChunk[] = [];
	for await (const chunk of stream(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			fallback: { modelId: FALLBACK_MODEL_ID },
			promptId: PROMPT_ID.translate,
			srcLang: SRC,
			dstLang: DST,
		},
		segment,
	)) {
		chunks.push(chunk);
	}
	const content = chunks.map((chunk) => chunk.content ?? "").join("");
	expect(chunks.some((chunk) => chunk.reset)).toBe(false);
	expect(content).toContain("[译]");
	expect(content).toContain("This sentence mentions REJECT");
	expect(models.every((model) => model === "primary-model")).toBe(true);
});

test("non-policy validation errors still split, but keep the model's error for the rejected segment", async () => {
	chatHandler = async (request) => {
		const texts = batchTexts(request);
		if (texts.some((text) => text.includes("REJECT"))) {
			throw new LLMError(
				LLMErrorType.VALIDATION_ERROR,
				"Expected 1 translations, but got 0",
			);
		}
		return {
			output: translatedBatch(texts),
			content: translatedBatch(texts),
			usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		};
	};
	const { unary } = await createTranslateService();
	const response = await unary(
		ctx,
		{
			modelId: PRIMARY_MODEL_ID,
			promptId: PROMPT_ID.batchTranslate,
			srcLang: SRC,
			dstLang: DST,
		},
		["Alpha paragraph.", "Beta mentions REJECT."],
	);
	expect(response.output).toEqual(["[译]Alpha paragraph.", ""]);
	expect(response.errors?.[1]).toBe("Expected 1 translations, but got 0");
});
