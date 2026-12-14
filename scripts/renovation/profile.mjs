import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
	calls,
	configure,
	installModel,
	launch,
	MODEL_ID,
	metrics,
	pageMessage,
	save,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/profile"),
);
const result = {
	extension,
	instrumented: true,
	legacy: args.includes("--legacy"),
	cases: {},
	errors: [],
	knownFailures: [],
};
// Coverage disables V8 optimization. These diagnostics are deliberately separate
// from the uninstrumented paired latency and idle measurements.
for (const name of [
	"disabled",
	"enabled",
	"disabled-frames",
	"enabled-frames",
	"first-command",
	"first-selection",
	"restore",
]) {
	const browser = await launch(extension);
	try {
		result.browser = browser.context.browser().version();
		let workerStarts = 1;
		browser.context.on("serviceworker", () => workerStarts++);
		await installModel(browser);
		const enabled = !name.startsWith("disabled");
		await configure(browser, {
			basic: { enabled, restorePageState: name === "restore" },
			translate: { floatingTranslateModel: { modelId: MODEL_ID } },
		});
		const count =
			name === "first-selection"
				? 1
				: name === "first-command" || name === "restore"
					? 8
					: 1;
		const url = `https://article.test/article?count=${count}&frames=${name.endsWith("frames") ? 4 : 0}`;
		if (name === "restore")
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
			globalThis.fixtureLongTasks = [];
			new PerformanceObserver((list) => {
				for (const entry of list.getEntries())
					globalThis.fixtureLongTasks.push({
						start: entry.startTime,
						duration: entry.duration,
					});
			}).observe({ type: "longtask", buffered: true });
		});
		await browser.session.send("Debugger.enable");
		await browser.session.send("Profiler.enable");
		await browser.session.send("Profiler.startPreciseCoverage", {
			callCount: true,
			detailed: true,
		});
		const scripts = new Map();
		const capture = ({ scriptId, url }) => {
			if (url.startsWith(`chrome-extension://${browser.extensionId}/`))
				scripts.set(scriptId, url);
		};
		browser.session.on("Debugger.scriptParsed", capture);
		const start = await metrics(browser);
		await browser.page.goto(url);
		await browser.page.waitForTimeout(500);
		const initial = await metrics(browser);
		const initialScripts = new Set(scripts.keys());
		await browser.page.waitForTimeout(1500);
		const late = await metrics(browser);
		const lateScripts = new Set(scripts.keys());
		if (name === "first-command") await browser.page.keyboard.press("Alt+t");
		if (name === "first-selection") {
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
			await browser.page.locator('button[data-tip="翻译"]').waitFor();
			await browser.page.locator('button[data-tip="翻译"]').click();
			await browser.page.getByText("译文 1", { exact: false }).waitFor();
		}
		if (name === "first-command" || name === "restore")
			await browser.page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 8,
			);
		const final = await metrics(browser);
		const coverage = await browser.session.send("Profiler.takePreciseCoverage");
		const executed = new Set(
			coverage.result
				.filter((script) =>
					script.functions.some((fn) =>
						fn.ranges.some((range) => range.count > 0),
					),
				)
				.map((script) => script.scriptId),
		);
		const loaded = [];
		for (const [scriptId, url] of scripts) {
			const { scriptSource } = await browser.session.send(
				"Debugger.getScriptSource",
				{ scriptId },
			);
			loaded.push({
				url,
				bytes: Buffer.byteLength(scriptSource, "utf8"),
				executed: executed.has(scriptId),
				phase: initialScripts.has(scriptId)
					? "initial"
					: lateScripts.has(scriptId)
						? "late"
						: "action",
			});
		}
		const model = await calls(browser);
		assert.deepEqual(model.unexpected, []);
		const lifecycle = result.legacy
			? undefined
			: await pageMessage(browser, { action: "inspect" });
		if (!result.legacy && !["first-command", "restore"].includes(name)) {
			assert.equal(lifecycle.sections, 0);
			assert.equal(lifecycle.batches, 0);
		}
		const frames = await Promise.all(
			browser.page.frames().map((frame) =>
				frame.evaluate(() => ({
					url: location.href,
					top: window.top === window,
					containers: document.querySelectorAll("[data-pt-container]").length,
					styles: document.querySelectorAll("style[data-pt-style]").length,
					katex: document.querySelectorAll('link[href*="katex"]').length,
				})),
			),
		);
		if (!result.legacy && name.endsWith("frames"))
			for (const frame of frames.filter((frame) => !frame.top)) {
				assert.equal(frame.containers, 0);
				assert.equal(frame.styles, 0);
				assert.equal(frame.katex, 0);
			}
		const dom = await browser.page.evaluate(() => ({
			styles: [...document.querySelectorAll("style[data-pt-style]")].map(
				(style) => style.textContent.length,
			),
			katex: document.querySelectorAll('link[href*="katex"]').length,
			translations: document.querySelectorAll("[data-pt-translation-text]")
				.length,
			containers: document.querySelectorAll("[data-pt-container]").length,
			longTasks: globalThis.fixtureLongTasks,
		}));
		if (result.legacy) {
			if (dom.katex || (!enabled && (dom.containers || dom.styles.length)))
				result.knownFailures.push({
					name,
					katex: dom.katex,
					containers: dom.containers,
					styles: dom.styles,
				});
		} else assert.equal(dom.katex, 0);
		assert.equal(
			model.calls.length,
			name === "first-command" ||
				name === "first-selection" ||
				name === "restore"
				? 1
				: 0,
		);
		if (!enabled && !result.legacy) {
			assert.equal(dom.containers, 0);
			assert.deepEqual(dom.styles, []);
		}
		result.cases[name] = {
			workerStarts,
			scripts: loaded,
			scriptBytes: loaded.reduce((sum, script) => sum + script.bytes, 0),
			initialTaskMs: (initial.TaskDuration - start.TaskDuration) * 1000,
			lateTaskMs: (late.TaskDuration - initial.TaskDuration) * 1000,
			actionTaskMs: (final.TaskDuration - late.TaskDuration) * 1000,
			dom,
			frames,
			lifecycle,
			rpc: model.rpc,
			events: model.events,
			calls: model.calls,
		};
		console.log(
			JSON.stringify({
				case: name,
				scripts: loaded.length,
				bytes: result.cases[name].scriptBytes,
			}),
		);
	} catch (error) {
		result.errors.push({ name, error: error.stack });
	} finally {
		await browser.context.close();
		await save(out, "results.json", result);
	}
}
if (result.errors.length) process.exitCode = 1;
