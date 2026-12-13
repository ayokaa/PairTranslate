import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createEffect } from "solid-js";
import { render } from "solid-js/web";
import type { SettingsSchema } from "~/utils/settings/def";
import type { SettingsPatch } from "~/utils/settings/patch";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
mock.module("~/utils/i18n-state", () => ({ setUiLocale: async () => {} }));
mock.module("#imports", () => ({
	browser: { i18n: { getUILanguage: () => "en" } },
}));
let backend: SettingsSchema;
let notify: (settings: SettingsSchema) => void;
let write: (patches: SettingsPatch[]) => Promise<SettingsSchema>;
mock.module("~/utils/settings/helper", () => ({
	listenSettings: (callback: typeof notify) => {
		notify = callback;
		callback(backend);
		return () => {};
	},
	readCoordinatedSettings: async () => backend,
	submitSettingsPatches: (patches: SettingsPatch[]) => write(patches),
	replaceSettings: async (settings: SettingsSchema) => {
		backend = structuredClone(settings);
		return backend;
	},
}));
const { generateDefaultSettings } = await import("~/utils/settings/default");
const { applySettingsPatches, assignSettingsIds } = await import(
	"~/utils/settings/patch"
);
const { SettingsProvider, useSettings } = await import("./settings");
let context: ReturnType<typeof useSettings>;
const cleanup: Array<() => void> = [];
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const Probe = () => {
	context = useSettings();
	createEffect(() => context.loading());
	return <div />;
};
beforeEach(async () => {
	backend = assignSettingsIds(generateDefaultSettings());
	write = async (patches) => {
		backend = applySettingsPatches(backend, patches);
		return structuredClone(backend);
	};
	const root = document.createElement("div");
	document.body.append(root);
	cleanup.push(
		render(
			() => (
				<SettingsProvider>
					<Probe />
				</SettingsProvider>
			),
			root,
		),
		() => root.remove(),
	);
	await flush();
});
afterEach(() => {
	for (const dispose of cleanup.splice(0)) dispose();
});

test("a remote field update preserves a pending local edit until its save is confirmed", async () => {
	let release!: () => void;
	write = async (patches) => {
		await new Promise<void>((resolve) => {
			release = resolve;
		});
		backend = applySettingsPatches(backend, patches);
		return structuredClone(backend);
	};
	const save = context.setSettings("basic", "theme", "dark");
	await flush();
	expect(context.loading()).toBe(true);
	backend.basic.language = "zh_CN";
	notify(structuredClone(backend));
	expect(context.settings.basic.theme).toBe("dark");
	expect(context.settings.basic.language).toBe("zh_CN");
	release();
	await save;
	await flush();
	expect(context.loading()).toBe(false);
	expect(context.settings.basic.theme).toBe("dark");
	expect(context.settings.basic.language).toBe("zh_CN");
});

test("an unrelated successful save does not erase a failed edit or its retry", async () => {
	let fail = true;
	write = async (patches) => {
		if (fail) {
			fail = false;
			throw new Error("synthetic failed save");
		}
		backend = applySettingsPatches(backend, patches);
		return structuredClone(backend);
	};
	await expect(
		Promise.resolve(context.setSettings("basic", "theme", "dark")),
	).rejects.toThrow("synthetic failed save");
	expect(context.settings.basic.theme).toBe("system");
	await context.setSettings("basic", "language", "zh_CN");
	expect(context.error()).toBe("synthetic failed save");
	await context.retrySave();
	expect(context.error()).toBeNull();
	expect(context.settings.basic.theme).toBe("dark");
	expect(context.settings.basic.language).toBe("zh_CN");
});
