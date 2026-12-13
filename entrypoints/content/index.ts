import { browser, defineContentScript } from "#imports";
import { matchesKeyboardShortcut } from "~/hooks/keyboard-shortcut";
import { WEB_ADAPTATION_MESSAGE } from "~/utils/constants";
import {
	createFrameTranslationStateMessage,
	FRAME_TRANSLATION_PORT_NAME,
	isFrameTranslationStateMessage,
} from "~/utils/frame-translation";
import { listenSettings } from "~/utils/settings/helper";
import { FRAME_SUMMARY_MESSAGE } from "~/utils/summary/frame";
import type {
	ContentAction,
	ContentHandle,
	ContentStartOptions,
} from "./runtime-api";
import { PAGE_TRANSLATION_MESSAGE } from "./runtime-api";

export default defineContentScript({
	matches: ["<all_urls>"],
	allFrames: true,
	matchAboutBlank: true,
	main(ctx) {
		const isTopFrame = window.top === window;
		let enabled = false;
		let generation = 0;
		let lifetime = new AbortController();
		let shell: ContentHandle | undefined;
		let runtime: ContentHandle | undefined;
		let loading: Promise<ContentHandle | undefined> | undefined;
		let port: ReturnType<typeof browser.runtime.connect> | undefined;
		let translated = false;
		let shortcut = "";
		let summaryShortcut = "";
		let shortcutEnabled = false;
		let summaryShortcutEnabled = false;
		const pending: ContentAction[] = [];
		const importScript = (name: "content-shell" | "content-runtime") =>
			import(/* @vite-ignore */ browser.runtime.getURL(`/${name}.js`));
		const publish = (next: boolean) => {
			translated = next;
			try {
				if (isTopFrame)
					port?.postMessage(createFrameTranslationStateMessage(next));
			} catch {
				/* Navigation closes the port. */
			}
		};
		const options = (version: number): ContentStartOptions => ({
			signal: lifetime.signal,
			onAction: (action) => {
				if (generation === version && enabled) void activate(action);
			},
			onTranslationStateChange: (next) => {
				if (generation === version && enabled) publish(next);
			},
		});
		const capture = (event: Event) => {
			if (!loading) return;
			const previous = pending.at(-1);
			if (
				event.type === "mousemove" &&
				previous?.kind === "event" &&
				previous.event.type === "mousemove"
			)
				pending.pop();
			pending.push({ kind: "event", event });
		};
		const eventTypes = ["keyup", "mousedown", "mouseup", "mousemove"];
		const captureEvents = (attach: boolean) => {
			for (const type of eventTypes)
				attach
					? document.addEventListener(type, capture, true)
					: document.removeEventListener(type, capture, true);
		};
		async function activate(
			action?: ContentAction,
		): Promise<ContentHandle | undefined> {
			if (!enabled) return;
			if (runtime) {
				if (action) await runtime.command?.(action);
				return runtime;
			}
			if (action) pending.push(action);
			if (loading) return loading;
			const version = generation;
			captureEvents(true);
			loading = (async () => {
				await importScript("content-runtime");
				if (!enabled || generation !== version) return;
				const handle = await window.__ptStartRuntime?.(options(version));
				if (!handle) throw new Error("Content runtime did not register");
				if (!enabled || generation !== version) {
					handle.dispose();
					return;
				}
				runtime = handle;
				shell?.dispose();
				shell = undefined;
				captureEvents(false);
				for (const queued of pending.splice(0)) await handle.command?.(queued);
				return handle;
			})()
				.catch((error) => {
					console.error("Unable to activate PairTranslate", error);
					return undefined;
				})
				.finally(() => {
					if (generation === version) {
						loading = undefined;
						captureEvents(false);
					}
				});
			return loading;
		}
		const stop = () => {
			lifetime.abort();
			lifetime = new AbortController();
			generation++;
			publish(false);
			captureEvents(false);
			pending.length = 0;
			loading = undefined;
			shell?.dispose();
			shell = undefined;
			runtime?.dispose();
			runtime = undefined;
		};
		const connect = () => {
			port?.disconnect();
			port = browser.runtime.connect({ name: FRAME_TRANSLATION_PORT_NAME });
			port.onMessage.addListener((message) => {
				if (isTopFrame || !isFrameTranslationStateMessage(message)) return;
				if (message.enabled) void activate();
				else stop();
			});
			port.onDisconnect.addListener(() => {
				void browser.runtime.lastError;
			});
			if (isTopFrame) publish(translated);
		};
		const unlisten = listenSettings((settings) => {
			shortcut = settings?.basic.keyboardShortcut ?? "";
			summaryShortcut = settings?.basic.keyboardShortcutForSummary ?? "";
			shortcutEnabled = settings?.basic.keyboardShortcutEnabled ?? false;
			summaryShortcutEnabled =
				settings?.basic.keyboardShortcutSummarizes ?? false;
			const next = settings?.basic.enabled ?? false;
			if (next === enabled) return;
			enabled = next;
			stop();
			if (!enabled) {
				port?.disconnect();
				port = undefined;
				return;
			}
			connect();
			if (!isTopFrame) return;
			const version = generation;
			void importScript("content-shell")
				.then(() => {
					if (enabled && generation === version)
						return window.__ptStartShell?.(options(version));
				})
				.then((handle) => {
					if (!handle) return;
					if (!enabled || generation !== version || runtime) handle.dispose();
					else shell = handle;
				})
				.catch((error) =>
					console.error("Unable to start PairTranslate controls", error),
				);
		});
		const firstKey = (event: KeyboardEvent) => {
			if (!isTopFrame || !enabled || shell || runtime || !shortcutEnabled)
				return;
			if (
				summaryShortcutEnabled &&
				matchesKeyboardShortcut(event, summaryShortcut)
			) {
				event.preventDefault();
				event.stopPropagation();
				void activate({ kind: "summary" });
			} else if (matchesKeyboardShortcut(event, shortcut)) {
				event.preventDefault();
				event.stopPropagation();
				void activate({ kind: "event", event });
			}
		};
		document.addEventListener("keydown", firstKey, true);
		const messageListener: Parameters<
			typeof browser.runtime.onMessage.addListener
		>[0] = (message, _sender, respond) => {
			if (!message || typeof message !== "object" || !("type" in message))
				return;
			if (isTopFrame && message.type === PAGE_TRANSLATION_MESSAGE) {
				if (message.action === "inspect") {
					void Promise.resolve(
						runtime?.command?.({ kind: "inspect" }) ?? {
							sections: 0,
							detached: 0,
							batches: 0,
							emptyBatches: 0,
							pending: 0,
							running: 0,
							misses: 0,
							retainedMembers: 0,
						},
					).then(respond);
					return true;
				}
				if (message.action === "query") {
					respond({ enabled, translated });
					return;
				}
				if (!enabled) {
					respond({ enabled: false, translated: false });
					return;
				}
				const action: ContentAction =
					message.action === "summary"
						? { kind: "summary" }
						: { kind: "translate", enabled: message.enabled };
				void activate(action).then(
					() => respond({ enabled, translated }),
					() => respond({ enabled, translated, error: "failed" }),
				);
				return true;
			}
			if (message.type === FRAME_SUMMARY_MESSAGE && !isTopFrame) {
				if (!enabled) {
					respond(null);
					return;
				}
				const version = generation;
				void importScript("content-runtime")
					.then(() =>
						generation === version && enabled
							? window.__ptEmbeddedSummary?.(message.url)
							: null,
					)
					.then(respond, () => respond(null));
				return true;
			}
			if (!isTopFrame || runtime) return;
			const action: ContentAction | undefined =
				message.type === "generate-summary"
					? { kind: "summary" }
					: message.type === WEB_ADAPTATION_MESSAGE
						? { kind: "adaptation" }
						: undefined;
			if (!action) return;
			if (!enabled) {
				respond("disabled");
				return;
			}
			void activate()
				.then((handle) => handle?.command?.(action))
				.then(respond, () => respond("failed"));
			return true;
		};
		browser.runtime.onMessage.addListener(messageListener);
		const pageShow = (event: PageTransitionEvent) => {
			if (event.persisted && enabled) connect();
		};
		window.addEventListener("pageshow", pageShow);
		ctx.onInvalidated(() => {
			document.removeEventListener("keydown", firstKey, true);
			enabled = false;
			stop();
			unlisten();
			port?.disconnect();
			browser.runtime.onMessage.removeListener(messageListener);
			window.removeEventListener("pageshow", pageShow);
		});
	},
});
