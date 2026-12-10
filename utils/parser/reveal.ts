import { getPageContentHiddenReason } from "~/utils/page-content";

// Recheck a pending animation that is paused or retimed without a DOM mutation.
// The interval does not release a paragraph whose reveal is still running.
const REVEAL_RECHECK_MS = 2000;

export function pendingRevealAnimations(
	paragraph: Element,
	watched: readonly Animation[],
	isInlineSource: (element: Element) => boolean,
): Animation[] {
	return (paragraph.getAnimations?.({ subtree: true }) ?? []).filter(
		(animation) => {
			if (
				animation.playState !== "running" ||
				animation.playbackRate === 0 ||
				animation.timeline !== paragraph.ownerDocument.timeline
			)
				return false;

			const effect = animation.effect as KeyframeEffect | null;
			const target = effect?.target;
			if (
				!effect ||
				!(target instanceof Element) ||
				target === paragraph ||
				effect.pseudoElement ||
				!isInlineSource(target)
			)
				return false;

			const endTime = effect.getComputedTiming().endTime;
			if (
				typeof endTime !== "number" ||
				!Number.isFinite(endTime) ||
				!effect.getKeyframes().some((frame) => "opacity" in frame)
			)
				return false;

			const hiddenReason = getPageContentHiddenReason(target);
			if (watched.includes(animation))
				return hiddenReason === undefined || hiddenReason === "opacity";

			return (
				hiddenReason === "opacity" &&
				target.ownerDocument.defaultView?.getComputedStyle(target).opacity ===
					"0" &&
				!!target.textContent?.trim()
			);
		},
	);
}

export function watchRevealAnimations(
	animations: readonly { finished: Promise<unknown> }[],
	onRecheck: () => void,
): () => void {
	let notify: (() => void) | undefined = onRecheck;
	const dispose = () => {
		notify = undefined;
		clearTimeout(timer);
	};
	const recheck = () => {
		const callback = notify;
		dispose();
		callback?.();
	};
	const timer = setTimeout(recheck, REVEAL_RECHECK_MS);
	void Promise.allSettled(
		animations.map((animation) => animation.finished),
	).then(recheck);
	return dispose;
}
