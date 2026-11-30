import { describe, expect, test } from "bun:test";
import { DATA_CONTAINER, DATA_HIDE, DATA_TRANSLATED } from "~/utils/constants";
import "../../utils/test/dom-setup";
import { extractPageContent, findSummaryFrame } from "./extract";

const LONG = "A".repeat(240);

(globalThis as unknown as { window: unknown }).window = {
	getComputedStyle: () => ({
		display: "",
		visibility: "visible",
		opacity: "1",
	}),
	innerWidth: 1280,
	innerHeight: 900,
};

const mount = (html: string) => {
	document.body.innerHTML = `<article>${html}</article>`;
};

describe("extractPageContent", () => {
	test("reads the page's own text", () => {
		mount(`<p>${LONG}</p><p>${LONG}</p>`);

		const { content, truncated } = extractPageContent();

		expect(truncated).toBe(false);
		expect(content).toBe(`${LONG}\n\n${LONG}`);
	});

	test("keeps the original of a section that was translated", () => {
		// What the in-text translation leaves behind in the default parallel
		// mode: the host carries data-pt-translated, the translation is a
		// sibling container inside it. Reading the host must still yield the
		// page's own text, and the translation must not be repeated.
		mount(
			`<p ${DATA_TRANSLATED}="">${LONG}<div ${DATA_CONTAINER}="">译文一</div></p>`,
		);

		const { content } = extractPageContent();

		expect(content).toBe(LONG);
	});

	test("reads the translation once the original is gone", () => {
		// Replace mode empties the nodes it hides, so the container is the only
		// copy of this section left in the document.
		mount(
			`<p ${DATA_TRANSLATED}=""><span ${DATA_HIDE}=""></span><div ${DATA_CONTAINER}="">剩余内容</div></p>`,
		);

		const { content } = extractPageContent();

		expect(content).toBe("剩余内容");
	});

	test("does not read the extension's own overlay", () => {
		// The overlay container is not a translation of anything on the page.
		mount(`<p>${LONG}</p><div ${DATA_CONTAINER}="">悬浮球 UI 文本</div>`);

		const { content } = extractPageContent();

		expect(content).toBe(LONG);
	});

	test("distinguishes wrapper labels from short article text", () => {
		mount(
			'<div>Project name</div><iframe src="https://example.net/"></iframe>',
		);
		expect(extractPageContent()).toMatchObject({
			content: "Project name",
			hasBodyText: false,
		});

		mount("<p><em>A short article.</em></p>");
		expect(extractPageContent()).toMatchObject({
			content: "A short article.",
			hasBodyText: true,
		});
	});
});

describe("findSummaryFrame", () => {
	const frameBounds = (top: number): DOMRect =>
		({
			width: 800,
			height: 600,
			left: 0,
			top,
			right: 800,
			bottom: top + 600,
		}) as DOMRect;

	const framed = (html: string) => {
		document.body.innerHTML = html;
		for (const frame of document.querySelectorAll("iframe")) {
			Object.defineProperty(frame, "src", { value: frame.getAttribute("src") });
			frame.getBoundingClientRect = () => frameBounds(0);
		}
	};

	test("chooses the sole visible frame in the main content", () => {
		framed(`<main>
			<iframe src="https://example.net/article"></iframe>
			<div hidden><iframe src="https://example.net/hidden"></iframe></div>
			<nav><iframe src="https://example.net/navigation"></iframe></nav>
		</main>
		<aside><iframe src="https://example.net/sidebar"></iframe></aside>`);
		expect(findSummaryFrame()?.getAttribute("src")).toBe(
			"https://example.net/article",
		);
	});

	test("leaves multiple main frames and offscreen frames unselected", () => {
		framed(`<main>
			<iframe src="https://example.net/a"></iframe>
			<iframe src="https://example.net/b"></iframe>
		</main>`);
		expect(findSummaryFrame()).toBeUndefined();

		framed('<main><iframe src="https://example.net/a"></iframe></main>');
		const frame = document.querySelector("iframe");
		if (!frame) throw new Error("Missing test frame");
		frame.getBoundingClientRect = () => frameBounds(901);
		expect(findSummaryFrame()).toBeUndefined();
	});

	test("leaves a main frame unselected when another frame shares its URL", () => {
		framed(`<main><iframe src="https://example.net/a"></iframe></main>
			<div hidden><iframe src="https://example.net/a"></iframe></div>`);
		expect(findSummaryFrame()).toBeUndefined();
	});
});
