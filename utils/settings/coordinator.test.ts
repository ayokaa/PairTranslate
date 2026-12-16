import { beforeEach, expect, mock, test } from "bun:test";
import { STORAGE_KEYS } from "~/utils/constants";

const stored: Record<string, unknown> = {};
let failWrite = false;
let writes = 0;
mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
mock.module("#imports", () => ({
	browser: {
		i18n: { getUILanguage: () => "en" },
		storage: {
			local: {
				get: async (key: string) => structuredClone({ [key]: stored[key] }),
				set: async (values: Record<string, unknown>) => {
					if (failWrite) {
						failWrite = false;
						throw new Error("synthetic write failure");
					}
					writes++;
					Object.assign(stored, structuredClone(values));
				},
				remove: async (key: string) => {
					delete stored[key];
				},
			},
		},
	},
}));

const { generateDefaultSettings } = await import("./default");
const { applySettingsPatches, assignSettingsIds, diffSettings } = await import(
	"./patch"
);
const {
	initializeStoredSettings,
	patchStoredSettings,
	readStoredSettings,
	replaceStoredSettings,
} = await import("./coordinator");
const { savePageStateStored, clearPageStateStored } = await import(
	"~/utils/page-state"
);
const { createWebAdaptationService } = await import(
	"~/entrypoints/background/services/web-adaptation"
);
const value = () =>
	structuredClone(stored[STORAGE_KEYS.settings]) as ReturnType<
		typeof generateDefaultSettings
	>;

beforeEach(async () => {
	for (const key of Object.keys(stored)) delete stored[key];
	failWrite = false;
	writes = 0;
	await replaceStoredSettings(generateDefaultSettings());
});

test("concurrent field updates and an adaptation commit keep all three changes", async () => {
	const baseline = value();
	const language = structuredClone(baseline);
	language.basic.language = "zh_CN";
	const model = structuredClone(baseline);
	model.translate.targetLang = "ja";
	await Promise.all([
		patchStoredSettings(diffSettings(baseline, language)),
		createWebAdaptationService().commitWebAdaptation({
			hostname: "article.test",
			pathname: "/article",
			structureKey: "abcd1234",
			baselineRule: null,
			source: "manual",
			patch: { roots: ["main"], excludes: [], includes: [], promoteTags: [] },
		}),
		patchStoredSettings(diffSettings(baseline, model)),
	]);
	expect(value().basic.language).toBe("zh_CN");
	expect(value().translate.targetLang).toBe("ja");
	expect(value().webAdaptation.rules).toHaveLength(1);
	await Promise.all([
		patchStoredSettings([
			{ op: "set", path: ["basic", "theme"], value: "dark" },
		]),
		patchStoredSettings([
			{ op: "set", path: ["basic", "theme"], value: "light" },
		]),
	]);
	expect(value().basic.theme).toBe("light");
});

test("stable rule ids reject edits to removed rules and keep concurrent additions", async () => {
	const baseline = value();
	baseline.websiteRules = [
		{ id: "09cb5419-5662-44ef-a03c-601e7892a86c", urlPatterns: ["first.test"] },
		{
			id: "6e8f3a90-50f0-4b57-b3a6-987e2539c1d8",
			urlPatterns: ["second.test"],
		},
	];
	await replaceStoredSettings(baseline);
	const stale = structuredClone(baseline);
	stale.websiteRules[0].enableTranslation = true;
	await patchStoredSettings([
		{ op: "remove", path: ["websiteRules"], id: baseline.websiteRules[0].id! },
	]);
	await expect(
		patchStoredSettings(diffSettings(baseline, stale)),
	).rejects.toThrow("stale");
	expect(value().websiteRules).toEqual([baseline.websiteRules[1]]);
	const first = value();
	const second = value();
	first.websiteRules.push({
		id: crypto.randomUUID(),
		urlPatterns: ["third.test"],
	});
	second.websiteRules.push({
		id: crypto.randomUUID(),
		urlPatterns: ["fourth.test"],
	});
	await Promise.all([
		patchStoredSettings(diffSettings(value(), first)),
		patchStoredSettings(diffSettings(value(), second)),
	]);
	expect(value().websiteRules.map((rule) => rule.urlPatterns[0])).toEqual([
		"second.test",
		"third.test",
		"fourth.test",
	]);
});

test("old service editors cannot resurrect a deleted service", async () => {
	const baseline = value();
	const id = Object.keys(baseline.services)[0];
	const edited = structuredClone(baseline);
	edited.services[id].name = "Changed name";
	await patchStoredSettings([{ op: "unset", path: ["services", id] }]);
	await expect(
		patchStoredSettings(diffSettings(baseline, edited)),
	).rejects.toThrow("stale");
	expect(value().services[id]).toBeUndefined();
});

test("failed storage and invalid import do not overwrite data or block the next update", async () => {
	const before = value();
	failWrite = true;
	await expect(
		patchStoredSettings([
			{ op: "set", path: ["basic", "theme"], value: "dark" },
		]),
	).rejects.toThrow("synthetic write failure");
	expect(value()).toEqual(before);
	await expect(replaceStoredSettings({ __v: 999 })).rejects.toThrow();
	expect(value()).toEqual(before);
	await patchStoredSettings([
		{ op: "set", path: ["basic", "theme"], value: "dark" },
	]);
	expect(value().basic.theme).toBe("dark");
});

test("configuration round trips preserve prompts, models and rules; ordinary reads do not write", async () => {
	const original = value();
	original.basic.enabled = false;
	original.websiteRules.push({
		urlPatterns: ["article.test"],
		enableTranslation: true,
	});
	await replaceStoredSettings(original);
	const confirmed = value();
	await replaceStoredSettings(JSON.parse(JSON.stringify(confirmed)));
	expect(value()).toEqual(confirmed);
	const before = writes;
	expect(await readStoredSettings()).toEqual(confirmed);
	expect(writes).toBe(before);
	expect(confirmed.websiteRules[0].id).toBeDefined();
	expect(
		Object.values(confirmed.prompts).every((prompt) =>
			prompt.steps.every((step) => step.id),
		),
	).toBe(true);
});

test("migration failure retains the original payload and records an error", async () => {
	stored[STORAGE_KEYS.settings] = {
		__v: 999,
		custom: "synthetic recovery payload",
	};
	await expect(initializeStoredSettings()).rejects.toThrow();
	expect(stored[STORAGE_KEYS.settings]).toEqual({
		__v: 999,
		custom: "synthetic recovery payload",
	});
	expect(stored[STORAGE_KEYS.settingsMigrationError]).toBeDefined();
});

test("reordered storage object keys do not turn ordinary reads into writes", async () => {
	const current = value();
	stored[STORAGE_KEYS.settings] = Object.fromEntries(
		Object.entries(current).reverse(),
	);
	const before = writes;
	expect(await readStoredSettings()).toEqual(current);
	expect(writes).toBe(before);
});

test("initializeStoredSettings skips writing when settings are already normalized", async () => {
	await initializeStoredSettings();
	const afterFirstInit = writes;
	await initializeStoredSettings();
	expect(writes).toBe(afterFirstInit);
});

test("reordering rejects duplicate ids before a malformed collection can persist", () => {
	const settings = assignSettingsIds(generateDefaultSettings());
	expect(() =>
		applySettingsPatches(settings, [
			{ op: "order", path: ["websiteRules"], ids: ["duplicate", "duplicate"] },
		]),
	).toThrow("invalid");
});

test("different URLs and partial page-state updates share one write coordinator", async () => {
	const first = "https://article.test/first";
	const second = "https://article.test/second";
	await Promise.all([
		savePageStateStored(first, { translateEnabled: true }),
		savePageStateStored(second, { translateEnabled: false, summaryOpen: true }),
		savePageStateStored(first, { summaryOpen: true }),
	]);
	const states = stored[STORAGE_KEYS.pageState] as Record<
		string,
		{ translateEnabled: boolean; summaryOpen: boolean }
	>;
	expect(states[first]).toMatchObject({
		translateEnabled: true,
		summaryOpen: true,
	});
	expect(states[second]).toMatchObject({
		translateEnabled: false,
		summaryOpen: true,
	});
	await clearPageStateStored(first);
	const remaining = stored[STORAGE_KEYS.pageState] as typeof states;
	expect(remaining[first]).toBeUndefined();
	expect(remaining[second]).toMatchObject({
		translateEnabled: false,
		summaryOpen: true,
	});
});
