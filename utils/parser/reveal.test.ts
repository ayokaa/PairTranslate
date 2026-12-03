import { afterEach, expect, test } from "bun:test";
import "../test/dom-setup";
import { findTransparentText, watchPendingReveal } from "./reveal";

const view = document.defaultView!;
const originalStyle = view.getComputedStyle;

afterEach(() => {
	view.getComputedStyle = originalStyle;
	document.body.innerHTML = "";
});

type Styles = Map<Element, Partial<CSSStyleDeclaration>>;

const stubStyles = (styles: Styles) => {
	view.getComputedStyle = ((element: Element) => ({
		display: "block",
		visibility: "visible",
		opacity: "1",
		clip: "auto",
		position: "static",
		contentVisibility: "visible",
		...styles.get(element),
	})) as typeof view.getComputedStyle;
};

const animation = (
	options: {
		finished?: Promise<unknown>;
		timeline?: unknown;
		endTime?: number;
		keyframes?: Record<string, string>[];
		playState?: string;
	} = {},
) => ({
	playState: options.playState ?? "running",
	timeline: options.timeline,
	effect: {
		getComputedTiming: () => ({ endTime: options.endTime ?? 400 }),
		getKeyframes: () =>
			options.keyframes ?? [{ opacity: "0" }, { opacity: "1" }],
	},
	finished: options.finished ?? new Promise<never>(() => {}),
});

const withAnimations = (element: Element, animations: unknown[]) => {
	Object.defineProperty(element, "getAnimations", {
		value: () => animations,
		configurable: true,
	});
};

const buildParagraph = () => {
	document.body.innerHTML =
		'<p id="p"><span id="early">AI Recommended</span> <span id="late">Blowing Up</span> <span id="hidden">Hidden</span></p>';
	return {
		paragraph: document.querySelector("#p")!,
		early: document.querySelector("#early")!,
		late: document.querySelector("#late")!,
		hidden: document.querySelector("#hidden")!,
	};
};

const wait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

test("transparent text detection ignores structural hiding", () => {
	const { paragraph, late, hidden } = buildParagraph();
	stubStyles(
		new Map([
			[late, { opacity: "0" }],
			[hidden, { display: "none" }],
		]),
	);
	const found = findTransparentText(paragraph);
	expect(found).toHaveLength(1);
	expect(found[0]).toBe(late);
});

test("a fully visible paragraph needs no watch", () => {
	const { paragraph } = buildParagraph();
	stubStyles(new Map());
	expect(
		watchPendingReveal(paragraph, {
			onRecheck: () => {},
			onSettled: () => {},
		}),
	).toBeUndefined();
});

test("an in-flight fade-in rechecks once its animation finishes", async () => {
	const { paragraph, late } = buildParagraph();
	stubStyles(new Map([[late, { opacity: "0" }]]));
	let finish = () => {};
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	withAnimations(late, [animation({ finished })]);
	const events: string[] = [];
	const watch = watchPendingReveal(
		paragraph,
		{
			onRecheck: () => events.push("recheck"),
			onSettled: () => events.push("settled"),
		},
		{ capMs: 5000, settleMs: 5000 },
	);
	expect(watch).toBeDefined();
	await wait(20);
	expect(events).toEqual([]);
	finish();
	await wait(20);
	expect(events).toEqual(["recheck"]);
	watch?.dispose();
});

test("unchanged transparent text settles as permanent", async () => {
	const { paragraph, late } = buildParagraph();
	stubStyles(new Map([[late, { opacity: "0" }]]));
	const events: string[] = [];
	const watch = watchPendingReveal(
		paragraph,
		{
			onRecheck: () => events.push("recheck"),
			onSettled: () => events.push("settled"),
		},
		{ capMs: 5000, settleMs: 5 },
	);
	await wait(40);
	expect(events).toEqual(["settled", "recheck"]);
	watch?.dispose();
});

test("scroll-driven animations are never awaited", async () => {
	const { paragraph, late } = buildParagraph();
	stubStyles(new Map([[late, { opacity: "0" }]]));
	Object.defineProperty(document, "timeline", {
		value: {},
		configurable: true,
	});
	withAnimations(late, [animation({ timeline: { scroll: true } })]);
	const events: string[] = [];
	const watch = watchPendingReveal(
		paragraph,
		{
			onRecheck: () => events.push("recheck"),
			onSettled: () => events.push("settled"),
		},
		{ capMs: 5000, settleMs: 5 },
	);
	await wait(40);
	expect(events).toEqual(["settled", "recheck"]);
	watch?.dispose();
	Reflect.deleteProperty(document, "timeline");
});

test("endless animations are never awaited", async () => {
	const { paragraph, late } = buildParagraph();
	stubStyles(new Map([[late, { opacity: "0" }]]));
	withAnimations(late, [animation({ endTime: Number.POSITIVE_INFINITY })]);
	const events: string[] = [];
	const watch = watchPendingReveal(
		paragraph,
		{
			onRecheck: () => events.push("recheck"),
			onSettled: () => events.push("settled"),
		},
		{ capMs: 5000, settleMs: 5 },
	);
	await wait(40);
	expect(events).toEqual(["settled", "recheck"]);
	watch?.dispose();
});

test("an animation that never finishes still rechecks at the cap", async () => {
	const { paragraph, late } = buildParagraph();
	stubStyles(new Map([[late, { opacity: "0" }]]));
	withAnimations(late, [animation()]);
	const events: string[] = [];
	const watch = watchPendingReveal(
		paragraph,
		{
			onRecheck: () => events.push("recheck"),
			onSettled: () => events.push("settled"),
		},
		{ capMs: 20, settleMs: 5000 },
	);
	await wait(60);
	expect(events).toEqual(["recheck"]);
	watch?.dispose();
});

test("a reveal that starts before the window expires rechecks without settling", async () => {
	const { paragraph, late } = buildParagraph();
	const styles: Styles = new Map([[late, { opacity: "0" }]]);
	stubStyles(styles);
	const events: string[] = [];
	const watch = watchPendingReveal(
		paragraph,
		{
			onRecheck: () => events.push("recheck"),
			onSettled: () => events.push("settled"),
		},
		{ capMs: 5000, settleMs: 20 },
	);
	// The word becomes partially visible while the first window is still open.
	styles.set(late, { opacity: "0.4" });
	await wait(60);
	expect(events).toEqual(["recheck"]);
	watch?.dispose();
});

test("a second word joining the reveal keeps the paragraph pending", async () => {
	const { paragraph, early, late } = buildParagraph();
	const styles: Styles = new Map([[late, { opacity: "0" }]]);
	stubStyles(styles);
	const events: string[] = [];
	const watch = watchPendingReveal(
		paragraph,
		{
			onRecheck: () => events.push("recheck"),
			onSettled: () => events.push("settled"),
		},
		{ capMs: 5000, settleMs: 5 },
	);
	// Another word starts fading in before the first window expires.
	let finish = () => {};
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	styles.set(early, { opacity: "0" });
	withAnimations(early, [animation({ finished })]);
	await wait(30);
	expect(events).toEqual([]);
	finish();
	await wait(20);
	expect(events).toEqual(["recheck"]);
	watch?.dispose();
});
