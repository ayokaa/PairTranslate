import { type Browser, browser } from "#imports";
import { STORAGE_KEYS } from "~/utils/constants";
import { t } from "~/utils/i18n";
import type * as s from "./def";
import type { SettingsPatch } from "./patch";

export const SETTINGS_UPDATE_MESSAGE = "pair-translate:settings-update";
export type SettingsUpdateResponse =
	| { ok: true; settings: s.SettingsSchema }
	| { ok: false; error: "invalid" | "stale" | "storage" };

async function sendSettingsUpdate(
	input:
		| { op: "read" }
		| { op: "patch"; patches: SettingsPatch[] }
		| { op: "replace"; settings: s.SettingsSchema },
): Promise<s.SettingsSchema> {
	const response = (await browser.runtime.sendMessage({
		type: SETTINGS_UPDATE_MESSAGE,
		...input,
	})) as SettingsUpdateResponse;
	if (!response?.ok)
		throw new Error(
			t(
				response?.error === "stale"
					? "settings.save.conflict"
					: response?.error === "invalid"
						? "settings.save.invalid"
						: "settings.save.failed",
			),
		);
	return response.settings;
}
export const submitSettingsPatches = (patches: SettingsPatch[]) =>
	sendSettingsUpdate({ op: "patch", patches });
export const readCoordinatedSettings = () => sendSettingsUpdate({ op: "read" });
export const replaceSettings = (settings: s.SettingsSchema) =>
	sendSettingsUpdate({ op: "replace", settings });

export type SettingsMigrationErrorState = {
	message: string;
	timestamp: number;
};

export function listenEnabled(callback: (enabled: boolean) => void) {
	browser.storage.local.get([STORAGE_KEYS.settings], (res) => {
		const settings = res[STORAGE_KEYS.settings] as s.SettingsSchema | undefined;
		const enabled = settings?.basic?.enabled ?? false;
		callback(enabled);
	});

	const listener = (
		changes: {
			[key: string]: Browser.storage.StorageChange;
		},
		area: Browser.storage.AreaName,
	) => {
		if (area !== "local") return;
		const settings = changes[STORAGE_KEYS.settings]?.newValue as
			| s.SettingsSchema
			| undefined;
		if (settings) {
			callback(settings.basic?.enabled ?? false);
		}
	};

	browser.storage.onChanged.addListener(listener);
	return () => browser.storage.onChanged.removeListener(listener);
}

export function listenSettings(
	callback: (settings: s.SettingsSchema) => void,
	initialSettings?: s.SettingsSchema,
	readInitial?: () => Promise<s.SettingsSchema>,
) {
	let changed = false;
	let active = true;

	const listener = (
		changes: {
			[key: string]: Browser.storage.StorageChange;
		},
		area: Browser.storage.AreaName,
	) => {
		if (area !== "local") return;
		const settings = changes[STORAGE_KEYS.settings]?.newValue as
			| s.SettingsSchema
			| undefined;
		if (settings) {
			changed = true;
			callback(settings);
		}
	};

	browser.storage.onChanged.addListener(listener);
	if (initialSettings) callback(initialSettings);
	else if (readInitial)
		void readInitial().then(
			(settings) => {
				if (!changed && active) callback(settings);
			},
			() => {
				if (!changed && active)
					callback(undefined as unknown as s.SettingsSchema);
			},
		);
	else
		browser.storage.local.get([STORAGE_KEYS.settings], (res) => {
			if (!changed && active)
				callback(res[STORAGE_KEYS.settings] as s.SettingsSchema);
		});
	return () => {
		active = false;
		browser.storage.onChanged.removeListener(listener);
	};
}

export async function getSettings(): Promise<s.SettingsSchema> {
	const res = await browser.storage.local.get([STORAGE_KEYS.settings]);
	return res[STORAGE_KEYS.settings] as s.SettingsSchema;
}

export async function getSettingsMigrationError(): Promise<
	SettingsMigrationErrorState | undefined
> {
	const res = await browser.storage.local.get(
		STORAGE_KEYS.settingsMigrationError,
	);
	return res[STORAGE_KEYS.settingsMigrationError] as
		| SettingsMigrationErrorState
		| undefined;
}

export async function clearSettingsMigrationError(): Promise<void> {
	await browser.storage.local.remove(STORAGE_KEYS.settingsMigrationError);
}
