import OpenAI from "openai";
import {
	createTimeoutSignal,
	REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
	REQUEST_TIMEOUT_LLM_UNARY_MS,
	RequestTimeoutError,
	withIdleTimeout,
} from "../async/timeout";
import { autoStripMarkdown } from "../json-autocomplete";
import {
	getMinimaxReasoningConfig,
	getOpenAIReasoningConfig,
	getSiliconFlowReasoningConfig,
} from "./thinking";
import type {
	ChatRequest,
	ClientConfig,
	EndResponse,
	LLMClient,
	StreamChunk,
} from "./types";
import { LLMError, LLMErrorType } from "./types";

const extractReasoning = (content: object | undefined): string | undefined => {
	if (!content) return undefined;
	const KEYS = ["reasoning", "reasoning_content", "think"];
	for (const key of KEYS) {
		if (
			key in content &&
			typeof content[key as keyof typeof content] === "string"
		) {
			return content[key as keyof typeof content] as string;
		}
	}
};

export function createOpenAIClient(config: ClientConfig): LLMClient {
	const client = new OpenAI({
		apiKey: config.apiKey,
		baseURL: config.baseUrl,
		dangerouslyAllowBrowser: true,
	});

	const baseUrl = config.baseUrl ?? "";
	const isMinimax = baseUrl.includes("minimaxi.com");
	const isSiliconFlow = baseUrl.includes("siliconflow");
	const getReasoningConfig = isMinimax
		? getMinimaxReasoningConfig
		: isSiliconFlow
			? getSiliconFlowReasoningConfig
			: getOpenAIReasoningConfig;

	const handleError = (error: unknown): LLMError => {
		if (error instanceof RequestTimeoutError) {
			return new LLMError(
				LLMErrorType.NETWORK_ERROR,
				error.message,
				"openai",
				error,
			);
		}
		if (error instanceof OpenAI.APIError) {
			let type = LLMErrorType.API_ERROR;

			if (error.status === 401) {
				type = LLMErrorType.AUTHENTICATION_ERROR;
			} else if (error.status === 429) {
				type = LLMErrorType.RATE_LIMIT_ERROR;
			} else if (error.status === 400) {
				type = LLMErrorType.VALIDATION_ERROR;
			}

			return new LLMError(type, error.message, "openai", error);
		}

		if (
			error instanceof Error &&
			(error.message.includes("fetch") || error.message.includes("network"))
		) {
			return new LLMError(
				LLMErrorType.NETWORK_ERROR,
				error.message,
				"openai",
				error,
			);
		}

		return new LLMError(
			LLMErrorType.UNKNOWN_ERROR,
			error instanceof Error ? error.message : "Unknown error occurred",
			"openai",
			error,
		);
	};

	return {
		async listModels() {
			try {
				const response = await client.models.list();
				return response.data.map((model) => ({
					id: model.id,
					provider: "openai" as const,
					displayName: model.id,
				}));
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					throw error;
				}
				throw handleError(error);
			}
		},

		async chat<S, O extends S extends undefined ? string : object>(
			request: ChatRequest,
			schema?: S,
			signal?: AbortSignal,
		) {
			const timeout = createTimeoutSignal(
				signal,
				REQUEST_TIMEOUT_LLM_UNARY_MS,
				"OpenAI request",
			);
			try {
				const messages = request.messages;
				const reasoningConfig = getReasoningConfig(request.thinkingBudget);

				const requestOptions = {
					signal: timeout.signal,
					...(request.maxRetries !== undefined
						? { maxRetries: request.maxRetries }
						: {}),
				};
				const response = await client.chat.completions.create(
					{
						model: request.model,
						messages,
						temperature: request.temperature,
						max_tokens: request.maxTokens,
						top_p: request.topP,
						...(reasoningConfig.reasoningEffort && {
							reasoning_effort: reasoningConfig.reasoningEffort,
						}),
						...(typeof request.extraBody === "object" ? request.extraBody : {}),
						...(typeof reasoningConfig.extraBody === "object"
							? reasoningConfig.extraBody
							: {}),
						...(schema && {
							response_format: {
								type: "json_schema",
								json_schema: {
									name: "response",
									schema: schema,
								},
							},
						}),
					},
					requestOptions,
				);

				const message = response.choices[0]?.message;
				const content = message?.content || "";
				const output = (schema ? autoStripMarkdown(content) : content) as O;
				const reasoning = extractReasoning(message);

				return {
					output,
					content,
					reasoning,
					...(response.usage && {
						usage: {
							promptTokens: response.usage.prompt_tokens,
							completionTokens: response.usage.completion_tokens,
							totalTokens: response.usage.total_tokens,
							cachedTokens:
								response.usage.prompt_tokens_details?.cached_tokens ?? 0,
						},
					}),
					providerResponse: response,
				};
			} catch (error) {
				if (timeout.isTimedOut()) {
					throw handleError(
						new RequestTimeoutError(
							REQUEST_TIMEOUT_LLM_UNARY_MS,
							"OpenAI request",
						),
					);
				}
				if (
					signal?.aborted ||
					(error instanceof Error && error.name === "AbortError")
				) {
					throw error;
				}
				throw handleError(error);
			} finally {
				timeout.cleanup();
			}
		},

		async *chatStream<S>(
			request: ChatRequest,
			schema?: S,
			signal?: AbortSignal,
		): AsyncGenerator<StreamChunk, EndResponse> {
			const streamController = new AbortController();
			const onParentAbort = () =>
				streamController.abort(
					signal?.reason ?? new DOMException("Aborted", "AbortError"),
				);
			if (signal?.aborted) {
				onParentAbort();
			} else {
				signal?.addEventListener("abort", onParentAbort, { once: true });
			}
			const openTimeout = createTimeoutSignal(
				streamController.signal,
				REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
				"OpenAI stream",
			);
			try {
				const messages = request.messages;
				const reasoningConfig = getReasoningConfig(request.thinkingBudget);

				const requestOptions = {
					signal: openTimeout.signal,
					...(request.maxRetries !== undefined
						? { maxRetries: request.maxRetries }
						: {}),
				};
				const stream = await client.chat.completions.create(
					{
						model: request.model,
						messages,
						temperature: request.temperature,
						max_tokens: request.maxTokens,
						top_p: request.topP,
						...(reasoningConfig.reasoningEffort && {
							reasoning_effort: reasoningConfig.reasoningEffort,
						}),
						...(typeof request.extraBody === "object" ? request.extraBody : {}),
						...(typeof reasoningConfig.extraBody === "object"
							? reasoningConfig.extraBody
							: {}),
						stream: true,
						stream_options: { include_usage: true },
						...(schema && {
							response_format: {
								type: "json_schema",
								json_schema: {
									name: "response",
									schema: schema,
								},
							},
						}),
					},
					requestOptions,
				);
				openTimeout.cleanup();

				// Providers differ on when usage shows up: OpenAI only sends it in a
				// final usage-only chunk, while SiliconFlow attaches it to every
				// chunk. Keep the last one and stop only when the stream ends;
				// returning on the first usage chunk would drop all content.
				let usage: EndResponse["usage"];
				const chunks = withIdleTimeout(
					(async function* () {
						for await (const chunk of stream) {
							yield chunk;
						}
					})(),
					REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
					(err) => streamController.abort(err),
					signal,
					"OpenAI stream",
				);
				for await (const chunk of chunks) {
					const delta = chunk.choices[0]?.delta;
					const content = delta?.content;
					const reasoning = extractReasoning(delta);

					if (content) {
						yield { content };
					}
					if (reasoning) {
						yield { reasoning };
					}
					if (chunk.usage) {
						usage = {
							promptTokens: chunk.usage.prompt_tokens,
							completionTokens: chunk.usage.completion_tokens,
							totalTokens: chunk.usage.total_tokens,
							cachedTokens:
								chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
						};
					}
				}

				return usage ? { usage } : {};
			} catch (error) {
				if (openTimeout.isTimedOut()) {
					throw handleError(
						new RequestTimeoutError(
							REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
							"OpenAI stream",
						),
					);
				}
				if (error instanceof RequestTimeoutError) {
					throw handleError(error);
				}
				if (
					signal?.aborted ||
					(error instanceof Error && error.name === "AbortError")
				) {
					throw error;
				}
				throw handleError(error);
			} finally {
				openTimeout.cleanup();
				signal?.removeEventListener("abort", onParentAbort);
			}
		},
	};
}
