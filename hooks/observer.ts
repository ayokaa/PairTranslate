import { onCleanup } from "solid-js";
import { BLOCK_TAGS, DATA_CONTAINER } from "~/utils/constants";
import {
	isTranslationMutation,
	notifyParagraphInvalidated,
} from "~/utils/parser/mutation";
import type { DOMSection } from "~/utils/parser/types";

type Registration = {
	section: DOMSection;
	parent: Element;
	roots: Node[];
	nodes: Node[];
	enter: () => void;
	invalidate: () => void;
	visible: boolean;
};

export function createNodeObserver() {
	const records = new Set<Registration>();
	const nodes = new WeakMap<Node, Set<Registration>>();
	const parents = new WeakMap<Element, Set<Registration>>();
	const intersections = new Map<Element, Set<Registration>>();
	const endpoints = new WeakMap<Node, WeakMap<Node, Registration>>();
	let roots = new WeakSet<Node>();
	const intersectionObserver = new IntersectionObserver((entries) => {
		for (const entry of entries) {
			if (!entry.isIntersecting) continue;
			for (const record of intersections.get(entry.target) ?? []) {
				if (!record.visible) {
					record.visible = true;
					record.enter();
				}
			}
			intersectionObserver.unobserve(entry.target);
			intersections.delete(entry.target);
		}
	});
	const attach = (
		map: WeakMap<Node, Set<Registration>>,
		node: Node,
		record: Registration,
	) => {
		const members = map.get(node) ?? new Set<Registration>();
		members.add(record);
		map.set(node, members);
	};
	const unregister = (record: Registration) => {
		if (!records.delete(record)) return;
		for (const node of record.nodes) nodes.get(node)?.delete(record);
		parents.get(record.parent)?.delete(record);
		endpoints.get(record.section[0])?.delete(record.section[1]);
		const waiting = intersections.get(record.parent);
		waiting?.delete(record);
		if (waiting?.size === 0) {
			intersectionObserver.unobserve(record.parent);
			intersections.delete(record.parent);
		}
	};
	const intact = (record: Registration) =>
		record.roots.every(
			(node) => node.isConnected && node.parentNode === record.parent,
		);
	const mutationObserver = new MutationObserver((mutations) => {
		const affected = new Map<Registration, boolean>();
		const add = (record: Registration, changed: boolean) =>
			affected.set(record, Boolean(affected.get(record) || changed));
		for (const mutation of mutations) {
			if (isTranslationMutation(mutation)) continue;
			for (const record of nodes.get(mutation.target) ?? []) add(record, true);
			for (const removed of mutation.removedNodes) {
				const visit = (node: Node) => {
					for (const record of nodes.get(node) ?? [])
						add(record, mutation.target === record.parent);
					for (const child of node.childNodes) visit(child);
				};
				visit(removed);
			}
			if (mutation.target instanceof Element) {
				for (const record of parents.get(mutation.target) ?? []) {
					for (const added of mutation.addedNodes) {
						if (
							added instanceof Element &&
							(added.hasAttribute(DATA_CONTAINER) ||
								BLOCK_TAGS.includes(added.tagName))
						)
							continue;
						let inside = false;
						for (
							let node: Node | null = record.section[0];
							node;
							node = node.nextSibling
						) {
							if (node === added) {
								inside = true;
								break;
							}
							if (node === record.section[1]) break;
						}
						if (
							inside ||
							added.previousSibling === record.section[1] ||
							added.nextSibling === record.section[0]
						)
							add(record, true);
					}
				}
			}
		}
		for (const [record, changed] of affected) {
			if (!records.has(record) || (!changed && intact(record))) continue;
			unregister(record);
			record.invalidate();
			notifyParagraphInvalidated(record.section, record.parent, record.nodes);
		}
	});
	const observeRoot = (root: Node) => {
		if (roots.has(root)) return;
		roots.add(root);
		mutationObserver.observe(root, {
			childList: true,
			subtree: true,
			characterData: true,
			characterDataOldValue: true,
		});
	};
	observeRoot(document.body);
	onCleanup(() => {
		intersectionObserver.disconnect();
		mutationObserver.disconnect();
		records.clear();
		intersections.clear();
		roots = new WeakSet();
	});
	return {
		observe(
			section: DOMSection,
			enter: () => void,
			invalidate: () => void,
			fullPage: boolean,
		) {
			if (!section[0].isConnected || !section[1].isConnected) return;
			const parent = section[0].parentElement;
			if (
				!parent ||
				section[1].parentElement !== parent ||
				endpoints.get(section[0])?.has(section[1])
			)
				return;
			const sourceRoots: Node[] = [];
			for (let node: Node | null = section[0]; node; node = node.nextSibling) {
				sourceRoots.push(node);
				if (node === section[1]) break;
			}
			if (sourceRoots.at(-1) !== section[1]) return;
			const sourceNodes: Node[] = [];
			const visit = (node: Node) => {
				if (node instanceof Element && node.hasAttribute(DATA_CONTAINER))
					return;
				sourceNodes.push(node);
				for (const child of node.childNodes) visit(child);
			};
			sourceRoots.forEach(visit);
			const root = section[0].getRootNode();
			if (root instanceof ShadowRoot) sourceNodes.push(root.host);
			const record = {
				section,
				parent,
				roots: sourceRoots,
				nodes: sourceNodes,
				enter,
				invalidate,
				visible: fullPage,
			};
			records.add(record);
			for (const node of sourceNodes) attach(nodes, node, record);
			const byEnd =
				endpoints.get(section[0]) ?? new WeakMap<Node, Registration>();
			byEnd.set(section[1], record);
			endpoints.set(section[0], byEnd);
			const siblings = parents.get(parent) ?? new Set<Registration>();
			siblings.add(record);
			parents.set(parent, siblings);
			observeRoot(
				section[0].getRootNode() instanceof ShadowRoot
					? section[0].getRootNode()
					: document.body,
			);
			if (fullPage) enter();
			else {
				const waiting = intersections.get(parent) ?? new Set<Registration>();
				waiting.add(record);
				intersections.set(parent, waiting);
				intersectionObserver.observe(parent);
			}
			return () => unregister(record);
		},
		stats: () => ({
			sections: records.size,
			detached: [...records].filter((record) => !intact(record)).length,
			waitingVisibility: intersections.size,
		}),
	};
}
