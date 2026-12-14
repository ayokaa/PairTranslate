import { browser, defineBackground } from "#imports";
import { OPEN_TRANSLATOR_POPUP_COMMAND } from "@/utils/constants";
import { WXT_TRANSPORTATION_NAME } from "~/utils/constants";
import {
	clearPageStateStored,
	PAGE_STATE_MESSAGE,
	savePageStateStored,
} from "~/utils/page-state";
import { type AllServices, type Server, setupWxtServer } from "~/utils/rpc";
import {
	patchStoredSettings,
	readStoredSettings,
	replaceStoredSettings,
} from "~/utils/settings/coordinator";
import { SETTINGS_UPDATE_MESSAGE } from "~/utils/settings/helper";
import { initializeSettings } from "~/utils/settings/init";
import { SettingsUpdateError } from "~/utils/settings/patch";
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
	const frameTranslationRelay = new FrameTranslationRelay((tabId, message) => {
		void browser.tabs.sendMessage(tabId, message).catch(() => {});
	});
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
			cacheSnapshot: translateService.cacheSnapshot,
			unary: translateService.unary,
			stream: translateService.stream,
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
		if (msg?.type === PAGE_STATE_MESSAGE && typeof msg.url === "string") {
			const operation =
				msg.action === "save"
					? savePageStateStored(msg.url, msg.patch)
					: msg.action === "clear"
						? clearPageStateStored(msg.url)
						: Promise.reject(new Error("Invalid page state action"));
			void operation.then(
				() => sendResponse({ ok: true }),
				() => sendResponse({ ok: false }),
			);
			return true;
		}
		if (msg?.type === SETTINGS_UPDATE_MESSAGE) {
			const operation =
				msg.op === "read"
					? readStoredSettings()
					: msg.op === "replace"
						? replaceStoredSettings(msg.settings)
						: msg.op === "patch" && Array.isArray(msg.patches)
							? patchStoredSettings(msg.patches)
							: Promise.reject(new SettingsUpdateError("invalid"));
			void operation.then(
				(settings) => sendResponse({ ok: true, settings }),
				(error) =>
					sendResponse({
						ok: false,
						error:
							error instanceof SettingsUpdateError
								? error.code
								: error?.name === "ZodError"
									? "invalid"
									: "storage",
					}),
			);
			return true;
		}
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
