import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
	configure,
	installModel,
	launch,
	SETTINGS_KEY,
	save,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/wp5-settings"),
);
const result = { extension, checks: {}, errors: [] };
const browser = await launch(extension);
const pages = [];
const read = () =>
	browser.worker.evaluate(
		async (key) => (await chrome.storage.local.get(key))[key],
		SETTINGS_KEY,
	);
const send = (page, payload) =>
	page.evaluate((input) => chrome.runtime.sendMessage(input), {
		type: "pair-translate:settings-update",
		...payload,
	});
try {
	result.browser = browser.context.browser().version();
	await installModel(browser);
	await configure(browser);
	for (const name of ["popup", "options"]) {
		const page = await browser.context.newPage();
		pages.push(page);
		await page.goto(`chrome-extension://${browser.extensionId}/${name}.html`);
		await page.waitForSelector("select");
	}
	const [popup, options] = pages;
	const beforeOpen = await read();
	await popup.reload();
	await popup.waitForSelector("select");
	assert.deepEqual(
		await read(),
		beforeOpen,
		"Opening the popup must not edit preferences",
	);
	result.checks["open-without-write"] = "passed";
	for (const reverse of [false, true]) {
		const requests = [
			() =>
				send(popup, {
					op: "patch",
					patches: [
						{
							op: "set",
							path: ["translate", "targetLang"],
							value: reverse ? "ja" : "zh-CN",
						},
					],
				}),
			() =>
				send(options, {
					op: "patch",
					patches: [
						{
							op: "set",
							path: ["basic", "language"],
							value: reverse ? "en" : "zh_CN",
						},
					],
				}),
			() =>
				options.evaluate(() =>
					window.rpc.commitWebAdaptation({
						hostname: "article.test",
						pathname: "/article",
						structureKey: "abcd1234",
						baselineRule: null,
						source: "manual",
						patch: {
							roots: ["main"],
							excludes: [],
							includes: [],
							promoteTags: [],
						},
					}),
				),
		];
		if (reverse) requests.reverse();
		const responses = await Promise.all(requests.map((request) => request()));
		assert.ok(
			responses.every(
				(response) => typeof response === "string" || response.ok,
			),
		);
		const stored = await read();
		assert.equal(stored.basic.language, reverse ? "en" : "zh_CN");
		assert.equal(stored.translate.targetLang, reverse ? "ja" : "zh-CN");
		assert.equal(stored.webAdaptation.rules.length, 1);
	}
	result.checks["concurrent-writers"] = "passed";
	for (const theme of ["dark", "light"])
		assert.ok(
			(
				await send(popup, {
					op: "patch",
					patches: [{ op: "set", path: ["basic", "theme"], value: theme }],
				})
			).ok,
		);
	assert.equal((await read()).basic.theme, "light");
	const original = await read();
	assert.ok((await send(options, { op: "replace", settings: original })).ok);
	assert.deepEqual(await read(), original);
	assert.equal(
		(await send(options, { op: "replace", settings: { __v: 999 } })).ok,
		false,
	);
	assert.deepEqual(await read(), original);
	result.checks["confirmed-order-import-validation"] = "passed";
	const pageState = (page, url, patch) =>
		page.evaluate((input) => chrome.runtime.sendMessage(input), {
			type: "pair-translate:page-state",
			action: "save",
			url,
			patch,
		});
	const urls = ["https://article.test/first", "https://article.test/second"];
	assert.ok(
		(
			await Promise.all([
				pageState(popup, urls[0], { translateEnabled: true }),
				pageState(options, urls[1], { summaryOpen: true }),
				pageState(options, urls[0], { summaryOpen: true }),
			])
		).every((response) => response.ok),
	);
	const states = await browser.worker.evaluate(
		async () =>
			(await chrome.storage.local.get("pair-translate:page-state"))[
				"pair-translate:page-state"
			],
	);
	assert.equal(states[urls[0]].translateEnabled, true);
	assert.equal(states[urls[0]].summaryOpen, true);
	assert.equal(states[urls[1]].summaryOpen, true);
	result.checks["independent-url-state"] = "passed";
} catch (error) {
	result.errors.push(error.stack);
} finally {
	await save(out, "results.json", result);
	await browser.context.close();
}
console.log(JSON.stringify(result, null, 2));
if (result.errors.length) process.exitCode = 1;
