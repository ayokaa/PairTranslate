import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";
import { firefox } from "playwright";
import { fixture, MODEL_ID, SETTINGS_KEY, save } from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/firefox-mv2"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/final-firefox"),
);
const result = { browser: "", checks: {}, calls: [], errors: [], console: [] };
await mkdir(out, { recursive: true });
const service = httpServer(async (request, response) => {
	const url = new URL(request.url, `http://${request.headers.host}`);
	if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
		result.errors.push(`Unexpected remote request ${url.origin}`);
		response.writeHead(403);
		response.end();
		return;
	}
	if (request.method === "GET") {
		if (url.pathname === "/favicon.ico") {
			response.writeHead(204);
			response.end();
			return;
		}
		if (!["/article", "/frame"].includes(url.pathname)) {
			result.errors.push(`Unexpected fixture request ${url.pathname}`);
			response.writeHead(404);
			response.end();
			return;
		}
		response.writeHead(200, { "content-type": "text/html" });
		response.end(
			fixture(
				Number(
					url.searchParams.get("count") ?? (url.pathname === "/frame" ? 1 : 8),
				),
				Number(url.searchParams.get("start") ?? 1),
				Number(url.searchParams.get("frames") ?? 0),
				url.searchParams.has("cross")
					? `http://localhost:${service.address().port}`
					: url.origin,
			),
		);
		return;
	}
	let body = "";
	for await (const chunk of request) body += chunk;
	try {
		const payload = JSON.parse(body);
		const text = payload.messages
			.filter((message) => message.role === "user")
			.map((message) => message.content)
			.join("\n");
		const ids = Array.from(text.matchAll(/Article (\d+) contains/g), (match) =>
			Number(match[1]),
		);
		result.calls.push({
			ids,
			model: payload.model,
			stream: Boolean(payload.stream),
		});
		const content = ids.length
			? ids.map((id, index) => `==== ${index}\n\n译文 ${id}`).join("\n\n")
			: "Synthetic summary";
		if (payload.stream) {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 } })}\n\ndata: [DONE]\n\n`,
			);
		} else {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					choices: [{ message: { content }, finish_reason: "stop" }],
					usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
				}),
			);
		}
	} catch (error) {
		result.errors.push(String(error));
		response.writeHead(500);
		response.end();
	}
});
service.on("connect", (request, socket) => {
	result.errors.push(
		`Unexpected remote tunnel ${new URL(`https://${request.url}`).origin}`,
	);
	socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
});
await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
const apiPort = service.address().port;
const reservation = createServer();
await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const debugPort = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const profile = await mkdtemp("/tmp/pairtranslate-firefox-");
const policyPath = resolve(profile, "policies.json");
await writeFile(
	policyPath,
	JSON.stringify({ policies: { DisableAppUpdate: true } }),
);
const installedPath = resolve(profile, "addon");
await cp(extension, installedPath, { recursive: true });
const context = await firefox.launchPersistentContext(profile, {
	executablePath:
		process.env.PT_FIREFOX ??
		"/tmp/pairtranslate-browsers/firefox-1532/firefox/firefox",
	headless: true,
	proxy: {
		server: `http://127.0.0.1:${apiPort}`,
		bypass: "127.0.0.1,localhost",
	},
	args: ["--start-debugger-server", String(debugPort)],
	firefoxUserPrefs: {
		"app.update.auto": false,
		"app.update.enabled": false,
		"app.update.url": "",
		"app.update.disabledForTesting": true,
		"browser.policies.alternatePath": policyPath,
		"devtools.debugger.remote-enabled": true,
		"devtools.debugger.prompt-connection": false,
		"devtools.chrome.enabled": true,
		"network.captive-portal-service.enabled": false,
		"network.connectivity-service.enabled": false,
	},
	viewport: null,
});
result.browser = context.browser().version();
const socket = createConnection({ port: debugPort, host: "127.0.0.1" });
let buffer = Buffer.alloc(0);
const pending = [];
const messages = [];
socket.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const colon = buffer.indexOf(":");
		if (colon < 0) return;
		const length = Number(buffer.subarray(0, colon).toString());
		if (buffer.length < colon + 1 + length) return;
		const message = JSON.parse(
			buffer.subarray(colon + 1, colon + 1 + length).toString(),
		);
		buffer = buffer.subarray(colon + 1 + length);
		if (message.type?.endsWith("Changed")) continue;
		const index = pending.findIndex((waiter) => waiter.accept(message));
		if (index >= 0) pending.splice(index, 1)[0].resolve(message);
		else messages.push(message);
	}
});
const next = (accept = () => true) => {
	const index = messages.findIndex(accept);
	return index >= 0
		? Promise.resolve(messages.splice(index, 1)[0])
		: new Promise((resolve, reject) => {
				const waiter = {
					accept,
					resolve: (value) => {
						clearTimeout(timeout);
						resolve(value);
					},
				};
				const timeout = setTimeout(() => {
					const index = pending.indexOf(waiter);
					if (index >= 0) pending.splice(index, 1);
					reject(new Error("Firefox debugger response timed out"));
				}, 15000);
				pending.push(waiter);
			});
};
const send = async (message) => {
	const data = JSON.stringify(message);
	const response = next((packet) => packet.from === message.to && !packet.type);
	socket.write(`${Buffer.byteLength(data)}:${data}`);
	return response;
};
const page = await context.newPage();
const observe = (target) => {
	target.on("console", (message) => {
		if (message.type() === "error") result.console.push(message.text());
	});
	target.on("pageerror", (error) => result.errors.push(error.message));
};
observe(page);
context.on("page", observe);
context.on("request", (request) => {
	const url = new URL(request.url());
	if (
		/^https?:$/.test(url.protocol) &&
		(!["127.0.0.1", "localhost"].includes(url.hostname) ||
			Number(url.port) !== apiPort)
	)
		result.errors.push(`Unexpected page request ${url.origin}${url.pathname}`);
});
try {
	await next();
	const root = await send({ to: "root", type: "getRoot" });
	const installed = await send({
		to: root.addonsActor,
		type: "installTemporaryAddon",
		addonPath: installedPath,
	});
	assert.ok(installed.addon?.id, JSON.stringify(installed));
	const preferences = await send({
		to: root.preferenceActor,
		type: "getCharPref",
		value: "extensions.webextensions.uuids",
	});
	assert.ok(preferences.value, JSON.stringify(preferences));
	const uuid = JSON.parse(preferences.value)[installed.addon.id];
	assert.ok(uuid);
	result.checks["installed-extension"] = "passed";
	const descriptor = await send({ to: "root", type: "getProcess", id: 0 });
	const target = await send({
		to: descriptor.processDescriptor.actor,
		type: "getTarget",
	});
	assert.ok(target.process.consoleActor, JSON.stringify(target));
	const evaluate = async (actor, expression) => {
		const response = await send({
			to: actor,
			type: "evaluateJSAsync",
			text: `(async () => JSON.stringify(await (${expression})))()`,
		});
		const evaluation = await next(
			(packet) =>
				packet.type === "evaluationResult" &&
				packet.resultID === response.resultID,
		);
		assert.ok(!evaluation.exception, JSON.stringify(evaluation));
		let value = evaluation.result;
		if (value?.class === "Promise") {
			const state = await wait(async () => {
				const current = await send({ to: value.actor, type: "promiseState" });
				return (
					current.promiseState?.state !== "pending" && current.promiseState
				);
			});
			await send({ to: value.actor, type: "release" });
			assert.equal(state.state, "fulfilled", JSON.stringify(state));
			value = state.value;
		}
		if (value?.type === "longString") {
			const expanded = await send({
				to: value.actor,
				type: "substring",
				start: 0,
				end: value.length,
			});
			value = expanded.substring;
		}
		return typeof value === "string" ? JSON.parse(value) : undefined;
	};
	const wait = async (read) => {
		const deadline = Date.now() + 15000;
		while (Date.now() < deadline) {
			const value = await read();
			if (value) return value;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error("Firefox native extension operation timed out");
	};
	let viewIndex = 0;
	const openExtension = async (name, create) => {
		const url = `moz-extension://${uuid}/${name}.html?fixture=${++viewIndex}`;
		if (create) await create(url);
		else
			await evaluate(
				target.process.consoleActor,
				`(() => { const window = Services.wm.getMostRecentWindow("navigator:browser"); window.gBrowser.addTab(${JSON.stringify(url)}, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); return true; })()`,
			);
		const tab = await wait(async () =>
			(await send({ to: "root", type: "listTabs" })).tabs.find((tab) =>
				tab.url.startsWith(url),
			),
		);
		const remote = await send({ to: tab.actor, type: "getTarget" });
		assert.ok(remote.frame?.consoleActor, JSON.stringify(remote));
		const read = (expression) =>
			evaluate(remote.frame.consoleActor, expression);
		return {
			evaluate: read,
			close: () =>
				evaluate(
					target.process.consoleActor,
					`(() => {
						const windows = Services.wm.getEnumerator("navigator:browser");
						while (windows.hasMoreElements()) {
							const window = windows.getNext();
							const tab = Array.from(window.gBrowser.tabs).find(tab => tab.linkedBrowser.currentURI.spec.startsWith(${JSON.stringify(url)}));
							if (tab) { window.gBrowser.removeTab(tab); return true; }
						}
						return false;
					})()`,
				),
			waitFor: (selector) =>
				wait(() =>
					read(`Boolean(document.querySelector(${JSON.stringify(selector)}))`),
				),
			screenshot: async (name) => {
				const data = await evaluate(
					target.process.consoleActor,
					`(async () => {
					const windows = Services.wm.getEnumerator("navigator:browser");
					let browser;
					while (windows.hasMoreElements() && !browser) browser = Array.from(windows.getNext().gBrowser.browsers).find(browser => browser.currentURI.spec.startsWith(${JSON.stringify(url)}));
					if (!browser) throw new Error("Native extension browser not found");
					const bitmap = await browser.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "rgb(255,255,255)");
					const canvas = browser.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
					canvas.width = bitmap.width; canvas.height = bitmap.height;
					canvas.getContext("2d").drawImage(bitmap, 0, 0);
					const data = canvas.toDataURL("image/png"); bitmap.close(); return data;
				})()`,
				);
				assert.ok(data?.startsWith("data:image/png;base64,"));
				await writeFile(
					resolve(out, name),
					Buffer.from(data.split(",")[1], "base64"),
				);
			},
		};
	};
	let controller = await openExtension("popup");
	await controller.waitFor("select");
	const configure = async ({ key, model, apiPort }) => {
		const api = globalThis.browser;
		const settings = (await api.storage.local.get(key))[key];
		settings.basic.language = "en";
		settings.basic.restorePageState = false;
		settings.basic.enabled = true;
		settings.translate.sourceLang = "en";
		settings.translate.targetLang = "zh-CN";
		settings.translate.inTextTranslateModel = { modelId: model };
		settings.translate.floatingTranslateModel = { modelId: model };
		settings.translate.inputTranslateModel = { modelId: model };
		settings.translate.inputTranslateLang = "zh-CN";
		settings.services = {
			"09cb5419-5662-44ef-a03c-601e7892a86c": {
				name: "Synthetic fixture",
				type: "llm",
				apiSpec: "openai",
				baseUrl: `http://127.0.0.1:${apiPort}/v1`,
				apiKey: "synthetic-fixture",
				models: { [model]: { name: "synthetic-model" } },
			},
		};
		settings.webAdaptation.autoEnabled = false;
		settings.summary.pageContextModel = undefined;
		settings.summary.summaryModel = { modelId: model };
		await api.storage.local.set({ [key]: settings });
	};
	await controller.evaluate(
		`(${configure})(${JSON.stringify({ key: SETTINGS_KEY, model: MODEL_ID, apiPort })})`,
	);
	const updateBasic = (changes) =>
		controller.evaluate(`(async () => {
			const key = ${JSON.stringify(SETTINGS_KEY)};
			const settings = (await browser.storage.local.get(key))[key];
			Object.assign(settings.basic, ${JSON.stringify(changes)});
			await browser.storage.local.set({ [key]: settings });
		})()`);
	const pageCommand = (action) =>
		controller.evaluate(`(async () => {
			const tab = (await browser.tabs.query({})).find(tab => tab.url?.startsWith(${JSON.stringify(`http://127.0.0.1:${apiPort}/article`)}));
			return browser.tabs.sendMessage(tab.id, { type: "pair-translate:page-translation", action: ${JSON.stringify(action)} }, { frameId: 0 });
		})()`);
	await page.goto(`http://127.0.0.1:${apiPort}/article?start=100`);
	await page.keyboard.press("Alt+t");
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 8,
	);
	assert.equal(result.calls.length, 1);
	assert.deepEqual(
		result.calls[0].ids,
		[100, 101, 102, 103, 104, 105, 106, 107],
	);
	await page.screenshot({
		animations: "disabled",
		path: resolve(out, "translated.png"),
	});
	await page.evaluate(() => {
		const p = document.querySelector('[data-source="100"]');
		p.dataset.source = "500";
		p.textContent =
			"Article 500 contains a short paragraph for the translation benchmark.";
	});
	await page.waitForFunction(() =>
		document
			.querySelector('[data-source="500"] [data-pt-translation-text]')
			?.textContent.includes("译文 500"),
	);
	assert.deepEqual(result.calls[1].ids, [500]);
	await page.keyboard.press("Alt+t");
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 0,
	);
	result.checks["first-shortcut-dynamic-recovery-restore"] = "passed";
	await page.goto(
		`http://127.0.0.1:${apiPort}/article?start=600&frames=1&cross=1`,
	);
	await page.keyboard.press("Alt+t");
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 8,
	);
	const child = page
		.frames()
		.find((frame) => frame.url().startsWith(`http://localhost:${apiPort}`));
	assert.ok(child);
	await child.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 1,
	);
	await page.keyboard.press("Alt+t");
	await child.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 0,
	);
	result.checks["cross-origin-frame"] = "passed";
	await page.goto(`http://127.0.0.1:${apiPort}/article?count=1&start=800`);
	await page.locator("p[data-source]").click({ clickCount: 3 });
	await page.locator('button[data-tip="Translate"]').click();
	await page.getByText("译文 800", { exact: false }).waitFor();
	assert.deepEqual(result.calls.at(-1).ids, [800]);
	await page.screenshot({
		animations: "disabled",
		path: resolve(out, "selection-translated.png"),
	});
	const close = page.getByRole("button", { name: "Close", exact: true });
	await close.focus();
	await page.keyboard.press("Enter");
	await page.waitForFunction(
		() =>
			document.activeElement === document.querySelector('p[data-source="800"]'),
	);
	await page.goto(`http://127.0.0.1:${apiPort}/article?count=1&start=900`);
	await page.evaluate(() => {
		const input = document.createElement("textarea");
		input.id = "source-input";
		input.value =
			"Article 900 contains a short paragraph for the translation benchmark.";
		document.body.append(input);
	});
	await page.locator("#source-input").focus();
	await page.keyboard.press("Alt+t");
	await page.getByText("译文 900", { exact: false }).waitFor();
	await page.keyboard.press("Enter");
	assert.ok(
		(await page.locator("#source-input").inputValue()).includes("译文 900"),
	);
	assert.deepEqual(result.calls.at(-1).ids, [900]);
	result.checks["first-selection-input-and-keyboard-close"] = "passed";
	await page.goto(`http://127.0.0.1:${apiPort}/article?start=950`);
	await page.bringToFront();
	const popup = await openExtension("popup");
	await popup.waitFor("[data-testid=page-translation]");
	await wait(() =>
		popup.evaluate(
			'!document.querySelector("[data-testid=page-translation]").disabled',
		),
	);
	await popup.evaluate(
		'document.querySelector("[data-testid=page-translation]").click()',
	);
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 8,
	);
	await popup.evaluate(
		'document.querySelector("[data-testid=page-translation]").click()',
	);
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 0,
	);
	await popup.evaluate(
		'document.querySelectorAll("input[type=checkbox]")[1].click()',
	);
	await wait(() =>
		controller.evaluate(
			`(async () => (await browser.storage.local.get(${JSON.stringify(SETTINGS_KEY)}))[${JSON.stringify(SETTINGS_KEY)}].websiteRules[0]?.enableTranslation === true)()`,
		),
	);
	await page.reload();
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 8,
	);
	await popup.screenshot("popup.png");
	await popup.evaluate(
		'document.querySelectorAll("input[type=checkbox]")[1].click()',
	);
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 0,
	);
	await popup.close();
	result.checks["popup-page-and-site-auto"] = "passed";
	await page.goto(`http://127.0.0.1:${apiPort}/article?start=1100`);
	await pageCommand("summary");
	await page.getByText("译文 1100", { exact: false }).waitFor();
	await page.screenshot({
		animations: "disabled",
		path: resolve(out, "summary.png"),
	});
	for (const language of ["zh_CN", "en"])
		for (const theme of ["light", "dark"]) {
			await updateBasic({ language, theme });
			await page
				.getByRole("button", { name: language === "en" ? /panel/ : /面板/ })
				.first()
				.waitFor();
			await wait(
				async () =>
					(await page
						.locator(".overlay-container")
						.last()
						.getAttribute("data-theme")) ===
					(theme === "light" ? "cmyk" : "forest"),
			);
			await page.screenshot({
				animations: "disabled",
				path: resolve(out, `summary-${language}-${theme}.png`),
			});
		}
	await updateBasic({ language: "en", theme: "light" });
	const beforeDisabled = result.calls.length;
	await updateBasic({ enabled: false });
	assert.equal((await pageCommand("summary")).enabled, false);
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-container]").length === 0,
	);
	assert.equal(result.calls.length, beforeDisabled);
	await updateBasic({ enabled: true });
	result.checks["summary-and-global-switch"] = "passed";
	const options = await openExtension("options");
	await options.waitFor('[data-nav="basic"]');
	assert.deepEqual(
		await options.evaluate(
			'Array.from(document.querySelectorAll("[data-nav]"), node => node.dataset.nav)',
		),
		["basic"],
	);
	await options.screenshot("options.png");
	await options.close();
	result.checks["settings-current-section"] = "passed";
	const translator = await openExtension("translator", (url) =>
		controller.evaluate(
			`browser.windows.create({ url: ${JSON.stringify(url)}, type: "popup", width: 420, height: 640 })`,
		),
	);
	await translator.waitFor("textarea");
	await translator.evaluate(
		'(() => { const input = document.querySelector("textarea"); input.value = "Article 700 contains a short paragraph for the translation benchmark."; input.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("[data-testid=translator-submit]").click(); })()',
	);
	await wait(() =>
		translator.evaluate(
			'document.querySelector("[data-testid=translator-result]")?.textContent.includes("译文 700")',
		),
	);
	await translator.screenshot("translator.png");
	result.translatorLayout = await translator.evaluate(
		'({ width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth, documentHeight: document.documentElement.scrollHeight, controls: Array.from(document.querySelectorAll("textarea,[data-testid=translator-submit],[data-testid=translator-copy],[data-testid=translator-result]"), node => { const box = node.getBoundingClientRect(); return { top: box.top, bottom: box.bottom }; }) })',
	);
	result.translatorWindow = await translator.evaluate(
		"browser.windows.getCurrent()",
	);
	assert.equal(result.translatorWindow.width, 420);
	assert.equal(result.translatorWindow.height, 640);
	assert.ok(result.translatorLayout.width <= 420);
	assert.equal(
		result.translatorLayout.documentWidth,
		result.translatorLayout.width,
	);
	assert.equal(
		result.translatorLayout.documentHeight,
		result.translatorLayout.height,
	);
	for (const box of result.translatorLayout.controls)
		assert.ok(box.top >= 0 && box.bottom <= result.translatorLayout.height);
	result.checks["standalone-window"] = "passed";
	result.visualLayouts = {};
	let start = 1300;
	for (const language of ["zh_CN", "en"])
		for (const theme of ["light", "dark"]) {
			const label = `${language}-${theme}`;
			await updateBasic({ language, theme });
			await wait(() =>
				translator.evaluate(
					`document.documentElement.getAttribute("data-theme") === ${JSON.stringify(theme === "light" ? "cmyk" : "forest")}`,
				),
			);
			await translator.screenshot(`translator-${label}.png`);
			const layout = await translator.evaluate(
				'({ width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth, documentHeight: document.documentElement.scrollHeight, controls: Array.from(document.querySelectorAll("textarea,[data-testid=translator-submit],[data-testid=translator-copy],[data-testid=translator-result]"), node => { const box = node.getBoundingClientRect(); return { top: box.top, bottom: box.bottom }; }) })',
			);
			assert.equal(layout.documentWidth, layout.width);
			assert.equal(layout.documentHeight, layout.height);
			assert.ok(
				layout.controls.every(
					(box) => box.top >= 0 && box.bottom <= layout.height,
				),
			);
			result.visualLayouts[label] = layout;
			await page.goto(
				`http://127.0.0.1:${apiPort}/article?count=1&start=${start}`,
			);
			await page.bringToFront();
			await page.keyboard.press("Alt+t");
			await page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 1,
			);
			await page.screenshot({
				animations: "disabled",
				path: resolve(out, `bilingual-${label}.png`),
			});
			await page.keyboard.press("Alt+t");
			await page.waitForFunction(
				() =>
					document.querySelectorAll("[data-pt-translation-text]").length === 0,
			);
			await page.locator("p[data-source]").click({ clickCount: 3 });
			await page
				.locator(
					`button[data-tip="${language === "en" ? "Translate" : "翻译"}"]`,
				)
				.waitFor();
			await page.screenshot({
				animations: "disabled",
				path: resolve(out, `selection-${label}.png`),
			});
			await page.locator("body").click({ position: { x: 2, y: 2 } });
			const settingsView = await openExtension("options");
			await settingsView.waitFor('[data-nav="basic"]');
			await settingsView.screenshot(`options-${label}.png`);
			await settingsView.close();
			start += 10;
		}
	await translator.close();
	result.checks["bilingual-locales-and-themes"] = "passed";
	await save(out, "results.json", result);
	console.log(
		JSON.stringify({
			stage: "functional-and-visual-passed",
			checks: result.checks,
		}),
	);
	const beforeUpgrade = await controller.evaluate(
		`browser.storage.local.get(${JSON.stringify(SETTINGS_KEY)})`,
	);
	const manifestPath = resolve(installedPath, "manifest.json");
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	const version = manifest.version.split(".").map(Number);
	version[version.length - 1]++;
	manifest.version = version.join(".");
	await writeFile(manifestPath, JSON.stringify(manifest));
	console.log(JSON.stringify({ stage: "upgrade-started" }));
	const upgraded = await send({
		to: root.addonsActor,
		type: "installTemporaryAddon",
		addonPath: installedPath,
	});
	console.log(JSON.stringify({ stage: "addon-reinstalled" }));
	assert.equal(
		upgraded.addon?.id,
		installed.addon.id,
		JSON.stringify(upgraded),
	);
	const upgradedController = await openExtension("popup");
	controller = upgradedController;
	await upgradedController.waitFor("select");
	assert.deepEqual(
		await upgradedController.evaluate(
			`browser.storage.local.get(${JSON.stringify(SETTINGS_KEY)})`,
		),
		beforeUpgrade,
	);
	assert.equal(
		await upgradedController.evaluate("browser.runtime.getManifest().version"),
		manifest.version,
	);
	await page.reload();
	await wait(async () => {
		try {
			return (await pageCommand("query"))?.enabled;
		} catch (error) {
			if (String(error).includes("Receiving end does not exist")) return false;
			throw error;
		}
	});
	await page.keyboard.press("Alt+t");
	await page.waitForFunction(
		() => document.querySelectorAll("[data-pt-translation-text]").length === 1,
	);
	result.checks["upgrade-keeps-settings-and-shortcut"] = "passed";
} catch (error) {
	result.errors.push(error.stack);
	await page
		.screenshot({ path: resolve(out, "failure.png"), timeout: 3000 })
		.catch(() => {});
	for (const [index, target] of context.pages().entries())
		await target
			.screenshot({ path: resolve(out, `failure-${index}.png`), timeout: 3000 })
			.catch(() => {});
} finally {
	socket.end();
	await context.close();
	await rm(profile, { recursive: true, force: true });
	await new Promise((resolve) => service.close(resolve));
	await save(out, "results.json", result);
}
console.log(
	JSON.stringify(
		{
			browser: result.browser,
			checks: result.checks,
			errors: result.errors,
			console: result.console,
		},
		null,
		2,
	),
);
if (result.errors.length) process.exitCode = 1;
