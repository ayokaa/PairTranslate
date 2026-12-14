import { hasMeaningfulChars } from "~/utils/blank";
import { CONTENT_SELECTION_EVENT } from "./runtime-api";
import type { SelectEvent } from "./types";

export function publishSelection(event: MouseEvent) {
	const selection = window.getSelection();
	if (!selection || !hasMeaningfulChars(selection.toString().trim())) return;
	window.dispatchEvent(
		new CustomEvent<SelectEvent>(CONTENT_SELECTION_EVENT, {
			detail: {
				selection,
				position: { x: event.clientX, y: event.clientY },
			},
		}),
	);
}

export async function* selectionListener(signal: AbortSignal) {
	while (!signal.aborted) {
		const { promise, resolve } = Promise.withResolvers<
			SelectEvent | undefined
		>();
		const cancel = listener(resolve);
		const abort = () => {
			cancel();
			resolve(undefined);
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			const event = await promise;
			if (event && !signal.aborted) yield event;
		} finally {
			cancel();
			signal.removeEventListener("abort", abort);
		}
	}
}

const listener = (callback: (data: SelectEvent) => void) => {
	let active = true;
	let selecting = false;
	const cancel = () => {
		active = false;
		document.removeEventListener("selectstart", start);
		document.removeEventListener("mouseup", finish);
		document.removeEventListener("touchend", finish);
	};
	const finish = (pointer: MouseEvent | TouchEvent) => {
		if (!active || !selecting) return;
		selecting = false;
		document.removeEventListener("mouseup", finish);
		document.removeEventListener("touchend", finish);
		const selection = window.getSelection();
		if (!selection || !hasMeaningfulChars(selection.toString().trim())) return;
		const point =
			pointer instanceof MouseEvent ? pointer : pointer.changedTouches[0];
		cancel();
		callback({ selection, position: { x: point.clientX, y: point.clientY } });
	};
	const start = () => {
		selecting = true;
		document.addEventListener("mouseup", finish, { passive: true });
		document.addEventListener("touchend", finish, { passive: true });
	};
	document.addEventListener("selectstart", start, { passive: true });
	return cancel;
};
