import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { browser } from "#imports";
import {
	type PopupActions,
	usePopup,
} from "~/entrypoints/content/components/Popup";
import { createKeyboardShortcut } from "~/hooks/keyboard-shortcut";
import { useSettings } from "~/hooks/settings";
import { t } from "~/utils/i18n";
import { getPageContext } from "~/utils/page-context";
import { loadPageState, savePageState } from "~/utils/page-state";
import { createLogger } from "~/utils/rpc/logger";
import { extractPageContent } from "~/utils/summary/extract";
import { isSummaryDisabled, type SummaryInput } from "~/utils/summary/frame";
import {
	adaptGeometryToViewport,
	loadPopupGeometry,
	type PopupGeometry,
	savePopupGeometry,
} from "~/utils/summary/popup-storage";
import { requestEmbeddedSummary } from "../embedded-summary";
import { CONTENT_COMMAND_EVENT } from "../runtime-api";
import SummaryPanel from "./SummaryPanel";

const logger = createLogger(import.meta.env.DEV ? "debug" : "error", "Summary");

const SUMMARY_MESSAGE_TYPE = "generate-summary";
const SUMMARY_POPUP_WIDTH = 420;
const SUMMARY_POPUP_HEIGHT = 520;
const SUMMARY_POPUP_MARGIN = 12;

const clampPosition = (height: number) => ({
	x: SUMMARY_POPUP_MARGIN,
	y: Math.max(
		SUMMARY_POPUP_MARGIN,
		Math.min(80, window.innerHeight - height - SUMMARY_POPUP_MARGIN),
	),
});

export default () => {
	const popup = usePopup();
	const { settings } = useSettings();
	let popupActions: PopupActions | undefined;
	let messageListener: ((message: unknown) => void) | undefined;
	let resizeListener: (() => void) | undefined;
	let latestGeometry: PopupGeometry | null = null;
	let savedGeometry: PopupGeometry | null = null;
	let resizeAnchor: PopupGeometry | null = null;
	let latestRequest = 0;
	let active = true;
	const [panelInput, setPanelInput] = createSignal<SummaryInput>();
	const [refreshToken, setRefreshToken] = createSignal(0);

	const withCurrentViewport = (geometry: PopupGeometry): PopupGeometry => {
		const viewportWidth = window.innerWidth;
		const viewportHeight = window.innerHeight;
		if (viewportWidth > 0 && viewportHeight > 0) {
			return { ...geometry, viewportWidth, viewportHeight };
		}
		return geometry;
	};

	const getDefaultGeometry = (height: number): PopupGeometry => {
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const maxWidth = vw - SUMMARY_POPUP_MARGIN * 2;
		const maxHeight = vh - SUMMARY_POPUP_MARGIN * 2;
		const width =
			maxWidth > 0
				? Math.min(SUMMARY_POPUP_WIDTH, maxWidth)
				: SUMMARY_POPUP_WIDTH;
		const resolvedHeight = maxHeight > 0 ? Math.min(height, maxHeight) : height;
		return withCurrentViewport({
			...clampPosition(resolvedHeight),
			width,
			height: resolvedHeight,
		});
	};

	const resolveSummaryGeometry = (): {
		geometry: PopupGeometry;
		anchor: PopupGeometry;
	} => {
		if (savedGeometry) {
			const adapted = adaptGeometryToViewport(
				savedGeometry,
				window.innerWidth,
				window.innerHeight,
				SUMMARY_POPUP_MARGIN,
			);
			if (adapted) {
				const anchor =
					savedGeometry.viewportWidth && savedGeometry.viewportHeight
						? savedGeometry
						: adapted;
				return { geometry: adapted, anchor };
			}
		}
		const fallback = getDefaultGeometry(SUMMARY_POPUP_HEIGHT);
		return { geometry: fallback, anchor: fallback };
	};

	const getSummaryGeometry = () => resolveSummaryGeometry().geometry;

	const closeExistingPopup = () => {
		if (popupActions) {
			popupActions.close();
			popupActions = undefined;
		}
		latestGeometry = null;
		resizeAnchor = null;
		if (settings.basic.restorePageState) {
			savePageState(window.location.href, { summaryOpen: false }).catch(
				() => {},
			);
		}
	};

	const saveGeometry = (geometry: PopupGeometry) => {
		const persisted = withCurrentViewport(geometry);
		savedGeometry = persisted;
		resizeAnchor = persisted;
		savePopupGeometry(
			persisted,
			window.location.href,
			settings.summary.summaryGeometryMaxEntries,
		).catch((e) => logger.warn("Failed to save popup geometry:", e));
	};

	const onMoveEnd = (x: number, y: number) => {
		const current = latestGeometry ?? getSummaryGeometry();
		latestGeometry = withCurrentViewport({ ...current, x, y });
		saveGeometry(latestGeometry);
	};

	const onResizeEnd = (width: number, height: number) => {
		const current = latestGeometry ?? getSummaryGeometry();
		latestGeometry = withCurrentViewport({ ...current, width, height });
		saveGeometry(latestGeometry);
	};

	const handleWindowResize = () => {
		if (!popupActions?.isVisible() || !resizeAnchor) return;
		const adapted = adaptGeometryToViewport(
			resizeAnchor,
			window.innerWidth,
			window.innerHeight,
			SUMMARY_POPUP_MARGIN,
		);
		if (!adapted) return;
		latestGeometry = adapted;
		popupActions.setGeometry(
			adapted.x,
			adapted.y,
			adapted.width,
			adapted.height,
		);
	};

	const showSummary = (input: SummaryInput) => {
		const current = popupActions?.isVisible() && panelInput();
		if (current) {
			if (!input.content.trim()) return;
			if (
				current.content === input.content &&
				current.truncated === input.truncated &&
				JSON.stringify(current.pageContext) ===
					JSON.stringify(input.pageContext)
			) {
				setRefreshToken((token) => token + 1);
			} else {
				setPanelInput(input);
			}
			return;
		}
		closeExistingPopup();
		if (!input.content.trim()) {
			logger.warn("No content extracted");
			setPanelInput(undefined);
			popupActions = popup.addPopup({
				...getDefaultGeometry(160),
				content: () => (
					<div class="p-4 text-sm text-base-content/70">
						{t("summary.noContent")}
					</div>
				),
			});
			return;
		}

		logger.info("Creating summary popup");
		setPanelInput(input);

		const { geometry, anchor } = resolveSummaryGeometry();
		latestGeometry = geometry;
		resizeAnchor = anchor;
		popupActions = popup.addPopup(
			{
				x: geometry.x,
				y: geometry.y,
				width: geometry.width,
				height: geometry.height,
				pinned: settings.summary.summaryDefaultPinned,
				content: () => (
					<Show when={panelInput()}>
						{(input) => (
							<SummaryPanel
								content={input().content}
								truncated={input().truncated}
								pageContext={input().pageContext}
								refreshToken={refreshToken()}
							/>
						)}
					</Show>
				),
			},
			{ onMoveEnd, onResizeEnd },
		);
		if (settings.basic.restorePageState) {
			savePageState(window.location.href, { summaryOpen: true }).catch(
				() => {},
			);
		}
	};

	const handleGenerateSummary = () => {
		const request = ++latestRequest;
		const { href, hostname } = window.location;
		if (isSummaryDisabled(settings.websiteRules, hostname)) {
			closeExistingPopup();
			return;
		}
		const { content, truncated, hasBodyText } = extractPageContent();
		const localInput = { content, truncated, pageContext: getPageContext() };
		const embedded = !hasBodyText ? requestEmbeddedSummary() : undefined;
		if (!embedded) {
			showSummary(localInput);
			return;
		}
		void embedded.then((input) => {
			if (
				request === latestRequest &&
				active &&
				window.location.href === href &&
				!isSummaryDisabled(settings.websiteRules, hostname)
			)
				showSummary(input ?? localInput);
		});
	};

	onMount(() => {
		// Load saved geometry FIRST and only then restore the popup below. The
		// two reads are async and resolve in arbitrary order; if the page-state
		// read wins, handleGenerateSummary() runs while savedGeometry is still
		// null and getSummaryGeometry() falls back to the default position —
		// the "always resets to default after reload" bug. Guard with
		// !savedGeometry so a user move that raced ahead of the load isn't
		// overwritten by the stale persisted value.
		loadPopupGeometry(window.location.href)
			.then((g) => {
				if (!active) return;
				if (g && !savedGeometry) {
					savedGeometry = g;
				}
			})
			.catch((e) => logger.warn("Failed to load popup geometry:", e))
			.finally(() => {
				if (!active) return;
				// Restore the summary popup once on mount if it was open before
				// a reload/browser restart (when restorePageState is on). The
				// summary result itself is served from the background's
				// IndexedDB cache, so no new API request is issued.
				if (!settings.basic.restorePageState) return;
				loadPageState(window.location.href)
					.then((state) => {
						if (active && state?.summaryOpen) handleGenerateSummary();
					})
					.catch(() => {});
			});

		const listener = (message: unknown) => {
			logger.debug("Received message:", message);
			if (
				message &&
				typeof message === "object" &&
				"type" in message &&
				(message as { type: string }).type === SUMMARY_MESSAGE_TYPE
			) {
				logger.debug("Message matched, handling...");
				handleGenerateSummary();
			} else {
				logger.debug("Message ignored, type mismatch:", message);
			}
		};

		messageListener = listener;
		browser.runtime.onMessage.addListener(listener);
		const command = (event: Event) => listener((event as CustomEvent).detail);
		window.addEventListener(CONTENT_COMMAND_EVENT, command);
		onCleanup(() => window.removeEventListener(CONTENT_COMMAND_EVENT, command));

		resizeListener = handleWindowResize;
		window.addEventListener("resize", handleWindowResize, { passive: true });
	});

	onCleanup(() => {
		active = false;
		latestRequest++;
		if (messageListener) {
			browser.runtime.onMessage.removeListener(messageListener);
		}
		if (resizeListener) {
			window.removeEventListener("resize", resizeListener);
		}
	});

	createKeyboardShortcut(
		() => settings.basic.keyboardShortcutForSummary,
		() => {
			const modelId = settings.summary.summaryModel;
			if (!modelId) {
				logger.debug("Shortcut ignored: no summary model configured");
				return;
			}
			logger.info("Shortcut triggered");
			handleGenerateSummary();
		},
		{
			enabled: () =>
				settings.basic.keyboardShortcutEnabled &&
				settings.basic.keyboardShortcutSummarizes,
			allowInInput: false,
		},
	);

	return null;
};
