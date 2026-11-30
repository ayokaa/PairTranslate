import { onCleanup } from "solid-js";
import { browser } from "#imports";
import { useSettings } from "~/hooks/settings";
import { getPageContext } from "~/utils/page-context";
import { extractPageContent, findSummaryFrame } from "~/utils/summary/extract";
import {
	FRAME_SUMMARY_MESSAGE,
	getSummaryFrameUrl,
	isFrameSummaryMessage,
	isSummaryDisabled,
	type SummaryInput,
} from "~/utils/summary/frame";

export function registerEmbeddedSummary() {
	const { settings } = useSettings();
	const listener: Parameters<typeof browser.runtime.onMessage.addListener>[0] =
		(message, _sender, sendResponse) => {
			if (!isFrameSummaryMessage(message)) return;
			if (
				getSummaryFrameUrl(message.url) !== getSummaryFrameUrl(location.href) ||
				isSummaryDisabled(settings.websiteRules, location.hostname)
			) {
				sendResponse(null);
				return;
			}

			const { content, truncated, hasBodyText } = extractPageContent();
			const input: SummaryInput | null = hasBodyText
				? { content, truncated, pageContext: getPageContext() }
				: null;
			sendResponse(input);
		};
	browser.runtime.onMessage.addListener(listener);
	onCleanup(() => browser.runtime.onMessage.removeListener(listener));
}

export function requestEmbeddedSummary():
	| Promise<SummaryInput | undefined>
	| undefined {
	const frame = findSummaryFrame();
	const url = frame && getSummaryFrameUrl(frame.src);
	if (!frame || !url) return;

	return browser.runtime.sendMessage({ type: FRAME_SUMMARY_MESSAGE, url }).then(
		(input: SummaryInput | null | undefined) =>
			frame === findSummaryFrame() && url === getSummaryFrameUrl(frame.src)
				? (input ?? undefined)
				: undefined,
		() => undefined,
	);
}
