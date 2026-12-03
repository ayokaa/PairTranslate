import { DATA_CONTAINER, DATA_TRANSLATED } from "~/utils/constants";
import { getPageContentHiddenReason } from "~/utils/page-content";

/** A reveal may never hold a paragraph back longer than this. */
export const REVEAL_CAP_MS = 2000;
/** How long transparent text must stay unchanged before it counts as permanent. */
export const REVEAL_SETTLE_MS = 100;

export interface RevealWatch {
	readonly disposed: boolean;
	dispose(): void;
}

export interface RevealHandlers {
	/** The paragraph can be read again; the caller re-evaluates it. */
	onRecheck: () => void;
	/** The transparent text turned out to be permanent, not a reveal. */
	onSettled: () => void;
}

export interface RevealOptions {
	capMs?: number;
	settleMs?: number;
}

const isOwnUi = (element: Element): boolean =>
	element.hasAttribute(DATA_CONTAINER) || element.hasAttribute(DATA_TRANSLATED);

const carriesText = (element: Element): boolean =>
	(element.textContent ?? "").trim().length > 0;

/**
 * Elements inside `paragraph` whose text is invisible only because a fade-in
 * has not reached them yet. Structurally hidden subtrees are skipped: display,
 * visibility and clip never describe a reveal in progress.
 */
export function findTransparentText(paragraph: Element): Element[] {
	const view = paragraph.ownerDocument.defaultView;
	if (!view?.getComputedStyle) return [];
	const found: Element[] = [];
	const visit = (element: Element): void => {
		if (isOwnUi(element)) return;
		const style = view.getComputedStyle(element);
		if (style.display === "none") return;
		if (style.opacity === "0") {
			// Descendants inherit the reason, so the outermost hit is enough.
			if (
				carriesText(element) &&
				getPageContentHiddenReason(element) === "opacity"
			)
				found.push(element);
			return;
		}
		for (const child of element.children) visit(child);
	};
	for (const child of paragraph.children) visit(child);
	return found;
}

const documentTimelineOf = (element: Element): AnimationTimeline | undefined =>
	(element.ownerDocument as Document & { timeline?: AnimationTimeline })
		.timeline;

const isPendingReveal = (
	animation: Animation,
	documentTimeline: AnimationTimeline | undefined,
): boolean => {
	const { timeline, effect } = animation;
	// The spec also reports "pending"; lib.dom's union does not list it.
	const playState: string = animation.playState;
	if (playState !== "running" && playState !== "pending") return false;
	// Scroll- and view-driven animations have no wall-clock end to wait for.
	if (documentTimeline && timeline && timeline !== documentTimeline)
		return false;
	if (!effect) return false;
	const endTime = effect.getComputedTiming?.().endTime;
	if (typeof endTime !== "number" || !Number.isFinite(endTime)) return false;
	const keyframes = (effect as KeyframeEffect).getKeyframes?.();
	// Without keyframe access, any running animation counts as the reveal.
	return !keyframes || keyframes.some((frame) => "opacity" in frame);
};

const revealAnimations = (
	element: Element,
	paragraph: Element,
): Animation[] => {
	const getAnimations = (
		element as Element & { getAnimations?: () => Animation[] }
	).getAnimations;
	if (typeof getAnimations !== "function") return [];
	const documentTimeline = documentTimelineOf(paragraph);
	return getAnimations
		.call(element)
		.filter((animation) => isPendingReveal(animation, documentTimeline));
};

const elementIds = new WeakMap<Element, number>();
let nextElementId = 0;

const idOf = (element: Element): number => {
	const existing = elementIds.get(element);
	if (existing !== undefined) return existing;
	nextElementId += 1;
	elementIds.set(element, nextElementId);
	return nextElementId;
};

/**
 * Watch a paragraph whose inline text is currently transparent.
 *
 * Returns `undefined` when nothing is transparent. Otherwise the caller must
 * not emit the paragraph yet: `onRecheck` fires once the reveal finished, the
 * transparency changed, or the cap expired, and `onSettled` fires when the
 * transparent text turned out to be permanent rather than a reveal.
 */
export function watchPendingReveal(
	paragraph: Element,
	handlers: RevealHandlers,
	options: RevealOptions = {},
): RevealWatch | undefined {
	const capMs = options.capMs ?? REVEAL_CAP_MS;
	const settleMs = options.settleMs ?? REVEAL_SETTLE_MS;
	const view = paragraph.ownerDocument.defaultView;
	let transparent = findTransparentText(paragraph);
	if (transparent.length === 0 || !view) return undefined;

	let disposed = false;
	let baseline = "";
	const timers = new Set<ReturnType<typeof setTimeout>>();

	const dispose = () => {
		disposed = true;
		for (const timer of timers) clearTimeout(timer);
		timers.clear();
	};

	const finish = (settled: boolean) => {
		if (disposed) return;
		dispose();
		if (settled) handlers.onSettled();
		handlers.onRecheck();
	};

	const later = (run: () => void, ms: number) => {
		const timer = setTimeout(() => {
			timers.delete(timer);
			if (!disposed) run();
		}, ms);
		timers.add(timer);
	};

	const pendingAnimations = () =>
		transparent.flatMap((element) => revealAnimations(element, paragraph));

	const sample = () =>
		transparent
			.map(
				(element) =>
					`${idOf(element)}:${view.getComputedStyle(element).opacity}`,
			)
			.join("|");

	const waitForAnimations = (animations: Animation[]) => {
		void Promise.allSettled(
			animations.map((animation) => animation.finished),
		).then(() => finish(false));
	};

	const settle = () => {
		transparent = findTransparentText(paragraph);
		if (transparent.length === 0) return finish(false);
		const animations = pendingAnimations();
		if (animations.length > 0) return waitForAnimations(animations);
		const current = sample();
		if (current !== baseline) {
			baseline = current;
			return later(settle, settleMs);
		}
		// Nothing moved and nothing is animating: the text is simply transparent.
		return finish(true);
	};

	baseline = sample();
	later(() => finish(false), capMs);
	const animations = pendingAnimations();
	if (animations.length > 0) waitForAnimations(animations);
	else later(settle, settleMs);

	return {
		get disposed() {
			return disposed;
		},
		dispose,
	};
}
