import { detect } from "tinyld";

const SOURCE_LANGUAGE_SAMPLE_LIMIT = 512;

/**
 * Detect the source language of the given text using a fast, local
 * n-gram based detector (tinyld). Returns null when the text is empty
 * or too short for reliable detection — callers should treat null as
 * "fall back to the configured service's auto behavior".
 */
export async function detectSourceLanguage(
	text: string,
): Promise<string | null> {
	if (!text || text.trim().length === 0) return null;
	const result = detect(text);
	if (!result) return null;
	return result;
}

/** Reuse pure local detection within the existing configured cache bound. */
export function createLanguageDetectionCache(
	limit: () => number,
	detect = detectSourceLanguage,
) {
	const results = new Map<string, Promise<string | null>>();
	const trim = () => {
		while (results.size > limit()) {
			const key = results.keys().next().value;
			if (key === undefined) break;
			results.delete(key);
		}
	};
	return {
		clear: () => results.clear(),
		detect(text: string) {
			// Long scalar inputs keep their full detection input and are not retained.
			if (text.length > SOURCE_LANGUAGE_SAMPLE_LIMIT) return detect(text);
			trim();
			const previous = results.get(text);
			if (previous) {
				results.delete(text);
				results.set(text, previous);
				return previous;
			}
			const pending = detect(text).catch((error) => {
				if (results.get(text) === pending) results.delete(text);
				throw error;
			});
			results.set(text, pending);
			trim();
			return pending;
		},
	};
}

export function sourceLanguageSample(
	payload: string | string[],
	firstOnly = false,
): string {
	if (!Array.isArray(payload)) return payload;
	return firstOnly
		? (payload.find((text) => text.length > 0) ?? "")
		: payload
				.filter((text) => text.length > 0)
				.join(" ")
				.slice(0, SOURCE_LANGUAGE_SAMPLE_LIMIT);
}
