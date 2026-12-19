import {
	batch,
	createEffect,
	createMemo,
	createSignal,
	onCleanup,
	untrack,
} from "solid-js";
import { createStore } from "solid-js/store";
import { untilAlive } from "~/utils/alive";
import {
	convertGenericError,
	createTranslateError,
	isExtensionContextInvalidatedError,
	isRetryableTransportError,
	isTranslationConfigurationError,
	type TranslateError,
	TranslateErrorType,
} from "~/utils/errors";
import { t } from "~/utils/i18n";
import { areLanguagesSame } from "~/utils/language";
import { createThinkingFilter } from "~/utils/llm/thinking-filter";
import {
	computeBackoffDelay,
	RPC_RETRY_BASE_DELAY_MS,
	RPC_RETRY_MAX_ATTEMPTS,
	RPC_RETRY_MAX_DELAY_MS,
	waitWithSignal,
} from "~/utils/rpc/resilience";
import {
	type ModelSelectionSettings,
	snapshotModelSelection,
} from "~/utils/settings/model-selection";
import { sharedTranslationRequest } from "~/utils/translation-requests";
import {
	shouldSkipSameLanguage,
	type TranslationResponse,
	type TranslationSkipped,
	type TranslationStreamChunk,
} from "~/utils/translation-result";
import type { TranslateContext } from "~/utils/types";
import { mightUseProgressIndicator } from "./progress-indicator";

const detectAndSkip = async (
	_text: string,
	srcLang: string | undefined,
	dstLang: string,
	promptId: string,
): Promise<boolean> => {
	if (!shouldSkipSameLanguage(promptId)) return false;
	const currentSrc = srcLang || "auto";
	if (currentSrc !== "auto") return areLanguagesSame(currentSrc, dstLang);
	// Automatic language detection runs once in the background's request path.
	// Keeping its n-gram tables out of each frame also avoids duplicate decisions.
	return false;
};

// The sample the client and the background detect on, so both sides of the
// skip decision always reach the same conclusion: one short headline is a coin
// flip for the detector, the joined batch is not.
const detectionSample = (texts: string[]) =>
	texts
		.filter((text) => text.length > 0)
		.join(" ")
		.slice(0, 512);

type Pending = {
	(): undefined;
	loading: true;
	error: undefined;
	skipped: false;
};
type Skipped = {
	(): undefined;
	loading: false;
	error: undefined;
	skipped: true;
};
type Error = {
	(): undefined;
	loading: false;
	error: TranslateError;
	skipped: false;
};
type Success<T> = {
	(): T;
	loading: false;
	error: undefined;
	skipped: false;
};
type Result<T> = Pending | Skipped | Error | Success<T>;

type BatchReturn = readonly [
	() => Result<string>[],
	retry: (index?: number) => void,
];

type TranslateUnaryPayload<T> = T | TranslationResponse<T>;

const normalizeUnaryResponse = <T>(
	resp: TranslateUnaryPayload<T>,
): TranslationResponse<T> => {
	if (resp && typeof resp === "object" && "output" in resp) {
		const response = resp as TranslationResponse<T>;
		return {
			...response,
			skipped: response.skipped ?? false,
		};
	}
	return {
		output: resp as T,
		reasoning: undefined,
		skipped: false,
	};
};

const noModelError = () =>
	createTranslateError(
		TranslateErrorType.MODEL_NOT_FOUND,
		t("errors.translationModelRequired"),
	);
const batchMismatchError = (exp: number, got: number) =>
	createTranslateError(
		TranslateErrorType.VALIDATION_ERROR,
		`Expected ${exp} translations, but got ${got}`,
	);

export function createBatchTranslation(
	text: () => string[],
	options: {
		promptId: string;
		model: () => ModelSelectionSettings | undefined;
		srcLang: () => string | undefined;
		dstLang: () => string;
		thinCache?: boolean;
		takeCached?: () => TranslationResponse<string[]> | null | undefined;
		cacheEnabled?: () => boolean;
		cacheSnapshot?: () => string | undefined;
		requestScope?: () => string;
		/** Prepare context only when the batch cannot be served from cache. */
		beforeTranslate?: () => Promise<unknown>;
		ctx?: () => Record<string, unknown>;
		/** Reject a translation that loses or duplicates inline placeholders. */
		validateOutput?: (
			source: string,
			output: string,
			index: number,
		) => string | undefined;
	},
): BatchReturn {
	const promptId = options.promptId;
	const model = options.model;
	const srcLang = options.srcLang;
	const dstLang = options.dstLang;
	const ctx = options.ctx || (() => ({}));
	const thinCache = options.thinCache ?? true;
	const progressCtx = mightUseProgressIndicator();

	const [textResult, setTextResult] = createStore<(string | undefined)[]>([]);
	const [error, setError] = createStore<(TranslateError | undefined)[]>([]);
	const [skipped, setSkipped] = createStore<boolean[]>([]);
	const pending = new Set<AbortController>();
	const cancelPending = () => {
		for (const controller of pending) controller.abort();
		pending.clear();
	};
	onCleanup(cancelPending);

	const normalizeSkipped = (
		value: TranslationSkipped,
		len: number,
	): boolean[] =>
		Array.isArray(value)
			? Array.from({ length: len }, (_, index) => value[index] === true)
			: Array.from({ length: len }, () => value === true);

	const setAllError = (e: TranslateError, len: number) =>
		batch(() => {
			setError({ to: len - 1 }, e);
			setTextResult({ to: len - 1 }, undefined);
			setSkipped(Array.from({ length: len }, () => false));
			progressCtx?.recordResult?.();
		});

	const setAllLoading = (len: number) =>
		batch(() => {
			setError({ to: len - 1 }, undefined);
			setTextResult({ to: len - 1 }, undefined);
			setSkipped(Array.from({ length: len }, () => false));
		});

	const setResultTexts = (texts: string[], skippedItems: boolean[]) =>
		batch(() => {
			setError({ to: texts.length - 1 }, undefined);
			setTextResult(
				texts.map((text, index) => (skippedItems[index] ? undefined : text)),
			);
			setSkipped(skippedItems);
		});
	const setAllSkipped = (len: number) =>
		batch(() => {
			setError({ to: len - 1 }, undefined);
			setTextResult(Array.from({ length: len }, () => undefined));
			setSkipped(Array.from({ length: len }, () => true));
			progressCtx?.recordResult?.();
		});
	const clearAll = () =>
		batch(() => {
			setError([]);
			setTextResult([]);
			setSkipped([]);
		});

	const applyResponse = (
		resp: TranslateUnaryPayload<string[]>,
		texts: string[],
	) => {
		const len = texts.length;
		const normalized = normalizeUnaryResponse<string[]>(resp);
		const translated = Array.isArray(normalized.output)
			? normalized.output
			: [normalized.output];
		const skippedItems = normalizeSkipped(
			normalized.skipped,
			translated.length,
		);
		setResultTexts(translated, skippedItems);
		if (normalized.errors?.some(Boolean)) {
			batch(() => {
				normalized.errors?.forEach((message, index) => {
					if (!message || index >= len) return;
					setError(
						index,
						createTranslateError(TranslateErrorType.VALIDATION_ERROR, message),
					);
					setTextResult(index, undefined);
					setSkipped(index, false);
				});
			});
		}
		if (options.validateOutput) {
			batch(() => {
				translated.forEach((text, index) => {
					if (index >= len || skippedItems[index] || normalized.errors?.[index])
						return;
					const message = options.validateOutput?.(texts[index], text, index);
					if (!message) return;
					setError(
						index,
						createTranslateError(TranslateErrorType.VALIDATION_ERROR, message),
					);
					setTextResult(index, undefined);
					setSkipped(index, false);
				});
			});
		}
		if (translated.length < len) {
			batch(() => {
				setError(
					{ from: translated.length, to: len - 1 },
					batchMismatchError(len, translated.length),
				);
				setTextResult({ from: translated.length, to: len - 1 }, undefined);
			});
		}
		progressCtx?.recordResult?.(normalized.modelId);
	};

	const translate = (texts: string[], cleanCache = false) => {
		const selection_ = model();
		if (selection_ === undefined) {
			setAllError(noModelError(), texts.length);
			return;
		}

		const srcLang_ = srcLang() || "auto";
		const dstLang_ = dstLang();
		const modelRequest = snapshotModelSelection(selection_);
		const requestOptions = {
			...modelRequest,
			promptId,
			srcLang: srcLang_,
			dstLang: dstLang_,
			cleanCache,
			thinCache,
			cacheSnapshot: untrack(() => options.cacheSnapshot?.()),
		};
		const cached = cleanCache ? undefined : options.takeCached?.();
		const beforeTranslate = options.beforeTranslate;
		const cacheEnabled = options.cacheEnabled?.() ?? true;
		const languagePreflight =
			requestOptions.srcLang === "auto" && (cleanCache || !cacheEnabled);
		const requestScope = options.requestScope?.();
		if (cached) {
			applyResponse(cached, texts);
			return;
		}
		setAllLoading(texts.length);

		const abortController = new AbortController();
		pending.add(abortController);
		let endTracking: (() => void) | undefined;
		void (async () => {
			try {
				const skip = await detectAndSkip(
					detectionSample(texts),
					srcLang_,
					dstLang_,
					promptId,
				);
				if (abortController.signal.aborted) return;
				if (skip) {
					setAllSkipped(texts.length);
					return;
				}
				if (
					beforeTranslate &&
					(cleanCache ||
						languagePreflight ||
						(!cleanCache && cacheEnabled && cached !== null))
				) {
					let cached: TranslationResponse<string[]> | null = null;
					try {
						cached = await window.rpc.cachedUnary(
							ctx(),
							requestOptions,
							texts,
							abortController.signal,
						);
					} catch (error) {
						if (isTranslationConfigurationError(error)) throw error;
						// A failed cache preflight must still allow normal translation.
					}
					if (abortController.signal.aborted) return;
					const allSkipped =
						cached &&
						(Array.isArray(cached.skipped)
							? cached.skipped.length === texts.length &&
								cached.skipped.every(Boolean)
							: cached.skipped === true);
					if (cached && ((!cleanCache && cacheEnabled) || allSkipped)) {
						applyResponse(cached, texts);
						return;
					}
				}
				endTracking = progressCtx?.beginRequest(
					modelRequest.modelId,
					modelRequest.fallback?.modelId,
					"page",
				);
				await beforeTranslate?.();
				if (abortController.signal.aborted) return;
				const resp = await sharedTranslationRequest(
					{
						context: ctx(),
						options: requestOptions,
						texts,
						scope: requestScope,
					},
					abortController.signal,
					(request, signal) =>
						window.rpc.unary(
							request.context,
							request.options,
							request.texts,
							signal,
						),
				);
				if (!abortController.signal.aborted) applyResponse(resp, texts);
			} catch (e) {
				if (!abortController.signal.aborted) {
					setAllError(convertGenericError(e), texts.length);
				}
			} finally {
				pending.delete(abortController);
				endTracking?.();
			}
		})();
	};

	const translateSingle = (
		index: number,
		text_: string,
		cleanCache = false,
	) => {
		const selection_ = model();
		if (selection_ === undefined) {
			batch(() => {
				setError(index, noModelError());
				setTextResult(index, undefined);
			});
			return;
		}

		const srcLang_ = srcLang() || "auto";
		const dstLang_ = dstLang();
		const modelRequest = snapshotModelSelection(selection_);
		batch(() => {
			setError(index, undefined);
			setTextResult(index, undefined);
			setSkipped(index, false);
		});

		const abortController = new AbortController();
		pending.add(abortController);
		let endTracking: (() => void) | undefined;
		void (async () => {
			try {
				const skip = await detectAndSkip(text_, srcLang_, dstLang_, promptId);
				if (abortController.signal.aborted) return;
				if (skip) {
					setSkipped(index, true);
					return;
				}
				endTracking = progressCtx?.beginRequest(
					modelRequest.modelId,
					modelRequest.fallback?.modelId,
					"page",
				);
				await options.beforeTranslate?.();
				if (abortController.signal.aborted) return;
				const resp = await window.rpc.unary(
					ctx(),
					{
						...modelRequest,
						promptId,
						srcLang: srcLang_,
						dstLang: dstLang_,
						cleanCache,
						thinCache,
					},
					[text_],
					abortController.signal,
				);
				if (abortController.signal.aborted) return;
				const normalized = normalizeUnaryResponse<string | string[]>(resp);
				progressCtx?.recordResult?.(normalized.modelId);
				const itemError = normalized.errors?.[0];
				if (itemError) {
					batch(() => {
						setError(
							index,
							createTranslateError(
								TranslateErrorType.VALIDATION_ERROR,
								itemError,
							),
						);
						setTextResult(index, undefined);
						setSkipped(index, false);
					});
					return;
				}
				const value = Array.isArray(normalized.output)
					? normalized.output[0]
					: normalized.output;
				const responseSkipped = Array.isArray(normalized.skipped)
					? normalized.skipped[0] === true
					: normalized.skipped === true;
				if (!responseSkipped) {
					const validation = options.validateOutput?.(text_, value, index);
					if (validation) {
						batch(() => {
							setError(
								index,
								createTranslateError(
									TranslateErrorType.VALIDATION_ERROR,
									validation,
								),
							);
							setTextResult(index, undefined);
							setSkipped(index, false);
						});
						return;
					}
				}
				batch(() => {
					setError(index, undefined);
					setTextResult(index, responseSkipped ? undefined : value);
					setSkipped(index, responseSkipped);
				});
			} catch (e) {
				if (abortController.signal.aborted) return;
				batch(() => {
					setError(index, convertGenericError(e));
					setTextResult(index, undefined);
					setSkipped(index, false);
				});
			} finally {
				pending.delete(abortController);
				endTracking?.();
			}
		})();
	};

	createEffect(() => {
		const text_ = text();
		if (text_.length === 0) return;
		translate(text_);
		onCleanup(() => {
			cancelPending();
			clearAll();
		});
	});

	const retry = (index: number | undefined) => {
		const text_ = text();
		if (text_.length === 0) return;

		if (index === undefined) {
			// Recovering from errors must stay cache-first so partial/existing
			// IndexedDB entries are reused; explicit refresh of a succeeded batch
			// forces re-translation with cleanCache=true.
			const hasErrors = untrack(() => error.some(Boolean));
			translate(text_, !hasErrors);
		} else if (index >= 0 && index < text_.length) {
			const isErrored = untrack(() => error[index] !== undefined);
			translateSingle(index, text_[index], !isErrored);
		}
	};

	const ret = createMemo(() => {
		const len = text().length;
		return untrack(() =>
			Array.from({ length: len }, (_, i) => {
				function read(): string | undefined {
					return textResult[i];
				}

				Object.defineProperties(read, {
					error: {
						get() {
							return error[i];
						},
					},
					loading: {
						get() {
							// Access each store explicitly to track reactivity
							const hasResult = textResult[i] !== undefined;
							const hasError = error[i] !== undefined;
							const wasSkipped = skipped[i] === true;
							return !hasResult && !hasError && !wasSkipped;
						},
					},
					skipped: {
						get() {
							return skipped[i] === true;
						},
					},
				});

				return read as Result<string>;
			}),
		);
	});

	return [ret, retry];
}

type ResultWithReasoning<T> = Result<T> & { reasoning?: string };
type RetryOptions = {
	/**
	 * Whether to bypass the cache. When omitted, errored results retry
	 * cache-first and succeeded results force a fresh translation.
	 */
	cleanCache?: boolean;
};
type SingleReturn<T> = readonly [
	ResultWithReasoning<T>,
	retry: (options?: RetryOptions) => void,
];
type SingleStreamReturn<T> = readonly [
	ResultWithReasoning<T> & { len: number; streaming: boolean },
	retry: (options?: RetryOptions) => void,
];

export function createTranslation<T = string>(
	text: () => string,
	options: {
		stream: true;
		promptId: string;
		model: () => ModelSelectionSettings | undefined;
		srcLang: () => string | undefined;
		dstLang: () => string;
		ctx?: () => TranslateContext;
	},
): SingleStreamReturn<T>;
export function createTranslation<T>(
	text: () => string,
	options: {
		stream?: false;
		model: () => ModelSelectionSettings | undefined;
		srcLang: () => string | undefined;
		dstLang: () => string;
		promptId: string;
		ctx?: () => TranslateContext;
	},
): SingleReturn<T>;
export function createTranslation<T>(
	text: () => string,
	options: {
		stream?: boolean;
		promptId: string;
		model: () => ModelSelectionSettings | undefined;
		srcLang: () => string | undefined;
		dstLang: () => string;
		ctx?: () => TranslateContext;
	},
): SingleReturn<T> | SingleStreamReturn<T> {
	const model = options.model;
	const srcLang = options.srcLang;
	const dstLang = options.dstLang;
	const promptId = options.promptId;
	const ctx = options.ctx || (() => ({}) as TranslateContext);
	const isStream = options.stream ?? false;
	const progressCtx = mightUseProgressIndicator();

	const [result, setResult] = createSignal<T>();
	const [error, setError] = createSignal<TranslateError>();
	const [reasoning, setReasoning] = createSignal<string>();
	const [isSkipped, setIsSkipped] = createSignal(false);

	const [len, setLen] = isStream ? createSignal(0) : [() => 0, () => {}];
	const [streaming, setStreaming] = isStream
		? createSignal(false)
		: [() => false, () => {}];

	const setLoading = () =>
		batch(() => {
			setError(undefined);
			setResult(undefined);
			setReasoning(undefined);
			setIsSkipped(false);
		});

	const setResultVal = (val: T, reasoning?: string) =>
		batch(() => {
			setError(undefined);
			setResult(() => val);
			setReasoning(reasoning);
			setIsSkipped(false);
		});

	const setSkippedVal = () =>
		batch(() => {
			setError(undefined);
			setResult(undefined);
			setReasoning(undefined);
			setIsSkipped(true);
			setLen(0);
			setStreaming(false);
		});

	const setErrorVal = (e: TranslateError) =>
		batch(() => {
			setError(e);
			setResult(undefined);
			setReasoning(undefined);
			setIsSkipped(false);
		});

	let activeController: AbortController | undefined;
	const cancelActive = () => {
		activeController?.abort();
		activeController = undefined;
	};
	onCleanup(cancelActive);

	const translateStream = async (text_: string, cleanCache?: boolean) => {
		cancelActive();
		const selection_ = model();
		if (selection_ === undefined) {
			setErrorVal(noModelError());
			return;
		}
		const modelRequest = snapshotModelSelection(selection_);
		const srcLang_ = srcLang() || "auto";
		const dstLang_ = dstLang();

		const abortController = new AbortController();
		activeController = abortController;

		if (await detectAndSkip(text_, srcLang_, dstLang_, promptId)) {
			if (abortController.signal.aborted) return;
			setSkippedVal();
			return;
		}
		if (abortController.signal.aborted) return;

		const endTracking = progressCtx?.beginRequest(
			modelRequest.modelId,
			modelRequest.fallback?.modelId,
		);
		setLoading();

		try {
			for (let attempt = 0; attempt <= RPC_RETRY_MAX_ATTEMPTS; attempt++) {
				if (abortController.signal.aborted) return;
				const listener = window.rpc.stream(
					ctx(),
					{
						...modelRequest,
						promptId,
						srcLang: srcLang_,
						dstLang: dstLang_,
						cleanCache: attempt === 0 ? cleanCache : false,
					},
					text_,
					abortController.signal,
				);
				try {
					setLen(0);
					setStreaming(true);
					for await (const chunk of listener as AsyncGenerator<TranslationStreamChunk>) {
						if (abortController.signal.aborted) return;
						batch(() => {
							setError(undefined);
							if (!chunk) return;
							if (chunk.skipped) {
								setSkippedVal();
								return;
							}
							if (chunk.reset) {
								setResult(undefined);
								setReasoning(undefined);
								setLen(0);
							}
							const content = chunk.content;
							const reasoning = chunk.reasoning;

							if (content) {
								// @ts-ignore stream request must return string chunks
								setResult((prev) => (prev || "") + content);
								setLen((prev: number) => prev + content.length);
							}
							if (reasoning) {
								setReasoning((prev) => (prev || "") + reasoning);
								setLen((prev: number) => prev + reasoning.length);
							}
						});
					}
					return;
				} catch (e) {
					if (abortController.signal.aborted) return;
					if (
						attempt < RPC_RETRY_MAX_ATTEMPTS &&
						!isExtensionContextInvalidatedError(e) &&
						isRetryableTransportError(e)
					) {
						setLoading();
						setLen(0);
						const delay = computeBackoffDelay(
							attempt,
							RPC_RETRY_BASE_DELAY_MS,
							RPC_RETRY_MAX_DELAY_MS,
						);
						await waitWithSignal(delay, abortController.signal);
						try {
							await untilAlive(abortController.signal);
						} catch (aliveError) {
							if (abortController.signal.aborted) return;
							if (isExtensionContextInvalidatedError(aliveError)) {
								setErrorVal(convertGenericError(aliveError));
								return;
							}
						}
						continue;
					}
					setErrorVal(convertGenericError(e));
					return;
				}
			}
		} catch (e) {
			if (!abortController.signal.aborted) {
				setErrorVal(convertGenericError(e));
			}
		} finally {
			if (activeController === abortController) activeController = undefined;
			endTracking?.();
			setStreaming(false);
		}
	};

	const translateUnary = async (text_: string, cleanCache?: boolean) => {
		cancelActive();
		const selection_ = model();
		if (selection_ === undefined) {
			setErrorVal(noModelError());
			return;
		}
		const modelRequest = snapshotModelSelection(selection_);
		const srcLang_ = srcLang() || "auto";
		const dstLang_ = dstLang();

		const abortController = new AbortController();
		activeController = abortController;

		if (await detectAndSkip(text_, srcLang_, dstLang_, promptId)) {
			if (abortController.signal.aborted) return;
			setSkippedVal();
			return;
		}
		if (abortController.signal.aborted) return;

		const endTracking = progressCtx?.beginRequest(
			modelRequest.modelId,
			modelRequest.fallback?.modelId,
		);
		setLoading();

		window.rpc
			.unary(
				ctx(),
				{
					...modelRequest,
					promptId,
					srcLang: srcLang_,
					dstLang: dstLang_,
					cleanCache,
				},
				text_,
				abortController.signal,
			)
			.then((resp) => {
				if (abortController.signal.aborted) return;
				const normalized = normalizeUnaryResponse<T>(resp);
				const responseSkipped = Array.isArray(normalized.skipped)
					? normalized.skipped[0] === true
					: normalized.skipped === true;
				if (responseSkipped) {
					setSkippedVal();
					return;
				}
				const filter = createThinkingFilter();
				const filtered =
					typeof normalized.output === "string"
						? (((filter.process(normalized.output) || "") +
								(filter.flush() || "")) as T)
						: normalized.output;
				setResultVal(filtered, normalized.reasoning);
			})
			.catch((e) => {
				if (abortController.signal.aborted) return;
				setErrorVal(convertGenericError(e));
			})
			.finally(() => {
				if (activeController === abortController) activeController = undefined;
				endTracking?.();
			});
	};

	const doTranslate = (text_: string, cleanCache?: boolean) =>
		isStream
			? translateStream(text_, cleanCache)
			: translateUnary(text_, cleanCache);

	createEffect(() => {
		const text_ = text();
		if (!text_) {
			return;
		}
		onCleanup(() => {
			cancelActive();
			batch(() => {
				setError(undefined);
				setResult(undefined);
				setReasoning(undefined);
				setIsSkipped(false);
			});
		});
		doTranslate(text_);
	});

	const retry = (options?: RetryOptions) => {
		const text_ = text();
		if (text_.length === 0) return;
		const cleanCache =
			options?.cleanCache ?? untrack(() => error() === undefined);
		doTranslate(text_, cleanCache);
	};

	function read(): T | undefined {
		return result();
	}

	Object.defineProperties(read, {
		error: {
			get: error,
		},
		reasoning: {
			get: reasoning,
		},
		loading: {
			get: () => {
				// Access each signal explicitly to track reactivity
				const hasResult = result() !== undefined;
				const hasError = error() !== undefined;
				return !hasResult && !hasError && !isSkipped();
			},
		},
		skipped: {
			get: isSkipped,
		},
		...(options.stream && {
			len: {
				get: len,
			},
			streaming: {
				get: streaming,
			},
		}),
	});

	return [read as ResultWithReasoning<T>, retry];
}
