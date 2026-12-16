import { browser, defineContentScript } from "#imports";
import { matchesKeyboardShortcut } from "~/hooks/keyboard-shortcut";
import {
	TRANSLATION_ACTIVITY_EVENT,
	WEB_ADAPTATION_MESSAGE,
} from "~/utils/constants";
import {
	createFrameTranslationStateMessage,
	FRAME_TRANSLATION_PORT_NAME,
	isFrameTranslationStateMessage,
} from "~/utils/frame-translation";
import type { SettingsSchema } from "~/utils/settings/def";
import { listenSettings } from "~/utils/settings/helper";
import { FRAME_SUMMARY_MESSAGE } from "~/utils/summary/frame";
import type {
	ContentAction,
	ContentHandle,
	ContentStartOptions,
} from "./runtime-api";
import {
	CONTENT_TRANSLATE_EVENT,
	CONTENT_TRANSLATION_STATE_EVENT,
	PAGE_TRANSLATION_MESSAGE,
	PAGE_TRANSLATION_PORT,
} from "./runtime-api";

export default defineContentScript({
	matches: ["<all_urls>"],
	allFrames: true,
	matchAboutBlank: true,
	main(ctx) {
		const isTopFrame = window.top === window;
		let enabled = false;
		let initialSettings: SettingsSchema | undefined;
		let generation = 0;
		let lifetime = new AbortController();
		let shell: ContentHandle | undefined;
		let runtime: ContentHandle | undefined;
		let loading: Promise<ContentHandle | undefined> | undefined;
		let shellLoading: Promise<ContentHandle | undefined> | undefined;
		let port: ReturnType<typeof browser.runtime.connect> | undefined;
		let portReconnectTimer: ReturnType<typeof setTimeout> | undefined;
		let recoverFrames = false;
		let selectionBeforeControls = false;
		let translated = false;
		let shortcut = "";
		let summaryShortcut = "";
		let shortcutEnabled = false;
		let summaryShortcutEnabled = false;
		const pageStatus = () => ({
			enabled,
			translated,
			running: Array.from(window.__ptProgress?.requests.values() ?? []).filter(
				(request) => request.kind === "page",
			).length,
			failed: document.querySelectorAll("[data-pt-error]").length,
			modelId: window.__ptProgress?.modelId,
		});
		const statusPorts = new Set<ReturnType<typeof browser.tabs.connect>>();
		const statusConnect: Parameters<
			typeof browser.runtime.onConnect.addListener
		>[0] = (statusPort) => {
			if (!isTopFrame || statusPort.name !== PAGE_TRANSLATION_PORT) return;
			statusPorts.add(statusPort);
			let active = true;
			const send = () =>
				queueMicrotask(() => {
					if (active) {
						try {
							statusPort.postMessage(pageStatus());
						} catch {
							/* Popup closed. */
						}
					}
				});
			window.addEventListener(CONTENT_TRANSLATION_STATE_EVENT, send);
			window.addEventListener(TRANSLATION_ACTIVITY_EVENT, send);
			statusPort.onDisconnect.addListener(() => {
				active = false;
				statusPorts.delete(statusPort);
				window.removeEventListener(CONTENT_TRANSLATION_STATE_EVENT, send);
				window.removeEventListener(TRANSLATION_ACTIVITY_EVENT, send);
			});
			send();
		};
		browser.runtime.onConnect.addListener(statusConnect);
		ctx.onInvalidated(() => {
			browser.runtime.onConnect.removeListener(statusConnect);
			for (const statusPort of statusPorts) statusPort.disconnect();
			statusPorts.clear();
		});
		const pending: ContentAction[] = [];
		const importScript = (name: "content-shell" | "content-runtime") =>
			import(/* @vite-ignore */ browser.runtime.getURL(`/${name}.js`));
		const publish = (next: boolean) => {
			translated = next;
			window.dispatchEvent(
				new CustomEvent(CONTENT_TRANSLATION_STATE_EVENT, { detail: next }),
			);
			try {
				if (isTopFrame) {
					const recovering = recoverFrames;
					recoverFrames = false;
					if (enabled && !port) connect();
					port?.postMessage({
						...createFrameTranslationStateMessage(next),
						...(recovering ? { recover: true } : {}),
					});
				}
			} catch {
				recoverFrames = isTopFrame && enabled;
				/* Navigation closes the port. */
			}
		};
		const options = (version: number): ContentStartOptions => ({
			get settings() {
				return initialSettings;
			},
			get translated() {
				return translated;
			},
			signal: lifetime.signal,
			onAction: (action) => {
				if (generation === version && enabled) void activate(action);
			},
			onTranslationStateChange: (next) => {
				if (generation === version && enabled) publish(next);
			},
		});
		async function startShell(): Promise<ContentHandle | undefined> {
			if (!enabled) return;
			if (shell) return shell;
			if (shellLoading) return shellLoading;
			const version = generation;
			shellLoading = (async () => {
				await importScript("content-shell");
				if (!enabled || generation !== version) return;
				const handle = await window.__ptStartShell?.(options(version));
				if (!handle) throw new Error("Translation controls did not register");
				if (!enabled || generation !== version) {
					handle.dispose();
					return;
				}
				shell = handle;
				if (runtime)
					await handle.command?.({ kind: "controls", visible: false });
				return handle;
			})()
				.catch((error) => {
					console.error("Unable to start PairTranslate controls", error);
					return undefined;
				})
				.finally(() => {
					if (version === generation) shellLoading = undefined;
				});
			return shellLoading;
		}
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
			if (isTopFrame && !port) connect();
			if (
				action?.kind === "translate" ||
				action?.kind === "inspect" ||
				(!runtime &&
					action?.kind === "event" &&
					action.event instanceof MouseEvent &&
					action.event.type === "mouseup")
			) {
				const handle = await startShell();
				await handle?.command?.(action);
				return handle;
			}
			if (runtime) {
				if (action) await runtime.command?.(action);
				return runtime;
			}
			if (action) {
				const previous = pending.at(-1);
				if (
					action.kind !== "event" ||
					previous?.kind !== "event" ||
					previous.event !== action.event
				)
					pending.push(action);
			}
			if (loading) return loading;
			const version = generation;
			captureEvents(true);
			loading = (async () => {
				await importScript("content-runtime");
				// The shell owns the live paragraphs and document styles.
				await startShell();
				if (!enabled || generation !== version) return;
				const handle = await window.__ptStartRuntime?.(options(version));
				if (!handle) throw new Error("Content runtime did not register");
				if (!enabled || generation !== version) {
					handle.dispose();
					return;
				}
				runtime = handle;
				await shell?.command?.({ kind: "controls", visible: false });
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
			clearPortReconnect();
			lifetime.abort();
			lifetime = new AbortController();
			generation++;
			publish(false);
			captureEvents(false);
			pending.length = 0;
			selectionBeforeControls = false;
			loading = undefined;
			shellLoading = undefined;
			shell?.dispose();
			shell = undefined;
			runtime?.dispose();
			runtime = undefined;
		};
		const clearPortReconnect = () => {
			if (portReconnectTimer !== undefined) {
				clearTimeout(portReconnectTimer);
				portReconnectTimer = undefined;
			}
		};
		const connect = () => {
			clearPortReconnect();
			port?.disconnect();
			const connection = browser.runtime.connect({
				name: FRAME_TRANSLATION_PORT_NAME,
			});
			port = connection;
			connection.onMessage.addListener((message) => {
				if (isTopFrame || !isFrameTranslationStateMessage(message)) return;
				if (message.enabled)
					void activate({ kind: "translate", enabled: true });
				else stop();
			});
			connection.onDisconnect.addListener(() => {
				void browser.runtime.lastError;
				if (port === connection) {
					port = undefined;
					recoverFrames = isTopFrame && enabled;
					if (isTopFrame && enabled && translated && !portReconnectTimer) {
						portReconnectTimer = setTimeout(() => {
							portReconnectTimer = undefined;
							if (enabled && translated && !port) {
								try {
									connect();
								} catch {
									/* Extension context may be invalidated. */
								}
							}
						}, 500);
					}
				}
			});
			if (isTopFrame) publish(translated);
		};
		const unlisten = listenSettings((settings) => {
			initialSettings = settings;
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
			void startShell();
		});
		const firstKey = (event: KeyboardEvent) => {
			if (
				!isTopFrame ||
				!enabled ||
				shell ||
				runtime ||
				(!shortcutEnabled && !summaryShortcutEnabled)
			)
				return;
			if (
				summaryShortcutEnabled &&
				matchesKeyboardShortcut(event, summaryShortcut)
			) {
				event.preventDefault();
				event.stopPropagation();
				void activate({ kind: "summary" });
			} else if (shortcutEnabled && matchesKeyboardShortcut(event, shortcut)) {
				event.preventDefault();
				event.stopPropagation();
				const inInput =
					event.target instanceof Element &&
					event.target.closest(
						"input,textarea,[contenteditable]:not([contenteditable='false'])",
					);
				void activate(
					inInput && initialSettings?.basic.inputTranslateEnabled
						? { kind: "event", event }
						: { kind: "translate" },
				);
			}
		};
		document.addEventListener("keydown", firstKey, true);
		const selectionStart = () => {
			if (isTopFrame && enabled && !shell && !runtime)
				selectionBeforeControls = true;
		};
		document.addEventListener("selectstart", selectionStart);
		const firstSelection = (event: MouseEvent) => {
			const interrupted = selectionBeforeControls;
			selectionBeforeControls = false;
			if (
				isTopFrame &&
				enabled &&
				(interrupted || !shell) &&
				!runtime &&
				!loading &&
				initialSettings?.basic.selectionPopupEnabled &&
				window.getSelection()?.toString().trim()
			)
				void activate({ kind: "event", event });
		};
		document.addEventListener("mouseup", firstSelection);
		const messageListener: Parameters<
			typeof browser.runtime.onMessage.addListener
		>[0] = (message, _sender, respond) => {
			if (!message || typeof message !== "object" || !("type" in message))
				return;
			if (!isTopFrame && isFrameTranslationStateMessage(message)) {
				if (!enabled) {
					respond(false);
					return;
				}
				if (!port) connect();
				if (message.enabled)
					void activate({ kind: "translate", enabled: true }).then(() =>
						respond(true),
					);
				else {
					stop();
					respond(true);
				}
				return true;
			}
			if (isTopFrame && message.type === PAGE_TRANSLATION_MESSAGE) {
				if (message.action === "inspect") {
					void Promise.resolve(
						shell?.command?.({ kind: "inspect" }) ?? {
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
					respond(pageStatus());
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
					() => respond(pageStatus()),
					() => respond({ ...pageStatus(), error: "failed" }),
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
		const translateCommand = (event: Event) => {
			if (enabled)
				void activate({
					kind: "translate",
					enabled: (event as CustomEvent<boolean | undefined>).detail,
				});
		};
		window.addEventListener(CONTENT_TRANSLATE_EVENT, translateCommand);
		const pageShow = (event: PageTransitionEvent) => {
			if (event.persisted && enabled) connect();
		};
		window.addEventListener("pageshow", pageShow);
		ctx.onInvalidated(() => {
			clearPortReconnect();
			document.removeEventListener("keydown", firstKey, true);
			document.removeEventListener("selectstart", selectionStart);
			document.removeEventListener("mouseup", firstSelection);
			enabled = false;
			stop();
			unlisten();
			port?.disconnect();
			browser.runtime.onMessage.removeListener(messageListener);
			window.removeEventListener(CONTENT_TRANSLATE_EVENT, translateCommand);
			window.removeEventListener("pageshow", pageShow);
		});
	},
});
