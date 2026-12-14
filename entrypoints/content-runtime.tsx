import { defineUnlistedScript } from "#imports";
import App from "~/entrypoints/content/App";
import { mountOverlay } from "~/entrypoints/content/overlay";
import {
	CONTENT_COMMAND_EVENT,
	CONTENT_SELECTION_ACTION_EVENT,
	CONTENT_TRANSLATE_EVENT,
} from "~/entrypoints/content/runtime-api";
import { publishSelection } from "~/entrypoints/content/selection";
import {
	initializeWebAdaptation,
	runWebAdaptation,
} from "~/entrypoints/content/web-adaptation";
import { untilAlive } from "~/utils/alive";
import { getPageContext } from "~/utils/page-context";
import { waitRpc } from "~/utils/rpc/wxt-def";
import { getSettings } from "~/utils/settings/helper";
import { extractPageContent } from "~/utils/summary/extract";
import { getSummaryFrameUrl, isSummaryDisabled } from "~/utils/summary/frame";
import { getTranslationLifecycle } from "~/utils/translation-lifecycle";

function replay(event: Event) {
	const init = { bubbles: true, cancelable: true, composed: true };
	const clone =
		event instanceof KeyboardEvent
			? new KeyboardEvent(event.type, {
					...init,
					key: event.key,
					code: event.code,
					ctrlKey: event.ctrlKey,
					altKey: event.altKey,
					metaKey: event.metaKey,
					shiftKey: event.shiftKey,
					repeat: event.repeat,
				})
			: event instanceof MouseEvent
				? new MouseEvent(event.type, {
						...init,
						clientX: event.clientX,
						clientY: event.clientY,
						button: event.button,
						buttons: event.buttons,
						ctrlKey: event.ctrlKey,
						altKey: event.altKey,
						metaKey: event.metaKey,
						shiftKey: event.shiftKey,
					})
				: new Event(event.type, init);
	const target =
		event.target instanceof Node && event.target.isConnected
			? event.target
			: document;
	target.dispatchEvent(clone);
}

export default defineUnlistedScript(() => {
	window.__ptStartRuntime = async (options) => {
		await untilAlive(options.signal);
		await waitRpc();
		options.signal.throwIfAborted();
		let dispose = () => {};
		const stopAdaptation =
			window.top === window ? initializeWebAdaptation() : () => {};
		await new Promise<void>((ready, reject) => {
			dispose = mountOverlay(
				() => (
					<App
						initialSettings={options.settings}
						initialTranslationState={options.translated}
						onReady={ready}
					/>
				),
				{ onError: reject, signal: options.signal },
			);
		});
		return {
			dispose: () => {
				stopAdaptation();
				dispose();
			},
			command: async (action) => {
				if (action.kind === "inspect") return getTranslationLifecycle();
				if (action.kind === "translate")
					window.dispatchEvent(
						new CustomEvent(CONTENT_TRANSLATE_EVENT, {
							detail: action.enabled,
						}),
					);
				else if (action.kind === "event") {
					if (
						action.event instanceof MouseEvent &&
						action.event.type === "mouseup"
					)
						publishSelection(action.event);
					else replay(action.event);
				} else if (action.kind === "selection")
					window.dispatchEvent(
						new CustomEvent(CONTENT_SELECTION_ACTION_EVENT, {
							detail: action,
						}),
					);
				else if (action.kind === "summary")
					window.dispatchEvent(
						new CustomEvent(CONTENT_COMMAND_EVENT, {
							detail: { type: "generate-summary" },
						}),
					);
				else if (action.kind === "adaptation")
					return runWebAdaptation("manual");
			},
		};
	};
	window.__ptEmbeddedSummary = async (url) => {
		const settings = await getSettings();
		if (
			!settings.basic.enabled ||
			getSummaryFrameUrl(url) !== getSummaryFrameUrl(location.href) ||
			isSummaryDisabled(settings.websiteRules, location.hostname)
		)
			return null;
		const { content, truncated, hasBodyText } = extractPageContent();
		return hasBodyText
			? { content, truncated, pageContext: getPageContext() }
			: null;
	};
});
