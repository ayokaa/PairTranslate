import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/long"),
);
const samples = Number(option("--samples", "5"));
const counts = option("--counts", "1000,3000").split(",").map(Number);
const result = { extension, samples, measurements: {}, errors: [] };

for (const count of counts) {
	const raw = [];
	for (let i = 0; i < samples; i++) {
		const browser = await launch(extension);
		let stop = false;
		const memory = [];
		try {
			result.browser = browser.context.browser().version();
			await installModel(browser);
			await configure(browser, {
				translate: { translateFullPage: true },
				queue: { cacheSize: count },
			});
			await translate(browser, 8, 0);
			const browserSession = await browser.context
				.browser()
				.newBrowserCDPSession();
			const poll = async () => {
				while (!stop) {
					const data = await metrics(browser);
					const processes = await browserSession.send(
						"SystemInfo.getProcessInfo",
					);
					let rss = 0;
					for (const process of processes.processInfo.filter(
						(process) => process.type === "renderer",
					)) {
						try {
							rss +=
								Number(
									(await readFile(`/proc/${process.id}/status`, "utf8")).match(
										/VmRSS:\s+(\d+)/,
									)?.[1] ?? 0,
								) * 1024;
						} catch {
							/* A renderer may exit between samples. */
						}
					}
					memory.push({ heap: data.JSHeapUsedSize, rss });
					await new Promise((done) => setTimeout(done, 100));
				}
			};
			const polling = poll();
			const before = (await calls(browser)).calls.length;
			const cold = await translate(browser, count, count);
			const afterCold = await calls(browser);
			assert.equal(afterCold.calls.length - before, Math.ceil(count / 8));
			assert.ok(afterCold.peak <= 4);
			const hot = await translate(browser, count, count);
			assert.equal((await calls(browser)).calls.length, afterCold.calls.length);
			await browser.session.send("HeapProfiler.collectGarbage");
			const retained = await metrics(browser);
			const dom = await browser.session.send("Memory.getDOMCounters");
			stop = true;
			await polling;
			raw.push({
				cold,
				hot,
				peakHeap: Math.max(...memory.map((sample) => sample.heap)),
				peakRendererRSS: Math.max(...memory.map((sample) => sample.rss)),
				retainedHeap: retained.JSHeapUsedSize,
				dom,
				requests: afterCold.calls.length - before,
				peakConcurrency: afterCold.peak,
				memory,
			});
			console.log(
				JSON.stringify({
					count,
					sample: i,
					cold,
					hot,
					heap: retained.JSHeapUsedSize,
				}),
			);
		} catch (error) {
			result.errors.push({ count, sample: i, error: error.stack });
			stop = true;
		} finally {
			await browser.context.close();
		}
		result.measurements[count] = {
			raw,
			coldFirst: median(raw.map((sample) => sample.cold.first)),
			coldAll: median(raw.map((sample) => sample.cold.all)),
			hotFirst: median(raw.map((sample) => sample.hot.first)),
			hotAll: median(raw.map((sample) => sample.hot.all)),
			peakHeap: median(raw.map((sample) => sample.peakHeap)),
			retainedHeap: median(raw.map((sample) => sample.retainedHeap)),
			peakRendererRSS: median(raw.map((sample) => sample.peakRendererRSS)),
		};
		await save(out, "results.json", result);
	}
}
if (result.errors.length) process.exitCode = 1;
