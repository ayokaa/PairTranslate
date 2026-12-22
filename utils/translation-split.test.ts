import { expect, test } from "bun:test";
import {
	joinSplitText,
	SPLIT_TEXT_MAX_CHARS,
	SPLIT_TEXT_TARGET_CHARS,
	type SplitTextResult,
	splitIntoSentences,
	splitTextForRetry,
} from "./translation-split";

const reconstruct = (result: SplitTextResult) =>
	result.leading +
	result.pieces.map((piece) => piece.text + piece.separator).join("") +
	result.trailing;

const english = (count: number) =>
	Array.from(
		{ length: count },
		(_, index) =>
			`Sentence ${index} keeps enough words to look like real prose on a page.`,
	).join(" ");

test("splits long English prose at sentence boundaries and reconstructs exactly", () => {
	const text = english(24);
	expect(text.length).toBeGreaterThan(SPLIT_TEXT_TARGET_CHARS);
	const result = splitTextForRetry(text);
	expect(result).toBeDefined();
	if (!result) return;

	expect(result.pieces.length).toBeGreaterThan(1);
	expect(reconstruct(result)).toBe(text);
	for (const piece of result.pieces) {
		expect(piece.text.length).toBeLessThanOrEqual(SPLIT_TEXT_MAX_CHARS);
	}
	// Packing targets whole sentences, so a cut keeps the terminator.
	expect(result.pieces.some((piece) => piece.text.endsWith("."))).toBe(true);
});

test("a per-model token budget rescales the piece target", () => {
	const text = english(80);
	const byDefault = splitTextForRetry(text);
	const wide = splitTextForRetry(text, 512);
	expect(byDefault).toBeDefined();
	expect(wide).toBeDefined();
	if (!byDefault || !wide) return;

	expect(wide.pieces.length).toBeLessThan(byDefault.pieces.length);
	for (const piece of wide.pieces) {
		expect(piece.text.length).toBeLessThanOrEqual(512 * 4);
	}

	// 64 tokens (~256 chars) splits text the 200-token default leaves whole.
	const medium = english(9);
	expect(medium.length).toBeGreaterThan(64 * 4);
	expect(medium.length).toBeLessThan(SPLIT_TEXT_TARGET_CHARS);
	expect(splitTextForRetry(medium)).toBeUndefined();
	expect(splitTextForRetry(medium, 64)).toBeDefined();
});

test("never cuts inline placeholders, code, math, links, or URLs", () => {
	const atom =
		"Keep [[PT0]] and `code()` and $x + y$ and [the guide](https://example.com/a(b)c) intact. ";
	const text = atom.repeat(30);
	const result = splitTextForRetry(text);
	expect(result).toBeDefined();
	if (!result) return;

	expect(reconstruct(result)).toBe(text);
	const tokens = (value: string) => value.match(/\[\[PT\d+\]\]/g) ?? [];
	expect(result.pieces.flatMap((piece) => tokens(piece.text))).toHaveLength(30);
	for (const piece of result.pieces) {
		expect(piece.text.includes("[[PT")).toBe(piece.text.includes("]]"));
		expect(piece.text.split("`").length % 2).toBe(1);
		expect(piece.text.includes("](")).toBe(piece.text.includes("https://"));
	}
});

test("splits CJK sentences without whitespace", () => {
	const text = Array.from(
		{ length: 50 },
		(_, index) => `第${index}句説明はここにあります。`,
	).join("");
	expect(splitTextForRetry(text)).toBeUndefined();
	const long = text.repeat(3);
	const result = splitTextForRetry(long);
	expect(result).toBeDefined();
	if (!result) return;
	expect(reconstruct(result)).toBe(long);
	expect(result.pieces.length).toBeGreaterThan(1);
	for (const piece of result.pieces) {
		expect(piece.text.endsWith("。")).toBe(true);
	}
});

test("hard-splits overlong text without breaking grapheme clusters", () => {
	const text = `👨‍👩‍👧‍👦${"word ".repeat(500)}`;
	const result = splitTextForRetry(text);
	expect(result).toBeDefined();
	if (!result) return;
	expect(reconstruct(result)).toBe(text);
	// No piece starts with a low surrogate or a ZWJ sequence fragment.
	for (const piece of result.pieces.slice(1)) {
		expect(piece.text.startsWith("\u200d")).toBe(false);
		expect(/^[\uDC00-\uDFFF]/.test(piece.text)).toBe(false);
	}
});

test("short text and single-sentence text are not split", () => {
	expect(splitTextForRetry("Too short to bother.")).toBeUndefined();
	// A single sentence below max stays whole; past max it must be hard-cut.
	expect(
		splitTextForRetry(`${"A single sentence ".repeat(40)}without punctuation`),
	).toBeUndefined();
	expect(
		splitTextForRetry(`${"A single sentence ".repeat(90)}without punctuation`),
	).toBeDefined();
	expect(splitIntoSentences("Only one sentence.")).toBeUndefined();
});

test("joining keeps failed pieces in the source language and preserves spacing", () => {
	const text = `${english(20)}`;
	const result = splitTextForRetry(text);
	expect(result).toBeDefined();
	if (!result) return;
	const translations = result.pieces.map((_, index) =>
		index === 1 ? undefined : `[${index}]`,
	);
	const joined = joinSplitText(result, translations);
	expect(joined.translated).toBe(result.pieces.length - 1);
	expect(joined.text).toContain(result.pieces[1].text);
	expect(joined.text).toContain("[0]");
	expect(joinSplitText(result, []).text).toBe(text);
});

test("sentence isolation splits a single packed piece into separate sentences", () => {
	const text = english(6);
	const result = splitIntoSentences(text);
	expect(result).toBeDefined();
	if (!result) return;
	expect(result.pieces).toHaveLength(6);
	expect(reconstruct(result)).toBe(text);
});
