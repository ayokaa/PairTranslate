import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
	assertTranslations,
	calls,
	configure,
	installModel,
	launch,
	save,
	watchTranslations,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/startup"),
);
const result = { checks: {}, errors: [] };
const message = (browser, input) =>
	browser.worker.evaluate(async (input) => {
		const tab = (await chrome.tabs.query({})).find((tab) =>
			tab.url?.startsWith("https://article.test/"),
		);
		return chrome.tabs.sendMessage(
			tab.id,
			{ type: "pair-translate:page-translation", ...input },
			{ frameId: 0 },
		);
	}, input);
async function ready(browser) {
	for (;;) {
		try {
			if ((await message(browser, { action: "query" }))?.enabled) return;
		} catch {
			/* Navigation may still be installing the script. */
		}
		await browser.page.waitForTimeout(10);
	}
}
async function check(name, work) {
	const browser = await launch(extension);
	try {
		await installModel(browser);
		await configure(browser);
		result.checks[name] = await work(browser);
	} catch (error) {
		result.errors.push({ name, error: error.stack });
	} finally {
		await browser.context.close();
		await save(out, "results.json", result);
	}
}

for (let sample = 0; sample < Number(option("--samples", "1")); sample++)
	await check(`first-command-${sample}`, async (browser) => {
		await browser.page.goto("https://article.test/article?count=8");
		if (args.includes("--legacy")) {
			await browser.page.waitForFunction(() =>
				document.querySelector("[data-pt-container]"),
			);
			await browser.page.waitForTimeout(300);
		} else await ready(browser);
		await watchTranslations(browser.page, [1, 2, 3, 4, 5, 6, 7, 8]);
		await browser.page.keyboard.press("Alt+t");
		await browser.page.waitForFunction(
			() => globalThis.fixtureTiming.all > 0,
			null,
			{ timeout: 15000 },
		);
		await assertTranslations(browser.page, [1, 2, 3, 4, 5, 6, 7, 8]);
		const model = await calls(browser);
		assert.equal(model.calls.length, 1);
		return browser.page.evaluate(() => globalThis.fixtureTiming);
	});

if (!args.includes("--first-only")) {
	await check("close-during-loading", async (browser) => {
		await browser.page.goto("https://article.test/article?count=8");
		await ready(browser);
		const activation = message(browser, { action: "toggle", enabled: true });
		await configure(browser, { basic: { enabled: false } });
		await activation;
		await browser.page.waitForTimeout(1500);
		assert.deepEqual(
			await browser.page.evaluate(() => ({
				containers: document.querySelectorAll("[data-pt-container]").length,
				styles: document.querySelectorAll("[data-pt-style]").length,
			})),
			{ containers: 0, styles: 0 },
		);
		assert.equal((await calls(browser)).calls.length, 0);
		await configure(browser, { basic: { enabled: true } });
		await ready(browser);
		await message(browser, { action: "toggle", enabled: true });
		await browser.page.waitForFunction(
			() =>
				document.querySelectorAll("[data-pt-translation-text]").length === 8,
		);
		await assertTranslations(browser.page, [1, 2, 3, 4, 5, 6, 7, 8]);
		await message(browser, { action: "toggle", enabled: false });
		assert.equal(
			await browser.page.locator("[data-pt-translation-text]").count(),
			0,
		);
		return "passed";
	});

	await check("same-and-cross-origin-frames", async (browser) => {
		for (const cross of [false, true]) {
			await browser.page.goto(
				`https://article.test/article?count=8&frames=4${cross ? "&cross=1" : ""}`,
			);
			await ready(browser);
			await message(browser, { action: "toggle", enabled: true });
			for (const frame of browser.page.frames()) {
				await frame.waitForFunction(
					() =>
						document.querySelectorAll("[data-pt-translation-text]").length ===
						document.querySelectorAll("p[data-source]").length,
				);
				assert.equal(await frame.locator('link[href*="katex"]').count(), 0);
				if (frame !== browser.page.mainFrame())
					assert.equal(await frame.locator("[data-pt-container]").count(), 2);
			}
			await message(browser, { action: "toggle", enabled: false });
			for (const frame of browser.page.frames())
				await frame.waitForFunction(
					() =>
						document.querySelectorAll("[data-pt-translation-text]").length ===
						0,
				);
		}
		return "passed";
	});
}
await save(out, "results.json", result);
console.log(JSON.stringify(result, null, 2));
if (result.errors.length) process.exitCode = 1;
