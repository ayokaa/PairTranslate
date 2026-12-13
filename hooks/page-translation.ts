import { createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { loadPageState, savePageState } from "~/utils/page-state";
import { useSettings } from "./settings";
import { useWebsiteRule } from "./website-rule";

export function createPageTranslationState(
	onChange: (enabled: boolean) => void,
) {
	const { settings } = useSettings();
	const rule = useWebsiteRule();
	const isTop = window.top === window;
	const [enabled, setEnabled] = createSignal(false);
	const [explicit, setExplicit] = createSignal(false);
	const [restored, setRestored] = createSignal(false);
	let active = true;
	onCleanup(() => {
		active = false;
	});
	createEffect(() => onChange(enabled()));
	createEffect(() => {
		if (!restored() || explicit()) return;
		if (rule.enableTranslation !== undefined)
			setEnabled(rule.enableTranslation);
	});
	onMount(() => {
		if (!isTop || !settings.basic.restorePageState) {
			setRestored(true);
			return;
		}
		void loadPageState(location.href)
			.then((state) => {
				if (active && !explicit() && state) {
					setEnabled(state.translateEnabled);
					setExplicit(true);
				}
			})
			.catch(() => {})
			.finally(() => {
				if (active) setRestored(true);
			});
	});
	return {
		enabled,
		toggle(next?: boolean) {
			const value = next ?? !enabled();
			setEnabled(value);
			setExplicit(true);
			if (isTop && settings.basic.restorePageState)
				void savePageState(location.href, { translateEnabled: value }).catch(
					() => {},
				);
		},
	};
}
