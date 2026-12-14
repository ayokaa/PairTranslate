import assert from "node:assert/strict";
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
	translate,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/final-functional"),
);
const selected = option("--checks", "all").split(",");
const result = { checks: {}, errors: [] };
const waitTranslations = (page, count) =>
	page.waitForFunction(
		(count) =>
			document.querySelectorAll("[data-pt-translation-text]").length === count,
		count,
	);
await save(out, "results.json", result);
async function check(name, work, changes = {}, behavior = {}) {
	if (!selected.includes("all") && !selected.includes(name)) return;
	const browser = await launch(extension);
	browser.context.setDefaultTimeout(15000);
	try {
		result.browser = browser.context.browser().version();
		await installModel(browser, behavior);
		await configure(browser, changes);
		result.checks[name] = await work(browser);
		assert.deepEqual(browser.unexpected, []);
		assert.deepEqual((await calls(browser)).unexpected, []);
	} catch (error) {
		result.frames ??= {};
		result.frames[name] = await Promise.all(
			browser.page.frames().map(async (frame) => ({
				url: frame.url(),
				translations: await frame
					.locator("[data-pt-translation-text]")
					.count()
					.catch(() => -1),
			})),
		);
		result.errors.push({ name, error: error.stack });
		result.checks[name] = "failed";
		await browser.page
			.screenshot({ path: resolve(out, `${name}-failure.png`), timeout: 3000 })
			.catch(() => {});
	} finally {
		await save(out, "results.json", result);
		await browser.context.close();
	}
}

await check(
	"full-scan-closes-without-unhandled-cancellation",
	async (browser) => {
		for (const start of [21000, 22000]) {
			await translate(browser, 40, start);
			const state = await pageMessage(browser, { action: "inspect" });
			assert.equal(state.running, 0);
			assert.equal(state.pending, 0);
		}
		assert.deepEqual(browser.errors, []);
		await browser.worker.evaluate(() => {
			globalThis.fixtureBehavior.gateIds = [23000];
		});
		await browser.page.goto(
			"https://article.test/article?count=40&start=23000",
		);
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await browser.page.keyboard.press("Alt+t");
		while (
			!(await browser.worker.evaluate(() => Boolean(globalThis.fixtureGate)))
		)
			await browser.page.waitForTimeout(10);
		await pageMessage(browser, { action: "toggle", enabled: false });
		await waitTranslations(browser.page, 0);
		assert.deepEqual(browser.errors, []);
		assert.deepEqual((await calls(browser)).active, []);
		return "passed";
	},
	{ translate: { translateFullPage: true } },
);

await check("dynamic-blank-frames-and-tabs", async (browser) => {
	await translate(browser, 8, 1000);
	const other = await browser.context.newPage();
	await other.goto("https://article.test/article?start=1100");
	await other.waitForFunction(() =>
		document.querySelector("[data-pt-container]"),
	);
	await other.keyboard.press("Alt+t");
	await waitTranslations(other, 8);
	await browser.page.evaluate(() => {
		const frame = document.createElement("iframe");
		frame.name = "dynamic";
		frame.src = "https://embedded.test/frame?start=1020";
		frame.width = "800";
		frame.height = "160";
		document.body.append(frame);
		const blank = document.createElement("iframe");
		blank.name = "blank";
		blank.width = "800";
		blank.height = "160";
		document.body.append(blank);
		blank.contentDocument.body.innerHTML =
			'<p data-source="1030">Article 1030 contains a short paragraph for the translation benchmark.</p>';
	});
	await browser.page.waitForFunction(
		() => document.querySelector('iframe[name="dynamic"]')?.contentWindow,
	);
	for (const name of ["dynamic", "blank"]) {
		for (
			let attempt = 0;
			attempt < 1500 && !browser.page.frame({ name });
			attempt++
		)
			await browser.page.waitForTimeout(10);
		const child = browser.page.frame({ name });
		assert.ok(child);
		await waitTranslations(child, 1);
		await assertTranslations(child, [name === "dynamic" ? 1020 : 1030]);
		assert.equal(await child.locator("[data-pt-container]").count(), 2);
	}
	await pageMessage(browser, { action: "toggle", enabled: false });
	result.workerAfterOff = await Promise.all(
		browser.page.frames().map(async (frame) => ({
			url: frame.url(),
			translations: await frame.locator("[data-pt-translation-text]").count(),
		})),
	);
	await save(out, "results.json", result);
	for (const frame of browser.page.frames()) await waitTranslations(frame, 0);
	await assertTranslations(
		other,
		Array.from({ length: 8 }, (_, i) => 1100 + i),
	);
	assert.equal((await calls(browser)).calls.length, 4);
	return "passed";
});

await check(
	"embedded-summary-and-disabled-model",
	async (browser) => {
		await browser.page.goto(
			"https://article.test/article?count=0&frames=1&cross=1",
		);
		const navigation = browser.page.waitForEvent("framenavigated", {
			predicate: (frame) =>
				frame.url().startsWith("https://embedded.test") &&
				frame.url().includes("count=8"),
		});
		await browser.page.evaluate(() => {
			const embedded = document.querySelector("iframe");
			document.querySelector("main").append(embedded);
			embedded.width = "1050";
			embedded.height = "640";
			embedded.src += "&count=8";
		});
		const embedded = await navigation;
		await embedded.waitForFunction(
			() => document.querySelectorAll("p[data-source]").length === 8,
		);
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await pageMessage(browser, { action: "summary" });
		await browser.page.getByText("译文 2", { exact: false }).waitFor();
		const model = await calls(browser);
		assert.equal(model.calls.length, 1);
		assert.deepEqual(model.calls[0].ids, [2, 3, 4, 5, 6, 7, 8, 9]);
		const child = browser.page
			.frames()
			.find((frame) => frame.url().startsWith("https://embedded.test"));
		assert.ok(child);
		assert.equal(await child.locator("[data-pt-container]").count(), 0);
		await browser.page.screenshot({
			path: resolve(out, "embedded-summary.png"),
		});
		await configure(browser, { basic: { enabled: false } });
		await pageMessage(browser, { action: "summary" });
		assert.equal((await calls(browser)).calls.length, 1);
		await configure(browser, {
			basic: { enabled: true },
			summary: { summaryModel: undefined },
		});
		await browser.page.goto("https://article.test/article?count=8&start=200");
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await pageMessage(browser, { action: "summary" });
		await browser.page.getByText(/模型/).first().waitFor();
		assert.equal((await calls(browser)).calls.length, 1);
		return "passed";
	},
	{ summary: { summaryModel: { modelId: MODEL_ID } } },
);

await check(
	"cached-batches-pass-a-gate-and-context-once",
	async (browser) => {
		await translate(browser, 16, 9);
		await browser.worker.evaluate(() => {
			globalThis.fixtureBehavior.gateIds = [1];
		});
		await browser.page.goto("https://article.test/article?count=24&start=1");
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await pageMessage(browser, { action: "toggle", enabled: true });
		await waitTranslations(browser.page, 16);
		await assertTranslations(
			browser.page,
			Array.from({ length: 16 }, (_, i) => 9 + i),
		);
		const gated = await calls(browser);
		assert.equal(gated.calls.length, 3);
		assert.equal(gated.calls.at(-1).status, "running");
		await browser.worker.evaluate(() => {
			globalThis.fixtureGate();
			globalThis.fixtureBehavior.gateIds = [];
		});
		await waitTranslations(browser.page, 24);
		await assertTranslations(
			browser.page,
			Array.from({ length: 24 }, (_, i) => i + 1),
		);
		await configure(browser, {
			translate: { translateFullPage: true },
			summary: { pageContextModel: { modelId: MODEL_ID } },
		});
		await browser.worker.evaluate(async (key) => {
			const settings = (await chrome.storage.local.get(key))[key];
			const step =
				settings.prompts["7f3a2c1d-9e4b-4f8a-b6c5-d2e1a0b9c8d7"].steps[0];
			step.message = `CONTEXTFIXTURE\n${step.message}`;
			await chrome.storage.local.set({ [key]: settings });
		}, SETTINGS_KEY);
		const beforeHot = (await calls(browser)).calls.length;
		await translate(browser, 24, 1);
		assert.equal((await calls(browser)).calls.length, beforeHot);
		await translate(browser, 24, 200);
		const fresh = (await calls(browser)).calls.slice(beforeHot);
		assert.equal(fresh.length, 4);
		assert.equal(
			fresh.filter((call) =>
				call.messages.some((message) =>
					String(message.content).includes("CONTEXTFIXTURE"),
				),
			).length,
			1,
		);
		assert.ok(
			fresh
				.filter((call) => call.ids.length === 8)
				.every((call) =>
					call.messages.some((message) =>
						String(message.content).includes("Synthetic page context"),
					),
				),
		);
		return { gate: "passed", hotCalls: 0, coldCalls: 4, contextCalls: 1 };
	},
	{ translate: { translateFullPage: true } },
	{ captureRequests: true },
);

await check(
	"mixed-default-cache-capacity",
	async (browser) => {
		await translate(browser, 1000, 10000);
		const before = (await calls(browser)).calls.length;
		await translate(browser, 3000, 8000);
		const model = await calls(browser);
		const fresh = model.calls.slice(before);
		assert.equal(fresh.length, 250);
		assert.ok(fresh.every((call) => call.ids.length === 8));
		const requested = fresh.flatMap((call) => call.ids);
		assert.deepEqual(
			requested.toSorted((a, b) => a - b),
			Array.from({ length: 2000 }, (_, index) => 8000 + index),
		);
		assert.ok(model.peak <= 4);
		return { cached: 1000, missing: 2000, calls: fresh.length };
	},
	{ translate: { translateFullPage: true }, queue: { cacheSize: 1000 } },
);

await check(
	"first-selection-and-input",
	async (browser) => {
		await browser.context.grantPermissions([
			"clipboard-read",
			"clipboard-write",
		]);
		const scripts = new Set();
		browser.session.on("Debugger.scriptParsed", ({ url }) => scripts.add(url));
		await browser.session.send("Debugger.enable");
		await browser.page.goto("https://article.test/article?count=1&start=4000");
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await browser.page.locator("p[data-source]").click({ clickCount: 3 });
		await browser.page.locator('button[data-tip="翻译"]').waitFor();
		assert.equal(
			await browser.page.locator("[data-pt-container]").count(),
			1,
			"The first selection menu must use the ready controls",
		);
		assert.ok(
			![...scripts].some((url) => url.endsWith("/content-runtime.js")),
			"Showing the first selection menu must keep the full runtime unloaded",
		);
		await browser.page.locator('button[data-tip="翻译"]').click();
		await browser.page.evaluate(() => getSelection()?.removeAllRanges());
		await browser.page.getByText("译文 4000", { exact: false }).waitFor();
		assert.ok(
			[...scripts].some((url) => url.endsWith("/content-runtime.js")),
			"Clicking Translate must load the full runtime",
		);
		assert.equal((await calls(browser)).calls.length, 1);
		assert.equal(
			await browser.page.evaluate(
				() =>
					Array.from(document.querySelectorAll("style[data-pt-style]")).filter(
						(style) => style.textContent.includes("-webkit-line-clamp: unset"),
					).length,
			),
			1,
			"Opening a selection panel must keep a single copy of document styles",
		);
		await browser.page.screenshot({
			path: resolve(out, "first-selection.png"),
		});
		const close = browser.page.getByRole("button", {
			name: "关闭",
			exact: true,
		});
		let closeFocused = false;
		const controls = await browser.page
			.locator("button,input,select,textarea")
			.count();
		for (let step = 0; step <= controls && !closeFocused; step++) {
			await browser.page.keyboard.press("Tab");
			closeFocused = await close.evaluate(
				(element) => element.getRootNode().activeElement === element,
			);
		}
		assert.ok(closeFocused, "The selection panel must be reachable by Tab");
		await browser.page.keyboard.press("Enter");
		await browser.page.waitForFunction(
			() =>
				document.activeElement ===
				document.querySelector('p[data-source="4000"]'),
		);
		await browser.page.keyboard.press("Tab");
		assert.equal(
			await browser.page
				.locator('p[data-source="4000"]')
				.getAttribute("tabindex"),
			null,
		);
		await browser.page.goto("https://article.test/article?count=1&start=4100");
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await browser.page.evaluate(() => {
			const input = document.createElement("textarea");
			input.id = "source-input";
			input.value =
				"Article 4100 contains a short paragraph for the translation benchmark.";
			input.style.cssText =
				"display:block;width:600px;height:120px;margin:40px 0";
			document.body.append(input);
		});
		await browser.page.locator("#source-input").focus();
		await browser.page.keyboard.press("Alt+t");
		await browser.page.getByText("译文 4100", { exact: false }).waitFor();
		await browser.page.screenshot({ path: resolve(out, "first-input.png") });
		await browser.page.keyboard.press("Enter");
		assert.ok(
			(await browser.page.locator("#source-input").inputValue()).includes(
				"译文 4100",
			),
		);
		assert.equal((await calls(browser)).calls.length, 2);
		assert.equal(
			await browser.page.locator("[data-pt-translation-text]").count(),
			0,
		);
		return "passed";
	},
	{
		translate: {
			floatingTranslateModel: { modelId: MODEL_ID },
			inputTranslateModel: { modelId: MODEL_ID },
			inputTranslateLang: "zh-CN",
		},
	},
);

await check(
	"format-math-and-original-layout",
	async (browser) => {
		await browser.page.goto("https://article.test/article?count=0");
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await browser.page.evaluate(() => {
			document.querySelector("main").innerHTML =
				'<nav id="sticky-nav" style="position:sticky;top:0">Navigation</nav><p data-source="5000">Article 5000 contains a short paragraph for the translation benchmark. <code class="language-js">const n = 1;</code> <a href="#note">read note</a> $x^2$</p><input id="original-input" value="Untouched">';
		});
		const original = await browser.page
			.locator('p[data-source="5000"]')
			.innerHTML();
		const layout = () =>
			browser.page.evaluate(() => ({
				nav: getComputedStyle(document.querySelector("#sticky-nav")).position,
				font: getComputedStyle(document.querySelector('p[data-source="5000"]'))
					.font,
				input: document.querySelector("#original-input").value,
			}));
		const before = await layout();
		assert.equal(await browser.page.locator('link[href*="katex"]').count(), 0);
		await pageMessage(browser, { action: "toggle", enabled: true });
		await waitTranslations(browser.page, 1);
		await browser.page
			.locator('link[href*="katex"]')
			.waitFor({ state: "attached" });
		assert.equal(await browser.page.locator('link[href*="katex"]').count(), 1);
		assert.equal(
			await browser.page
				.locator("[data-pt-translation-text] code.language-js")
				.count(),
			1,
		);
		assert.equal(
			await browser.page
				.locator('[data-pt-translation-text] a[href="#note"]')
				.count(),
			1,
		);
		assert.equal(
			await browser.page.locator("[data-pt-translation-text] .katex").count(),
			1,
		);
		assert.deepEqual(await layout(), before);
		await browser.page.screenshot({
			path: resolve(out, "formatted-bilingual.png"),
		});
		await pageMessage(browser, { action: "toggle", enabled: false });
		assert.equal(await browser.page.locator('link[href*="katex"]').count(), 0);
		assert.equal(
			await browser.page.locator('p[data-source="5000"]').innerHTML(),
			original,
		);
		assert.deepEqual(await layout(), before);
		await browser.page.screenshot({
			path: resolve(out, "formatted-restored.png"),
		});
		const beforeDisable = (await calls(browser)).calls.length;
		await configure(browser, { basic: { enabled: false } });
		await browser.page.waitForFunction(
			() =>
				document.querySelectorAll("[data-pt-container],[data-pt-style]")
					.length === 0,
		);
		assert.equal((await calls(browser)).calls.length, beforeDisable);
		return "passed";
	},
	{},
	{ replies: { 5000: "译文 5000 [[PT0]] [read note](#note) $x^2$" } },
);

await check("worker-restart-restores-frames", async (browser) => {
	await browser.page.goto(
		"https://article.test/article?count=8&frames=1&cross=1&start=6000",
	);
	await browser.page.waitForFunction(() =>
		document.querySelector("[data-pt-container]"),
	);
	await pageMessage(browser, { action: "toggle", enabled: true });
	for (const frame of browser.page.frames())
		await waitTranslations(frame, frame === browser.page.mainFrame() ? 8 : 1);
	const versions = new Map();
	browser.session.on(
		"ServiceWorker.workerVersionUpdated",
		({ versions: updates }) => {
			for (const version of updates) versions.set(version.versionId, version);
		},
	);
	await browser.session.send("ServiceWorker.enable");
	await browser.page.waitForTimeout(100);
	const version = [...versions.values()].find(
		(version) =>
			version.scriptURL === browser.worker.url() &&
			version.runningStatus === "running",
	);
	assert.ok(version);
	await browser.worker.evaluate(() => {
		globalThis.fixtureRestartProof = true;
	});
	await browser.session.send("ServiceWorker.stopWorker", {
		versionId: version.versionId,
	});
	// The first user shortcut must wake the background and restore every frame.
	await browser.page.keyboard.press("Alt+t");
	for (const frame of browser.page.frames()) await waitTranslations(frame, 0);
	browser.worker =
		browser.context
			.serviceWorkers()
			.find((worker) => worker.url() === version.scriptURL) ?? browser.worker;
	assert.equal(
		await browser.worker.evaluate(() => globalThis.fixtureRestartProof),
		undefined,
	);
	await installModel(browser);
	result.workerAfterOff = await Promise.all(
		browser.page.frames().map(async (frame) => ({
			url: frame.url(),
			translations: await frame.locator("[data-pt-translation-text]").count(),
		})),
	);
	await save(out, "results.json", result);
	await pageMessage(browser, { action: "toggle", enabled: true });
	for (const frame of browser.page.frames())
		await waitTranslations(frame, frame === browser.page.mainFrame() ? 8 : 1);
	assert.equal((await calls(browser)).calls.length, 0);
	return "passed";
});

await check(
	"summary-keeps-page-result-status",
	async (browser) => {
		const fallback = await browser.worker.evaluate(
			async ({ key, primary }) => {
				const settings = (await chrome.storage.local.get(key))[key];
				const service = Object.values(settings.services)[0];
				const fallback = crypto.randomUUID();
				service.models[fallback] = { name: "synthetic-backup" };
				settings.translate.inTextTranslateModel = {
					modelId: primary,
					fallback: { modelId: fallback },
				};
				await chrome.storage.local.set({ [key]: settings });
				return fallback;
			},
			{ key: SETTINGS_KEY, primary: MODEL_ID },
		);
		await translate(browser, 8, 70000);
		const before = await pageMessage(browser, { action: "query" });
		assert.equal(before.modelId, fallback);
		await browser.worker.evaluate(() => {
			globalThis.fixtureBehavior = { gateIds: [70000] };
		});
		await pageMessage(browser, { action: "summary" });
		while ((await calls(browser)).calls.length < 3)
			await browser.page.waitForTimeout(10);
		const during = await pageMessage(browser, { action: "query" });
		result.summaryPageStatus = { before, during };
		assert.equal(
			during.running,
			0,
			"A summary request is not a page-translation request",
		);
		assert.equal(
			during.modelId,
			fallback,
			"Summary queue updates must retain the page result model",
		);
		await browser.worker.evaluate(() => globalThis.fixtureGate?.());
		return { before, during, calls: (await calls(browser)).calls.length };
	},
	{ summary: { summaryModel: { modelId: MODEL_ID } } },
	{ status: 401, failureModel: "synthetic-model" },
);

await save(out, "results.json", result);
console.log(JSON.stringify(result, null, 2));
if (result.errors.length) process.exitCode = 1;
