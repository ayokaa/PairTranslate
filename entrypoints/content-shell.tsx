import { onCleanup, onMount } from "solid-js";
import { defineUnlistedScript } from "#imports";
import { ContentStyle } from "~/components/Style";
import FloatingBall from "~/entrypoints/content/components/FloatingBall";
import FourFingerTap from "~/entrypoints/content/components/FourFingerTap";
import { mountOverlay } from "~/entrypoints/content/overlay";
import type { ContentStartOptions } from "~/entrypoints/content/runtime-api";
import { createKeyboardShortcut } from "~/hooks/keyboard-shortcut";
import { ProgressIndicatorProvider } from "~/hooks/progress-indicator";
import { SettingsProvider, useSettings } from "~/hooks/settings";
import { createTheme } from "~/hooks/theme";
import { useWebsiteRule, WebsiteRuleProvider } from "~/hooks/website-rule";
import { untilAlive } from "~/utils/alive";
import { getBaseModifierKey } from "~/utils/modifier";
import { loadPageState } from "~/utils/page-state";
import { waitRpc } from "~/utils/rpc/wxt-def";
import { getThemeClass } from "~/utils/theme";

const Shell = (props: ContentStartOptions & { ready: () => void }) => {
	const { settings } = useSettings();
	const rule = useWebsiteRule();
	const theme = createTheme();
	let active = true;
	let requested = false;
	const activate: ContentStartOptions["onAction"] = (action) => {
		requested = true;
		props.onAction(action);
	};
	createKeyboardShortcut(
		() => settings.basic.keyboardShortcut,
		(event) => activate({ kind: "event", event }),
		{
			enabled: () => settings.basic.keyboardShortcutEnabled,
			allowInInput: true,
		},
	);
	createKeyboardShortcut(
		() => settings.basic.keyboardShortcutForSummary,
		() => activate({ kind: "summary" }),
		{ enabled: () => settings.basic.keyboardShortcutSummarizes },
	);
	onMount(() => {
		props.ready();
		void (async () => {
			const state = settings.basic.restorePageState
				? await loadPageState(location.href)
				: undefined;
			if (!active || requested) return;
			if (state?.translateEnabled ?? rule.enableTranslation ?? false)
				props.onAction({ kind: "translate", enabled: true });
			if (state?.summaryOpen) props.onAction({ kind: "summary" });
		})();
	});
	const selection = (event: Event) => {
		if (
			settings.basic.selectionPopupEnabled &&
			window.getSelection()?.toString().trim()
		)
			activate({ kind: "event", event });
	};
	const modifier = (event: KeyboardEvent) => {
		if (
			settings.basic.selectionTranslateEnabled &&
			event.key ===
				getBaseModifierKey(settings.basic.selectionTranslateModifier)
		)
			activate({ kind: "event", event });
	};
	document.addEventListener("mouseup", selection);
	document.addEventListener("keydown", modifier, true);
	onCleanup(() => {
		active = false;
		document.removeEventListener("mouseup", selection);
		document.removeEventListener("keydown", modifier, true);
	});
	return (
		<div class="overlay-container" attr:data-theme={getThemeClass(theme())}>
			<ContentStyle />
			{(rule.floatingBallEnabled ?? settings.basic.floatingBallEnabled) && (
				<FloatingBall onSwitch={() => activate({ kind: "translate" })} />
			)}
			<FourFingerTap onToggle={() => activate({ kind: "translate" })} />
		</div>
	);
};

export default defineUnlistedScript(() => {
	window.__ptStartShell = async (options) => {
		await untilAlive(options.signal);
		await waitRpc();
		options.signal.throwIfAborted();
		let dispose = () => {};
		await new Promise<void>((ready, reject) => {
			dispose = mountOverlay(
				() => (
					<SettingsProvider>
						<ProgressIndicatorProvider>
							<WebsiteRuleProvider>
								<Shell {...options} ready={ready} />
							</WebsiteRuleProvider>
						</ProgressIndicatorProvider>
					</SettingsProvider>
				),
				{ onError: reject, signal: options.signal },
			);
		});
		return { dispose };
	};
});
