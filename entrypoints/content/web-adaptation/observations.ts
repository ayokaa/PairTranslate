import type { DOMSection } from "~/utils/parser/types";

export type TranslationObservation = {
	source: string;
	translation: string;
	element: Element;
	elements?: Element[];
	occurrences?: number;
};

type StoredObservation = {
	source: string;
	translation: string;
	nodes: Map<Node, Element>;
};

type ObservationStore = {
	observations: Map<string, StoredObservation>;
	byNode: WeakMap<Node, string>;
	nodeCount: number;
	sourceCharacters: number;
	pairs: Map<string, number>;
};
declare global {
	interface Window {
		__ptObservations?: ObservationStore;
	}
}
const createStore = (): ObservationStore => ({
	observations: new Map(),
	byNode: new WeakMap(),
	nodeCount: 0,
	sourceCharacters: 0,
	pairs: new Map(),
});
const sharedStore = () => {
	if (typeof window === "undefined") return createStore();
	window.__ptObservations ??= createStore();
	return window.__ptObservations;
};
const store = sharedStore();
const observations = store.observations;
const sourcePairCounts = store.pairs;

/**
 * Shared character budget for original text: the sampled sources of one
 * analysis, the untranslated evidence and the observed pairs all draw on it.
 */
export const MAX_ADAPTATION_SOURCE_CHARACTERS = 50_000;
/**
 * Separate cap on retained DOM sections. The character budget already bounds
 * the text, but a single very short source can still be repeated on tens of
 * thousands of nodes.
 */
export const MAX_ADAPTATION_OBSERVATION_NODES = 50_000;
export const OBSERVATION_EVENT = "pair-translate:observation";

function normalizedSource(source: string): string {
	return source.replace(/\s+/g, " ").trim();
}

function retainSource(source: string): void {
	const key = normalizedSource(source);
	const count = sourcePairCounts.get(key);
	if (count === undefined) store.sourceCharacters += key.length;
	sourcePairCounts.set(key, (count ?? 0) + 1);
}

function releaseSource(source: string): void {
	const key = normalizedSource(source);
	const count = sourcePairCounts.get(key);
	if (count === undefined) return;
	if (count === 1) {
		sourcePairCounts.delete(key);
		store.sourceCharacters -= key.length;
	} else {
		sourcePairCounts.set(key, count - 1);
	}
}

function observationKey(source: string, translation: string): string {
	return JSON.stringify([
		source.replace(/\s+/g, " ").trim(),
		translation.replace(/\s+/g, " ").trim(),
	]);
}

function removeObservation(key: string): void {
	const observation = observations.get(key);
	if (!observation) return;
	observations.delete(key);
	for (const node of observation.nodes.keys()) store.byNode.delete(node);
	store.nodeCount -= observation.nodes.size;
	releaseSource(observation.source);
}

function removeNode(node: Node): void {
	const key = store.byNode.get(node);
	if (!key) return;
	store.byNode.delete(node);
	const observation = observations.get(key);
	if (!observation) return;
	observation.nodes.delete(node);
	store.nodeCount--;
	if (observation.nodes.size === 0) removeObservation(key);
}

function removeOldestObservation(): void {
	const oldest = observations.keys().next().value;
	if (oldest) removeObservation(oldest);
}

export function recordTranslationObservation(
	section: DOMSection,
	source: string,
	translation: string,
): void {
	const start = section[0];
	const element = start.parentElement;
	if (
		!element ||
		!source.trim() ||
		!translation.trim() ||
		source.length > MAX_ADAPTATION_SOURCE_CHARACTERS
	)
		return;
	const key = observationKey(source, translation);
	const previousKey = store.byNode.get(start);
	const previous = previousKey ? observations.get(previousKey) : undefined;
	if (previousKey === key && previous?.nodes.get(start) === element) return;
	if (previousKey) removeNode(start);

	let observation = observations.get(key);
	if (observation) {
		observations.delete(key);
	} else {
		observation = {
			source,
			translation,
			nodes: new Map(),
		};
		retainSource(observation.source);
	}
	observation.nodes.set(start, element);
	observations.set(key, observation);
	store.byNode.set(start, key);
	store.nodeCount++;
	while (
		store.nodeCount > MAX_ADAPTATION_OBSERVATION_NODES ||
		store.sourceCharacters > MAX_ADAPTATION_SOURCE_CHARACTERS
	) {
		removeOldestObservation();
	}
	window.dispatchEvent?.(new Event(OBSERVATION_EVENT));
}

/**
 * Cheap size check for schedulers.
 *
 * Building the full observation list walks every retained node, which is far
 * too expensive to repeat on each translated section.
 */
export function getTranslationObservationCount(): number {
	return observations.size;
}

export function getTranslationObservations(): TranslationObservation[] {
	const result: TranslationObservation[] = [];
	for (const [key, observation] of [...observations]) {
		for (const [node, element] of observation.nodes) {
			if (!node.isConnected || !element.isConnected) removeNode(node);
		}
		const current = observations.get(key);
		if (!current || current.nodes.size === 0) continue;
		const elements = [...new Set(current.nodes.values())];
		result.push({
			source: current.source,
			translation: current.translation,
			element: elements[0] as Element,
			elements,
			occurrences: current.nodes.size,
		});
	}
	return result;
}

/**
 * Drop the observation recorded for a node.
 *
 * A failed or skipped retranslation must not keep feeding the previous
 * source/translation pair to the adaptation model.
 */
export function removeTranslationObservation(node: Node): void {
	const key = store.byNode.get(node);
	if (!key) return;
	removeNode(node);
}

export function clearTranslationObservations(): void {
	observations.clear();
	store.byNode = new WeakMap();
	store.nodeCount = 0;
	store.sourceCharacters = 0;
	sourcePairCounts.clear();
}
