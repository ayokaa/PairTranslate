import { expect, test } from "bun:test";
import { PROMPT_ID } from "~/utils/constants";
import { mergeTranslationResults } from "./translation-results";

test("cache hits and out-of-order sub-batches keep source positions and explicit skips", () => {
	const result = mergeTranslationResults(
		["a", "b", "c", "d"],
		PROMPT_ID.batchTranslate,
		["cached a", undefined, "cached c", undefined],
		[
			{
				indices: [3],
				response: { output: ["d"], skipped: [true], reasoning: "fourth" },
			},
			{
				indices: [1],
				response: {
					output: ["translated b"],
					skipped: [false],
					reasoning: "second",
				},
			},
		],
	);
	expect(result.output).toEqual(["cached a", "translated b", "cached c", "d"]);
	expect(result.skipped).toEqual([false, false, false, true]);
	expect(result.reasoning).toBe("fourth\n\nsecond");
	expect(result.errors).toBeUndefined();
});
test("missing items and failures cannot erase successful cached neighbours or become skips", () => {
	const result = mergeTranslationResults(
		["a", "b", "c", "d", "e"],
		PROMPT_ID.batchTranslate,
		["cached a", undefined, undefined, undefined, undefined],
		[
			{
				indices: [1, 3],
				response: { output: ["translated b"], skipped: true },
			},
			{ indices: [2], error: new Error("synthetic provider failure") },
			{
				indices: [4],
				response: {
					output: ["ignored"],
					skipped: true,
					errors: ["invalid item"],
				},
			},
		],
	);
	expect(result.output).toEqual(["cached a", "translated b", "", "", ""]);
	expect(result.errors).toEqual([
		undefined,
		undefined,
		"synthetic provider failure",
		"Expected 2 translations, but got 1",
		"invalid item",
	]);
	expect(result.skipped).toEqual([false, true, false, false, false]);
});
test("cached identical text follows prompt semantics and scalar responses preserve explicit false", () => {
	const result = mergeTranslationResults(
		["a", "b"],
		PROMPT_ID.batchTranslate,
		["a", undefined],
		[{ indices: [1], response: { output: "b", skipped: false } }],
	);
	expect(result.skipped).toEqual([true, false]);
	expect(
		mergeTranslationResults(["a"], PROMPT_ID.summary, ["a"], []).skipped,
	).toEqual([false]);
});
