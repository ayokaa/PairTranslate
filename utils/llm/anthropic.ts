import Anthropic from "@anthropic-ai/sdk";
import {
	createTimeoutSignal,
	REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
	REQUEST_TIMEOUT_LLM_UNARY_MS,
	RequestTimeoutError,
	withIdleTimeout,
} from "../async/timeout";
import { autoStripMarkdown } from "../json-autocomplete";
import { getAnthropicThinkingConfig } from "./thinking";
import type {
	ChatRequest,
	ClientConfig,
	EndResponse,
	JSONSchema,
	LLMClient,
	Message,
	StreamChunk,
} from "./types";
import { LLMError, LLMErrorType } from "./types";

export function createAnthropicClient(config: ClientConfig): LLMClient {
	const client = new Anthropic({
		apiKey: config.apiKey,
		baseURL: config.baseUrl,
		dangerouslyAllowBrowser: true,
	});

	const convertMessages = (
		messages: Message[],
	): readonly [
		systemMessage: Anthropic.MessageCreateParams["system"],
		messages: { role: "user" | "assistant"; content: string }[],
	] => {
		const systemMessages = messages.filter((msg) => msg.role === "system");
		const systemMessage =
			systemMessages.length > 0
				? systemMessages.map((msg) => msg.content).join("\n\n")
				: undefined;

		const conversationMessages = messages
			.filter((msg) => msg.role !== "system")
			.map((msg) => ({
				role: msg.role as "user" | "assistant",
				content: msg.content,
			}));

		return [systemMessage, conversationMessages];
	};

	const handleError = (error: unknown): LLMError => {
		if (error instanceof RequestTimeoutError) {
			return new LLMError(
				LLMErrorType.NETWORK_ERROR,
				error.message,
				"anthropic",
				error,
			);
		}
		if (error instanceof Anthropic.APIError) {
			let type = LLMErrorType.API_ERROR;

			if (error.status === 401) {
				type = LLMErrorType.AUTHENTICATION_ERROR;
			} else if (error.status === 429) {
				type = LLMErrorType.RATE_LIMIT_ERROR;
			} else if (error.status === 400) {
				type = LLMErrorType.VALIDATION_ERROR;
			}

			return new LLMError(type, error.message, "anthropic", error);
		}

		if (
			error instanceof Error &&
			(error.message.includes("fetch") || error.message.includes("network"))
		) {
			return new LLMError(
				LLMErrorType.NETWORK_ERROR,
				error.message,
				"anthropic",
				error,
			);
		}

		return new LLMError(
			LLMErrorType.UNKNOWN_ERROR,
			error instanceof Error ? error.message : "Unknown error occurred",
			"anthropic",
			error,
		);
	};

	return {
		async listModels() {
			throw new LLMError(
				LLMErrorType.MODEL_LIST_NOT_SUPPORTED,
				"Anthropic does not support listing models via API. Please manually specify the model name.",
				"anthropic",
			);
		},

		async chat<
			S extends JSONSchema,
			O extends S extends undefined ? string : object,
		>(request: ChatRequest, schema?: S, signal?: AbortSignal) {
			const timeout = createTimeoutSignal(
				signal,
				REQUEST_TIMEOUT_LLM_UNARY_MS,
				"Anthropic request",
			);
			try {
				const [systemMessage, messages] = convertMessages(request.messages);
				const rawMaxTokens = request.maxTokens || 2 ** 16;
				const maxTokens = Math.min(rawMaxTokens, 128000);
				const betas: string[] = [
					...(maxTokens > 64000 ? ["output-128k-2025-02-19"] : []),
					...(schema ? ["structured-outputs-2025-11-13"] : []),
				];
				const thinking = getAnthropicThinkingConfig(
					request.thinkingBudget,
					maxTokens,
				);

				const requestOptions = {
					signal: timeout.signal,
					...(request.maxRetries !== undefined
						? { maxRetries: request.maxRetries }
						: {}),
				};
				const response = await client.beta.messages.create(
					{
						model: request.model,
						messages,
						system: systemMessage,
						max_tokens: maxTokens,
						...(thinking && {
							thinking,
						}),
						...(betas.length > 0 && {
							betas,
						}),
						...(schema && {
							output_format: {
								type: "json_schema",
								schema: schema,
							},
						}),
					},
					requestOptions,
				);

				const content =
					response.content[0]?.type === "text" ? response.content[0].text : "";
				const output = (schema ? autoStripMarkdown(content) : content) as O;
				const reasoning = response.content
					.filter((block) => block.type === "thinking")
					.map((block) => block.thinking)
					.join();

				return {
					output,
					content,
					reasoning,
					usage: {
						promptTokens: response.usage.input_tokens,
						completionTokens: response.usage.output_tokens,
						totalTokens:
							response.usage.input_tokens + response.usage.output_tokens,
						cachedTokens: response.usage.cache_read_input_tokens ?? 0,
					},
					providerResponse: response,
				};
			} catch (error) {
				if (timeout.isTimedOut()) {
					throw handleError(
						new RequestTimeoutError(
							REQUEST_TIMEOUT_LLM_UNARY_MS,
							"Anthropic request",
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
				"Anthropic stream",
			);
			try {
				const [systemMessage, messages] = convertMessages(request.messages);
				const rawMaxTokens = request.maxTokens || 2 ** 16;
				const maxTokens = Math.min(rawMaxTokens, 128000);
				const betas: string[] = [
					...(maxTokens > 64000 ? ["output-128k-2025-02-19"] : []),
					...(schema ? ["structured-outputs-2025-11-13"] : []),
				];
				const thinking = getAnthropicThinkingConfig(
					request.thinkingBudget,
					maxTokens,
				);

				const requestOptions = {
					signal: openTimeout.signal,
					...(request.maxRetries !== undefined
						? { maxRetries: request.maxRetries }
						: {}),
				};
				const responseStream = await client.beta.messages.create(
					{
						model: request.model,
						messages,
						system: systemMessage,
						max_tokens: maxTokens,
						stream: true,
						...(thinking && {
							thinking,
						}),
						...(betas.length > 0 && {
							betas,
						}),
						...(schema && {
							output_format: {
								type: "json_schema",
								schema: schema,
							},
						}),
					},
					requestOptions,
				);
				openTimeout.cleanup();

				const usage = {
					promptTokens: 0,
					completionTokens: 0,
					totalTokens: 0,
					cachedTokens: 0,
				};

				const chunks = withIdleTimeout(
					(async function* () {
						for await (const chunk of responseStream) {
							yield chunk;
						}
					})(),
					REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
					(err) => streamController.abort(err),
					signal,
					"Anthropic stream",
				);

				for await (const chunk of chunks) {
					switch (chunk.type) {
						case "content_block_delta":
							if (chunk.delta.type === "text_delta") {
								yield { content: chunk.delta.text };
							}
							if (chunk.delta.type === "thinking_delta") {
								yield { reasoning: chunk.delta.thinking };
							}
							break;
						case "message_start":
							usage.promptTokens = chunk.message.usage.input_tokens;
							usage.cachedTokens =
								chunk.message.usage.cache_read_input_tokens ?? 0;
							break;
						case "message_delta":
							usage.completionTokens = chunk.usage.output_tokens;
							usage.totalTokens = usage.promptTokens + usage.completionTokens;
							break;
						case "message_stop":
							break;
					}
				}

				return {
					usage,
				};
			} catch (error) {
				if (openTimeout.isTimedOut()) {
					throw handleError(
						new RequestTimeoutError(
							REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
							"Anthropic stream",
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
