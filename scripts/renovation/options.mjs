import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
	calls,
	configure,
	installModel,
	launch,
	MODEL_ID,
	SETTINGS_KEY,
	save,
	translate,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const out = resolve(
	option("--out", "docs/verification/renovation-independent/wp7-options"),
);
const browser = await launch(
	resolve(option("--extension", ".output/chrome-mv3")),
);
const result = {
	browser: browser.context.browser().version(),
	checks: {},
	screenshots: [],
	focus: [],
	errors: [],
};
await mkdir(out, { recursive: true });
const cacheReads = async () => (await calls(browser)).rpc.cacheStats ?? 0;
const openOptions = async (path = "/settings", width = 1280, height = 800) => {
	const page = await browser.context.newPage();
	await page.setViewportSize({ width, height });
	await page.goto(
		`chrome-extension://${browser.extensionId}/options.html#${path}`,
	);
	return page;
};
const defaultOnly = async (label) => {
	const before = await cacheReads();
	const page = await openOptions();
	await page.waitForSelector('[data-nav="basic"]');
	assert.deepEqual(
		await page
			.locator("[data-nav]")
			.evaluateAll((nodes) => nodes.map((node) => node.dataset.nav)),
		["basic"],
	);
	assert.equal(await page.locator(".monaco-editor").count(), 0);
	assert.equal(await cacheReads(), before);
	await page.close();
	result.checks[`default-only-${label}`] = "passed";
};
try {
	await installModel(browser);
	await configure(browser);
	await defaultOnly("empty-cache");
	await configure(browser, { translate: { translateFullPage: true } });
	await translate(browser, 1000, 10000);
	await defaultOnly("full-cache");
	for (const language of ["zh_CN", "en"])
		for (const theme of ["light", "dark"]) {
			await configure(browser, { basic: { language, theme } });
			await browser.worker.evaluate(
				async ({ key, model }) => {
					const settings = (await chrome.storage.local.get(key))[key];
					const provider = Object.values(settings.services).find(
						(service) => service.type === "llm",
					);
					provider.models[model].supportedThinkingBudgets = ["off", "low"];
					await chrome.storage.local.set({ [key]: settings });
				},
				{ key: SETTINGS_KEY, model: MODEL_ID },
			);
			const page = await openOptions();
			await page.waitForSelector('[data-nav="basic"]');
			const screenshot = `options-${language}-${theme}.png`;
			await page.screenshot({ path: resolve(out, screenshot) });
			result.screenshots.push(screenshot);
			assert.equal(
				await page.evaluate(() => document.documentElement.scrollWidth),
				1280,
			);
			await page.setViewportSize({ width: 420, height: 720 });
			assert.equal(
				await page.evaluate(() => document.documentElement.scrollWidth),
				420,
			);
			await page.screenshot({
				path: resolve(out, `options-narrow-${language}-${theme}.png`),
			});
			await page.setViewportSize({ width: 1280, height: 800 });
			const search = page.locator('input[type="search"]');
			const scenarios = [
				[
					language === "en" ? "model" : "模型",
					"settings.translation.inTextTranslateModel",
				],
				[
					language === "en" ? "thinking" : "思考",
					"settings.modelSelection.thinkingBudget",
					"settings.translation.inTextTranslateModel",
				],
				[
					language === "en" ? "fallback" : "备用",
					"settings.modelSelection.fallbackModel",
					"settings.translation.inTextTranslateModel",
				],
				[
					language === "en" ? "shortcut" : "快捷键",
					"settings.basic.keyboardShortcut",
				],
				[
					language === "en" ? "context" : "语境",
					"settings.summary.pageContextModel",
				],
				[language === "en" ? "rule" : "规则", "options.websiteRules.addRule"],
				[
					language === "en" ? "cache" : "缓存",
					"settings.flowControl.cacheSize",
				],
				[
					language === "en" ? "reset" : "重置",
					"settings.advanced.resetSettings",
				],
			];
			for (const [query, key, group] of scenarios) {
				await search.fill(query);
				const selector = `[data-search-key="${key}"]${group ? `[data-search-group="${group}"]` : ""}`;
				await page.locator(selector).click();
				await page.waitForFunction(
					(key) =>
						document.activeElement
							?.closest("[data-search-target]")
							?.getAttribute("data-search-target") === key,
					key,
				);
				const target = await page.evaluate(() => ({
					tag: document.activeElement?.tagName,
					path: location.hash,
					label: document.activeElement?.getAttribute("aria-label"),
				}));
				assert.ok(["INPUT", "SELECT", "BUTTON", "A"].includes(target.tag));
				result.focus.push({ language, theme, key, ...target });
			}
			await page.reload();
			await page.waitForFunction(
				() =>
					document.activeElement
						?.closest("[data-search-target]")
						?.getAttribute("data-search-target") ===
					"settings.advanced.resetSettings",
			);
			await page.goBack();
			await page.waitForFunction(
				() =>
					document.activeElement
						?.closest("[data-search-target]")
						?.getAttribute("data-search-target") ===
					"settings.flowControl.cacheSize",
			);
			await page.goForward();
			await page.waitForFunction(
				() =>
					document.activeElement
						?.closest("[data-search-target]")
						?.getAttribute("data-search-target") ===
					"settings.advanced.resetSettings",
			);
			await page.close();
		}
	result.checks["localized-search-focus-and-history"] = "passed";
	const beforeStats = await cacheReads();
	const stats = await openOptions("/settings/stats");
	await stats.waitForSelector('[data-nav="stats"]');
	await stats.waitForFunction(
		() => !document.querySelector('[data-nav="stats"] .loading'),
	);
	assert.equal((await cacheReads()) - beforeStats, 1);
	await stats.close();
	const beforeCache = await cacheReads();
	const cache = await openOptions("/settings/flowControl");
	await cache.waitForSelector('[data-nav="flowControl"]');
	assert.equal(await cacheReads(), beforeCache);
	await cache.locator('[data-setting-action="cache"]').click();
	await cache.waitForSelector('[data-testid="cache-details"]');
	assert.equal((await cacheReads()) - beforeCache, 1);
	await cache.locator('[data-setting-action="cache-clear"]').click();
	await cache.waitForFunction(() =>
		document
			.querySelector('[data-testid="cache-details"] p')
			?.textContent.startsWith("0"),
	);
	assert.equal((await cacheReads()) - beforeCache, 2);
	await cache.close();
	result.checks["cache-details-on-demand-and-refresh"] = "passed";
	const promptId = await browser.worker.evaluate(
		async (key) =>
			Object.keys((await chrome.storage.local.get(key))[key].prompts)[0],
		SETTINGS_KEY,
	);
	for (const path of ["/prompt", `/prompt/${promptId}`]) {
		const page = await openOptions(path);
		await page.waitForSelector(".monaco-editor");
		await page.close();
	}
	result.checks["prompt-deep-links"] = "passed";
} catch (error) {
	result.errors.push(error.stack);
	const current = browser.context
		.pages()
		.find((page) => page.url().includes("options.html"));
	if (current) {
		result.failure = await current.evaluate(() => ({
			path: location.hash,
			active: document.activeElement?.outerHTML,
			targets: Array.from(
				document.querySelectorAll("[data-search-target]"),
				(node) => ({
					key: node.getAttribute("data-search-target"),
					html: node.outerHTML.slice(0, 1500),
				}),
			),
		}));
		await current.screenshot({ path: resolve(out, "failure.png") });
	}
} finally {
	await save(out, "results.json", result);
	await browser.context.close();
}
console.log(
	JSON.stringify(
		{
			checks: result.checks,
			focusCount: result.focus.length,
			errors: result.errors,
		},
		null,
		2,
	),
);
if (result.errors.length) process.exitCode = 1;
