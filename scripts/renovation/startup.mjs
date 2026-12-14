import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
	assertTranslations,
	calls,
	configure,
	installModel,
	launch,
	MODEL_ID,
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
async function inputReady(browser) {
	if (args.includes("--legacy"))
		await browser.page
			.locator("[data-pt-container] button.btn-circle")
			.waitFor({ state: "attached" });
	else await ready(browser);
}
async function check(name, work) {
	const browser = await launch(extension);
	browser.context.setDefaultTimeout(15000);
	try {
		result.browser = browser.context.browser().version();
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

if (!args.includes("--restore-only") && !args.includes("--selection-only"))
	for (let sample = -1; sample < Number(option("--samples", "1")); sample++)
		await check(`first-command-${sample}`, async (browser) => {
			await browser.page.goto("https://article.test/article?count=8");
			await inputReady(browser);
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
			return {
				...(await browser.page.evaluate(() => globalThis.fixtureTiming)),
				dispatchWait:
					model.calls[0].start -
					model.events.findLast((event) => event.method === "unary").time,
				rpc: model.rpc,
			};
		});

if (!args.includes("--first-only"))
	for (let sample = -1; sample < Number(option("--samples", "1")); sample++) {
		if (!args.includes("--selection-only"))
			await check(`restore-navigation-${sample}`, async (browser) => {
				await configure(browser, { basic: { restorePageState: true } });
				const url = "https://article.test/article?count=8&start=100";
				await browser.worker.evaluate(async (url) => {
					await chrome.storage.local.set({
						"pair-translate:page-state": {
							[url]: {
								translateEnabled: true,
								summaryOpen: false,
								updatedAt: Date.now(),
							},
						},
					});
				}, url);
				await browser.page.addInitScript(() => {
					globalThis.fixtureRestore = { first: 0, all: 0 };
					new MutationObserver(() => {
						const ids = new Set(
							Array.from(
								document.querySelectorAll("[data-pt-translation-text]"),
								(node) => Number(node.textContent.match(/译文 (\d+)/)?.[1]),
							),
						);
						if (ids.size && !globalThis.fixtureRestore.first)
							globalThis.fixtureRestore.first = performance.now();
						if (
							Array.from({ length: 8 }, (_, index) => index + 100).every((id) =>
								ids.has(id),
							) &&
							!globalThis.fixtureRestore.all
						)
							globalThis.fixtureRestore.all = performance.now();
					}).observe(document, {
						childList: true,
						subtree: true,
						characterData: true,
					});
				});
				await browser.page.goto(url);
				await browser.page.waitForFunction(
					() => globalThis.fixtureRestore.all > 0,
				);
				await assertTranslations(
					browser.page,
					[100, 101, 102, 103, 104, 105, 106, 107],
				);
				assert.equal((await calls(browser)).calls.length, 1);
				return browser.page.evaluate(() => globalThis.fixtureRestore);
			});
		await check(`first-selection-${sample}`, async (browser) => {
			await configure(browser, {
				translate: { floatingTranslateModel: { modelId: MODEL_ID } },
			});
			await browser.page.goto("https://article.test/article?count=1&start=200");
			await inputReady(browser);
			await browser.page.evaluate(() => {
				globalThis.fixtureSelection = 0;
				const selected = () => {
					if (!getSelection()?.toString().trim()) return;
					document.removeEventListener("mouseup", selected, true);
					const start = performance.now();
					const find = (root) => {
						const button = root.querySelector('button[data-tip="翻译"]');
						if (button && button.getBoundingClientRect().width > 0) {
							let visible = true;
							for (
								let node = button;
								node;
								node = node.parentElement ?? node.getRootNode().host
							) {
								const style = getComputedStyle(node);
								if (
									style.display === "none" ||
									style.visibility === "hidden" ||
									Number(style.opacity) === 0
								)
									visible = false;
							}
							if (visible) return true;
						}
						return Array.from(root.querySelectorAll("*")).some(
							(element) => element.shadowRoot && find(element.shadowRoot),
						);
					};
					const inspect = () => {
						if (find(document))
							globalThis.fixtureSelection = performance.now() - start;
						else requestAnimationFrame(inspect);
					};
					requestAnimationFrame(inspect);
				};
				document.addEventListener("mouseup", selected, true);
			});
			const paragraph = await browser.page
				.locator("p[data-source]")
				.boundingBox();
			assert.ok(paragraph);
			await browser.page.mouse.move(
				paragraph.x + 2,
				paragraph.y + paragraph.height / 2,
			);
			await browser.page.mouse.down();
			await browser.page.mouse.move(
				paragraph.x + paragraph.width - 2,
				paragraph.y + paragraph.height / 2,
				{ steps: 4 },
			);
			assert.ok(
				await browser.page.evaluate(() => getSelection()?.toString().trim()),
			);
			await browser.page.mouse.up();
			await browser.page.waitForFunction(() => globalThis.fixtureSelection > 0);
			return browser.page.evaluate(() => ({
				tooltip: globalThis.fixtureSelection,
			}));
		});
	}

if (
	!args.includes("--first-only") &&
	!args.includes("--timings-only") &&
	!args.includes("--selection-only") &&
	!args.includes("--restore-only")
) {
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
