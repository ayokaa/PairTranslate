import { createEffect, createSignal, onCleanup } from "solid-js";
import { useSettings } from "~/hooks/settings";
import { hasMeaningfulChars } from "~/utils/blank";
import {
	CONTENT_SELECTION_EVENT,
	type ContentSelectionAction,
} from "../runtime-api";
import { selectionListener } from "../selection";
import type { SelectEvent } from "../types";
import Tip from "./Tip";

export default (props: {
	onAction: (action: ContentSelectionAction) => void;
}) => {
	const [selectEvent, setSelectionEvent] = createSignal<SelectEvent>();
	const { settings } = useSettings();
	const initialSelection = (event: Event) => {
		const selected = (event as CustomEvent<SelectEvent>).detail;
		if (
			settings.basic.enabled &&
			settings.basic.selectionPopupEnabled &&
			hasMeaningfulChars(selected.selection?.toString().trim())
		)
			setSelectionEvent(selected);
	};
	window.addEventListener(CONTENT_SELECTION_EVENT, initialSelection);
	onCleanup(() =>
		window.removeEventListener(CONTENT_SELECTION_EVENT, initialSelection),
	);

	createEffect(async () => {
		if (settings.basic.enabled && settings.basic.selectionPopupEnabled) {
			const lifetime = new AbortController();
			const listener = selectionListener(lifetime.signal);
			onCleanup(() => lifetime.abort());
			for await (const event of listener) {
				setSelectionEvent(event);
			}
		}
	});

	return <Tip event={selectEvent()} onAction={props.onAction} />;
};
