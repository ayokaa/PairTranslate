import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { configure, installModel, launch, MODEL_ID, save } from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const out = resolve(
	option("--out", "docs/verification/renovation-independent/wp6-toolbar"),
);
const browser = await launch(
	resolve(option("--extension", ".output/chrome-mv3")),
	{ headless: false, viewport: null },
);
const result = {
	browser: browser.context.browser().version(),
	checks: {},
	errors: [],
};
await mkdir(out, { recursive: true });
const cdp = await browser.context.browser().newBrowserCDPSession();
let commandId = 0;
const pending = new Map();
cdp.on("Target.receivedMessageFromTarget", ({ message }) => {
	const response = JSON.parse(message);
	const wait = pending.get(response.id);
	if (!wait) return;
	pending.delete(response.id);
	clearTimeout(wait.timeout);
	if (response.error) wait.reject(new Error(response.error.message));
	else wait.resolve(response.result);
});
const target = async (name) =>
	(await cdp.send("Target.getTargets")).targetInfos.find((target) =>
		target.url.includes(`${browser.extensionId}/${name}.html`),
	);
const attach = async (info) => {
	assert.ok(info, "The actual extension window must have a browser target");
	const { sessionId } = await cdp.send("Target.attachToTarget", {
		targetId: info.targetId,
		flatten: false,
	});
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const id = ++commandId;
			const timeout = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`CDP ${method} timed out`));
			}, 10000);
			pending.set(id, { resolve, reject, timeout });
			void cdp
				.send("Target.sendMessageToTarget", {
					sessionId,
					message: JSON.stringify({ id, method, params }),
				})
				.catch(reject);
		});
	const evaluate = async (expression) => {
		const response = await send("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true,
		});
		if (response.exceptionDetails)
			throw new Error(response.exceptionDetails.text);
		return response.result.value;
	};
	const click = async (selector) => {
		const box = await evaluate(
			`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('Missing control'); const box = element.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; })()`,
		);
		await send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			button: "left",
			clickCount: 1,
			...box,
		});
		await send("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			button: "left",
			clickCount: 1,
			...box,
		});
	};
	const screenshot = async (name) => {
		const shot = await send("Page.captureScreenshot");
		await writeFile(resolve(out, name), Buffer.from(shot.data, "base64"));
	};
	return { evaluate, click, screenshot };
};
const wait = async (read, message) => {
	for (let attempt = 0; attempt < 100; attempt++) {
		const value = await read();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(message);
};
const openPopup = async () => {
	await browser.worker.evaluate(() => chrome.action.openPopup());
	const popup = await attach(
		await wait(() => target("popup"), "Actual toolbar target not found"),
	);
	await wait(
		() =>
			popup.evaluate(
				'Boolean(document.querySelector("[data-testid=page-translation]"))',
			),
		"Toolbar controls not ready",
	);
	return popup;
};
try {
	await installModel(browser);
	await configure(browser, {
		basic: { language: "en" },
		translate: { floatingTranslateModel: { modelId: MODEL_ID } },
	});
	await browser.page.goto("https://article.test/article?start=3000");
	await browser.page.bringToFront();
	let popup = await openPopup();
	await popup.click('[data-testid="page-translation"]');
	await browser.page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 8,
	);
	await popup.screenshot("toolbar-translated.png");
	await browser.page.bringToFront();
	await wait(
		async () => !(await target("popup")),
		"Toolbar did not close on focus loss",
	);
	popup = await openPopup();
	assert.ok(
		(
			await popup.evaluate(
				'document.querySelector("[data-testid=page-translation]").textContent',
			)
		).includes("Restore original"),
	);
	result.checks["real-toolbar-reopen-state"] = "passed";
	await popup.click('button[aria-label="Open translator pop-up"]');
	const translator = await attach(
		await wait(
			() => target("translator"),
			"Actual translator window not found",
		),
	);
	await wait(
		() => translator.evaluate('Boolean(document.querySelector("textarea"))'),
		"Translator input not ready",
	);
	result.window = await translator.evaluate(
		"(async () => ({ width: innerWidth, height: innerHeight, outer: await chrome.windows.getCurrent() }))()",
	);
	assert.equal(result.window.outer.width, 420);
	assert.equal(result.window.outer.height, 640);
	const boxes = await translator.evaluate(
		'Array.from(document.querySelectorAll("textarea,[data-testid=translator-submit],[data-testid=translator-copy],[data-testid=translator-result]"), element => { const box = element.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, height: innerHeight }; })',
	);
	assert.equal(boxes.length, 4);
	for (const box of boxes) assert.ok(box.top >= 0 && box.bottom <= box.height);
	await translator.screenshot("actual-translator-window.png");
	result.checks["actual-window-first-screen"] = "passed";
} catch (error) {
	result.errors.push(error.stack);
} finally {
	await save(out, "results.json", result);
	await browser.context.close();
}
console.log(JSON.stringify(result, null, 2));
if (result.errors.length) process.exitCode = 1;
