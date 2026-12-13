import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { DATA_CONTAINER, DATA_STYLE } from "~/utils/constants";

export const mountOverlay = (
	app: () => JSX.Element,
	options: { onError?: (error: unknown) => void; signal?: AbortSignal } = {},
) => {
	let active = true;
	let frame: number | undefined;
	let solidDispose: (() => void) | undefined;
	let documentStyle: HTMLStyleElement | undefined;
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
			frame = requestAnimationFrame(() => {
				frame = undefined;
				if (!active) return;
				if (documentCss) {
					documentStyle = document.createElement("style");
					documentStyle.textContent = documentCss;
					documentStyle.setAttribute(DATA_STYLE, "");
					document.head.appendChild(documentStyle);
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
			});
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
		if (frame !== undefined) cancelAnimationFrame(frame);
		solidDispose?.();
		container.remove();
		documentStyle?.remove();
	}
	return dispose;
};
