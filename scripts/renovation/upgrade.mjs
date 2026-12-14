import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	assertTranslations,
	calls,
	configure,
	installModel,
	launch,
	MODEL_ID,
	pageMessage,
	SETTINGS_KEY,
	save,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const baseline = resolve(option("--baseline", "/tmp/pt-renovation-original"));
const candidate = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/final-upgrade"),
);
const temporary = await mkdtemp("/tmp/pairtranslate-upgrade-");
const extension = resolve(temporary, "extension");
const profile = resolve(temporary, "profile");
const promptId = "516687fe-4133-4de8-bf2f-2661fd2401db";
const fallbackId = "45e60d9b-7c47-42b2-8c3c-b1e9c759cc65";
const stateUrl = "https://article.test/saved";
const result = { checks: {}, errors: [] };
let browser;
try {
	await cp(baseline, extension, { recursive: true });
	browser = await launch(extension, {
		profile,
		args: ["--enable-unsafe-extension-debugging"],
	});
	const id = browser.extensionId;
	await configure(browser, {
		basic: { enabled: false },
		translate: {
			inTextTranslateModel: {
				modelId: MODEL_ID,
				thinkingBudget: "low",
				fallback: { modelId: fallbackId, thinkingBudget: "high" },
			},
		},
	});
	const before = await browser.worker.evaluate(
		async ({ key, promptId, fallbackId, stateUrl, modelId }) => {
			const settings = (await chrome.storage.local.get(key))[key];
			const service = Object.values(settings.services)[0];
			service.models[modelId].supportedThinkingBudgets = ["low", "high"];
			service.models[fallbackId] = {
				name: "synthetic-fallback",
				supportedThinkingBudgets: ["low", "high"],
			};
			settings.prompts[promptId] = structuredClone(
				Object.values(settings.prompts)[0],
			);
			settings.prompts[promptId].name = "Synthetic saved prompt";
			settings.prompts[promptId].steps[0].message +=
				"\nSynthetic migration marker";
			settings.prompts[promptId].steps[0].id =
				"d127c047-d30c-46ab-a887-47306d47ef8b";
			settings.websiteRules = [
				{
					urlPatterns: ["saved-rule.test"],
					enableTranslation: true,
					inTextTranslateModel: settings.translate.inTextTranslateModel,
				},
			];
			await chrome.storage.local.set({
				[key]: settings,
				"pair-translate:page-state": {
					[stateUrl]: {
						translateEnabled: true,
						summaryOpen: false,
						updatedAt: Date.now(),
					},
				},
			});
			return chrome.storage.local.get([key, "pair-translate:page-state"]);
		},
		{ key: SETTINGS_KEY, promptId, fallbackId, stateUrl, modelId: MODEL_ID },
	);
	await cp(candidate, extension, { recursive: true });
	const manifestPath = resolve(extension, "manifest.json");
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	const sourceVersion = manifest.version;
	const version = sourceVersion.split(".").map(Number);
	version[version.length - 1]++;
	manifest.version = version.join(".");
	await writeFile(manifestPath, JSON.stringify(manifest));
	result.browser = browser.context.browser().version();
	const native = await browser.context.browser().newBrowserCDPSession();
	const installed = await native.send("Extensions.loadUnpacked", {
		path: extension,
	});
	assert.equal(installed.id, id);
	const initialized = await browser.context.newPage();
	await initialized.goto(
		`chrome-extension://${browser.extensionId}/popup.html`,
	);
	await initialized.evaluate(() => chrome.runtime.sendMessage("ping"));
	browser.worker = browser.context
		.serviceWorkers()
		.find((worker) => worker.url().includes(browser.extensionId));
	assert.ok(browser.worker);
	const loadedVersion = await initialized.evaluate(
		() => chrome.runtime.getManifest().version,
	);
	assert.equal(loadedVersion, manifest.version);
	await initialized.close();
	assert.equal(browser.extensionId, id);
	const after = await browser.worker.evaluate(async (key) => {
		return chrome.storage.local.get([key, "pair-translate:page-state"]);
	}, SETTINGS_KEY);
	for (const path of ["basic", "translate", "services"])
		assert.deepEqual(after[SETTINGS_KEY][path], before[SETTINGS_KEY][path]);
	const compatiblePrompts = structuredClone(after[SETTINGS_KEY].prompts);
	for (const [id, prompt] of Object.entries(before[SETTINGS_KEY].prompts)) {
		const steps = compatiblePrompts[id].steps;
		assert.equal(new Set(steps.map((step) => step.id)).size, steps.length);
		for (const [index, step] of prompt.steps.entries()) {
			assert.ok(steps[index].id);
			if (!step.id) delete steps[index].id;
		}
	}
	assert.deepEqual(compatiblePrompts, before[SETTINGS_KEY].prompts);
	assert.ok(after[SETTINGS_KEY].websiteRules[0].id);
	const upgraded = { ...after[SETTINGS_KEY].websiteRules[0] };
	delete upgraded.id;
	assert.deepEqual(upgraded, before[SETTINGS_KEY].websiteRules[0]);
	assert.deepEqual(
		after["pair-translate:page-state"],
		before["pair-translate:page-state"],
	);
	result.checks["installed-upgrade-keeps-settings"] = {
		sourceVersion,
		testVersion: manifest.version,
		stableExtensionId: true,
		stableRuleIdAdded: true,
		promptContentAndExistingStepIdsKept: true,
		nativeUnpackedUpdate: true,
	};
	await installModel(browser);
	await browser.page.goto("https://article.test/article?start=9000");
	const disabled = await pageMessage(browser, { action: "query" });
	assert.equal(disabled.enabled, false);
	assert.equal(await browser.page.locator("[data-pt-container]").count(), 0);
	await browser.worker.evaluate(async (key) => {
		const settings = (await chrome.storage.local.get(key))[key];
		settings.basic.enabled = true;
		await chrome.storage.local.set({ [key]: settings });
	}, SETTINGS_KEY);
	await browser.page.waitForFunction(() =>
		document.querySelector("[data-pt-container]"),
	);
	await pageMessage(browser, { action: "toggle", enabled: true });
	await browser.page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 8,
	);
	await assertTranslations(
		browser.page,
		Array.from({ length: 8 }, (_, index) => 9000 + index),
	);
	assert.equal((await calls(browser)).calls.length, 1);
	result.checks["upgraded-extension-translates"] = "passed";
} catch (error) {
	result.errors.push(error.stack);
} finally {
	await browser?.context.close();
	await save(out, "results.json", result);
	await rm(temporary, { recursive: true, force: true });
}
console.log(JSON.stringify(result, null, 2));
if (result.errors.length) process.exitCode = 1;
