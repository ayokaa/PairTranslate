import { DATA_CONTAINER } from "~/utils/constants";
import type { DOMSection } from "./types";

export const PARAGRAPH_INVALIDATED_EVENT =
	"pair-translate:paragraph-invalidated";
const writes = new WeakMap<Text, { oldValue: string; value: string }[]>();

export function setTranslationText(node: Text, value: string) {
	const changes = writes.get(node) ?? [];
	const change = { oldValue: node.data, value };
	changes.push(change);
	writes.set(node, changes);
	node.data = value;
	// Mutation observers run before this cleanup, including both the registry
	// and parser observers. A later page write must never inherit this exemption.
	queueMicrotask(() => {
		const remaining = writes.get(node)?.filter((item) => item !== change);
		if (remaining?.length) writes.set(node, remaining);
		else writes.delete(node);
	});
}

export function isTranslationMutation(record: MutationRecord) {
	const target =
		record.target instanceof Element
			? record.target
			: record.target.parentElement;
	if (target?.closest(`[${DATA_CONTAINER}]`)) return true;
	if (record.type === "characterData" && record.target instanceof Text) {
		const changes = writes.get(record.target);
		return (
			changes?.some((change) => change.oldValue === record.oldValue) &&
			changes.at(-1)?.value === record.target.data
		);
	}
	if (record.type === "childList") {
		const changed = [...record.addedNodes, ...record.removedNodes];
		return (
			changed.length > 0 &&
			changed.every(
				(node) => node instanceof Element && node.hasAttribute(DATA_CONTAINER),
			)
		);
	}
	return false;
}

export function notifyParagraphInvalidated(
	section: DOMSection,
	parent: Element,
	nodes: Node[],
) {
	window.dispatchEvent(
		new CustomEvent(PARAGRAPH_INVALIDATED_EVENT, {
			detail: { section, parent, nodes },
		}),
	);
}
