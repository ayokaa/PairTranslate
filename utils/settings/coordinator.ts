import { browser } from "#imports";
import { STORAGE_KEYS } from "~/utils/constants";
import { SettingsSchema } from "./def";
import { generateDefaultSettings } from "./default";
import { migrateSettings } from "./migration";
import {
	applySettingsPatches,
	assignSettingsIds,
	diffSettings,
	type SettingsPatch,
} from "./patch";

let pending: Promise<unknown> = Promise.resolve();
const serialize = <T>(task: () => Promise<T>) => {
	const result = pending.then(task, task);
	pending = result.catch(() => {});
	return result;
};
const normalize = (input: unknown) =>
	SettingsSchema.parse(assignSettingsIds(migrateSettings(input)));
const load = async () => {
	const stored = await browser.storage.local.get(STORAGE_KEYS.settings);
	const source = stored[STORAGE_KEYS.settings];
	return {
		source,
		settings:
			source === undefined
				? assignSettingsIds(generateDefaultSettings())
				: normalize(source),
	};
};
const read = async () => (await load()).settings;
const write = async (settings: SettingsSchema) => {
	const validated = SettingsSchema.parse(
		assignSettingsIds(structuredClone(settings)),
	);
	await browser.storage.local.set({ [STORAGE_KEYS.settings]: validated });
	return validated;
};

export const initializeStoredSettings = () =>
	serialize(async () => {
		try {
			const { source, settings } = await load();
			// Avoid rewriting unchanged settings on every MV3 SW restart; an
			// unnecessary write broadcasts storage.onChanged to every open tab.
			if (source === undefined || diffSettings(source, settings).length > 0) {
				await write(settings);
			}
			await browser.storage.local.remove(STORAGE_KEYS.settingsMigrationError);
		} catch (error) {
			await browser.storage.local.set({
				[STORAGE_KEYS.settingsMigrationError]: {
					message: error instanceof Error ? error.message : String(error),
					timestamp: Date.now(),
				},
			});
			throw error;
		}
	});

export const readStoredSettings = () =>
	serialize(async () => {
		const { source, settings } = await load();
		if (diffSettings(source, settings).length) await write(settings);
		return settings;
	});

export function updateStoredSettings<T>(
	update: (
		settings: SettingsSchema,
	) =>
		| { settings?: SettingsSchema; result: T }
		| Promise<{ settings?: SettingsSchema; result: T }>,
): Promise<T> {
	return serialize(async () => {
		const mutation = await update(await read());
		if (mutation.settings) await write(mutation.settings);
		return mutation.result;
	});
}

export const patchStoredSettings = (patches: SettingsPatch[]) =>
	serialize(async () => write(applySettingsPatches(await read(), patches)));
export const replaceStoredSettings = (input: unknown) =>
	serialize(async () => write(normalize(input)));
