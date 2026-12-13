import {
	createTranslationResponse,
	getIdenticalTranslationSkipped,
	type TranslationResponse,
} from "~/utils/translation-result";

export type IndexedTranslationResult = {
	indices: number[];
	response?: TranslationResponse<unknown>;
	error?: unknown;
};
export function translationFailureMessage(error: unknown): string {
	if (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof error.message === "string" &&
		error.message.trim()
	)
		return error.message;
	return "Translation failed";
}

/** Merge cache hits and sub-batches using source positions, never completion order. */
export function mergeTranslationResults(
	texts: string[],
	promptId: string,
	initial: (string | undefined)[],
	results: IndexedTranslationResult[],
): TranslationResponse<string[]> {
	const output = initial.slice();
	const explicit = new Array<boolean | undefined>(texts.length).fill(undefined);
	let errors: (string | undefined)[] | undefined;
	const fail = (index: number, message: string) => {
		output[index] = "";
		errors ??= new Array<string | undefined>(texts.length).fill(undefined);
		errors[index] = message;
	};
	const reasoning: string[] = [];
	for (const { indices, response, error } of results) {
		if (!response) {
			for (const index of indices)
				fail(index, translationFailureMessage(error));
			continue;
		}
		const values = Array.isArray(response.output)
			? response.output
			: [response.output];
		indices.forEach((index, position) => {
			if (response.errors?.[position]) {
				fail(index, response.errors[position]);
				return;
			}
			if (values[position] === undefined) {
				fail(
					index,
					`Expected ${indices.length} translations, but got ${values.length}`,
				);
				return;
			}
			output[index] = String(values[position]);
			explicit[index] = Array.isArray(response.skipped)
				? response.skipped[position]
				: response.skipped === true;
		});
		if (response.reasoning) reasoning.push(response.reasoning);
	}
	const translated = output.map((value) => value ?? "");
	const defaults = getIdenticalTranslationSkipped(
		texts,
		translated,
		promptId,
		errors,
	);
	const skipped = Array.isArray(defaults)
		? defaults
		: texts.map(() => defaults === true);
	for (let index = 0; index < texts.length; index++) {
		if (errors?.[index]) skipped[index] = false;
		else if (explicit[index] !== undefined)
			skipped[index] = explicit[index] === true;
	}
	return createTranslationResponse(texts, translated, promptId, {
		errors,
		skipped,
		reasoning: reasoning.length ? reasoning.join("\n\n") : undefined,
	});
}
