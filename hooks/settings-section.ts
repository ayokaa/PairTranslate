import { trackStore } from "@solid-primitives/deep";
import { createEffect, untrack } from "solid-js";
import { createStore, reconcile, unwrap } from "solid-js/store";
import type { SettingsSchema } from "~/utils/settings/def";
import { applySettingsPatches, diffSettings } from "~/utils/settings/patch";
import { useSettings } from "./settings";

export function useSettingsSection<K extends "translate" | "summary" | "queue">(
	key: K,
) {
	const { settings, setSettingsPatch } = useSettings();
	let previous = structuredClone(unwrap(settings[key]));
	const [localSettings, setLocalSettings] = createStore(previous);
	createEffect(() => {
		const latest = structuredClone(unwrap(trackStore(settings[key])));
		const draft = untrack(() =>
			diffSettings(previous, unwrap(localSettings), [key]),
		);
		const merged = applySettingsPatches(
			structuredClone(unwrap(settings)),
			draft,
		)[key];
		previous = latest;
		setLocalSettings(reconcile(merged));
	});
	return {
		localSettings,
		setLocalSettings,
		saveSettings(value: SettingsSchema[K]) {
			const before = previous;
			previous = structuredClone(value);
			return setSettingsPatch([key], before, value);
		},
	};
}
