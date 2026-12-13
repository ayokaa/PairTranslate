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
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const out = resolve(
	option("--out", "docs/verification/renovation-independent/wp6-ui"),
);
const browser = await launch(
	resolve(option("--extension", ".output/chrome-mv3")),
);
const result = {
	browser: browser.context.browser().version(),
	checks: {},
	layouts: {},
	errors: [],
};
await mkdir(out, { recursive: true });
const articleTab = () =>
	browser.worker.evaluate(
		async () =>
			(await chrome.tabs.query({})).find((tab) =>
				tab.url?.startsWith("https://article.test"),
			)?.id,
	);
const openExtensionPage = async (name, width, height) => {
	const page = await browser.context.newPage();
	await page.setViewportSize({ width, height });
	const id = await articleTab();
	if (id !== undefined)
		await browser.worker.evaluate(
			(id) => chrome.tabs.update(id, { active: true }),
			id,
		);
	await page.goto(`chrome-extension://${browser.extensionId}/${name}.html`);
	await page.waitForSelector("select");
	return page;
};
const bounds = (page, selector) =>
	page
		.locator(selector)
		.first()
		.evaluate((element) => {
			const box = element.getBoundingClientRect();
			return {
				top: box.top,
				bottom: box.bottom,
				left: box.left,
				right: box.right,
			};
		});
const layout = (page) =>
	page.evaluate(() => ({
		width: innerWidth,
		height: innerHeight,
		documentWidth: document.documentElement.scrollWidth,
		documentHeight: document.documentElement.scrollHeight,
	}));
try {
	await browser.context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await installModel(browser);
	let start = 200;
	for (const language of ["zh_CN", "en"])
		for (const theme of ["light", "dark"]) {
			await configure(browser, {
				basic: { language, theme },
				translate: { floatingTranslateModel: { modelId: MODEL_ID } },
				summary: { summaryModel: { modelId: MODEL_ID } },
			});
			await browser.worker.evaluate(async (key) => {
				const settings = (await chrome.storage.local.get(key))[key];
				settings.websiteRules = [];
				await chrome.storage.local.set({ [key]: settings });
			}, SETTINGS_KEY);
			await browser.page.goto(
				`https://article.test/article?count=8&start=${start}`,
			);
			const popup = await openExtensionPage("popup", 384, 512);
			const key = `${language}-${theme}`;
			await popup.getByTestId("page-translation").waitFor();
			await popup.screenshot({ path: resolve(out, `popup-${key}.png`) });
			const initial = await layout(popup);
			assert.equal(initial.documentWidth, 384);
			assert.equal(initial.documentHeight, 512);
			for (const selector of [
				'[data-testid="page-translation"]',
				"select",
				"footer",
			]) {
				const box = await bounds(
					popup,
					selector === "select" ? "select:first-of-type" : selector,
				);
				assert.ok(box.bottom <= 512 && box.left >= 0 && box.right <= 384);
			}
			const before = (await calls(browser)).calls.length;
			await popup.getByTestId("page-translation").click();
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
			assert.equal((await calls(browser)).calls.length - before, 1);
			await popup.screenshot({
				path: resolve(out, `popup-translated-${key}.png`),
			});
			await popup.getByTestId("page-translation").click();
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 0,
			);
			const cachedCalls = (await calls(browser)).calls.length;
			await popup.getByTestId("page-translation").click();
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
			assert.equal((await calls(browser)).calls.length, cachedCalls);
			await popup.getByTestId("page-translation").click();
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 0,
			);
			const automatic = popup.locator('input[type="checkbox"]').nth(1);
			await automatic.check();
			const rules = await browser.worker.evaluate(
				async (key) => (await chrome.storage.local.get(key))[key].websiteRules,
				SETTINGS_KEY,
			);
			assert.equal(rules[0].enableTranslation, true);
			await popup.reload();
			await popup.getByTestId("page-translation").waitFor();
			assert.equal(
				await popup.locator('input[type="checkbox"]').nth(1).isChecked(),
				true,
			);
			assert.equal(await popup.getByTestId("page-translation").count(), 1);
			result.layouts[`popup-${key}`] = initial;
			await popup.close();
			const translator = await openExtensionPage("translator", 420, 640);
			await translator.bringToFront();
			const id = start + 99;
			await translator
				.locator("textarea")
				.fill(
					`Article ${id} contains a short paragraph for the translation benchmark.`,
				);
			await translator.getByTestId("translator-submit").click();
			await translator
				.getByTestId("translator-result")
				.getByText(`译文 ${id}`, { exact: false })
				.waitFor();
			for (const selector of [
				"textarea",
				'[data-testid="translator-submit"]',
				'[data-testid="translator-copy"]',
				'[data-testid="translator-result"]',
			]) {
				const box = await bounds(translator, selector);
				assert.ok(box.bottom <= 640 && box.top >= 0);
			}
			assert.equal((await layout(translator)).documentHeight, 640);
			await translator.screenshot({
				path: resolve(out, `translator-${key}.png`),
			});
			result.layouts[`translator-${key}`] = await layout(translator);
			await translator.setViewportSize({ width: 850, height: 620 });
			const input = await bounds(translator, "textarea");
			const output = await bounds(
				translator,
				'[data-testid="translator-result"]',
			);
			assert.ok(
				input.right < output.left,
				"Wide translator must put input and output side by side",
			);
			await translator.screenshot({
				path: resolve(out, `translator-wide-${key}.png`),
			});
			if (language === "zh_CN" && theme === "light") {
				await translator.getByTestId("translator-copy").click();
				assert.ok(
					(
						await translator.evaluate(() => navigator.clipboard.readText())
					).includes(`译文 ${id}`),
				);
				await translator
					.locator("textarea")
					.fill(
						`Article ${id + 1} contains a short paragraph for the translation benchmark.`,
					);
				await translator.locator("textarea").press("Control+Enter");
				await translator
					.getByTestId("translator-result")
					.getByText(`译文 ${id + 1}`, { exact: false })
					.waitFor();
				await translator
					.locator('button[aria-controls="translator-history"]')
					.click();
				await translator
					.locator("#translator-history button")
					.filter({ hasText: `Article ${id} contains` })
					.click();
				assert.ok(
					(await translator.locator("textarea").inputValue()).includes(
						`Article ${id} contains`,
					),
				);
				result.checks["copy-keyboard-history"] = "passed";
			}
			await translator.close();
			start += 200;
		}
	result.checks["popup-current-page-and-site-auto"] = "passed";
	result.checks["translator-compact-and-wide"] = "passed";
	await configure(browser, {
		basic: { enabled: false },
		translate: { floatingTranslateModel: { modelId: MODEL_ID } },
	});
	await browser.page.goto("https://article.test/article?start=1800");
	const popup = await openExtensionPage("popup", 384, 512);
	await popup.getByTestId("page-translation").click();
	await browser.page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 8,
	);
	result.checks["disabled-one-click-enable-and-translate"] = "passed";
	await popup.close();
	result.model = await calls(browser);
	assert.equal(result.model.unexpected.length, 0);
	assert.equal(browser.unexpected.length, 0);
} catch (error) {
	result.errors.push(error.stack);
} finally {
	await save(out, "results.json", result);
	await browser.context.close();
}
console.log(
	JSON.stringify(
		{ checks: result.checks, layouts: result.layouts, errors: result.errors },
		null,
		2,
	),
);
if (result.errors.length) process.exitCode = 1;
