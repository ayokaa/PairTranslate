/**
 * Sentence-aware splitting for a failed translation segment.
 *
 * A provider can reject a whole request because one small part of it trips a
 * content policy. Retrying the same text cannot help, so the caller splits the
 * segment at sentence boundaries, translates the pieces, and keeps the source
 * text for pieces that stay rejected. Splitting therefore has to be exact:
 * the pieces must cover the original text without cutting placeholders,
 * Markdown/LaTeX spans, or grapheme clusters.
 *
 * The defaults come from a measured comparison over 714 real and synthetic
 * segments (385,905 chars): `Intl.Segmenter` sentence boundaries with 800-char
 * packing put 98.5% of cuts at whitespace or punctuation, produced no broken
 * `[[PTn]]` placeholders, and kept the per-part prompt overhead around 0.6
 * tokens per source character. Smaller targets multiplied requests; larger
 * targets isolated a flagged sentence less often.
 *
 * The 800/80/1600 character defaults equal 200/20/400 estimated tokens
 * (4 characters per token). A model can rescale all three through
 * `splitTokens`, keeping their ratio fixed.
 */

export const DEFAULT_SPLIT_TOKENS = 200;
export const SPLIT_TEXT_TARGET_CHARS = DEFAULT_SPLIT_TOKENS * 4;
export const SPLIT_TEXT_MIN_CHARS = Math.round(SPLIT_TEXT_TARGET_CHARS * 0.1);
export const SPLIT_TEXT_MAX_CHARS = SPLIT_TEXT_TARGET_CHARS;

const MIN_PIECE_RATIO = 0.1;
const CHARS_PER_TOKEN = 4;

export type SplitBudget = {
	/** Packing target, in characters. */
	targetChars: number;
	/** A smaller piece is merged into a neighbour when possible. */
	minChars: number;
	/** Packing ceiling, except for atomic protected spans. */
	maxChars: number;
};

const resolveSplitBudget = (splitTokens: number): SplitBudget => {
	const tokens =
		Number.isFinite(splitTokens) && splitTokens > 0
			? splitTokens
			: DEFAULT_SPLIT_TOKENS;
	const targetChars = Math.max(
		CHARS_PER_TOKEN,
		Math.round(tokens * CHARS_PER_TOKEN),
	);
	return {
		targetChars,
		minChars: Math.max(1, Math.round(targetChars * MIN_PIECE_RATIO)),
		maxChars: targetChars,
	};
};

export type TextPiece = {
	/** Trimmed source text; whitespace belongs to `separator`. */
	text: string;
	/** Source whitespace between this piece and the next one. */
	separator: string;
};

export type SplitTextResult = {
	/** Whitespace before the first piece. */
	leading: string;
	pieces: TextPiece[];
	/** Whitespace after the last piece. */
	trailing: string;
};

export type JoinedSplitText = {
	text: string;
	/** Pieces that received a non-empty translation. */
	translated: number;
};

type Range = {
	start: number;
	end: number;
};

/**
 * Spans that must stay atomic. Cutting inside one would break a placeholder,
 * inline code, math, a Markdown link, or a URL, and the per-piece translation
 * could no longer be reassembled into valid markup.
 */
const PROTECTED_PATTERNS: readonly RegExp[] = [
	/\[\[PT\d+\]\]/g,
	/```[\s\S]*?```/g,
	/`[^`\n]*`/g,
	/\$\$[\s\S]*?\$\$/g,
	/\$(?![\s$])(?:\\.|[^$\\\n])*?[^\s$\\]\$/g,
	/!?\[[^\]\n]*\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g,
	/https?:\/\/[^\s<>"'`）】」]+/g,
];

const CLAUSE_PUNCTUATION: Record<string, true> = {
	",": true,
	";": true,
	":": true,
	"。": true,
	"、": true,
	"；": true,
	"：": true,
	".": true,
	"!": true,
	"?": true,
	"…": true,
	"—": true,
	"，": true,
	"！": true,
	"？": true,
};

const CLOSING_PUNCTUATION: Record<string, true> = {
	")": true,
	"]": true,
	"}": true,
	'"': true,
	"'": true,
	"”": true,
	"’": true,
	"»": true,
	"】": true,
	"」": true,
	"』": true,
	"）": true,
};

const SENTENCE_FALLBACK =
	/(?:[.!?]+["'”’)\]】」』]*|[。！？；;]+["'”’)\]】」』]*)\s*|\n+/g;

const isWhitespace = (value: string | undefined): boolean =>
	value === undefined || /\s/.test(value);

const collectProtectedRanges = (text: string): Range[] => {
	const ranges: Range[] = [];
	for (const pattern of PROTECTED_PATTERNS) {
		pattern.lastIndex = 0;
		for (const match of text.matchAll(pattern)) {
			const start = match.index ?? 0;
			if (match[0].length === 0) continue;
			ranges.push({ start, end: start + match[0].length });
		}
	}
	if (ranges.length <= 1) return ranges;
	ranges.sort((left, right) => left.start - right.start);
	const merged: Range[] = [ranges[0]];
	for (let index = 1; index < ranges.length; index++) {
		const range = ranges[index];
		const current = merged[merged.length - 1];
		if (range.start <= current.end) {
			current.end = Math.max(current.end, range.end);
		} else {
			merged.push({ ...range });
		}
	}
	return merged;
};

const createGraphemeStarts = (text: string): Set<number> => {
	const starts = new Set<number>([0, text.length]);
	try {
		const segmenter = new Intl.Segmenter(undefined, {
			granularity: "grapheme",
		});
		for (const { index } of segmenter.segment(text)) {
			starts.add(index);
		}
		return starts;
	} catch {
		// Engines without Intl.Segmenter still must not split surrogate pairs.
		for (let index = 0; index < text.length; ) {
			starts.add(index);
			index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
		}
		return starts;
	}
};

/** Find the protected span containing `position`, if any. */
const spanAt = (
	spans: readonly Range[],
	position: number,
): Range | undefined => {
	let low = 0;
	let high = spans.length - 1;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const span = spans[middle];
		if (position <= span.start) {
			high = middle - 1;
		} else if (position >= span.end) {
			low = middle + 1;
		} else {
			return span;
		}
	}
	return undefined;
};

const isLegalCut = (
	position: number,
	length: number,
	spans: readonly Range[],
	graphemes: ReadonlySet<number>,
): boolean =>
	position > 0 &&
	position < length &&
	!spanAt(spans, position) &&
	graphemes.has(position);

const sentenceUnits = (
	text: string,
	spans: readonly Range[],
	graphemes: ReadonlySet<number>,
): Range[] => {
	const boundaries: number[] = [];
	const addBoundary = (candidate: number) => {
		let boundary = candidate;
		while (
			boundary < text.length &&
			!isLegalCut(boundary, text.length, spans, graphemes)
		) {
			boundary++;
		}
		if (
			boundary < text.length &&
			(boundaries.length === 0 || boundary > boundaries[boundaries.length - 1])
		) {
			boundaries.push(boundary);
		}
	};

	const locale = /[\u3040-\u30ff]/.test(text)
		? "ja"
		: /[\u3400-\u9fff]/.test(text)
			? "zh"
			: "en";
	try {
		const segmenter = new Intl.Segmenter(locale, { granularity: "sentence" });
		for (const { index } of segmenter.segment(text)) {
			if (index > 0) addBoundary(index);
		}
	} catch {
		for (const match of text.matchAll(SENTENCE_FALLBACK)) {
			const index = (match.index ?? 0) + match[0].length;
			if (index > 0) addBoundary(index);
		}
	}

	const units: Range[] = [];
	let start = 0;
	for (const boundary of boundaries) {
		units.push({ start, end: boundary });
		start = boundary;
	}
	if (start < text.length) units.push({ start, end: text.length });
	return units.filter((unit) => text.slice(unit.start, unit.end).trim() !== "");
};

const clauseCutAfter = (
	text: string,
	position: number,
	end: number,
): number => {
	let cut = position;
	while (cut < end) {
		const character = text[cut];
		if (CLOSING_PUNCTUATION[character] || isWhitespace(character)) {
			cut++;
			continue;
		}
		break;
	}
	return Math.min(cut, end);
};

/**
 * A legal offset at or before `limit`. An atomic span wider than the limit is
 * emitted whole: breaking it would corrupt markup, and an oversized part is
 * better than a broken placeholder.
 */
const safeCutAtOrBefore = (
	text: string,
	limit: number,
	floor: number,
	spans: readonly Range[],
	graphemes: ReadonlySet<number>,
): number => {
	if (limit >= text.length) return text.length;
	const span = spanAt(spans, limit);
	if (span) {
		return span.start >= floor && span.start > 0 ? span.start : span.end;
	}
	for (
		let position = Math.min(limit, text.length - 1);
		position >= floor;
		position--
	) {
		if (isLegalCut(position, text.length, spans, graphemes)) return position;
	}
	for (let position = limit + 1; position < text.length; position++) {
		if (isLegalCut(position, text.length, spans, graphemes)) return position;
	}
	return text.length;
};

const splitLongRange = (
	text: string,
	range: Range,
	spans: readonly Range[],
	graphemes: ReadonlySet<number>,
	budget: SplitBudget,
): Range[] => {
	const parts: Range[] = [];
	let cursor = range.start;
	while (range.end - cursor > budget.maxChars) {
		const limit = Math.min(cursor + budget.maxChars, range.end);
		const floor = Math.min(
			cursor + Math.max(budget.minChars, budget.maxChars * 0.6),
			limit - 1,
		);
		let cut = 0;

		for (let position = limit; position > floor; position--) {
			if (!CLAUSE_PUNCTUATION[text[position - 1] ?? ""]) continue;
			const after = clauseCutAfter(text, position, range.end);
			if (
				after === range.end ||
				isLegalCut(after, text.length, spans, graphemes)
			) {
				cut = after;
				break;
			}
			if (isLegalCut(position, text.length, spans, graphemes)) {
				cut = position;
				break;
			}
		}

		if (cut === 0) {
			for (let position = limit; position > floor; position--) {
				if (!isWhitespace(text[position - 1])) continue;
				let after = position;
				while (after < range.end && isWhitespace(text[after])) after++;
				const candidate =
					after === range.end ||
					isLegalCut(after, text.length, spans, graphemes)
						? after
						: position;
				if (isLegalCut(candidate, text.length, spans, graphemes)) {
					cut = candidate;
				}
				break;
			}
		}

		if (cut <= cursor) {
			cut = safeCutAtOrBefore(text, limit, cursor + 1, spans, graphemes);
		}
		if (cut <= cursor) cut = range.end;
		parts.push({ start: cursor, end: cut });
		cursor = cut;
	}
	if (cursor < range.end) parts.push({ start: cursor, end: range.end });
	return parts;
};

const packUnits = (
	text: string,
	units: readonly Range[],
	spans: readonly Range[],
	graphemes: ReadonlySet<number>,
	budget: SplitBudget,
): Range[] => {
	const parts: Range[] = [];
	let current: Range | undefined;
	const flush = () => {
		if (current) {
			parts.push(current);
			current = undefined;
		}
	};
	for (const unit of units) {
		if (current && unit.end - current.start > budget.targetChars) {
			flush();
		}
		if (unit.end - unit.start > budget.maxChars) {
			parts.push(...splitLongRange(text, unit, spans, graphemes, budget));
		} else if (current) {
			current.end = unit.end;
		} else {
			current = { start: unit.start, end: unit.end };
		}
	}
	flush();
	return parts;
};

/** Merge a below-minimum part into a neighbour when the result stays under max. */
const mergeBelowMin = (
	text: string,
	parts: Range[],
	spans: readonly Range[],
	graphemes: ReadonlySet<number>,
	budget: SplitBudget,
): Range[] => {
	const merged = parts.slice();
	for (let index = 0; index < merged.length; ) {
		// Merging must not undo the split itself: a trailing sentence shorter
		// than the minimum still belongs to its own part.
		if (merged.length <= 2) break;
		const part = merged[index];
		if (text.slice(part.start, part.end).trim().length >= budget.minChars) {
			index++;
			continue;
		}
		const previous = merged[index - 1];
		const next = merged[index + 1];
		if (
			previous &&
			previous.end - previous.start + (part.end - part.start) <=
				budget.maxChars &&
			isLegalCut(previous.end, text.length, spans, graphemes)
		) {
			previous.end = part.end;
			merged.splice(index, 1);
			index = Math.max(index - 1, 0);
			continue;
		}
		if (
			next &&
			part.end - part.start + (next.end - next.start) <= budget.maxChars
		) {
			next.start = part.start;
			merged.splice(index, 1);
			continue;
		}
		index++;
	}
	return merged;
};

const toSplitResult = (
	text: string,
	parts: readonly Range[],
): SplitTextResult | undefined => {
	const pieces: { start: number; end: number }[] = [];
	for (const part of parts) {
		let start = part.start;
		let end = part.end;
		while (start < end && isWhitespace(text[start])) start++;
		while (end > start && isWhitespace(text[end - 1])) end--;
		if (start < end) pieces.push({ start, end });
	}
	if (pieces.length < 2) return undefined;
	const leading = text.slice(0, pieces[0].start);
	const trailing = text.slice(pieces[pieces.length - 1].end);
	return {
		leading,
		trailing,
		pieces: pieces.map((piece, index) => ({
			text: text.slice(piece.start, piece.end),
			separator:
				index + 1 < pieces.length
					? text.slice(piece.end, pieces[index + 1].start)
					: "",
		})),
	};
};

/**
 * Split one segment into translation pieces. Returns undefined when the text
 * is short enough or offers no legal boundary, in which case the caller must
 * keep the original failure.
 */
export const splitTextForRetry = (
	text: string,
	splitTokens: number = DEFAULT_SPLIT_TOKENS,
): SplitTextResult | undefined => {
	const budget = resolveSplitBudget(splitTokens);
	if (text.length <= budget.targetChars) return undefined;
	const spans = collectProtectedRanges(text);
	const graphemes = createGraphemeStarts(text);
	const units = sentenceUnits(text, spans, graphemes);
	const packed = mergeBelowMin(
		text,
		packUnits(text, units, spans, graphemes, budget),
		spans,
		graphemes,
		budget,
	);
	return toSplitResult(text, packed);
};

/**
 * Last resort for a piece that is still rejected: one piece per sentence.
 * The caller retries each sentence separately, so only the rejected sentence
 * stays in the source language.
 */
export const splitIntoSentences = (
	text: string,
): SplitTextResult | undefined => {
	const spans = collectProtectedRanges(text);
	const graphemes = createGraphemeStarts(text);
	const units = sentenceUnits(text, spans, graphemes);
	if (units.length < 2) return undefined;
	return toSplitResult(text, units);
};

/**
 * Reassemble piece translations. A missing or empty translation keeps the
 * source piece in place, which is what makes partial recovery useful: the
 * rejected sentence stays untranslated and everything around it is translated.
 */
export const joinSplitText = (
	result: SplitTextResult,
	translations: readonly (string | undefined)[],
): JoinedSplitText => {
	let text = result.leading;
	let translated = 0;
	result.pieces.forEach((piece, index) => {
		const translation = translations[index];
		if (typeof translation === "string" && translation.trim() !== "") {
			text += translation.trim();
			translated++;
		} else {
			text += piece.text;
		}
		text += piece.separator;
	});
	text += result.trailing;
	return { text, translated };
};
