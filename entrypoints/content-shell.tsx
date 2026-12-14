import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { defineUnlistedScript } from "#imports";
import { ContentStyle } from "~/components/Style";
import FloatingBall from "~/entrypoints/content/components/FloatingBall";
import FourFingerTap from "~/entrypoints/content/components/FourFingerTap";
import InTextTranslator from "~/entrypoints/content/components/InTextTranslator";
import ProgressIndicator from "~/entrypoints/content/components/ProgressIndicator";
import TipRenderer from "~/entrypoints/content/components/TipRenderer";
import { mountOverlay } from "~/entrypoints/content/overlay";
import type {
	ContentHandle,
	ContentStartOptions,
} from "~/entrypoints/content/runtime-api";
import { publishSelection } from "~/entrypoints/content/selection";
import {
	getTranslationObservationCount,
	OBSERVATION_EVENT,
} from "~/entrypoints/content/web-adaptation/observations";
import { createKeyboardShortcut } from "~/hooks/keyboard-shortcut";
import { createPageTranslationState } from "~/hooks/page-translation";
import { ProgressIndicatorProvider } from "~/hooks/progress-indicator";
import { SettingsProvider, useSettings } from "~/hooks/settings";
import { createTheme } from "~/hooks/theme";
import { useWebsiteRule, WebsiteRuleProvider } from "~/hooks/website-rule";
import { untilAlive } from "~/utils/alive";
import { getBaseModifierKey } from "~/utils/modifier";
import { waitRpc } from "~/utils/rpc/wxt-def";
import { getThemeClass } from "~/utils/theme";
import { getTranslationLifecycle } from "~/utils/translation-lifecycle";

const Shell = (
	props: ContentStartOptions & {
		ready: () => void;
		register: (command: NonNullable<ContentHandle["command"]>) => void;
	},
) => {
	const { settings } = useSettings();
	const rule = useWebsiteRule();
	const theme = createTheme();
	const isTop = window.top === window;
	const [controls, setControls] = createSignal(isTop);
	const translation = createPageTranslationState(
		props.onTranslationStateChange,
	);
	let adaptationReady = false;
	const prepareAdaptation = () => {
		if (
			isTop &&
			!adaptationReady &&
			settings.webAdaptation.autoEnabled &&
			getTranslationObservationCount() > 0
		) {
			adaptationReady = true;
			props.onAction({ kind: "runtime" });
		}
	};
	createEffect(() => {
		if (settings.webAdaptation.autoEnabled) prepareAdaptation();
	});
	window.addEventListener(OBSERVATION_EVENT, prepareAdaptation);
	onCleanup(() =>
		window.removeEventListener(OBSERVATION_EVENT, prepareAdaptation),
	);
	props.register(async (action) => {
		if (action.kind === "translate") translation.toggle(action.enabled);
		else if (action.kind === "controls") setControls(isTop && action.visible);
		else if (action.kind === "inspect") return getTranslationLifecycle();
		else if (
			action.kind === "event" &&
			action.event instanceof MouseEvent &&
			action.event.type === "mouseup"
		)
			publishSelection(action.event);
	});
	createKeyboardShortcut(
		() => settings.basic.keyboardShortcut,
		(event, inInput) => {
			if (inInput && settings.basic.inputTranslateEnabled)
				props.onAction({ kind: "event", event });
			else translation.toggle();
		},
		{
			enabled: () => controls() && settings.basic.keyboardShortcutEnabled,
			allowInInput: true,
		},
	);
	createKeyboardShortcut(
		() => settings.basic.keyboardShortcutForSummary,
		() => props.onAction({ kind: "summary" }),
		{ enabled: () => controls() && settings.basic.keyboardShortcutSummarizes },
	);
	onMount(() => props.ready());
	const modifier = (event: KeyboardEvent) => {
		if (
			controls() &&
			settings.basic.selectionTranslateEnabled &&
			event.key ===
				getBaseModifierKey(settings.basic.selectionTranslateModifier)
		)
			props.onAction({ kind: "event", event });
	};
	if (isTop) {
		document.addEventListener("keydown", modifier, true);
		onCleanup(() => {
			document.removeEventListener("keydown", modifier, true);
		});
	}
	return (
		<div class="overlay-container" attr:data-theme={getThemeClass(theme())}>
			<ContentStyle />
			<Show when={controls()}>
				<Show
					when={rule.floatingBallEnabled ?? settings.basic.floatingBallEnabled}
				>
					<FloatingBall
						translateEnabled={translation.enabled()}
						onSwitch={() => translation.toggle()}
					/>
				</Show>
				<FourFingerTap onToggle={() => translation.toggle()} />
				<TipRenderer onAction={props.onAction} />
				<ProgressIndicator />
			</Show>
			<Show when={translation.enabled()}>
				<InTextTranslator />
			</Show>
		</div>
	);
};

export default defineUnlistedScript(() => {
	window.__ptStartShell = async (options) => {
		await untilAlive(options.signal);
		await waitRpc();
		options.signal.throwIfAborted();
		let dispose = () => {};
		let command: NonNullable<ContentHandle["command"]> = async () => {};
		await new Promise<void>((ready, reject) => {
			dispose = mountOverlay(
				() => (
					<SettingsProvider initialSettings={options.settings}>
						<ProgressIndicatorProvider>
							<WebsiteRuleProvider>
								<Shell
									{...options}
									ready={ready}
									register={(handle) => {
										command = handle;
									}}
								/>
							</WebsiteRuleProvider>
						</ProgressIndicatorProvider>
					</SettingsProvider>
				),
				{ onError: reject, signal: options.signal },
			);
		});
		return { dispose, command };
	};
});
