import { afterEach, expect, test } from "bun:test";
import { render } from "solid-js/web";
import {
	clearTranslationObservations,
	getTranslationObservationCount,
	getTranslationObservations,
} from "../web-adaptation/observations";
import { TranslationRender } from "./InTextTranslate";

const originalWindow = globalThis.window;
const disposers: (() => void)[] = [];
const nodes: Element[] = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	for (const node of nodes.splice(0)) node.remove();
	clearTranslationObservations();
	if (originalWindow) Object.assign(globalThis, { window: originalWindow });
	else Reflect.deleteProperty(globalThis, "window");
});

function mount() {
	Object.assign(globalThis, {
		window: { dispatchEvent: () => {}, location: { hostname: "example.test" } },
	});
	const paragraph = document.createElement("p");
	paragraph.textContent = "Source text";
	document.body.appendChild(paragraph);
	const host = document.createElement("div");
	document.body.appendChild(host);
	nodes.push(paragraph, host);
	const source = paragraph.firstChild;
	if (!source) throw new Error("Missing fixture source");
	const dispose = render(
		() => (
			<TranslationRender
				section={[source, source]}
				source="Source text"
				text="译文"
				loading={false}
				skipped={false}
				hideOriginal={false}
				showLanguageIcon={false}
				showTranslationActions={false}
			/>
		),
		host,
	);
	disposers.push(dispose);
	return { paragraph, dispose };
}

test("unmounting a translated section releases its observation without a later adaptation scan", () => {
	const { paragraph, dispose } = mount();
	expect(getTranslationObservationCount()).toBe(1);
	paragraph.remove();
	dispose();
	expect(getTranslationObservationCount()).toBe(0);
});

test("removing one occurrence preserves the other live translation observation", () => {
	const first = mount();
	const second = mount();
	expect(getTranslationObservationCount()).toBe(1);
	first.dispose();
	const observations = getTranslationObservations();
	expect(observations).toHaveLength(1);
	expect(observations[0]?.elements).toEqual([second.paragraph]);
	expect(observations[0]?.occurrences).toBe(1);
});
