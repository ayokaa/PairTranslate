import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
	calls,
	configure,
	installModel,
	launch,
	median,
	metrics,
	save,
	translate,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) =>
	args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/current"),
);
const suite = option("--suite", "all");
const samples = Number(option("--samples", "5"));
const result = {
	extension,
	samples,
	suite,
	measurements: {},
	checks: {},
	errors: [],
};
const check = async (name, work) => {
	try {
		result.checks[name] = await work();
	} catch (error) {
		result.errors.push({ name, error: error.stack });
		result.checks[name] = "failed";
	}
	await save(out, "results.json", result);
};

if (suite === "idle" || suite === "all") {
	for (const state of ["uninstalled", "disabled", "enabled"]) {
		await check(state, async () => {
			const browser = await launch(
				state === "uninstalled" ? undefined : extension,
			);
			try {
				if (browser.worker)
					await configure(browser, { basic: { enabled: state === "enabled" } });
				result.browser = browser.context.browser().version();
				for (const frames of [0, 4]) {
					const raw = [];
					const lateRaw = [];
					const totalRaw = [];
					for (let i = -1; i < samples; i++) {
						const before = await metrics(browser);
						await browser.page.goto(
							`https://article.test/short?count=1&frames=${frames}`,
						);
						await browser.page.waitForTimeout(500);
						const after = await metrics(browser);
						// Observe every sample through the same late-work window. A
						// single check after the final sample can miss deferred work.
						await browser.page.waitForTimeout(1500);
						const final = await metrics(browser);
						if (i >= 0) {
							raw.push((after.TaskDuration - before.TaskDuration) * 1000);
							lateRaw.push((final.TaskDuration - after.TaskDuration) * 1000);
							totalRaw.push((final.TaskDuration - before.TaskDuration) * 1000);
						}
					}
					const styles = await browser.page.evaluate(() => ({
						css: [...document.querySelectorAll("style[data-pt-style]")].reduce(
							(n, style) => n + style.textContent.length,
							0,
						),
						katex: document.querySelectorAll('link[href*="katex"]').length,
						containers: document.querySelectorAll("[data-pt-container]").length,
					}));
					result.measurements[`${state}-${frames + 1}`] = {
						raw,
						median: median(raw),
						lateRaw,
						lateTaskMs: median(lateRaw),
						totalRaw,
						totalTaskMs: median(totalRaw),
						styles,
					};
				}
				assert.deepEqual(browser.unexpected, []);
				return "measured";
			} finally {
				await browser.context.close();
			}
		});
	}
}

if (suite === "translation" || suite === "all") {
	await check("translation", async () => {
		const browser = await launch(extension);
		try {
			result.browser = browser.context.browser().version();
			await installModel(browser);
			await configure(browser);
			await translate(browser, 8, 0);
			await translate(browser, 8, 0);
			for (const count of args.includes("--long") ? [8, 1000, 3000] : [8]) {
				await configure(browser, {
					translate: { translateFullPage: count > 8 },
					queue: { cacheSize: Math.max(1000, count) },
				});
				const cold = [],
					hot = [];
				for (let i = 0; i < samples; i++) {
					const start = count === 8 ? 100 + i * 10 : count * 10 + i * count;
					const before = (await calls(browser)).calls.length;
					cold.push(await translate(browser, count, start));
					const afterCold = (await calls(browser)).calls.length;
					assert.equal(
						afterCold - before,
						Math.ceil(count / 8),
						"Cold run must request each paragraph exactly once",
					);
					hot.push(await translate(browser, count, start));
					assert.equal(
						(await calls(browser)).calls.length,
						afterCold,
						"Full cache hit must not call the model",
					);
				}
				result.measurements[`translation-${count}`] = {
					cold,
					hot,
					coldFirst: median(cold.map((sample) => sample.first)),
					coldAll: median(cold.map((sample) => sample.all)),
					hotFirst: median(hot.map((sample) => sample.first)),
					hotAll: median(hot.map((sample) => sample.all)),
				};
			}
			result.model = await calls(browser);
			return "passed";
		} finally {
			await browser.context.close();
		}
	});
}

if (suite === "ui" || suite === "all") {
	await check("screenshots", async () => {
		const browser = await launch(extension);
		try {
			await mkdir(out, { recursive: true });
			for (const language of ["zh_CN", "en"])
				for (const theme of ["light", "dark"]) {
					await configure(browser, { basic: { language, theme } });
					for (const [name, width, height] of [
						["popup", 384, 512],
						["options", 1280, 800],
						["translator", 420, 640],
					]) {
						await browser.page.setViewportSize({ width, height });
						await browser.page.goto(
							`chrome-extension://${browser.extensionId}/${name}.html`,
						);
						await browser.page.waitForTimeout(500);
						await browser.page.screenshot({
							path: resolve(out, `${name}-${language}-${theme}.png`),
							fullPage: true,
						});
						result.measurements[`${name}-${language}-${theme}`] =
							await browser.page.evaluate(() => ({
								width: innerWidth,
								height: innerHeight,
								documentWidth: document.documentElement.scrollWidth,
								documentHeight: document.documentElement.scrollHeight,
								elements: document.querySelectorAll("*").length,
								selects: document.querySelectorAll("select").length,
							}));
					}
				}
			return "captured";
		} finally {
			await browser.context.close();
		}
	});
}

if (suite === "lifecycle" || suite === "all") {
	for (const fullPage of [false, true]) {
		await check(`replace-${fullPage ? "full" : "visible"}`, async () => {
			const browser = await launch(extension);
			try {
				await installModel(browser);
				await configure(browser, {
					translate: { translateFullPage: fullPage },
				});
				await translate(browser, 8, 1);
				await browser.page.evaluate(() => {
					const paragraph = document.querySelector('p[data-source="1"]');
					paragraph.dataset.source = "50";
					paragraph.textContent =
						"Article 50 contains a short paragraph for the translation benchmark.";
				});
				await browser.page.waitForFunction(
					() =>
						document
							.querySelector('p[data-source="50"] [data-pt-translation-text]')
							?.textContent.includes("译文 50"),
					null,
					{ timeout: 5000 },
				);
				const model = await calls(browser);
				assert.equal(
					model.calls.length,
					2,
					"Replacing one paragraph must request only that paragraph",
				);
				assert.deepEqual(model.calls[1].ids, [50]);
				return "passed";
			} finally {
				await browser.context.close();
			}
		});
	}
}

await save(out, "results.json", result);
console.log(
	JSON.stringify(
		{
			browser: result.browser,
			checks: result.checks,
			measurements: result.measurements,
			errors: result.errors,
		},
		null,
		2,
	),
);
if (result.errors.length) process.exitCode = 1;
