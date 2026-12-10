import { createQueueHub } from "~/utils/async/queue-hub";
import { PROMPT_ID, STORAGE_KEYS } from "~/utils/constants";
import {
	convertFromLLMError,
	convertFromTranslationError,
	createTranslateError,
	TranslateErrorType,
} from "~/utils/errors";
import {
	isQueueFallbackBypassError,
	type StreamRunner,
	type UnaryResult,
} from "~/utils/flow-control/model-queue";
import { computeCacheKey } from "~/utils/hasher";
import { areLanguagesSame } from "~/utils/language";
import { detectSourceLanguage } from "~/utils/language-detection";
import type {
	ChatRequest,
	ClientConfig,
	JSONSchema,
	LLMClient,
	LLMProvider,
} from "~/utils/llm";
import { createLLMClient } from "~/utils/llm";
import { appendReasoningContent } from "~/utils/llm/reasoning";
import type { ThinkingBudget } from "~/utils/llm/thinking";
import { createThinkingFilter } from "~/utils/llm/thinking-filter";
import {
	alignSegments,
	type DetailedSegment,
	type PromptStepOutput,
} from "~/utils/prompt/delimiter";
import {
	type CompiledPrompt,
	compilePrompt,
	initializeConversation,
	normalizeLLMStepOutput,
	normalizeLLMStepOutputDetailed,
	normalizePromptInput,
	normalizeStreamAggregate,
	snapshotConversation,
	toTextArray,
} from "~/utils/prompt/engine";
import {
	buildContextWithTranslateParams,
	tokensToString,
} from "~/utils/prompt/parser";
import type { TranslateOptions, TranslateService } from "~/utils/rpc";
import type { LLMModelSettings, ServiceSettings } from "~/utils/settings";
import { getSettings, listenSettings } from "~/utils/settings/helper";
import {
	findServiceForModelRef,
	formatLLMModelLabel,
	type ResolvedLLMModel,
	resolveLLMModel,
	resolveQueueSettings,
	resolveThinkingBudget,
} from "~/utils/settings/services";
import { createLRUStorage } from "~/utils/storage";
import { estimateTokens } from "~/utils/token-estimate";
import {
	translate as runTraditionalService,
	type TranslationConfig,
} from "~/utils/translate";
import {
	createTranslationResponse,
	getIdenticalTranslationSkipped,
	shouldSkipSameLanguage,
	skippedForPayload,
	type TranslationResponse,
	type TranslationStreamChunk,
} from "~/utils/translation-result";
import {
	type ModelUsageDelta,
	recordTranslationStats,
} from "~/utils/translation-stats";
import type { TranslateContext } from "~/utils/types";

const SINGLE_TEXT_SERVICES = new Set(["deeplx", "browser"]);

type TranslatePayload = string | string[];

type ThinCacheKey = Awaited<ReturnType<typeof computeCacheKey>>;

type ThinCacheState = {
	keys: ThinCacheKey[];
	values: (string | undefined)[];
	missing: number[];
};

type CachedValue<T = unknown> = {
	output: T;
	reasoning?: string;
};

const payloadChars = (payload: TranslatePayload): number =>
	Array.isArray(payload)
		? payload.reduce((sum, entry) => sum + entry.length, 0)
		: payload.length;

/**
 * How many translations one cache entry covers.
 *
 * A thin-cache entry holds a single segment, but a whole-batch or streamed
 * entry can hold an array; counting entries instead of requests keeps the
 * hit rate meaningful.
 */
const savedEntryCount = (output: unknown): number =>
	Array.isArray(output) ? output.length : 1;

/**
 * Accumulate one model request into a per-model statistics delta.
 *
 * `generationMs` is the window the TPS figure divides: streaming requests
 * measure from the first token (TTFT is reported separately), unary requests
 * measure the whole call. `ttftMs` is only passed for streaming requests,
 * where a first-token latency actually exists.
 */
const buildModelUsageDelta = (
	target: ResolvedLLMModel,
	usage: {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
		cachedTokens: number;
	},
	timing: { generationMs: number; ttftMs?: number },
): ModelUsageDelta => ({
	label: formatLLMModelLabel(target.service.name, target.model.name),
	requests: 1,
	promptTokens: usage.promptTokens,
	completionTokens: usage.completionTokens,
	totalTokens: usage.totalTokens,
	cachedTokens: usage.cachedTokens,
	sample: {
		completionTokens: usage.completionTokens,
		generationMs: timing.generationMs,
		ttftMs: timing.ttftMs,
	},
});

const toStreamChunk = (value: unknown): string => {
	if (typeof value === "string") {
		return value;
	}
	if (value === undefined || value === null) {
		return "";
	}
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
};

const buildLLMClient = (
	provider: LLMProvider,
	config: ClientConfig,
): LLMClient => {
	switch (provider) {
		case "openai":
			return createLLMClient("openai", config);
		case "anthropic":
			return createLLMClient("anthropic", config);
		case "google":
			return createLLMClient("google", config);
		default:
			throw new Error(`Unsupported LLM provider: ${provider}`);
	}
};

const stripThinkingTags = (value: unknown): unknown => {
	if (typeof value !== "string") return value;
	const filter = createThinkingFilter();
	return (filter.process(value) ?? "") + (filter.flush() ?? "");
};

const isCacheDisabledForPrompt = (promptId: string): boolean =>
	// Webpage adaptation snapshots carry unique DOM/pair payloads and large
	// reasoning traces, and already have a dedicated template cooldown.
	promptId === PROMPT_ID.webAdaptation;

const isStructuredOutput = (
	output: PromptStepOutput,
): output is { type: "structured"; schema: object } =>
	typeof output === "object" &&
	output !== null &&
	"type" in output &&
	output.type === "structured";

const createChatRequest = (
	model: LLMModelSettings,
	messages: ChatRequest["messages"],
	thinkingBudget: ThinkingBudget | undefined,
	overrides?: Partial<Pick<ChatRequest, "stream" | "maxRetries">>,
): ChatRequest => ({
	model: model.name,
	messages,
	temperature: model.temperature,
	maxTokens: model.maxOutputTokens,
	thinkingBudget,
	extraBody: model.extraBody,
	...overrides,
});

const splitIndicesByQueueLimits = (
	texts: string[],
	indices: number[],
	limits: { maxBatchSize: number; maxTokensPerBatch: number },
): number[][] => {
	const groups: number[][] = [];
	let current: number[] = [];
	let currentTokens = 0;
	for (const index of indices) {
		const cost = estimateTokens(texts[index] ?? "");
		if (
			current.length > 0 &&
			(current.length >= limits.maxBatchSize ||
				currentTokens + cost > limits.maxTokensPerBatch)
		) {
			groups.push(current);
			current = [index];
			currentTokens = cost;
		} else {
			current.push(index);
			currentTokens += cost;
		}
	}
	if (current.length > 0) {
		groups.push(current);
	}
	return groups;
};

export const createTranslateService = async (): Promise<TranslateService> => {
	let settings = await getSettings();
	if (!settings) {
		throw new Error("Settings not initialized");
	}

	const promptCache = new Map<string, CompiledPrompt>();
	const clientCache = new Map<string, LLMClient>();
	const connectionFingerprints = new Map<string, string>();
	const resultCache = createLRUStorage<CachedValue>(
		"translate-cache",
		STORAGE_KEYS.cache,
		settings.queue.cacheSize,
	);

	const getCacheEntry = async (key: ArrayBuffer) => {
		if (settings.debug.disableCache) {
			return undefined;
		}
		return resultCache.get(key);
	};

	const setCacheEntry = async (key: ArrayBuffer, value: CachedValue) => {
		if (settings.debug.disableCache) {
			return;
		}
		await resultCache.set(key, value);
	};

	const setCacheEntries = async (
		entries: readonly { key: ArrayBuffer; value: CachedValue }[],
	) => {
		if (settings.debug.disableCache || entries.length === 0) {
			return;
		}
		if (typeof resultCache.setMany === "function") {
			await resultCache.setMany(entries);
			return;
		}
		await Promise.all(
			entries.map((entry) => resultCache.set(entry.key, entry.value)),
		);
	};

	const applyDebugLatency = async () => {
		const latency = settings.debug.simulateLatencyMs;
		if (latency > 0) {
			await new Promise((resolve) => setTimeout(resolve, latency));
		}
	};

	const debugLog = (...args: unknown[]) => {
		if (!settings.debug.verboseLogging) {
			return;
		}
		console.info("[PairTranslate][Debug]", ...args);
	};

	const logGroup = (enabled: boolean, label: string, details: () => void) => {
		if (!enabled) return;
		console.groupCollapsed(label);
		try {
			details();
		} finally {
			console.groupEnd();
		}
	};

	const preview = (value: string, limit = 160) =>
		value.length > limit ? `${value.slice(0, limit)}…` : value;

	const traceLlms = (
		phase: "request" | "response",
		meta: Record<string, unknown>,
	) => {
		logGroup(
			settings.debug.traceLlms,
			`[LLM ${phase}] ${meta.model ?? meta.service ?? ""}`,
			() => {
				console.log(meta);
			},
		);
	};

	const traceTraditional = (
		phase: "request" | "response",
		meta: Record<string, unknown>,
	) => {
		logGroup(
			settings.debug.traceTraditional,
			`[Traditional ${phase}] ${meta.apiSpec ?? meta.service ?? ""}`,
			() => {
				console.log(meta);
			},
		);
	};

	const findService = (modelId: string): ServiceSettings | undefined =>
		findServiceForModelRef(settings.services, modelId);

	const resolveService = (modelId: string): ServiceSettings => {
		const service = findService(modelId);
		if (!service) {
			throw createTranslateError(
				TranslateErrorType.MODEL_NOT_FOUND,
				`Model ${modelId} not found. Please check your settings.`,
			);
		}
		return service;
	};

	type ResolvedLLMTarget = ResolvedLLMModel & {
		thinkingBudget?: ThinkingBudget;
	};

	type ServiceTarget =
		| {
				kind: "traditional";
				service: Extract<ServiceSettings, { type: "traditional" }>;
		  }
		| ({ kind: "llm" } & ResolvedLLMTarget);

	const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
		Boolean(signal?.aborted) ||
		(error instanceof Error && error.name === "AbortError") ||
		(typeof error === "object" &&
			error !== null &&
			(error as { name?: unknown }).name === "AbortError");

	const shouldFallbackOnError = (
		error: unknown,
		signal?: AbortSignal,
	): boolean => {
		if (isAbortError(error, signal)) return false;
		if (
			typeof error === "object" &&
			error !== null &&
			(error as { type?: unknown }).type === TranslateErrorType.INVALID_PROMPT
		) {
			return false;
		}
		return true;
	};

	// modelId may be a traditional service UUID or an LLM model UUID.
	const tryResolveTarget = (
		modelId: string,
		thinkingBudget?: ThinkingBudget,
	): ServiceTarget | undefined => {
		const direct = settings.services[modelId];
		if (direct?.type === "traditional") {
			return { kind: "traditional", service: direct };
		}
		const resolved = resolveLLMModel(settings.services, modelId);
		if (resolved) {
			return {
				kind: "llm",
				...resolved,
				thinkingBudget: resolveThinkingBudget(settings.services, {
					modelId,
					thinkingBudget,
				}),
			};
		}
		return undefined;
	};

	const resolveTarget = (
		modelId: string,
		thinkingBudget?: ThinkingBudget,
	): ServiceTarget => {
		const target = tryResolveTarget(modelId, thinkingBudget);
		if (target) return target;
		throw createTranslateError(
			TranslateErrorType.MODEL_NOT_FOUND,
			`Model ${modelId} not found. Please check your settings.`,
		);
	};

	const resolveFallbackOptions = (
		options: TranslateOptions,
	): TranslateOptions | undefined => {
		const fallback = options.fallback;
		if (!fallback?.modelId || fallback.modelId === options.modelId) {
			return undefined;
		}
		// Only fall back to a target that currently exists in settings so a
		// deleted fallback never masks the primary model's real error.
		if (!tryResolveTarget(fallback.modelId, fallback.thinkingBudget)) {
			return undefined;
		}
		return {
			...options,
			modelId: fallback.modelId,
			thinkingBudget: fallback.thinkingBudget,
			fallback: undefined,
		};
	};

	const getPrompt = (promptId: string): CompiledPrompt => {
		const cached = promptCache.get(promptId);
		if (cached) return cached;
		const prompt = settings.prompts[promptId];
		if (!prompt) {
			throw createTranslateError(
				TranslateErrorType.INVALID_PROMPT,
				`Prompt ${promptId} not found. Please check your settings.`,
			);
		}
		const compiled = compilePrompt(prompt);
		promptCache.set(promptId, compiled);
		return compiled;
	};

	const getQueueConfig = (modelId: string) =>
		resolveQueueSettings(settings.services, settings.queue, modelId);

	const getModelConnectionFingerprint = (modelId: string): string => {
		const direct = settings.services[modelId];
		if (direct?.type === "traditional") {
			return JSON.stringify([
				"traditional",
				direct.apiSpec,
				direct.baseUrl ?? "",
				direct.apiKey ?? "",
				direct.region ?? "",
				getQueueConfig(modelId),
			]);
		}
		const resolved = resolveLLMModel(settings.services, modelId);
		if (resolved) {
			return JSON.stringify([
				"llm",
				resolved.serviceId,
				resolved.service.apiSpec,
				resolved.service.baseUrl ?? "",
				resolved.service.apiKey ?? "",
				resolved.model.name,
				getQueueConfig(modelId),
			]);
		}
		return "missing";
	};

	const trackModelConnection = (modelId: string) => {
		if (!connectionFingerprints.has(modelId)) {
			connectionFingerprints.set(
				modelId,
				getModelConnectionFingerprint(modelId),
			);
		}
	};

	const ensureLLMClient = (
		serviceId: string,
		service: Extract<ServiceSettings, { type: "llm" }>,
	): LLMClient => {
		const isCurrent = settings.services[serviceId] === service;
		if (isCurrent) {
			const cached = clientCache.get(serviceId);
			if (cached) return cached;
		}
		const baseUrl = service.baseUrl;
		const client = buildLLMClient(service.apiSpec, {
			apiKey: service.apiKey,
			baseUrl,
		});
		if (isCurrent) {
			clientCache.set(serviceId, client);
		}
		return client;
	};

	const queueHub = createQueueHub((modelId: string) => {
		const config = getQueueConfig(modelId);
		return {
			requestConcurrency: config.requestConcurrency,
			tokensPerMinute: config.tokensPerMinute,
		};
	});

	listenSettings((next) => {
		settings = next;
		promptCache.clear();
		clientCache.clear();
		queueHub.refresh();
		for (const [modelId, previous] of connectionFingerprints.entries()) {
			const current = getModelConnectionFingerprint(modelId);
			if (current !== previous) {
				connectionFingerprints.set(modelId, current);
				queueHub.resetFallbackCooldown(modelId);
			}
		}
		resultCache.resize(next.queue.cacheSize);
	});

	const runTraditional = async (
		service: Extract<ServiceSettings, { type: "traditional" }>,
		texts: string[],
		srcLang: string,
		dstLang: string,
		signal?: AbortSignal,
	): Promise<{ result: string[]; tokens: number }> => {
		const runOnce = async (texts: string[]) => {
			try {
				const response = await runTraditionalService(
					service.apiSpec,
					service as TranslationConfig,
					{
						text: texts,
						sourceLang: srcLang,
						targetLang: dstLang,
						signal,
					},
				);
				return response;
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					throw error;
				}
				throw convertFromTranslationError(error);
			}
		};

		traceTraditional("request", {
			service: service.name,
			apiSpec: service.apiSpec,
			texts: texts.length,
			characters: texts.reduce((sum, entry) => sum + entry.length, 0),
			srcLang,
			dstLang,
		});

		const tokenEstimate = estimateTokens(texts);
		let result: string[];
		if (SINGLE_TEXT_SERVICES.has(service.apiSpec)) {
			const translated: string[] = [];
			for (const text of texts) {
				const response = await runOnce([text]);
				translated.push(response.translatedText[0]);
			}
			result = translated;
		} else {
			const response = await runOnce(texts);
			result = response.translatedText;
		}
		traceTraditional("response", {
			service: service.name,
			apiSpec: service.apiSpec,
			items: result.length,
			tokens: tokenEstimate,
		});
		recordTranslationStats({
			traditionalRequests: 1,
			chars: payloadChars(texts),
		});
		return { result, tokens: tokenEstimate };
	};

	const runTraditionalStream = (
		service: Extract<ServiceSettings, { type: "traditional" }>,
		payload: TranslatePayload,
		srcLang: string,
		dstLang: string,
		onResult: (value: string[]) => void,
		signal?: AbortSignal,
	): StreamRunner => {
		return async () => {
			await applyDebugLatency();
			signal?.throwIfAborted();

			const texts = toTextArray(payload);
			if (texts.length === 0) {
				onResult([]);
				return {
					iterator: (async function* () {
						yield { content: "" };
					})(),
					completion: Promise.resolve(0),
				};
			}
			const { result, tokens } = await runTraditional(
				service,
				texts,
				srcLang,
				dstLang,
				signal,
			);
			onResult(result);
			const combined = result.join("\n");
			return {
				iterator: (async function* () {
					yield { content: combined };
				})(),
				completion: Promise.resolve(tokens),
			};
		};
	};

	const runLLMSteps = async (
		target: ResolvedLLMTarget,
		prompt: CompiledPrompt,
		textPayload: TranslatePayload,
		ctx: TranslateContext,
		srcLang: string,
		dstLang: string,
		promptId: string,
		signal?: AbortSignal,
		maxRetries?: number,
	): Promise<{
		result: unknown;
		tokens: number;
		reasoning?: string;
		outputIndices?: (number | undefined)[];
		outputCorrupted?: boolean[];
	}> => {
		const { serviceId, service, model } = target;
		const client = ensureLLMClient(serviceId, service);
		const promptCtx = buildContextWithTranslateParams(
			ctx,
			{ src: srcLang, dst: dstLang },
			textPayload,
		);
		const outputs: unknown[] = [];
		promptCtx.output = outputs;
		const conversation = initializeConversation(prompt, promptCtx);
		const usage = {
			promptTokens: 0,
			completionTokens: 0,
			totalTokens: 0,
			cachedTokens: 0,
		};
		let reasoning: string | undefined;
		let outputIndices: (number | undefined)[] | undefined;
		let outputCorrupted: boolean[] | undefined;
		let generationMs = 0;
		let stepIndex = 0;
		for (const step of prompt.steps) {
			stepIndex += 1;
			conversation.push({
				role: "user",
				content: tokensToString(promptCtx, step.messageTokens),
			});
			const request = createChatRequest(
				model,
				snapshotConversation(conversation),
				target.thinkingBudget,
				maxRetries !== undefined ? { maxRetries } : undefined,
			);
			const latestMessage = conversation.at(-1);
			traceLlms("request", {
				service: service.name,
				model: model.name,
				step: stepIndex,
				stream: false,
				snippet:
					typeof latestMessage?.content === "string"
						? preview(latestMessage.content)
						: undefined,
			});
			try {
				const schema = isStructuredOutput(step.output)
					? (step.output.schema as JSONSchema)
					: undefined;
				const startedAt = performance.now();
				const response = await client.chat(request, schema, signal);
				generationMs += performance.now() - startedAt;
				usage.promptTokens += response.usage?.promptTokens ?? 0;
				usage.completionTokens += response.usage?.completionTokens ?? 0;
				usage.totalTokens +=
					response.usage?.totalTokens ?? response.usage?.promptTokens ?? 0;
				usage.cachedTokens += response.usage?.cachedTokens ?? 0;
				reasoning = appendReasoningContent(reasoning, response.reasoning);
				const cleanedOutput = stripThinkingTags(response.output);
				const detailed = normalizeLLMStepOutputDetailed(step, cleanedOutput);
				const output = detailed
					? detailed.texts
					: normalizeLLMStepOutput(step, cleanedOutput);
				outputIndices = detailed?.indices;
				outputCorrupted = detailed?.corrupted;
				outputs.push(output);
				conversation.push({
					role: "assistant",
					content: response.content ?? toStreamChunk(output),
				});
				traceLlms("response", {
					service: service.name,
					model: model.name,
					step: stepIndex,
					stream: false,
					snippet:
						typeof output === "string"
							? preview(output)
							: Array.isArray(output)
								? `array(${output.length})`
								: typeof output,
					tokens:
						response.usage?.totalTokens ??
						response.usage?.completionTokens ??
						response.usage?.promptTokens ??
						0,
				});
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					throw error;
				}
				throw convertFromLLMError(error);
			}
		}
		recordTranslationStats({
			llmRequests: 1,
			promptTokens: usage.promptTokens,
			completionTokens: usage.completionTokens,
			totalTokens: usage.totalTokens,
			cachedTokens: usage.cachedTokens,
			webAdaptationPromptTokens:
				promptId === PROMPT_ID.webAdaptation ? usage.promptTokens : 0,
			webAdaptationCompletionTokens:
				promptId === PROMPT_ID.webAdaptation ? usage.completionTokens : 0,
			webAdaptationTotalTokens:
				promptId === PROMPT_ID.webAdaptation ? usage.totalTokens : 0,
			chars: payloadChars(textPayload),
			models: {
				[target.modelId]: buildModelUsageDelta(target, usage, { generationMs }),
			},
		});
		return {
			result: outputs.at(-1),
			tokens: usage.totalTokens,
			reasoning,
			outputIndices,
			outputCorrupted,
		};
	};

	const runLLMStream = (
		target: ResolvedLLMTarget,
		prompt: CompiledPrompt,
		textPayload: TranslatePayload,
		ctx: TranslateContext,
		srcLang: string,
		dstLang: string,
		signal?: AbortSignal,
		maxRetries?: number,
	): StreamRunner => {
		return async () => {
			await applyDebugLatency();
			signal?.throwIfAborted();

			const { serviceId, service, model } = target;
			const client = ensureLLMClient(serviceId, service);
			const promptCtx = buildContextWithTranslateParams(
				ctx,
				{ src: srcLang, dst: dstLang },
				textPayload,
			);
			const outputs: unknown[] = [];
			promptCtx.output = outputs;
			const conversation = initializeConversation(prompt, promptCtx);
			const usage = {
				promptTokens: 0,
				completionTokens: 0,
				totalTokens: 0,
				cachedTokens: 0,
			};
			// Time spent in the non-streaming prelude steps, added to the
			// streaming window when the final step reports its TPS.
			let preludeMs = 0;
			const lastIndex = prompt.steps.length - 1;
			for (let index = 0; index < lastIndex; index++) {
				const step = prompt.steps[index];
				conversation.push({
					role: "user",
					content: tokensToString(promptCtx, step.messageTokens),
				});
				const request = createChatRequest(
					model,
					snapshotConversation(conversation),
					target.thinkingBudget,
					maxRetries !== undefined ? { maxRetries } : undefined,
				);
				const latestMessage = conversation.at(-1);
				traceLlms("request", {
					service: service.name,
					model: model.name,
					step: index + 1,
					stream: false,
					snippet:
						typeof latestMessage?.content === "string"
							? preview(latestMessage.content)
							: undefined,
				});
				try {
					const schema = isStructuredOutput(step.output)
						? (step.output.schema as JSONSchema)
						: undefined;
					const startedAt = performance.now();
					const response = await client.chat(request, schema, signal);
					preludeMs += performance.now() - startedAt;
					usage.promptTokens += response.usage?.promptTokens ?? 0;
					usage.completionTokens += response.usage?.completionTokens ?? 0;
					usage.totalTokens +=
						response.usage?.totalTokens ?? response.usage?.promptTokens ?? 0;
					usage.cachedTokens += response.usage?.cachedTokens ?? 0;
					const output = normalizeLLMStepOutput(
						step,
						stripThinkingTags(response.output),
					);
					outputs.push(output);
					conversation.push({
						role: "assistant",
						content: response.content ?? toStreamChunk(output),
					});
					traceLlms("response", {
						service: service.name,
						model: model.name,
						step: index + 1,
						stream: false,
						snippet:
							typeof output === "string"
								? preview(output)
								: Array.isArray(output)
									? `array(${output.length})`
									: typeof output,
					});
				} catch (error) {
					if (error instanceof Error && error.name === "AbortError") {
						throw error;
					}
					throw convertFromLLMError(error);
				}
			}
			const finalStep = prompt.steps.at(-1);
			if (!finalStep) {
				throw createTranslateError(
					TranslateErrorType.VALIDATION_ERROR,
					"No steps available in the prompt. This should not happen.",
				);
			}
			conversation.push({
				role: "user",
				content: tokensToString(promptCtx, finalStep.messageTokens),
			});
			const request = createChatRequest(
				model,
				snapshotConversation(conversation),
				target.thinkingBudget,
				{
					stream: true,
					...(maxRetries !== undefined ? { maxRetries } : {}),
				},
			);
			const latestPrompt = conversation.at(-1);
			traceLlms("request", {
				service: service.name,
				model: model.name,
				step: prompt.steps.length,
				stream: true,
				snippet:
					typeof latestPrompt?.content === "string"
						? preview(latestPrompt.content)
						: undefined,
			});

			const finalSchema = isStructuredOutput(finalStep.output)
				? (finalStep.output.schema as JSONSchema)
				: undefined;
			const {
				promise: completion,
				resolve: resolveCompletion,
				reject: rejectCompletion,
			} = Promise.withResolvers<number>();
			const source = client.chatStream(request, finalSchema, signal);
			const thinkingFilter = createThinkingFilter();
			// The request is issued by the first `next()`, so timing starts there
			// rather than when the generator object was created.
			let streamStartedAt = 0;
			let firstTokenAt = 0;
			return {
				iterator: (async function* () {
					try {
						while (true) {
							if (streamStartedAt === 0) streamStartedAt = performance.now();
							const next = await source.next();
							if (next.done) {
								const tail = thinkingFilter.flush();
								if (tail) {
									if (firstTokenAt === 0) firstTokenAt = performance.now();
									yield { content: tail };
								}
								if (next.value?.reasoning) {
									yield { reasoning: next.value.reasoning };
								}
								const endedAt = performance.now();
								traceLlms("response", {
									service: service.name,
									model: model.name,
									stream: true,
									tokens: next.value?.usage?.completionTokens ?? 0,
									reasoningChars: next.value?.reasoning?.length ?? 0,
								});
								usage.promptTokens += next.value?.usage?.promptTokens ?? 0;
								usage.completionTokens +=
									next.value?.usage?.completionTokens ?? 0;
								usage.totalTokens +=
									next.value?.usage?.totalTokens ??
									next.value?.usage?.promptTokens ??
									0;
								usage.cachedTokens += next.value?.usage?.cachedTokens ?? 0;
								recordTranslationStats({
									llmRequests: 1,
									promptTokens: usage.promptTokens,
									completionTokens: usage.completionTokens,
									totalTokens: usage.totalTokens,
									cachedTokens: usage.cachedTokens,
									chars: payloadChars(textPayload),
									models: {
										[target.modelId]: buildModelUsageDelta(target, usage, {
											generationMs:
												preludeMs +
												(firstTokenAt > 0
													? endedAt - firstTokenAt
													: endedAt - streamStartedAt),
											ttftMs:
												firstTokenAt > 0
													? firstTokenAt - streamStartedAt
													: undefined,
										}),
									},
								});
								resolveCompletion(usage.totalTokens);
								return;
							}
							const chunk = next.value;
							if (!chunk) continue;
							const filteredContent = chunk.content
								? thinkingFilter.process(chunk.content)
								: undefined;
							if (filteredContent || chunk.reasoning) {
								if (firstTokenAt === 0) firstTokenAt = performance.now();
								yield {
									...(filteredContent ? { content: filteredContent } : {}),
									...(chunk.reasoning ? { reasoning: chunk.reasoning } : {}),
								};
							}
						}
					} catch (error) {
						rejectCompletion(
							isAbortError(error, signal) ? error : convertFromLLMError(error),
						);
						throw error;
					} finally {
						// On early return, the queue releases the slot without
						// treating the cancelled stream as a successful probe.
						await source.return({});
					}
				})(),
				completion,
			};
		};
	};

	/**
	 * Resolve the effective source language when srcLang is "auto".
	 * Uses a fast local detector to identify the language; if detection
	 * is unavailable or the result equals the target language, returns
	 * skip=true so the caller can short-circuit. Summaries are exempt:
	 * the same language can still be summarized.
	 */
	const resolveAutoSrcLang = async (
		text: string,
		srcLang: string,
		dstLang: string,
		promptId: string,
	): Promise<{ srcLang: string; skip: boolean }> => {
		if (srcLang !== "auto") return { srcLang, skip: false };
		const detected = await detectSourceLanguage(text);
		if (!detected) return { srcLang: "auto", skip: false };
		if (
			shouldSkipSameLanguage(promptId) &&
			areLanguagesSame(detected, dstLang)
		) {
			return { srcLang: detected, skip: true };
		}
		return { srcLang: detected, skip: false };
	};

	/**
	 * A batch that was detected as same-language and must not be translated.
	 */
	type SkippedUnary = {
		skip: true;
		payload: TranslatePayload;
	};

	/**
	 * A unary request whose target, source language and cache contents are
	 * already resolved.
	 *
	 * Split out of `executeUnary` so `unary()` can read the cache *before*
	 * entering the model queue. A cache hit spends no tokens and no concurrency,
	 * so making it buy either from the queue is what stalls a page that has
	 * already been translated. Both shapes share these helpers, so the cache keys
	 * are computed in exactly one place.
	 */
	type ResolvedUnary = {
		skip?: undefined;
		payload: TranslatePayload;
		target: ServiceTarget;
		compiled: CompiledPrompt | undefined;
		expectsArray: boolean;
		payloadArray: string[] | undefined;

		effectiveSrcLang: string;
		cacheKey: ArrayBuffer | undefined;
		thinCacheState: ThinCacheState | undefined;
		/** The whole-batch entry, for requests that do not use the thin cache. */
		cached: CachedValue | undefined;
	};

	type PreparedUnary = SkippedUnary | ResolvedUnary;
	type UnaryPreparationOptions = {
		recordHits?: boolean;
		skipWholeBatchCache?: boolean;
		skipSourceLanguageDetection?: boolean;
	};

	const prepareUnary = async (
		ctx: TranslateContext,
		options: TranslateOptions,
		text: string | string[] | undefined,
		{
			recordHits = true,
			skipWholeBatchCache = false,
			skipSourceLanguageDetection = false,
		}: UnaryPreparationOptions = {},
	): Promise<PreparedUnary> => {
		const modelId = options.modelId;
		const promptId = options.promptId;
		if (!promptId) {
			throw createTranslateError(
				TranslateErrorType.INVALID_PROMPT,
				"Prompt ID is required",
			);
		}
		const target = resolveTarget(modelId, options.thinkingBudget);
		const payload = text ?? "";
		const expectsArray = Array.isArray(payload);
		const compiled = target.kind === "llm" ? getPrompt(promptId) : undefined;
		const payloadArray = Array.isArray(payload) ? payload : undefined;
		const supportsThinCache =
			Boolean(options.thinCache) &&
			!!payloadArray &&
			(target.kind === "traditional" ||
				(target.kind === "llm" && compiled?.input === "stringArray"));

		let effectiveSrcLang = options.srcLang;
		if (effectiveSrcLang === "auto" && !skipSourceLanguageDetection) {
			// Sample the whole batch, not just its first segment. A 20-50 character
			// headline is a coin flip for the n-gram detector (a batch of real HN
			// titles had one entry detected as Polish and another only correct at
			// 0.08 confidence), while the same text joined with its batchmates
			// carries hundreds of characters of signal and was right every time.
			// The detector is local and costs ~0.3ms for 500 characters, which is
			// noise next to an LLM round trip, so this is free.
			const sample = Array.isArray(payload)
				? payload
						.filter((entry) => entry.length > 0)
						.join(" ")
						.slice(0, 512)
				: payload;
			if (typeof sample === "string" && sample.length > 0) {
				const resolved = await resolveAutoSrcLang(
					sample,
					options.srcLang,
					options.dstLang,
					promptId,
				);
				if (resolved.skip) {
					return {
						skip: true,
						payload,
					};
				}
				if (target.kind === "llm") {
					effectiveSrcLang = resolved.srcLang;
				}
			}
		}

		let cacheKey: ArrayBuffer | undefined;
		let thinCacheState: ThinCacheState | undefined;
		let cached: CachedValue | undefined;

		debugLog("unary/start", {
			modelId,
			promptId,
			payloadType: Array.isArray(text) ? "array" : typeof text,
			payloadSize: Array.isArray(text)
				? text.length
				: typeof text === "string"
					? text.length
					: 0,
		});

		if (supportsThinCache && payloadArray) {
			const entryKeys = await Promise.all(
				payloadArray.map((entry) =>
					computeCacheKey(
						promptId,
						modelId,
						entry,
						ctx,
						effectiveSrcLang,
						options.dstLang,
						target.kind === "llm" ? target.thinkingBudget : undefined,
					),
				),
			);
			const cacheState: ThinCacheState = {
				keys: entryKeys,
				values: new Array<string | undefined>(payloadArray.length).fill(
					undefined,
				),
				missing: [],
			};
			thinCacheState = cacheState;
			if (options.cleanCache) {
				await Promise.all(entryKeys.map((key) => resultCache.del(key)));
				cacheState.missing = payloadArray.map((_, index) => index);
			} else {
				const cachedEntries = settings.debug.disableCache
					? entryKeys.map(() => undefined)
					: await resultCache.getMany(entryKeys);
				let hitEntries = 0;
				let hitChars = 0;
				cachedEntries.forEach((entry, index) => {
					if (entry && typeof entry.output === "string") {
						cacheState.values[index] = entry.output;
						hitEntries++;
						hitChars += payloadChars(payloadArray[index]);
					} else {
						cacheState.missing.push(index);
					}
				});
				// Count the hit per entry, not per batch: a batch where 12 of 13
				// segments came from the cache saved 12 translations, and the
				// statistics have to say so — otherwise a partly cached page
				// reports zero hits and the hit rate looks far worse than it is.
				if (recordHits && hitEntries > 0) {
					recordTranslationStats({ cacheHits: hitEntries, chars: hitChars });
				}
			}
		} else if (!skipWholeBatchCache && !isCacheDisabledForPrompt(promptId)) {
			cacheKey = await computeCacheKey(
				promptId,
				modelId,
				text,
				ctx,
				effectiveSrcLang,
				options.dstLang,
				target.kind === "llm" ? target.thinkingBudget : undefined,
			);
			if (options.cleanCache) await resultCache.del(cacheKey);
			else cached = await getCacheEntry(cacheKey);
		}

		return {
			skip: undefined,
			payload,
			target,
			compiled,
			expectsArray,
			payloadArray,
			effectiveSrcLang,
			cacheKey,
			thinCacheState,
			cached,
		};
	};

	/**
	 * The response for a batch that is entirely cached, or undefined when any
	 * position still has to be translated. Reads nothing — everything comes from
	 * the prepared request — so a hit needs no quota from the model queue.
	 */
	const cachedUnaryResponse = async (
		options: TranslateOptions,
		state: ResolvedUnary,
	): Promise<TranslationResponse<unknown> | undefined> => {
		const { payload, thinCacheState, cached } = state;
		const promptId = options.promptId;
		if (thinCacheState) {
			if (thinCacheState.missing.length > 0) return undefined;
			const cachedValues = thinCacheState.values.slice() as string[];
			await applyDebugLatency();
			debugLog("unary/cache-hit", {
				modelId: options.modelId,
				promptId,
				type: "thin",
				entries: cachedValues.length,
			});
			return createTranslationResponse(payload, cachedValues, promptId);
		}
		if (!cached) return undefined;
		await applyDebugLatency();
		debugLog("unary/cache-hit", {
			modelId: options.modelId,
			promptId,
			type: "full",
		});
		recordTranslationStats({
			cacheHits: savedEntryCount(cached.output),
			chars: payloadChars(payload),
		});
		return createTranslationResponse(payload, cached.output, promptId, {
			reasoning: cached.reasoning,
		});
	};

	const skippedUnaryResponse = (
		payload: TranslatePayload,
		promptId: string,
	): TranslationResponse<unknown> =>
		createTranslationResponse(
			payload,
			Array.isArray(payload) ? payload.map(() => "") : "",
			promptId,
			{ skipped: skippedForPayload(payload) },
		);

	const executeUnary = async (
		ctx: TranslateContext,
		options: TranslateOptions,
		text: string | string[] | undefined,
		signal?: AbortSignal,
		/** Reuse a cache state the caller already read, instead of reading it again. */
		prepared?: PreparedUnary,
		execOptions?: UnaryPreparationOptions & { maxRetries?: number },
		// biome-ignore lint/suspicious/noExplicitAny: result can be any type
	): Promise<UnaryResult<any>> => {
		const promptId = options.promptId;
		if (!promptId) {
			throw createTranslateError(
				TranslateErrorType.INVALID_PROMPT,
				"Prompt ID is required",
			);
		}
		const state =
			prepared ?? (await prepareUnary(ctx, options, text, execOptions));
		if (state.skip) {
			return {
				value: skippedUnaryResponse(state.payload, promptId),
				completionTokens: 0,
			};
		}
		// Only reachable for a prepared request that was partly cached: the
		// values already read are reused, the missing ones are translated below.
		const served = await cachedUnaryResponse(options, state);
		if (served) {
			return { value: served, completionTokens: 0 };
		}

		const modelId = options.modelId;
		const {
			target,
			compiled,
			payload,
			expectsArray,
			payloadArray,
			effectiveSrcLang,
			cacheKey,
			thinCacheState,
		} = state;

		const executionPayload =
			thinCacheState && payloadArray
				? thinCacheState.missing.map((index) => payloadArray[index])
				: payload;
		const normalizedPayload =
			target.kind === "llm" && compiled
				? normalizePromptInput(compiled, executionPayload)
				: Array.isArray(executionPayload)
					? executionPayload
					: executionPayload;
		let translationResult: unknown;
		let completionTokens = 0;
		let reasoning: string | undefined;
		let outputIndices: (number | undefined)[] | undefined;
		let outputCorrupted: boolean[] | undefined;

		if (target.kind === "traditional") {
			const texts = toTextArray(
				Array.isArray(normalizedPayload)
					? normalizedPayload
					: [normalizedPayload],
			);
			if (texts.length === 0) {
				return {
					value: createTranslationResponse(
						payload,
						expectsArray ? [] : "",
						promptId,
					),
					completionTokens: 0,
				};
			}
			const traditionalResult = await runTraditional(
				target.service,
				texts,
				effectiveSrcLang,
				options.dstLang,
				signal,
			);
			translationResult = traditionalResult.result;
			completionTokens = traditionalResult.tokens;
		} else {
			const compiledPrompt = compiled ?? getPrompt(promptId);
			const llmResult = await runLLMSteps(
				target,
				compiledPrompt,
				normalizedPayload,
				ctx,
				effectiveSrcLang,
				options.dstLang,
				promptId,
				signal,
				execOptions?.maxRetries,
			);
			translationResult = llmResult.result;
			completionTokens = llmResult.tokens;
			reasoning = llmResult.reasoning;
			outputIndices = llmResult.outputIndices;
			outputCorrupted = llmResult.outputCorrupted;
		}

		let finalValue = translationResult;
		let itemErrors: (string | undefined)[] | undefined;
		const toSegments = (
			texts: unknown[],
			indices?: (number | undefined)[],
			corrupted?: boolean[],
		): DetailedSegment[] =>
			texts.map((text, i) => ({
				text: String(text),
				index: indices?.[i],
				...(corrupted?.[i] ? { corrupted: true } : {}),
			}));
		if (thinCacheState && payloadArray) {
			if (!Array.isArray(translationResult)) {
				throw createTranslateError(
					TranslateErrorType.VALIDATION_ERROR,
					"Thin cache requires translation results to be arrays.",
				);
			}
			const executionItems = Array.isArray(executionPayload)
				? executionPayload
				: [executionPayload];
			const expected = thinCacheState.missing.length;
			let { values, missing } = alignSegments(
				toSegments(translationResult, outputIndices, outputCorrupted),
				expected,
			);
			if (missing.length > 0) {
				// One recovery round: re-request only the positions that failed to
				// align, then map the sub-batch back onto the original positions.
				debugLog("unary/recover", {
					modelId,
					promptId,
					expected,
					received: expected - missing.length,
				});
				const retryItems = missing.map((pos) => executionItems[pos]);
				let retryResult: unknown;
				let retryIndices: (number | undefined)[] | undefined;
				let retryCorrupted: boolean[] | undefined;
				if (target.kind === "traditional") {
					const retried = await runTraditional(
						target.service,
						retryItems,
						effectiveSrcLang,
						options.dstLang,
						signal,
					);
					retryResult = retried.result;
					completionTokens += retried.tokens;
				} else {
					const retried = await runLLMSteps(
						target,
						compiled ?? getPrompt(promptId),
						compiled ? normalizePromptInput(compiled, retryItems) : retryItems,
						ctx,
						effectiveSrcLang,
						options.dstLang,
						promptId,
						signal,
						execOptions?.maxRetries,
					);
					retryResult = retried.result;
					retryIndices = retried.outputIndices;
					retryCorrupted = retried.outputCorrupted;
					completionTokens += retried.tokens;
					reasoning = appendReasoningContent(reasoning, retried.reasoning);
				}
				if (Array.isArray(retryResult)) {
					const sub = alignSegments(
						toSegments(retryResult, retryIndices, retryCorrupted),
						retryItems.length,
					);
					sub.values.forEach((value, subPos) => {
						if (value !== undefined) values[missing[subPos]] = value;
					});
					missing = missing.filter(
						(_, subPos) => sub.values[subPos] === undefined,
					);
				}
			}
			// Cache every aligned entry in one batch write, even when some
			// positions are still missing: the next retry then only re-requests
			// those positions instead of the whole batch.
			const toWrite: { key: ArrayBuffer; value: CachedValue }[] = [];
			thinCacheState.missing.forEach((origIndex, pos) => {
				const value = values[pos];
				if (value !== undefined) {
					toWrite.push({
						key: thinCacheState.keys[origIndex],
						value: { output: value },
					});
				}
			});
			await setCacheEntries(toWrite);
			const merged = thinCacheState.values.slice();
			thinCacheState.missing.forEach((origIndex, pos) => {
				if (values[pos] !== undefined) {
					merged[origIndex] = values[pos] as string;
				}
			});
			if (missing.length > 0) {
				const errorMessage = `Expected ${expected} translations, but got ${expected - missing.length}`;
				if (merged.every((entry) => entry === undefined)) {
					throw createTranslateError(
						TranslateErrorType.VALIDATION_ERROR,
						errorMessage,
					);
				}
				// Preserve every aligned or cached segment instead of failing the
				// entire batch when only a subset of positions failed to align.
				itemErrors = merged.map((entry) =>
					entry === undefined ? errorMessage : undefined,
				);
				finalValue = merged.map((entry) => entry ?? "");
			} else {
				finalValue = merged as string[];
			}
		} else if (
			payloadArray &&
			Array.isArray(translationResult) &&
			outputIndices
		) {
			// No thin cache: only swap in the aligned result when every position
			// resolved; otherwise keep the raw result and let the caller's
			// length check report the tail as errors.
			const aligned = alignSegments(
				toSegments(translationResult, outputIndices, outputCorrupted),
				payloadArray.length,
			);
			if (aligned.missing.length === 0) finalValue = aligned.values;
		}

		if (cacheKey) {
			await setCacheEntry(cacheKey, {
				output: finalValue,
				reasoning,
			});
		}
		await applyDebugLatency();
		debugLog("unary/complete", {
			modelId,
			promptId,
			stream: false,
			completionTokens,
			reasoning: Boolean(reasoning),
		});
		return {
			value: createTranslationResponse(payload, finalValue, promptId, {
				reasoning,
				errors: itemErrors,
			}),
			completionTokens,
		};
	};

	const runUnaryOnce = async (
		ctx: TranslateContext,
		options: TranslateOptions,
		payload: TranslatePayload,
		signal?: AbortSignal,
		prepared?: PreparedUnary,
		{
			hasFallback = false,
			...preparation
		}: UnaryPreparationOptions & { hasFallback?: boolean } = {},
	): Promise<TranslationResponse<unknown>> => {
		const resolvedPrepared =
			prepared ??
			(options.cleanCache
				? undefined
				: await prepareUnary(ctx, options, payload, preparation));
		if (resolvedPrepared) {
			if (resolvedPrepared.skip) {
				return skippedUnaryResponse(resolvedPrepared.payload, options.promptId);
			}
			const served = await cachedUnaryResponse(options, resolvedPrepared);
			if (served) return served;
		}

		const target = resolveTarget(options.modelId, options.thinkingBudget);
		const prompt =
			target.kind === "llm" ? getPrompt(options.promptId) : undefined;
		const estimationPayload =
			resolvedPrepared &&
			!resolvedPrepared.skip &&
			resolvedPrepared.thinCacheState &&
			resolvedPrepared.payloadArray
				? resolvedPrepared.thinCacheState.missing.map(
						(index) => resolvedPrepared.payloadArray?.[index] ?? "",
					)
				: payload;
		const normalized = prompt
			? normalizePromptInput(prompt, estimationPayload)
			: (estimationPayload ?? "");
		const queueConfig = getQueueConfig(options.modelId);
		// Clamp estimated tokens to the bucket capacity so an oversized batch
		// or page snapshot never starves the queue indefinitely.
		const estimated = Math.min(
			estimateTokens(normalized),
			queueConfig.tokensPerMinute,
		);
		trackModelConnection(options.modelId);
		const queue = queueHub.queue(options.modelId);
		return queue.enqueueUnary(
			() =>
				executeUnary(ctx, options, payload, signal, resolvedPrepared, {
					...preparation,
					maxRetries: hasFallback ? 0 : undefined,
				}),
			estimated,
			signal,
			hasFallback ? { hasFallback: true } : undefined,
		);
	};

	const mergePartialThinCacheFallback = (
		payloadArray: string[],
		thinCacheState: ThinCacheState,
		fallbackResp: TranslationResponse<unknown>,
		promptId: string,
	): TranslationResponse<unknown> => {
		const mergedOutput = thinCacheState.values.slice();
		const fallbackOutputs = Array.isArray(fallbackResp.output)
			? fallbackResp.output
			: [fallbackResp.output];
		const fallbackSkipped = Array.isArray(fallbackResp.skipped)
			? fallbackResp.skipped
			: thinCacheState.missing.map(() => fallbackResp.skipped === true);
		let mergedErrors: (string | undefined)[] | undefined;
		const setItemError = (origIndex: number, message: string) => {
			mergedErrors ??= new Array<string | undefined>(payloadArray.length).fill(
				undefined,
			);
			mergedErrors[origIndex] = message;
		};

		thinCacheState.missing.forEach((origIndex, pos) => {
			const itemError = fallbackResp.errors?.[pos];
			if (itemError) {
				mergedOutput[origIndex] = "";
				setItemError(origIndex, itemError);
				return;
			}
			if (fallbackOutputs[pos] === undefined) {
				mergedOutput[origIndex] = "";
				setItemError(
					origIndex,
					`Expected ${thinCacheState.missing.length} translations, but got ${fallbackOutputs.length}`,
				);
				return;
			}
			mergedOutput[origIndex] = String(fallbackOutputs[pos]);
		});

		const defaultSkipped = getIdenticalTranslationSkipped(
			payloadArray,
			mergedOutput,
			promptId,
			mergedErrors,
		);
		const mergedSkipped = Array.isArray(defaultSkipped)
			? defaultSkipped.slice()
			: payloadArray.map(() => defaultSkipped === true);
		thinCacheState.missing.forEach((origIndex, pos) => {
			if (mergedErrors?.[origIndex]) {
				mergedSkipped[origIndex] = false;
			} else if (fallbackSkipped[pos] !== undefined) {
				mergedSkipped[origIndex] = fallbackSkipped[pos] === true;
			}
		});

		return createTranslationResponse(payloadArray, mergedOutput, promptId, {
			reasoning: fallbackResp.reasoning,
			skipped: mergedSkipped,
			errors: mergedErrors,
		});
	};

	const errorMessageFromUnknown = (error: unknown): string => {
		if (
			typeof error === "object" &&
			error !== null &&
			"message" in error &&
			typeof (error as { message?: unknown }).message === "string" &&
			(error as { message: string }).message.trim()
		) {
			return (error as { message: string }).message;
		}
		if (error instanceof Error && error.message) {
			return error.message;
		}
		return "Translation failed";
	};

	const runFallbackUnary = async (
		ctx: TranslateContext,
		primaryOptions: TranslateOptions,
		fallbackOptions: TranslateOptions,
		payload: TranslatePayload,
		prepared: PreparedUnary | undefined,
		signal?: AbortSignal,
	): Promise<TranslationResponse<unknown>> => {
		// Forced re-translations that bypassed the primary queue before running
		// `executeUnary` still need to invalidate primary's stale cache so a
		// recovered primary does not later serve pre-retry output.
		if (
			primaryOptions.cleanCache &&
			!prepared &&
			tryResolveTarget(primaryOptions.modelId, primaryOptions.thinkingBudget)
		) {
			try {
				await prepareUnary(ctx, primaryOptions, payload, { recordHits: false });
			} catch {
				// Best effort only; do not block fallback execution.
			}
		}

		const partialPrimaryThin =
			prepared &&
			!prepared.skip &&
			prepared.thinCacheState &&
			prepared.payloadArray &&
			prepared.thinCacheState.missing.length < prepared.payloadArray.length
				? {
						payloadArray: prepared.payloadArray,
						thinCacheState: prepared.thinCacheState,
					}
				: undefined;
		const targetPayload: TranslatePayload = partialPrimaryThin
			? partialPrimaryThin.thinCacheState.missing.map(
					(index) => partialPrimaryThin.payloadArray[index] ?? "",
				)
			: payload;

		const fallbackTarget = resolveTarget(
			fallbackOptions.modelId,
			fallbackOptions.thinkingBudget,
		);
		const fallbackCompiled =
			fallbackTarget.kind === "llm"
				? getPrompt(fallbackOptions.promptId)
				: undefined;

		// Run batch-level source language detection once so sub-batches never
		// diverge on skip decisions or cache keys.
		let resolvedBatchSrcLang: string | undefined;
		if (primaryOptions.srcLang === "auto") {
			if (prepared && !prepared.skip && prepared.effectiveSrcLang !== "auto") {
				resolvedBatchSrcLang = prepared.effectiveSrcLang;
			} else {
				const sample = Array.isArray(payload)
					? payload
							.filter((entry) => entry.length > 0)
							.join(" ")
							.slice(0, 512)
					: payload;
				if (typeof sample === "string" && sample.length > 0) {
					const detected = await resolveAutoSrcLang(
						sample,
						primaryOptions.srcLang,
						primaryOptions.dstLang,
						primaryOptions.promptId,
					);
					if (detected.skip) {
						return skippedUnaryResponse(payload, primaryOptions.promptId);
					}
					if (detected.srcLang !== "auto") {
						resolvedBatchSrcLang = detected.srcLang;
					}
				}
			}
		}

		const effectiveFallbackOptions: TranslateOptions =
			fallbackTarget.kind === "llm" && resolvedBatchSrcLang
				? { ...fallbackOptions, srcLang: resolvedBatchSrcLang }
				: fallbackOptions;
		// Traditional providers still receive "auto", but local skip decisions
		// for the original payload also apply to its fallback sub-batches.
		const preparation = { skipSourceLanguageDetection: true };

		const wrapResult = (
			fallbackResp: TranslationResponse<unknown>,
		): TranslationResponse<unknown> =>
			partialPrimaryThin?.payloadArray && partialPrimaryThin.thinCacheState
				? mergePartialThinCacheFallback(
						partialPrimaryThin.payloadArray,
						partialPrimaryThin.thinCacheState,
						fallbackResp,
						primaryOptions.promptId,
					)
				: fallbackResp;

		const canSubBatch =
			Array.isArray(targetPayload) &&
			targetPayload.length > 1 &&
			(fallbackTarget.kind === "traditional" ||
				(fallbackTarget.kind === "llm" &&
					fallbackCompiled?.input === "stringArray"));

		if (!canSubBatch) {
			const fallbackResp = await runUnaryOnce(
				ctx,
				effectiveFallbackOptions,
				targetPayload,
				signal,
				undefined,
				preparation,
			);
			return wrapResult(fallbackResp);
		}

		const targetTexts = targetPayload;
		const fallbackPrepared = await prepareUnary(
			ctx,
			effectiveFallbackOptions,
			targetTexts,
			preparation,
		);
		if (fallbackPrepared.skip) {
			return wrapResult(
				skippedUnaryResponse(targetTexts, effectiveFallbackOptions.promptId),
			);
		}
		const fallbackCached = await cachedUnaryResponse(
			effectiveFallbackOptions,
			fallbackPrepared,
		);
		if (fallbackCached) {
			return wrapResult(fallbackCached);
		}

		const missingIndices = fallbackPrepared.thinCacheState
			? fallbackPrepared.thinCacheState.missing
			: targetTexts.map((_, index) => index);
		const fallbackLimits = getQueueConfig(effectiveFallbackOptions.modelId);
		const groups = splitIndicesByQueueLimits(
			targetTexts,
			missingIndices,
			fallbackLimits,
		);

		if (groups.length <= 1) {
			const fallbackResp = await runUnaryOnce(
				ctx,
				effectiveFallbackOptions,
				targetTexts,
				signal,
				fallbackPrepared,
			);
			return wrapResult(fallbackResp);
		}

		// Clean cache was already applied once by `fallbackPrepared`; sub-batches
		// skip whole-batch caching when thinCache is off so the outer merged result
		// owns the original whole-batch cache key.
		const subOptions: TranslateOptions = {
			...effectiveFallbackOptions,
			cleanCache: false,
		};
		const useThinCache = Boolean(fallbackPrepared.thinCacheState);

		// Dispatch sub-batches before acquiring any queue slot so concurrency=1
		// on the fallback queue can never deadlock.
		const settled = await Promise.allSettled(
			groups.map(async (group) => {
				signal?.throwIfAborted();
				const subTexts = group.map((index) => targetTexts[index] ?? "");
				const resp = await runUnaryOnce(
					ctx,
					subOptions,
					subTexts,
					signal,
					undefined,
					{ ...preparation, skipWholeBatchCache: !useThinCache },
				);
				return { group, resp };
			}),
		);

		if (signal?.aborted) {
			throw signal.reason ?? new DOMException("Aborted", "AbortError");
		}
		for (const entry of settled) {
			if (entry.status === "rejected" && isAbortError(entry.reason, signal)) {
				throw entry.reason;
			}
		}

		const allRejected = settled.every((entry) => entry.status === "rejected");
		if (allRejected) {
			const firstFailure = settled.find(
				(entry): entry is PromiseRejectedResult => entry.status === "rejected",
			);
			throw firstFailure?.reason;
		}

		const mergedOutput: (string | undefined)[] = fallbackPrepared.thinCacheState
			? fallbackPrepared.thinCacheState.values.slice()
			: new Array<string | undefined>(targetTexts.length).fill(undefined);
		const explicitSkipped = new Array<boolean | undefined>(
			targetTexts.length,
		).fill(undefined);
		let mergedErrors: (string | undefined)[] | undefined;
		const setMergedError = (origIndex: number, message: string) => {
			mergedErrors ??= new Array<string | undefined>(targetTexts.length).fill(
				undefined,
			);
			mergedErrors[origIndex] = message;
		};
		const reasoningParts: string[] = [];

		settled.forEach((entry, groupIdx) => {
			const group = groups[groupIdx];
			if (entry.status === "rejected") {
				const message = errorMessageFromUnknown(entry.reason);
				for (const origIndex of group) {
					mergedOutput[origIndex] = "";
					setMergedError(origIndex, message);
				}
				return;
			}
			const { resp } = entry.value;
			const subOutputs = Array.isArray(resp.output)
				? resp.output
				: [resp.output];
			const subSkipped = Array.isArray(resp.skipped)
				? resp.skipped
				: group.map(() => resp.skipped === true);
			group.forEach((origIndex, pos) => {
				const itemError = resp.errors?.[pos];
				if (itemError) {
					mergedOutput[origIndex] = "";
					setMergedError(origIndex, itemError);
					return;
				}
				if (subOutputs[pos] === undefined) {
					mergedOutput[origIndex] = "";
					setMergedError(
						origIndex,
						`Expected ${group.length} translations, but got ${subOutputs.length}`,
					);
					return;
				}
				mergedOutput[origIndex] = String(subOutputs[pos]);
				explicitSkipped[origIndex] = subSkipped[pos] === true;
			});
			if (resp.reasoning) {
				reasoningParts.push(resp.reasoning);
			}
		});

		const finalOutput = mergedOutput.map((value) => value ?? "");
		const finalReasoning =
			reasoningParts.length > 0 ? reasoningParts.join("\n\n") : undefined;
		const defaultSkipped = getIdenticalTranslationSkipped(
			targetTexts,
			finalOutput,
			effectiveFallbackOptions.promptId,
			mergedErrors,
		);
		const finalSkipped = Array.isArray(defaultSkipped)
			? defaultSkipped.slice()
			: targetTexts.map(() => defaultSkipped === true);
		explicitSkipped.forEach((flag, index) => {
			if (mergedErrors?.[index]) {
				finalSkipped[index] = false;
			} else if (flag !== undefined) {
				finalSkipped[index] = flag;
			}
		});

		if (!useThinCache && !mergedErrors && fallbackPrepared.cacheKey) {
			await setCacheEntry(fallbackPrepared.cacheKey, {
				output: finalOutput,
				reasoning: finalReasoning,
			});
		}

		const mergedResponse = createTranslationResponse(
			targetTexts,
			finalOutput,
			effectiveFallbackOptions.promptId,
			{
				reasoning: finalReasoning,
				skipped: finalSkipped,
				errors: mergedErrors,
			},
		);
		return wrapResult(mergedResponse);
	};

	async function* runStreamOnce(
		ctx: TranslateContext,
		options: TranslateOptions,
		payload: TranslatePayload,
		rawText: string | string[] | undefined,
		detectedSrcLang: string | undefined,
		signal?: AbortSignal,
		hasFallback = false,
	): AsyncGenerator<TranslationStreamChunk, void, unknown> {
		const modelId = options.modelId;
		const promptId = options.promptId;
		const target = resolveTarget(modelId, options.thinkingBudget);
		const compiledPrompt =
			target.kind === "llm" ? getPrompt(promptId) : undefined;
		const normalized =
			target.kind === "llm" && compiledPrompt
				? normalizePromptInput(compiledPrompt, payload)
				: payload;

		debugLog("stream/start", {
			modelId,
			promptId,
			cleanCache: Boolean(options.cleanCache),
		});

		const effectiveSrcLang =
			target.kind === "llm" && detectedSrcLang
				? detectedSrcLang
				: options.srcLang;

		// Argument order must match `computeCacheKey(promptId, modelId, ...)`
		// so stream results share keys with the unary/thin-cache paths.
		const cacheKey = await computeCacheKey(
			promptId,
			modelId,
			rawText,
			ctx,
			effectiveSrcLang,
			options.dstLang,
			target.kind === "llm" ? target.thinkingBudget : undefined,
		);
		if (options.cleanCache) {
			await resultCache.del(cacheKey);
		} else {
			const cached = await getCacheEntry(cacheKey);
			const cachedValue = cached?.output;
			if (cachedValue !== undefined) {
				await applyDebugLatency();
				debugLog("stream/cache-hit", {
					modelId,
					promptId,
				});
				recordTranslationStats({
					cacheHits: savedEntryCount(cachedValue),
					chars: payloadChars(payload),
				});
				yield {
					content:
						typeof cachedValue === "string"
							? cachedValue
							: toStreamChunk(cachedValue),
				};
				if (cached?.reasoning) {
					yield { reasoning: cached.reasoning };
				}
				return;
			}
		}
		const queueConfig = getQueueConfig(modelId);
		trackModelConnection(modelId);
		const queue = queueHub.queue(modelId);
		const estimated = Math.min(
			estimateTokens(normalized),
			queueConfig.tokensPerMinute,
		);
		const finalStep = compiledPrompt?.steps.at(-1);
		let traditionalResult: string[] | undefined;
		const streamRunner =
			target.kind === "llm"
				? runLLMStream(
						target,
						compiledPrompt ?? getPrompt(promptId),
						normalized,
						ctx,
						effectiveSrcLang,
						options.dstLang,
						signal,
						hasFallback ? 0 : undefined,
					)
				: runTraditionalStream(
						target.service,
						normalized,
						effectiveSrcLang,
						options.dstLang,
						(result) => {
							traditionalResult = result;
						},
						signal,
					);
		const iterator = await queue.enqueueStream(
			streamRunner,
			estimated,
			signal,
			hasFallback ? { hasFallback: true } : undefined,
		);
		let translationAggregate = "";
		let reasoningAggregate = "";
		try {
			for await (const chunk of iterator) {
				if (!chunk) continue;
				if (chunk.content) {
					translationAggregate += chunk.content;
				}
				if (chunk.reasoning) {
					reasoningAggregate += chunk.reasoning;
				}
				yield chunk;
			}
			if (target.kind === "llm") {
				const normalizedOutput = normalizeStreamAggregate(
					finalStep,
					translationAggregate,
				);
				await setCacheEntry(cacheKey, {
					output: normalizedOutput,
					reasoning: reasoningAggregate || undefined,
				});
			} else if (traditionalResult) {
				await setCacheEntry(cacheKey, {
					output: Array.isArray(payload)
						? traditionalResult
						: traditionalResult[0],
				});
			}
			debugLog("stream/complete", {
				modelId,
				promptId,
				aggregatedSize: translationAggregate.length,
				reasoningSize: reasoningAggregate.length,
			});
		} finally {
			// Also close on an early consumer return, not just explicit aborts.
			await iterator.return(undefined);
		}
	}

	return {
		async cachedUnary(
			ctx: TranslateContext,
			options: TranslateOptions,
			text?: string | string[],
		) {
			// A miss must never generate a translation without its page context.
			// Partial hits are counted by unary() when that batch is translated.
			if (options.cleanCache) return null;
			if (
				!tryResolveTarget(options.modelId, options.thinkingBudget) &&
				resolveFallbackOptions(options)
			) {
				return null;
			}
			const prepared = await prepareUnary(ctx, options, text, {
				recordHits: false,
			});
			if (prepared.skip) {
				return skippedUnaryResponse(prepared.payload, options.promptId);
			}
			const served = await cachedUnaryResponse(options, prepared);
			if (served && prepared.thinCacheState) {
				recordTranslationStats({
					cacheHits: prepared.thinCacheState.values.length,
					chars: payloadChars(prepared.payload),
				});
			}
			return served ?? null;
		},
		async unary(
			ctx: TranslateContext,
			options: TranslateOptions,
			text?: string | string[],
			_meta?: unknown,
			signal?: AbortSignal,
		) {
			const payload = text ?? "";

			// Read the cache before entering the model queue. A hit spends no tokens
			// and no concurrency, so it must not have to buy either: otherwise a page
			// that is already translated waits for the rate limiter to refill before
			// anything renders — seconds, once a page of real requests has spent the
			// bucket. `stream()` has always short-circuited here; unary now does the
			// same. `cleanCache` is a forced re-translation, so it skips the lookup
			// (and its deletes) entirely and always goes through the queue.
			const initialHasFallback = Boolean(resolveFallbackOptions(options));
			let prepared: PreparedUnary | undefined;
			try {
				if (!options.cleanCache) {
					prepared = await prepareUnary(ctx, options, payload);
				}
				return await runUnaryOnce(ctx, options, payload, signal, prepared, {
					hasFallback: initialHasFallback,
				});
			} catch (error) {
				const fallbackOptions = resolveFallbackOptions(options);
				if (isQueueFallbackBypassError(error) && !fallbackOptions) {
					// Fallback was removed while queued; fall back to waiting on primary
					// rather than surfacing the internal bypass signal to callers.
					return runUnaryOnce(ctx, options, payload, signal, prepared, {
						hasFallback: false,
					});
				}
				if (!fallbackOptions || !shouldFallbackOnError(error, signal)) {
					throw error;
				}
				debugLog("unary/fallback", {
					from: options.modelId,
					to: fallbackOptions.modelId,
					promptId: options.promptId,
					bypassedPrimaryQueue: isQueueFallbackBypassError(error),
					error,
				});
				return runFallbackUnary(
					ctx,
					options,
					fallbackOptions,
					payload,
					prepared,
					signal,
				);
			}
		},
		stream(
			ctx: TranslateContext,
			options: TranslateOptions,
			text?: string | string[],
			_meta?: unknown,
			signal?: AbortSignal,
		) {
			const payload = text ?? "";
			const promptId = options.promptId;
			return (async function* () {
				let detectedSrcLang: string | undefined;
				if (options.srcLang === "auto") {
					const sample = Array.isArray(payload)
						? (payload.find((entry) => entry.length > 0) ?? "")
						: payload;
					if (typeof sample === "string" && sample.length > 0) {
						const resolved = await resolveAutoSrcLang(
							sample,
							options.srcLang,
							options.dstLang,
							promptId,
						);
						if (resolved.skip) {
							yield { content: "", skipped: true };
							return;
						}
						detectedSrcLang = resolved.srcLang;
					}
				}

				const initialHasFallback = Boolean(resolveFallbackOptions(options));
				let emitted = false;
				try {
					for await (const chunk of runStreamOnce(
						ctx,
						options,
						payload,
						text,
						detectedSrcLang,
						signal,
						initialHasFallback,
					)) {
						if (chunk.content || chunk.reasoning) {
							emitted = true;
						}
						yield chunk;
					}
					return;
				} catch (error) {
					const fallbackOptions = resolveFallbackOptions(options);
					if (isQueueFallbackBypassError(error) && !fallbackOptions) {
						yield* runStreamOnce(
							ctx,
							options,
							payload,
							text,
							detectedSrcLang,
							signal,
							false,
						);
						return;
					}
					if (!fallbackOptions || !shouldFallbackOnError(error, signal)) {
						throw error;
					}
					debugLog("stream/fallback", {
						from: options.modelId,
						to: fallbackOptions.modelId,
						promptId,
						emitted,
						bypassedPrimaryQueue: isQueueFallbackBypassError(error),
						error,
					});
					if (emitted) {
						yield { reset: true };
					}
					yield* runStreamOnce(
						ctx,
						fallbackOptions,
						payload,
						text,
						detectedSrcLang,
						signal,
						false,
					);
				}
			})();
		},
		async clearCache() {
			await resultCache.clear();
		},
		async cacheStats() {
			return resultCache.stats();
		},
		queueStatus(modelId: string, _meta?: unknown, signal?: AbortSignal) {
			resolveService(modelId);
			trackModelConnection(modelId);
			return queueHub.subscribe(modelId, signal);
		},
	};
};
