import { type Content, GoogleGenAI, type Part } from "@google/genai";
import {
	createTimeoutSignal,
	REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
	REQUEST_TIMEOUT_LLM_UNARY_MS,
	RequestTimeoutError,
	withIdleTimeout,
} from "../async/timeout";
import { autoStripMarkdown } from "../json-autocomplete";
import { getGoogleThinkingConfig } from "./thinking";
import type {
	ChatRequest,
	ClientConfig,
	EndResponse,
	LLMClient,
	Message,
	StreamChunk,
} from "./types";
import { LLMError, LLMErrorType } from "./types";

export function createGoogleClient(config: ClientConfig): LLMClient {
	if (!config.apiKey) {
		throw new LLMError(
			LLMErrorType.VALIDATION_ERROR,
			"API key is required for Google Gemini",
			"google",
		);
	}

	const client = new GoogleGenAI({
		apiKey: config.apiKey,
		httpOptions: {
			baseUrl: config.baseUrl,
		},
	});

	const convertMessages = (
		messages: Message[],
	): readonly [systemInstruction: string | undefined, contents: Content[]] => {
		const systemMessages = messages.filter((msg) => msg.role === "system");
		const systemInstruction =
			systemMessages.length > 0
				? systemMessages.map((msg) => msg.content).join("\n\n")
				: undefined;

		const conversationMessages = messages.filter(
			(msg) => msg.role !== "system",
		);

		const contents: Content[] = conversationMessages.map((msg) => {
			const role = msg.role === "assistant" ? "model" : "user";
			const parts: Part[] = [{ text: msg.content }];

			return {
				role,
				parts,
			};
		});

		return [systemInstruction, contents];
	};

	const handleError = (error: unknown): LLMError => {
		if (error instanceof RequestTimeoutError) {
			return new LLMError(
				LLMErrorType.NETWORK_ERROR,
				error.message,
				"google",
				error,
			);
		}
		if (error instanceof Error) {
			let type = LLMErrorType.API_ERROR;
			const message = error.message;

			// Check for common Google API error patterns
			if (message.includes("API key") || message.includes("401")) {
				type = LLMErrorType.AUTHENTICATION_ERROR;
			} else if (message.includes("quota") || message.includes("429")) {
				type = LLMErrorType.RATE_LIMIT_ERROR;
			} else if (message.includes("400") || message.includes("invalid")) {
				type = LLMErrorType.VALIDATION_ERROR;
			} else if (message.includes("fetch") || message.includes("network")) {
				type = LLMErrorType.NETWORK_ERROR;
			}

			return new LLMError(type, message, "google", error);
		}

		return new LLMError(
			LLMErrorType.UNKNOWN_ERROR,
			"Unknown error occurred",
			"google",
			error,
		);
	};

	return {
		async listModels() {
			throw new LLMError(
				LLMErrorType.MODEL_LIST_NOT_SUPPORTED,
				"Google Gemini does not support listing models via API. Please manually specify the model name.",
				"google",
			);
		},

		async chat<S, O extends S extends undefined ? string : object>(
			request: ChatRequest,
			schema?: S,
			signal?: AbortSignal,
		) {
			const timeout = createTimeoutSignal(
				signal,
				REQUEST_TIMEOUT_LLM_UNARY_MS,
				"Google Gemini request",
			);
			try {
				const [systemInstruction, contents] = convertMessages(request.messages);

				const response = await client.models.generateContent({
					model: request.model,
					contents,
					config: {
						systemInstruction,
						temperature: request.temperature,
						maxOutputTokens: request.maxTokens,
						topP: request.topP,
						topK: request.topK,
						thinkingConfig: getGoogleThinkingConfig(
							request.model,
							request.thinkingBudget,
							request.maxTokens,
						),
						abortSignal: timeout.signal,
						...(schema && {
							responseMimeType: "application/json",
							// biome-ignore lint/suspicious/noExplicitAny: Bypass type check for SDK compatibility
							responseSchema: schema as any,
						}),
					},
				});

				const content = response.text || "";
				const output = (schema ? autoStripMarkdown(content) : content) as O;
				const reasoning = response.candidates?.[0]?.content?.parts
					?.filter((part) => part.thought)
					.map((part) => part.text)
					.join();

				return {
					output,
					content,
					reasoning,
					...(response.usageMetadata && {
						usage: {
							promptTokens: response.usageMetadata.promptTokenCount || 0,
							completionTokens:
								response.usageMetadata.candidatesTokenCount || 0,
							totalTokens: response.usageMetadata.totalTokenCount || 0,
							cachedTokens: response.usageMetadata.cachedContentTokenCount ?? 0,
						},
					}),
					providerResponse: response,
				};
			} catch (error) {
				if (timeout.isTimedOut()) {
					throw handleError(
						new RequestTimeoutError(
							REQUEST_TIMEOUT_LLM_UNARY_MS,
							"Google Gemini request",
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
				"Google Gemini stream",
			);
			try {
				const [systemInstruction, contents] = convertMessages(request.messages);
				const stream = await client.models.generateContentStream({
					model: request.model,
					config: {
						systemInstruction,
						temperature: request.temperature,
						maxOutputTokens: request.maxTokens,
						topP: request.topP,
						topK: request.topK,
						thinkingConfig: getGoogleThinkingConfig(
							request.model,
							request.thinkingBudget,
							request.maxTokens,
						),
						abortSignal: openTimeout.signal,
						...(schema && {
							responseMimeType: "application/json",
							// biome-ignore lint/suspicious/noExplicitAny: Bypass type check for SDK compatibility
							responseSchema: schema as any,
						}),
					},
					contents,
				});
				openTimeout.cleanup();

				let usage = {
					promptTokens: 0,
					completionTokens: 0,
					totalTokens: 0,
					cachedTokens: 0,
				};

				const chunks = withIdleTimeout(
					(async function* () {
						for await (const chunk of stream) {
							yield chunk;
						}
					})(),
					REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS,
					(err) => streamController.abort(err),
					signal,
					"Google Gemini stream",
				);

				for await (const chunk of chunks) {
					const content = chunk.text;
					const reasoning = chunk.candidates?.[0]?.content?.parts
						?.filter((part) => part.thought)
						.map((part) => part.text)
						.join();
					if (content) {
						yield { content };
					}
					if (reasoning) {
						yield { reasoning };
					}

					// Update usage from each chunk
					if (chunk.usageMetadata) {
						usage = {
							promptTokens: chunk.usageMetadata.promptTokenCount || 0,
							completionTokens: chunk.usageMetadata.candidatesTokenCount || 0,
							totalTokens: chunk.usageMetadata.totalTokenCount || 0,
							cachedTokens: chunk.usageMetadata.cachedContentTokenCount ?? 0,
						};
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
							"Google Gemini stream",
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
