import { afterEach, expect, test } from "bun:test";
import "../test/dom-setup";
import { pendingRevealAnimations, watchRevealAnimations } from "./reveal";

const view = document.defaultView!;
const originalStyle = view.getComputedStyle;

afterEach(() => {
	view.getComputedStyle = originalStyle;
	document.body.innerHTML = "";
});

const buildParagraph = () => {
	document.body.innerHTML =
		'<p id="p">Visible text. <span id="late">Revealed text.</span></p>';
	const paragraph = document.querySelector("#p")!;
	const late = document.querySelector("#late")!;
	let opacity = "0";
	let display = "inline";
	view.getComputedStyle = ((element: Element) => ({
		display: element === late ? display : "block",
		visibility: "visible",
		opacity: element === late ? opacity : "1",
		clip: "auto",
		position: "static",
	})) as typeof view.getComputedStyle;

	return {
		paragraph,
		late,
		setOpacity(value: string) {
			opacity = value;
		},
		hide() {
			display = "none";
		},
	};
};

const animation = (
	target: Element,
	options: {
		timeline?: unknown;
		endTime?: number;
		keyframes?: Record<string, string>[];
		playState?: string;
		playbackRate?: number;
	} = {},
) =>
	({
		playState: options.playState ?? "running",
		timeline: options.timeline ?? target.ownerDocument.timeline,
		playbackRate: options.playbackRate ?? 1,
		effect: {
			target,
			getComputedTiming: () => ({ endTime: options.endTime ?? 400 }),
			getKeyframes: () =>
				options.keyframes ?? [{ opacity: "0" }, { opacity: "1" }],
		},
	}) as unknown as Animation;

const withAnimations = (element: Element, animations: Animation[]) => {
	Object.defineProperty(element, "getAnimations", {
		value: () => animations,
		configurable: true,
	});
};

test("only running finite opacity animations of transparent inline text can start a wait", () => {
	const { paragraph, late } = buildParagraph();
	const reveal = animation(late);
	withAnimations(paragraph, [
		reveal,
		animation(late, { timeline: { scroll: true } }),
		animation(late, { endTime: Infinity }),
		animation(late, { keyframes: [{ transform: "translateX(2px)" }] }),
		animation(late, { playState: "paused" }),
		animation(late, { playbackRate: 0 }),
		animation(paragraph),
	]);
	expect(pendingRevealAnimations(paragraph, [], () => true)).toEqual([reveal]);
	expect(pendingRevealAnimations(paragraph, [], () => false)).toEqual([]);
});

test("a visible running animation remains pending only if it was already being watched", () => {
	const { paragraph, late, setOpacity, hide } = buildParagraph();
	const reveal = animation(late);
	withAnimations(paragraph, [reveal]);
	expect(pendingRevealAnimations(paragraph, [], () => true)).toEqual([reveal]);
	setOpacity("0.5");
	expect(pendingRevealAnimations(paragraph, [], () => true)).toEqual([]);
	expect(pendingRevealAnimations(paragraph, [reveal], () => true)).toEqual([
		reveal,
	]);
	hide();
	expect(pendingRevealAnimations(paragraph, [reveal], () => true)).toEqual([]);
});

test("finishing or cancelling a reveal rechecks its paragraph", async () => {
	const complete = Promise.withResolvers<void>();
	const cancel = Promise.withResolvers<void>();
	const rechecked = Promise.withResolvers<void>();
	const dispose = watchRevealAnimations(
		[{ finished: complete.promise }, { finished: cancel.promise }],
		rechecked.resolve,
	);
	try {
		complete.resolve();
		cancel.reject(new DOMException("cancelled", "AbortError"));
		await rechecked.promise;
	} finally {
		dispose();
	}
});

test("stop watching without notifying after a scan ends", async () => {
	const complete = Promise.withResolvers<void>();
	const callbacks: string[] = [];
	const dispose = watchRevealAnimations([{ finished: complete.promise }], () =>
		callbacks.push("recheck"),
	);
	dispose();
	complete.resolve();
	await complete.promise;
	await Promise.resolve();
	expect(callbacks).toEqual([]);
});
