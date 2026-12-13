import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { DATA_CONTAINER, DATA_STYLE } from "~/utils/constants";

declare global {
	interface Window {
		__ptDocumentStyles?: Map<
			string,
			{ element: HTMLStyleElement; users: number }
		>;
	}
}

export const mountOverlay = (
	app: () => JSX.Element,
	options: { onError?: (error: unknown) => void; signal?: AbortSignal } = {},
) => {
	let active = true;
	let solidDispose: (() => void) | undefined;
	let releaseDocumentStyle: (() => void) | undefined;
	const container = document.createElement("div");
	container.style.display = "contents";
	container.setAttribute(DATA_CONTAINER, "");
	const root = container.attachShadow({ mode: "open" });
	const abort = () => {
		dispose();
		options.onError?.(new DOMException("Aborted", "AbortError"));
	};
	options.signal?.addEventListener("abort", abort, { once: true });
	if (options.signal?.aborted) abort();
	const stylePromise =
		import.meta.env.MODE === "production"
			? window.rpc.getContentStyles()
			: import("~/utils/css").then(({ getContentStyles }) =>
					getContentStyles(),
				);
	void stylePromise.then(
		([documentCss, shadowCss]: [string, string]) => {
			if (!active) return;
			if (documentCss) {
				window.__ptDocumentStyles ??= new Map();
				const styles = window.__ptDocumentStyles;
				let shared = styles.get(documentCss);
				if (!shared) {
					const element = document.createElement("style");
					element.textContent = documentCss;
					element.setAttribute(DATA_STYLE, "");
					document.head.appendChild(element);
					shared = { element, users: 0 };
					styles.set(documentCss, shared);
				}
				shared.users++;
				const entry = shared;
				releaseDocumentStyle = () => {
					if (--entry.users === 0) {
						entry.element.remove();
						styles.delete(documentCss);
					}
				};
			}
			const shadowStyle = document.createElement("style");
			shadowStyle.textContent = shadowCss;
			shadowStyle.setAttribute(DATA_STYLE, "");
			root.appendChild(shadowStyle);
			document.body.appendChild(container);
			try {
				solidDispose = render(app, root);
			} catch (error) {
				dispose();
				options.onError?.(error);
			}
		},
		(error) => {
			dispose();
			options.onError?.(error);
		},
	);
	function dispose() {
		if (!active) return;
		active = false;
		options.signal?.removeEventListener("abort", abort);
		solidDispose?.();
		container.remove();
		releaseDocumentStyle?.();
	}
	return dispose;
};
