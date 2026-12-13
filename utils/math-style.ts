import { browser } from "#imports";
import { DATA_STYLE } from "~/utils/constants";

const documents = new WeakMap<
	Document,
	{ link: HTMLLinkElement; users: number }
>();

export function acquireMathStyle(doc: Document): () => void {
	let state = documents.get(doc);
	if (!state) {
		const link = doc.createElement("link");
		link.setAttribute(DATA_STYLE, "");
		link.rel = "stylesheet";
		link.href = browser.runtime.getURL("/katex/katex.min.css");
		doc.head.appendChild(link);
		state = { link, users: 0 };
		documents.set(doc, state);
	}
	state.users++;
	return () => {
		if (--state.users === 0) {
			state.link.remove();
			documents.delete(doc);
		}
	};
}
