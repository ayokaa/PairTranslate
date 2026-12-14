import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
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
const out = resolve(
	option("--out", "docs/verification/renovation-independent/final-stress"),
);
const browser = await launch(
	resolve(option("--extension", ".output/chrome-mv3")),
);
browser.context.setDefaultTimeout(15000);
const result = {
	browser: browser.context.browser().version(),
	checks: {},
	layouts: {},
	errors: [],
};
await save(out, "results.json", result);
const open = async (name, width, height, source = "https://article.test") => {
	const view = await browser.context.newPage();
	await view.setViewportSize({ width, height });
	const tabId = await browser.worker.evaluate(
		async (source) =>
			(await chrome.tabs.query({})).find((tab) => tab.url?.startsWith(source))
				?.id,
		source,
	);
	if (tabId !== undefined)
		await browser.worker.evaluate(
			(tabId) => chrome.tabs.update(tabId, { active: true }),
			tabId,
		);
	await view.goto(`chrome-extension://${browser.extensionId}/${name}.html`);
	await view.waitForSelector("select");
	return view;
};
const layout = (view) =>
	view.evaluate(() => ({
		width: innerWidth,
		height: innerHeight,
		documentWidth: document.documentElement.scrollWidth,
		documentHeight: document.documentElement.scrollHeight,
	}));
const compact = async (view, width, height, label) => {
	const size = await layout(view);
	assert.equal(size.documentWidth, width, `${label}: horizontal overflow`);
	assert.equal(size.documentHeight, height, `${label}: vertical overflow`);
	result.layouts[label] = size;
};
try {
	await browser.context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await installModel(browser);
	let start = 7000;
	for (const language of ["zh_CN", "en"])
		for (const theme of ["light", "dark"]) {
			await configure(browser, {
				basic: { language, theme },
				translate: { floatingTranslateModel: { modelId: MODEL_ID } },
			});
			await browser.worker.evaluate(
				async ({ key, model }) => {
					const settings = (await chrome.storage.local.get(key))[key];
					settings.websiteRules = [];
					const service = Object.values(settings.services)[0];
					service.name = "Synthetic long provider name ".repeat(12);
					service.models[model].name = "Synthetic long model name ".repeat(12);
					await chrome.storage.local.set({ [key]: settings });
				},
				{ key: SETTINGS_KEY, model: MODEL_ID },
			);
			await browser.page.goto(`https://article.test/article?start=${start}`);
			const popup = await open("popup", 384, 512);
			const key = `${language}-${theme}`;
			result.layouts[`popup-${key}`] = await layout(popup);
			assert.equal(result.layouts[`popup-${key}`].documentWidth, 384);
			assert.equal(result.layouts[`popup-${key}`].documentHeight, 512);
			await popup.screenshot({
				path: resolve(out, `popup-long-model-${key}.png`),
			});
			await popup.getByTestId("page-translation").focus();
			await popup.keyboard.press("Enter");
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
			await popup.getByTestId("page-translation").focus();
			await popup.keyboard.press("Enter");
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 0,
			);
			await popup.locator('input[type="checkbox"]').nth(1).focus();
			await popup.keyboard.press("Space");
			await popup.waitForFunction(
				async () =>
					(await chrome.storage.local.get("pair-translate:settings"))[
						"pair-translate:settings"
					].websiteRules[0]?.enableTranslation === true,
			);
			const rules = await browser.worker.evaluate(
				async (key) => (await chrome.storage.local.get(key))[key].websiteRules,
				SETTINGS_KEY,
			);
			assert.equal(rules[0].enableTranslation, true);
			assert.equal(
				await browser.page.locator("[data-pt-translation-text]").count(),
				0,
			);
			await browser.page.reload();
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
			await popup.locator('input[type="checkbox"]').nth(1).focus();
			await popup.keyboard.press("Space");
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 0,
			);
			await popup.close();
			const translator = await open("translator", 420, 640);
			await translator.bringToFront();
			await browser.worker.evaluate((id) => {
				globalThis.fixtureBehavior.replies = {
					[id]: `译文 ${id} ${"Synthetic long result ".repeat(400)}`,
				};
			}, start + 50);
			await translator
				.locator("textarea")
				.fill(
					`Article ${start + 50} contains a short paragraph for the translation benchmark.`,
				);
			await translator.locator("textarea").press("Control+Enter");
			await translator
				.getByTestId("translator-result")
				.getByText(`译文 ${start + 50}`, { exact: false })
				.waitFor();
			result.layouts[`translator-${key}`] = await layout(translator);
			assert.equal(result.layouts[`translator-${key}`].documentWidth, 420);
			assert.equal(result.layouts[`translator-${key}`].documentHeight, 640);
			await translator.getByTestId("translator-copy").focus();
			await translator.waitForFunction(
				() =>
					!document.querySelector('[data-testid="translator-copy"]').disabled,
			);
			await translator.getByTestId("translator-copy").focus();
			await translator.keyboard.press("Enter");
			assert.ok(
				(
					await translator.evaluate(() => navigator.clipboard.readText())
				).includes(`译文 ${start + 50}`),
			);
			await translator.screenshot({
				path: resolve(out, `translator-long-${key}.png`),
			});
			await translator.close();
			result.checks[key] = "passed";
			start += 100;
		}
	let stateStart = 16000;
	for (const language of ["zh_CN", "en"])
		for (const theme of ["light", "dark"]) {
			const key = `${language}-${theme}`;
			await configure(browser, {
				basic: { language, theme },
				translate: { floatingTranslateModel: { modelId: MODEL_ID } },
			});
			await browser.worker.evaluate(async (key) => {
				const settings = (await chrome.storage.local.get(key))[key];
				settings.websiteRules = [];
				settings.services = {};
				settings.translate.inTextTranslateModel = undefined;
				settings.translate.floatingTranslateModel = undefined;
				await chrome.storage.local.remove("pair-translate:sidebar-settings");
				await chrome.storage.local.set({ [key]: settings });
			}, SETTINGS_KEY);
			await browser.page.goto(
				`https://article.test/article?start=${stateStart}`,
			);
			const empty = await open("popup", 384, 512);
			assert.ok(await empty.getByTestId("page-translation").isDisabled());
			await empty
				.getByRole("button", {
					name:
						language === "en"
							? "Configure a translation model"
							: "配置翻译模型",
					exact: true,
				})
				.waitFor();
			await compact(empty, 384, 512, `no-model-${key}`);
			await empty.screenshot({
				path: resolve(out, `popup-no-model-${key}.png`),
			});
			await empty.close();
			const noModel = await open("translator", 420, 640);
			await noModel.locator("textarea").fill("Text requiring a model");
			const beforeEmpty = (await calls(browser)).calls.length;
			await noModel.getByTestId("translator-submit").click();
			await noModel.getByRole("alert").waitFor();
			assert.equal((await calls(browser)).calls.length, beforeEmpty);
			await compact(noModel, 420, 640, `translator-no-model-${key}`);
			await noModel.screenshot({
				path: resolve(out, `translator-no-model-${key}.png`),
			});
			await noModel.close();
			await configure(browser, {
				basic: { language, theme },
				translate: { floatingTranslateModel: { modelId: MODEL_ID } },
			});
			await browser.page.goto("chrome://version/");
			const restricted = await open("popup", 384, 512, "chrome://version");
			assert.ok(await restricted.getByTestId("page-translation").isDisabled());
			await restricted
				.getByRole("status")
				.filter({
					hasText:
						language === "en"
							? "This browser page does not support translation."
							: "此浏览器页面不支持翻译。",
				})
				.waitFor();
			await compact(restricted, 384, 512, `restricted-${key}`);
			await restricted.screenshot({
				path: resolve(out, `popup-restricted-${key}.png`),
			});
			await restricted.close();
			await browser.worker.evaluate((id) => {
				globalThis.fixtureBehavior = { gateIds: [id] };
			}, stateStart);
			await browser.page.goto(
				`https://article.test/article?start=${stateStart}`,
			);
			const working = await open("popup", 384, 512);
			await working.getByTestId("page-translation").click();
			await working
				.getByRole("status")
				.filter({ hasText: language === "en" ? "Translating" : "正在翻译" })
				.waitFor();
			await compact(working, 384, 512, `working-${key}`);
			await working.screenshot({
				path: resolve(out, `popup-working-${key}.png`),
			});
			await browser.worker.evaluate(() => globalThis.fixtureGate?.());
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
			await working.close();
			await browser.worker.evaluate(() => {
				globalThis.fixtureBehavior = {
					status: 401,
					errorMessage:
						"Synthetic provider error with a long explanatory message. ".repeat(
							100,
						),
				};
			});
			await browser.page.goto(
				`https://article.test/article?start=${stateStart + 10}`,
			);
			const failed = await open("popup", 384, 512);
			await failed.getByTestId("page-translation").click();
			await failed.getByRole("alert").waitFor();
			assert.equal((await pageMessage(browser, { action: "query" })).failed, 8);
			await compact(failed, 384, 512, `failed-${key}`);
			await failed.screenshot({ path: resolve(out, `popup-error-${key}.png`) });
			await failed.close();
			const longError = await open("translator", 420, 640);
			await longError
				.locator("textarea")
				.fill(
					`Article ${stateStart + 20} contains a short paragraph for the translation benchmark.`,
				);
			await longError.getByTestId("translator-submit").click();
			await longError
				.getByRole("alert")
				.filter({ hasText: "Synthetic provider error" })
				.waitFor();
			await compact(longError, 420, 640, `long-error-${key}`);
			for (const control of [
				"translator-submit",
				"translator-result",
				"translator-copy",
			]) {
				const box = await longError.getByTestId(control).boundingBox();
				assert.ok(box && box.y >= 0 && box.y + box.height <= 640);
			}
			await longError.screenshot({
				path: resolve(out, `translator-long-error-${key}.png`),
			});
			await longError.close();
			const fallbackId = await browser.worker.evaluate(
				async ({ key, primary }) => {
					const settings = (await chrome.storage.local.get(key))[key];
					const service = Object.values(settings.services)[0];
					service.models[primary].name = "synthetic-primary";
					const fallback = crypto.randomUUID();
					service.models[fallback] = { name: "synthetic-fallback" };
					settings.translate.inTextTranslateModel = {
						modelId: primary,
						fallback: { modelId: fallback },
					};
					globalThis.fixtureBehavior = {
						status: 401,
						failureModel: "synthetic-primary",
					};
					await chrome.storage.local.set({ [key]: settings });
					return fallback;
				},
				{ key: SETTINGS_KEY, primary: MODEL_ID },
			);
			await browser.page.goto(
				`https://article.test/article?start=${stateStart + 30}`,
			);
			const fallback = await open("popup", 384, 512);
			await fallback.getByTestId("page-translation").click();
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
			await fallback
				.getByText(
					language === "en" ? /Using fallback model/ : /正在使用备用模型/,
				)
				.waitFor();
			assert.equal(
				(await pageMessage(browser, { action: "query" })).modelId,
				fallbackId,
			);
			await compact(fallback, 384, 512, `fallback-${key}`);
			await fallback.screenshot({
				path: resolve(out, `popup-fallback-${key}.png`),
			});
			await fallback.close();
			result.checks[`states-${key}`] = "passed";
			stateStart += 100;
		}
	await browser.worker.evaluate(() => {
		globalThis.fixtureBehavior = {};
	});
	for (const language of ["ja", "fr"]) {
		await configure(browser, { basic: { language } });
		const popup = await open("popup", 384, 512);
		const content = await popup.locator("body").innerText();
		assert.ok(
			!content.includes("popup.home.") &&
				!content.includes("translator.result."),
		);
		await popup.screenshot({ path: resolve(out, `fallback-${language}.png`) });
		await popup.close();
	}
	result.checks["locale-fallback"] = "passed";
	await configure(browser, { basic: { language: "en" } });
	const options = await open("options", 420, 720);
	await options.evaluate(() => {
		document.documentElement.style.zoom = "1.25";
	});
	result.layouts["narrow-zoom"] = await layout(options);
	assert.ok(result.layouts["narrow-zoom"].documentWidth <= 420);
	await options.screenshot({ path: resolve(out, "options-narrow-zoom.png") });
	await options.close();
	result.checks["narrow-zoom"] = "passed";
	result.model = await calls(browser);
	assert.deepEqual(result.model.unexpected, []);
} catch (error) {
	result.errors.push(error.stack);
	result.model = await calls(browser);
	for (const [index, view] of browser.context.pages().entries())
		await view
			.screenshot({ path: resolve(out, `failure-${index}.png`), timeout: 3000 })
			.catch(() => {});
} finally {
	await save(out, "results.json", result);
	await browser.context.close();
}
console.log(
	JSON.stringify({ checks: result.checks, errors: result.errors }, null, 2),
);
if (result.errors.length) process.exitCode = 1;
