import { browser, defineBackground } from "#imports";
import { OPEN_TRANSLATOR_POPUP_COMMAND } from "@/utils/constants";
import { WXT_TRANSPORTATION_NAME } from "~/utils/constants";
import { type AllServices, type Server, setupWxtServer } from "~/utils/rpc";
import { initializeSettings } from "~/utils/settings/init";
import { isFrameSummaryMessage } from "~/utils/summary/frame";
import { openTranslatorPopup } from "~/utils/translator-window";
import { FrameTranslationRelay } from "./frame-translation";
import { createDictionaryService } from "./services/dictionary";
import { createMatchService } from "./services/match";
import { createStyleService } from "./services/style";
import { createTranslateService } from "./services/translate";
import { createWebAdaptationService } from "./services/web-adaptation";

export default defineBackground(() => {
	console.log("Pair Translate background script loaded", {
		id: browser.runtime.id,
	});
	const frameTranslationRelay = new FrameTranslationRelay();
	browser.runtime.onConnect.addListener(frameTranslationRelay.connect);

	const start = async () => {
		await initializeSettings();

		const translateService = await createTranslateService();
		const styleService = createStyleService();
		const matchService = createMatchService();
		const dictionaryService = createDictionaryService();
		const webAdaptationService = createWebAdaptationService();

		const clientImpl: Server<AllServices> = {
			ping: async () => "pong",

			cachedUnary: translateService.cachedUnary,
			unary: translateService.unary,
			stream: translateService.stream,
			batch: translateService.batch,
			clearCache: translateService.clearCache,
			cacheStats: translateService.cacheStats,
			queueStatus: translateService.queueStatus,

			getContentStyles: styleService.getContentStyles,

			matchParser: matchService.matchParser,
			matchWebsiteRule: matchService.matchWebsiteRule,

			lookup: dictionaryService.lookup,
			reserveWebAdaptationCheck: webAdaptationService.reserveWebAdaptationCheck,
			completeWebAdaptationCheck:
				webAdaptationService.completeWebAdaptationCheck,
			releaseWebAdaptationCheck: webAdaptationService.releaseWebAdaptationCheck,
			commitWebAdaptation: webAdaptationService.commitWebAdaptation,
			deleteWebAdaptationRule: webAdaptationService.deleteWebAdaptationRule,
		};

		setupWxtServer(clientImpl, WXT_TRANSPORTATION_NAME);
	};
	// Pages and frames can ping together while storage initialization is pending.
	// Share the in-flight promise so they all use one service and queue hub.
	let initialization: Promise<void> | undefined;
	const initialize = () => {
		initialization ??= start().catch((error) => {
			initialization = undefined;
			throw error;
		});
		return initialization;
	};

	// If there is no active session, background scripts will be killed.
	// So we should check if the RPC is ready before responding.
	browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
		if (msg === "ping") {
			void initialize().then(() => sendResponse("pong"));
			return true;
		}
		const tabId = sender.tab?.id;
		if (
			!isFrameSummaryMessage(msg) ||
			sender.frameId !== 0 ||
			tabId === undefined
		)
			return;
		const frameId = frameTranslationRelay.findSummaryFrame(tabId, msg.url);
		if (frameId === undefined) {
			sendResponse(null);
			return;
		}
		void browser.tabs.sendMessage(tabId, msg, { frameId }).then(
			(result) => sendResponse(result),
			() => sendResponse(null),
		);
		return true;
	});

	browser.commands.onCommand.addListener((command) => {
		if (command === OPEN_TRANSLATOR_POPUP_COMMAND) {
			openTranslatorPopup().catch((error) => {
				console.error("Failed to open translator popup via command", {
					error,
				});
			});
		}
	});
});
