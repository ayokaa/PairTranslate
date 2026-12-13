import { expect, mock, test } from "bun:test";
import {
	createLanguageDetectionCache,
	sourceLanguageSample,
} from "./language-detection";

test("reuses detection across preflight and execution, including in-flight work", async () => {
	const detector = mock(async (_text: string) => "en");
	const cache = createLanguageDetectionCache(() => 2, detector);
	await Promise.all([
		cache.detect("original sample"),
		cache.detect("original sample"),
	]);
	await cache.detect("original sample");
	expect(detector).toHaveBeenCalledTimes(1);
	await cache.detect("second sample");
	await cache.detect("third sample");
	await cache.detect("original sample");
	expect(detector).toHaveBeenCalledTimes(4);
	cache.clear();
	await cache.detect("original sample");
	expect(detector).toHaveBeenCalledTimes(5);
});
test("failed detection retries and sampling preserves the existing unary and stream inputs", async () => {
	const detector = mock(async (_text: string) => {
		if (detector.mock.calls.length === 1)
			throw new Error("synthetic detection failure");
		return "en";
	});
	const cache = createLanguageDetectionCache(() => 1, detector);
	await expect(cache.detect("sample")).rejects.toThrow();
	expect(await cache.detect("sample")).toBe("en");
	expect(sourceLanguageSample(["", "first", "second"])).toBe("first second");
	expect(sourceLanguageSample(["", "first", "second"], true)).toBe("first");
	expect(sourceLanguageSample(["a".repeat(600), "b"])).toHaveLength(512);
	const long = "a".repeat(600);
	await cache.detect(long);
	await cache.detect(long);
	expect(detector.mock.calls.at(-1)?.[0]).toBe(long);
});
