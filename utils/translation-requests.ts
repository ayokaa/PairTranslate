import type { TranslateOptions } from "./rpc";
import type { TranslationResponse } from "./translation-result";
import type { TranslateContext } from "./types";

export type TranslationRequest = {
	context: TranslateContext;
	options: TranslateOptions;
	texts: string[];
	/** Prompt and connection snapshots that are outside the RPC options. */
	scope?: string;
};
type Execute = (
	request: TranslationRequest,
	signal: AbortSignal,
) => Promise<TranslationResponse<string[]>>;
type Subscriber = {
	resolve: (response: TranslationResponse<string[]>) => void;
	reject: (error: unknown) => void;
	cleanup: () => void;
};
type Shared = {
	controller: AbortController;
	subscribers: Set<Subscriber>;
};

const canceled = new DOMException("Translation request canceled", "AbortError");
const requestKey = (request: TranslationRequest) =>
	JSON.stringify(request, (_key, value) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((key) => [key, value[key]]),
				)
			: value,
	);

// Each content runtime owns a pool. Only unfinished requests are retained;
// successful results continue to use the existing persistent cache.
export function createSharedTranslationRequests() {
	const pending = new Map<string, Shared>();
	return (
		request: TranslationRequest,
		signal: AbortSignal,
		execute: Execute,
	): Promise<TranslationResponse<string[]>> => {
		if (signal.aborted) return Promise.reject(signal.reason);
		if (request.options.cleanCache) return execute(request, signal);
		const key = requestKey(request);
		let shared = pending.get(key);
		const start = !shared;
		shared ??= { controller: new AbortController(), subscribers: new Set() };
		const current = shared;
		pending.set(key, current);
		const result = new Promise<TranslationResponse<string[]>>(
			(resolve, reject) => {
				const abort = () => {
					current.subscribers.delete(subscriber);
					subscriber.cleanup();
					reject(signal.reason);
					if (current.subscribers.size === 0) {
						if (pending.get(key) === current) pending.delete(key);
						current.controller.abort(canceled);
					}
				};
				const subscriber = {
					resolve,
					reject,
					cleanup: () => signal.removeEventListener("abort", abort),
				};
				current.subscribers.add(subscriber);
				signal.addEventListener("abort", abort, { once: true });
			},
		);
		if (start) {
			const settle = (
				response?: TranslationResponse<string[]>,
				error?: unknown,
			) => {
				if (pending.get(key) === current) pending.delete(key);
				for (const subscriber of current.subscribers) {
					subscriber.cleanup();
					if (response) subscriber.resolve(response);
					else subscriber.reject(error);
				}
				current.subscribers.clear();
			};
			try {
				void execute(request, current.controller.signal).then(
					(response) => settle(response),
					(error) => settle(undefined, error),
				);
			} catch (error) {
				settle(undefined, error);
			}
		}
		return result;
	};
}

const localRequests = createSharedTranslationRequests();
declare global {
	interface Window {
		__ptTranslationRequests?: typeof localRequests;
	}
}
export const sharedTranslationRequest: typeof localRequests = (
	request,
	signal,
	execute,
) => {
	if (typeof window === "undefined")
		return localRequests(request, signal, execute);
	window.__ptTranslationRequests ??= localRequests;
	return window.__ptTranslationRequests(request, signal, execute);
};
