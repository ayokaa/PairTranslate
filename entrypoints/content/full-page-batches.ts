import { batch as batchUpdates, createSignal, onCleanup } from "solid-js";
import { isTranslationConfigurationError } from "~/utils/errors";
import {
	getTokenizedMarkdownFromSection,
	type InlineTokenMap,
} from "~/utils/markdown";
import { nextTask } from "~/utils/next-task";
import { isDisplayOnlyMarkdown } from "~/utils/parser/math-section";
import type { DOMSection } from "~/utils/parser/types";
import type { EffectiveQueueSettings } from "~/utils/settings/services";
import { estimateTokens } from "~/utils/token-estimate";
import type { TranslationResponse } from "~/utils/translation-result";

export type SectionTextPair = [DOMSection, string, tokens?: InlineTokenMap];

// Reuse a reason created outside DOM callbacks so an abort stack cannot keep
// the mutation's removed paragraphs alive through a surviving batch.
const removedBatch = new DOMException(
	"Translation batch removed",
	"AbortError",
);

function extractSectionPair(section: DOMSection): SectionTextPair {
	const { text, tokens } = getTokenizedMarkdownFromSection(section);
	return [section, text, tokens];
}

export interface FullPageBatch {
	sections: () => SectionTextPair[];
	takeCached: () => TranslationResponse<string[]> | null | undefined;
	settled: () => void;
	remove: (section: DOMSection) => void;
}

// Mount loading portals only when the model has room for another batch.
export function createFullPageBatches(
	limits: EffectiveQueueSettings,
	publish: (batch: FullPageBatch) => void,
	discard: (batch: FullPageBatch) => void,
	probe?: (
		texts: string[],
		signal: AbortSignal,
	) => Promise<TranslationResponse<string[]> | null>,
	onIdle?: () => void,
) {
	let currentLimits = limits;
	const pending = new Set<DOMSection>();
	let cursor = pending.values();
	const owners = new Map<DOMSection, FullPageBatch>();
	let carry: SectionTextPair | undefined;
	const running = new Set<FullPageBatch>();
	const misses = new Set<FullPageBatch>();
	const controller = new AbortController();
	let probing = false;
	let firstBatch = true;

	let cancelStep: (() => void) | undefined;

	const hasRoom = () => running.size < currentLimits.requestConcurrency;
	// With a lookup available every batch is looked up before it is mounted, so
	// reading ahead never waits for a model slot. Without one, a batch is read
	// only when it can be translated straight away.
	const canRead = () => (probe ? !probing : hasRoom());
	const isIdle = () =>
		!pending.size && !carry && !running.size && !misses.size && !probing;

	function schedule() {
		if (controller.signal.aborted || cancelStep) return;
		// Not a timer: a long page is often left to translate in a background
		// tab, where every timer step would wait for the next full second.
		if ((hasRoom() && misses.size) || (canRead() && (pending.size || carry)))
			cancelStep = nextTask(dispatch);
		else if (isIdle()) onIdle?.();
	}

	function start(batch: FullPageBatch) {
		running.add(batch);
		publish(batch);
	}

	// One step per task: resume the oldest misses there is room for, or read
	// further ahead.
	function dispatch() {
		cancelStep = undefined;
		if (misses.size && hasRoom()) {
			batchUpdates(() => {
				for (const batch of misses) {
					if (!hasRoom()) break;
					misses.delete(batch);
					start(batch);
				}
			});
		} else if (canRead()) {
			if (probe) lookAhead(probe);
			else {
				const members = readBatch();
				if (members.length) start(createBatch(members).batch);
			}
		}
		schedule();
	}

	function readBatch() {
		const members: SectionTextPair[] = [];
		let tokens = 0;
		// Stop after one batch of DOM reads even when every section is skipped.
		for (let i = 0; i < currentLimits.maxBatchSize; i++) {
			const section = carry?.[0] ?? cursor.next().value;
			if (!section) break;
			pending.delete(section);
			const previous = carry;
			carry = undefined;
			if (
				!section[0].isConnected ||
				!section[1].isConnected ||
				section[0].parentNode !== section[1].parentNode
			)
				continue;
			const pair: SectionTextPair = previous ?? extractSectionPair(section);
			if (isDisplayOnlyMarkdown(pair[1])) continue;
			const cost = estimateTokens(pair[1]);
			if (members.length && tokens + cost > currentLimits.maxTokensPerBatch) {
				carry = pair;
				break;
			}
			tokens += cost;
			members.push(pair);
		}
		return members;
	}

	function createBatch(members: SectionTextPair[]) {
		const lookupMembers = [...members];
		const indices = new Map(members.map((member, index) => [member, index]));
		const lookupController = new AbortController();
		let cached: TranslationResponse<string[]> | null | undefined;
		const [sections, setSections] = createSignal(members);
		const batch: FullPageBatch = {
			sections,
			takeCached() {
				const result = cached;
				cached = undefined;
				return result;
			},
			settled() {
				if (running.delete(batch)) schedule();
			},
			remove(section) {
				owners.delete(section);
				const remaining = sections().filter(([node]) => node !== section);
				setSections(remaining);
				const removed = lookupMembers.findIndex(([node]) => node === section);
				if (removed !== -1) {
					indices.delete(lookupMembers[removed]);
					lookupMembers.splice(removed, 1);
				}
				if (!remaining.length) {
					lookupController.abort(removedBatch);
					misses.delete(batch);
					discard(batch);
					batch.settled();
				}
			},
		};
		for (const [section] of members) owners.set(section, batch);
		return {
			batch,
			members: lookupMembers,
			indices,
			signal: AbortSignal.any([controller.signal, lookupController.signal]),
			serve(response: TranslationResponse<string[]> | null) {
				cached = response;
			},
		};
	}

	// Look up one round of batches together and mount the cached ones in a
	// single update. Every mount makes the browser update layout and paint for
	// the whole document, so on a long page the number of updates, not the
	// lookups, bounds how fast an already translated page appears. A cached
	// batch never becomes a tracked request: it takes no model slot, does not
	// toggle the progress indicator, and is not hidden behind a slow miss.
	function lookAhead(lookup: NonNullable<typeof probe>) {
		const round: ReturnType<typeof createBatch>[] = [];
		// Serve the first available batch without waiting for a whole lookup
		// round. Later rounds use the model's own concurrency for throughput.
		const width = firstBatch ? 1 : currentLimits.requestConcurrency;
		for (let i = 0; i < width; i++) {
			const members = readBatch();
			if (members.length) round.push(createBatch(members));
			else if (!pending.size && !carry) break;
		}
		if (!round.length) return;
		firstBatch = false;
		probing = true;
		void Promise.all(
			round.map(async ({ members, signal }) => {
				try {
					return await lookup(
						members.map(([, text]) => text),
						signal,
					);
				} catch (error) {
					if (isTranslationConfigurationError(error))
						return {
							output: members.map(() => ""),
							skipped: false,
							errors: members.map(() => error.message),
						};
					// Let the normal translation path report lookup/transport errors.
					return null;
				}
			}),
		).then((responses) => {
			if (controller.signal.aborted) return;
			batchUpdates(() => {
				round.forEach(({ batch, members, indices, serve }, i) => {
					const response = responses[i];
					const remaining = batch.sections();
					// Every member was removed while the lookup was in flight.
					if (!remaining.length) return;
					if (!response) {
						serve(null);
						// The lookup already yielded to another task. Use an available
						// slot now, before the progressive scan resumes.
						if (hasRoom() && !misses.size) start(batch);
						else misses.add(batch);
						return;
					}
					if (remaining === members) serve(response);
					else {
						const positions = remaining.map((pair) => indices.get(pair) ?? -1);
						const skipped = response.skipped;
						serve({
							...response,
							output: positions.map((index) => response.output[index]),
							skipped: Array.isArray(skipped)
								? positions.map((index) => skipped[index])
								: skipped,
							errors:
								response.errors &&
								positions.map((index) => response.errors?.[index]),
						});
					}
					publish(batch);
				});
			});
			probing = false;
			schedule();
		});
	}

	onCleanup(() => {
		controller.abort();
		running.clear();
		misses.clear();
		cancelStep?.();
		pending.clear();
		owners.clear();
		carry = undefined;
	});

	return {
		get isIdle() {
			return isIdle();
		},
		stats: () => ({
			pending: pending.size + (carry ? 1 : 0),
			running: running.size,
			misses: misses.size,
			retainedMembers: owners.size,
		}),
		get scanWindow() {
			return currentLimits.maxBatchSize * currentLimits.requestConcurrency;
		},
		get batchSize() {
			return currentLimits.maxBatchSize;
		},
		updateLimits(next: EffectiveQueueSettings) {
			currentLimits = next;
			schedule();
		},
		add(section: DOMSection) {
			if (!pending.size) cursor = pending.values();
			pending.add(section);
			schedule();
		},
		remove(section: DOMSection) {
			pending.delete(section);
			if (carry?.[0] === section) carry = undefined;
			owners.get(section)?.remove(section);
			schedule();
		},
	};
}
