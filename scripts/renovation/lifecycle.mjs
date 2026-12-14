import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
	assertTranslations,
	calls,
	configure,
	installModel,
	launch,
	pageMessage,
	save,
	translate,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/lifecycle"),
);
const result = { checks: {}, errors: [] };
const frame = (page) =>
	page.evaluate(
		() =>
			new Promise((done) =>
				requestAnimationFrame(() => requestAnimationFrame(done)),
			),
	);
async function check(name, fullPage, work, behavior) {
	const browser = await launch(extension);
	try {
		result.browser = browser.context.browser().version();
		await installModel(browser, behavior);
		await configure(browser, { translate: { translateFullPage: fullPage } });
		result.checks[`${name}-${fullPage ? "full" : "visible"}`] =
			await work(browser);
	} catch (error) {
		result.errors.push({ name, fullPage, error: error.stack });
	} finally {
		await browser.context.close();
		await save(out, "results.json", result);
	}
}
for (const fullPage of [false, true]) {
	await check("shared-parent", fullPage, async (browser) => {
		await browser.page.goto("https://article.test/article?count=0");
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await browser.page.evaluate(() => {
			document.querySelector("main").innerHTML =
				'<div id="shared">Article 100 contains a short paragraph for the translation benchmark.<div>Article 200 contains a short paragraph for the translation benchmark.</div>Article 101 contains a short paragraph for the translation benchmark.</div>';
		});
		await pageMessage(browser, { action: "toggle", enabled: true });
		await browser.page.waitForFunction(() => {
			const text = document.querySelector("#shared").textContent;
			return [100, 101, 200].every((id) => text.includes(`译文 ${id}`));
		});
		assert.equal((await calls(browser)).calls.length, 1);
		await browser.page.evaluate(() => {
			document.querySelector("#shared").firstChild.data =
				"Article 102 contains a short paragraph for the translation benchmark.";
		});
		await browser.page.waitForFunction(() =>
			document.querySelector("#shared").textContent.includes("译文 102"),
		);
		await frame(browser.page);
		assert.equal((await calls(browser)).calls.length, 2);
		const state = await browser.page.evaluate(() => ({
			marked: document
				.querySelector("#shared")
				.hasAttribute("data-pt-translated"),
			translations: [
				...document.querySelectorAll("#shared [data-pt-translation-text]"),
			]
				.map((node) => node.textContent)
				.sort(),
		}));
		assert.deepEqual(state, {
			marked: true,
			translations: ["译文 101", "译文 102", "译文 200"],
		});
		return "passed";
	});
	await check("text-and-insertion", fullPage, async (browser) => {
		await translate(browser, 8, 1);
		await browser.page.evaluate(() => {
			const paragraph = document.querySelector('p[data-source="1"]');
			paragraph.dataset.source = "50";
			paragraph.firstChild.data =
				"Article 50 contains a short paragraph for the translation benchmark.";
		});
		await browser.page.waitForFunction(() =>
			document
				.querySelector('p[data-source="50"] [data-pt-translation-text]')
				?.textContent.includes("译文 50"),
		);
		assert.equal((await calls(browser)).calls.length, 2);
		await browser.page.evaluate(() => {
			const paragraph = document.querySelector('p[data-source="50"]');
			paragraph.insertBefore(
				document.createTextNode(" Additional source sentence."),
				paragraph.querySelector("[data-pt-container]"),
			);
		});
		for (;;) {
			if ((await calls(browser)).calls.length >= 3) break;
			await browser.page.waitForTimeout(10);
		}
		await browser.page.waitForFunction(() =>
			document
				.querySelector('p[data-source="50"] [data-pt-translation-text]')
				?.textContent.includes("译文 50"),
		);
		await frame(browser.page);
		assert.equal((await calls(browser)).calls.length, 3);
		await assertTranslations(browser.page, [50, 2, 3, 4, 5, 6, 7, 8]);
		await browser.page.evaluate(() => {
			const block = document.createElement("section");
			document.body.appendChild(block);
			block.appendChild(document.querySelector('p[data-source="50"]'));
		});
		await frame(browser.page);
		assert.equal((await calls(browser)).calls.length, 3);
		await assertTranslations(browser.page, [50, 2, 3, 4, 5, 6, 7, 8]);
		return "passed";
	});
	await check("batch-reclamation", fullPage, async (browser) => {
		await translate(browser, 17, 1);
		const before = (await calls(browser)).calls.length;
		await browser.page.evaluate(() => {
			for (const paragraph of document.querySelectorAll("p[data-source]"))
				if (
					Number(paragraph.dataset.source) >= 9 &&
					Number(paragraph.dataset.source) <= 16
				)
					paragraph.remove();
		});
		await frame(browser.page);
		await assertTranslations(browser.page, [1, 2, 3, 4, 5, 6, 7, 8, 17]);
		assert.equal((await calls(browser)).calls.length, before);
		await browser.page.evaluate(() => {
			for (const paragraph of document.querySelectorAll("p[data-source]"))
				if (Number(paragraph.dataset.source) >= 2) paragraph.remove();
		});
		await frame(browser.page);
		const state = await pageMessage(browser, { action: "inspect" });
		assert.equal(state.sections, 1);
		assert.equal(state.detached, 0);
		assert.equal(state.batches, 1);
		assert.equal(state.emptyBatches, 0);
		assert.equal(state.retainedMembers, 1);
		assert.equal((await calls(browser)).calls.length, before);
		await assertTranslations(browser.page, [1]);
		return state;
	});
	await check(
		"late-result",
		fullPage,
		async (browser) => {
			await browser.page.goto("https://article.test/article?count=8");
			await browser.page.waitForFunction(() =>
				document.querySelector("[data-pt-container]"),
			);
			await pageMessage(browser, { action: "toggle", enabled: true });
			for (;;) {
				if ((await calls(browser)).calls.length) break;
				await browser.page.waitForTimeout(10);
			}
			await browser.page.evaluate(() => {
				const paragraph = document.querySelector('p[data-source="1"]');
				paragraph.dataset.source = "50";
				paragraph.textContent =
					"Article 50 contains a short paragraph for the translation benchmark.";
			});
			await browser.page.waitForFunction(() =>
				document
					.querySelector('p[data-source="50"] [data-pt-translation-text]')
					?.textContent.includes("译文 50"),
			);
			await browser.worker.evaluate(() => {
				globalThis.fixtureGate?.();
			});
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
			await assertTranslations(browser.page, [50, 2, 3, 4, 5, 6, 7, 8]);
			assert.equal((await calls(browser)).calls.length, 2);
			return "passed";
		},
		{ gateIds: [1] },
	);
	await check(
		"replace-return-to-cache",
		fullPage,
		async (browser) => {
			await translate(browser, 8, 1);
			const source =
				"Article 1 contains a short paragraph for the translation benchmark.";
			await browser.page.evaluate(() => {
				document.querySelector('p[data-source="1"]').firstChild.data =
					"Article 90 contains a short paragraph for the translation benchmark.";
			});
			while ((await calls(browser)).calls.length < 2)
				await browser.page.waitForTimeout(10);
			await browser.page.evaluate((source) => {
				document.querySelector('p[data-source="1"]').firstChild.data = source;
			}, source);
			await browser.page.waitForFunction(() =>
				document
					.querySelector('p[data-source="1"] [data-pt-translation-text]')
					?.textContent.includes("译文 1"),
			);
			await frame(browser.page);
			await assertTranslations(browser.page, [1, 2, 3, 4, 5, 6, 7, 8]);
			const model = await calls(browser);
			assert.equal(model.calls.length, 2);
			assert.equal(model.calls[1].status, "AbortError");
			const state = await pageMessage(browser, { action: "inspect" });
			assert.equal(state.running, 0);
			assert.equal(state.detached, 0);
			assert.equal(state.emptyBatches, 0);
			return { calls: 2, canceled: 1, restoredCalls: 0, state };
		},
		{ gateIds: [90] },
	);
}
await save(out, "results.json", result);
console.log(JSON.stringify(result, null, 2));
if (result.errors.length) process.exitCode = 1;
