import { afterEach, beforeEach, expect, test } from "bun:test";
import { selectionListener } from "./selection";

const previous = {
	document: globalThis.document,
	window: globalThis.window,
	MouseEvent: globalThis.MouseEvent,
};
let target: EventTarget;
let text = "Original selected paragraph";
const active = new Map<string, Set<EventListenerOrEventListenerObject>>();
class Pointer extends Event {
	clientX = 12;
	clientY = 34;
	constructor() {
		super("mouseup");
	}
}
beforeEach(() => {
	active.clear();
	text = "Original selected paragraph";
	target = new EventTarget();
	const add = target.addEventListener.bind(target);
	const remove = target.removeEventListener.bind(target);
	target.addEventListener = (name, listener, options) => {
		if (listener) {
			const listeners = active.get(name) ?? new Set();
			listeners.add(listener);
			active.set(name, listeners);
		}
		add(name, listener, options);
	};
	target.removeEventListener = (name, listener, options) => {
		if (listener) active.get(name)?.delete(listener);
		remove(name, listener, options);
	};
	Object.assign(globalThis, {
		document: target,
		window: { getSelection: () => ({ toString: () => text }) },
		MouseEvent: Pointer,
	});
});
afterEach(() => Object.assign(globalThis, previous));
const count = () =>
	[...active.values()].reduce((sum, values) => sum + values.size, 0);

for (const selecting of [false, true]) {
	test(`abort releases a pending selection ${selecting ? "after" : "before"} selectstart`, async () => {
		const lifetime = new AbortController();
		const listener = selectionListener(lifetime.signal);
		const pending = listener.next();
		if (selecting) target.dispatchEvent(new Event("selectstart"));
		expect(count()).toBe(selecting ? 3 : 1);
		lifetime.abort();
		expect(count()).toBe(0);
		expect((await pending).done).toBe(true);
	});
}
test("selection completes once and an empty gesture leaves the next selection usable", async () => {
	const lifetime = new AbortController();
	const listener = selectionListener(lifetime.signal);
	const pending = listener.next();
	text = "";
	target.dispatchEvent(new Event("selectstart"));
	target.dispatchEvent(new Pointer());
	expect(count()).toBe(1);
	text = "Original selected paragraph";
	target.dispatchEvent(new Event("selectstart"));
	target.dispatchEvent(new Pointer());
	const event = (await pending).value;
	expect(event?.selection.toString()).toBe(text);
	expect(event?.position).toEqual({ x: 12, y: 34 });
	expect(count()).toBe(0);
	lifetime.abort();
	expect((await listener.next()).done).toBe(true);
});
