import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";

export const SETTINGS_KEY = "pair-translate:settings";
export const MODEL_ID = "6e8f3a90-50f0-4b57-b3a6-987e2539c1d8";
const SERVICE_ID = "09cb5419-5662-44ef-a03c-601e7892a86c";
export const median = (values) =>
	[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

export function fixture(
	count = 8,
	start = 1,
	frames = 0,
	origin = "https://article.test",
) {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:24px;font:16px/1.3 sans-serif}p{margin:8px 0}</style></head><body><main>${Array.from({ length: count }, (_, i) => `<p data-source="${start + i}">Article ${start + i} contains a short paragraph for the translation benchmark.</p>`).join("")}</main>${Array.from({ length: frames }, (_, i) => `<iframe src="${origin}/frame?start=${start + i + 1}" width="400" height="100"></iframe>`).join("")}</body></html>`;
}

export async function launch(extension, options = {}) {
	const context = await chromium.launchPersistentContext(
		options.profile ?? "",
		{
			executablePath: process.env.PT_CHROMIUM,
			headless: options.headless ?? true,
			channel: "chromium",
			viewport:
				options.viewport === undefined
					? { width: 1280, height: 800 }
					: options.viewport,
			locale: "zh-CN",
			args: [
				"--no-sandbox",
				...(options.args ?? []),
				...(extension
					? [
							`--disable-extensions-except=${resolve(extension)}`,
							`--load-extension=${resolve(extension)}`,
						]
					: []),
			],
		},
	);
	const unexpected = [];
	await context.route(/^https?:/, async (route) => {
		const url = new URL(route.request().url());
		if (url.hostname.endsWith(".test")) {
			const count = Number(
				url.searchParams.get("count") ?? (url.pathname === "/frame" ? 1 : 8),
			);
			await route.fulfill({
				contentType: "text/html",
				body: fixture(
					count,
					Number(url.searchParams.get("start") ?? 1),
					Number(url.searchParams.get("frames") ?? 0),
					url.searchParams.get("cross") ? "https://embedded.test" : url.origin,
				),
			});
		} else {
			unexpected.push(
				`${route.request().method()} ${url.origin}${url.pathname}`,
			);
			await route.abort();
		}
	});
	const worker = extension
		? (context.serviceWorkers()[0] ??
			(await context.waitForEvent("serviceworker")))
		: undefined;
	const extensionId = worker?.url().split("/")[2];
	if (extensionId) {
		const bootstrap = await context.newPage();
		await bootstrap.goto(`chrome-extension://${extensionId}/popup.html`);
		await bootstrap.evaluate(() => chrome.runtime.sendMessage("ping"));
		await bootstrap.close();
	}
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (error) =>
		errors.push({ type: "pageerror", message: error.message }),
	);
	page.on("console", (message) => {
		if (message.type() === "error")
			errors.push({ type: "console", message: message.text() });
	});
	const session = await context.newCDPSession(page);
	await session.send("Performance.enable");
	return { context, page, session, worker, extensionId, unexpected, errors };
}

export async function configure(browser, changes = {}) {
	await browser.worker.evaluate(
		async ({ key, modelId, serviceId, changes }) => {
			const settings = (await chrome.storage.local.get(key))[key];
			Object.assign(
				settings.basic,
				{ language: "zh_CN", restorePageState: false },
				changes.basic,
			);
			Object.assign(
				settings.translate,
				{
					sourceLang: "en",
					targetLang: "zh-CN",
					inTextTranslateModel: { modelId },
					translateFullPage: false,
				},
				changes.translate,
			);
			settings.services = {
				[serviceId]: {
					name: "Synthetic fixture",
					type: "llm",
					apiSpec: "openai",
					baseUrl: "https://model.test/v1",
					apiKey: "synthetic-fixture",
					models: { [modelId]: { name: "synthetic-model" } },
				},
			};
			settings.summary = {
				...settings.summary,
				pageContextModel: undefined,
				...changes.summary,
			};
			settings.webAdaptation.autoEnabled = false;
			Object.assign(settings.queue, changes.queue);
			Object.assign(settings.debug, changes.debug);
			await chrome.storage.local.set({ [key]: settings });
		},
		{ key: SETTINGS_KEY, modelId: MODEL_ID, serviceId: SERVICE_ID, changes },
	);
}

export async function installModel(browser, behavior = {}) {
	await browser.worker.evaluate(
		({ behavior }) => {
			const original = globalThis.fetch.bind(globalThis);
			globalThis.fixtureCalls = [];
			globalThis.fixtureUnexpected = [];
			globalThis.fixtureBehavior = behavior;
			globalThis.fixtureRunning = 0;
			globalThis.fixturePeak = 0;
			globalThis.fixtureRPC = {};
			globalThis.fixtureEvents = [];
			const activeRPC = new Map();
			globalThis.fixtureActiveRPC = activeRPC;
			let portIndex = 0;
			chrome.runtime.onConnect.addListener((port) => {
				const prefix = `${++portIndex}:`;
				const post = port.postMessage.bind(port);
				port.postMessage = (message) => {
					if (message.type === "end") activeRPC.delete(prefix + message.id);
					return post(message);
				};
				port.onDisconnect.addListener(() => {
					for (const key of activeRPC.keys())
						if (key.startsWith(prefix)) activeRPC.delete(key);
				});
				port.onMessage.addListener((message) => {
					if (message.type === "cancel") activeRPC.delete(prefix + message.id);
					if (message.type === "start" && typeof message.method === "string") {
						activeRPC.set(prefix + message.id, { method: message.method });
						globalThis.fixtureRPC[message.method] =
							(globalThis.fixtureRPC[message.method] ?? 0) + 1;
						globalThis.fixtureEvents.push({
							method: message.method,
							time: performance.now(),
						});
					}
				});
			});
			chrome.runtime.onMessage.addListener((message) => {
				if (
					message &&
					typeof message === "object" &&
					message.__ptRpc === "call" &&
					typeof message.method === "string"
				) {
					globalThis.fixtureRPC[message.method] =
						(globalThis.fixtureRPC[message.method] ?? 0) + 1;
					globalThis.fixtureEvents.push({
						method: message.method,
						time: performance.now(),
					});
				}
			});
			globalThis.fixtureGate = undefined;
			globalThis.fetch = async (input, init) => {
				const request = new Request(input, init);
				if (request.url.startsWith("chrome-extension://"))
					return original(input, init);
				if (!request.url.startsWith("https://model.test/")) {
					globalThis.fixtureUnexpected.push(new URL(request.url).origin);
					throw new Error("Unexpected external request");
				}
				const payload = JSON.parse(await request.text());
				const user = payload.messages
					.filter((message) => message.role === "user")
					.map((message) => message.content)
					.join("\n");
				const ids = [...user.matchAll(/Article (\d+) contains/g)].map((match) =>
					Number(match[1]),
				);
				const call = {
					ids,
					model: payload.model,
					stream: Boolean(payload.stream),
					start: performance.now(),
					status: "running",
				};
				if (globalThis.fixtureBehavior.captureRequests)
					call.messages = payload.messages;
				globalThis.fixtureCalls.push(call);
				globalThis.fixtureRunning++;
				globalThis.fixturePeak = Math.max(
					globalThis.fixturePeak,
					globalThis.fixtureRunning,
				);
				try {
					if (
						globalThis.fixtureBehavior.gateIds?.some((id) => ids.includes(id))
					) {
						await new Promise((done, reject) => {
							globalThis.fixtureGate = done;
							request.signal.addEventListener(
								"abort",
								() => reject(new DOMException("Aborted", "AbortError")),
								{ once: true },
							);
						});
					}
					if (request.signal.aborted)
						throw new DOMException("Aborted", "AbortError");
					if (
						globalThis.fixtureBehavior.status &&
						(!globalThis.fixtureBehavior.failureModel ||
							payload.model === globalThis.fixtureBehavior.failureModel)
					) {
						call.status = globalThis.fixtureBehavior.status;
						return Response.json(
							{
								error: {
									message:
										globalThis.fixtureBehavior.errorMessage ??
										"Synthetic failure",
								},
							},
							{ status: call.status },
						);
					}
					let items = ids.map((id, index) => ({ id, index }));
					if (globalThis.fixtureBehavior.reverse) items.reverse();
					if (globalThis.fixtureBehavior.omit !== undefined)
						items = items.filter(
							({ index }) => index !== globalThis.fixtureBehavior.omit,
						);
					const content = user.includes("CONTEXTFIXTURE")
						? "Synthetic page context"
						: ids.length
							? items
									.map(
										({ id, index }) =>
											`==== ${index}\n\n${globalThis.fixtureBehavior.replies?.[id] ?? `译文 ${id}`}`,
									)
									.join("\n\n")
							: "Synthetic summary and page context";
					call.status = "ok";
					if (payload.stream) {
						const chunks = [
							{ choices: [{ delta: { content }, finish_reason: null }] },
							{
								choices: [],
								usage: { prompt_tokens: 80, completion_tokens: 16 },
							},
						];
						return new Response(
							`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
							{ headers: { "content-type": "text/event-stream" } },
						);
					}
					return Response.json({
						id: "synthetic",
						object: "chat.completion",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 80, completion_tokens: 16 },
					});
				} catch (error) {
					call.status = error.name;
					throw error;
				} finally {
					call.end = performance.now();
					globalThis.fixtureRunning--;
				}
			};
		},
		{ behavior },
	);
}

export async function calls(browser) {
	const result = await browser.worker.evaluate(() => ({
		calls: globalThis.fixtureCalls,
		unexpected: globalThis.fixtureUnexpected,
		peak: globalThis.fixturePeak,
		rpc: globalThis.fixtureRPC,
		events: globalThis.fixtureEvents,
		active: Array.from(globalThis.fixtureActiveRPC?.values() ?? []),
	}));
	assert.deepEqual(
		result.unexpected,
		[],
		"Worker must not send requests to external services",
	);
	assert.deepEqual(
		browser.unexpected,
		[],
		"Pages must not send external requests",
	);
	return result;
}

export async function metrics(browser) {
	const data = await browser.session.send("Performance.getMetrics");
	return Object.fromEntries(
		data.metrics.map(({ name, value }) => [name, value]),
	);
}

export async function watchTranslations(page, expected) {
	await page.evaluate(
		({ expected }) => {
			globalThis.fixtureTiming = {
				start: 0,
				first: 0,
				all: 0,
				paint: 0,
				maxPlaceholders: 0,
			};
			const inspect = () => {
				const timing = globalThis.fixtureTiming;
				if (!timing.start) return;
				const nodes = [
					...document.querySelectorAll("[data-pt-translation-text]"),
				];
				const ids = new Set(
					nodes.flatMap((node) =>
						[...node.textContent.matchAll(/译文 (\d+)/g)].map((match) =>
							Number(match[1]),
						),
					),
				);
				timing.maxPlaceholders = Math.max(
					timing.maxPlaceholders,
					document.querySelectorAll("[data-pt-container]").length -
						ids.size -
						1,
				);
				if (ids.size && !timing.first)
					timing.first = performance.now() - timing.start;
				if (expected.every((id) => ids.has(id)) && !timing.all) {
					timing.all = performance.now() - timing.start;
					requestAnimationFrame(() => {
						timing.paint = performance.now() - timing.start;
					});
				}
			};
			document.addEventListener(
				"keydown",
				() => {
					if (!globalThis.fixtureTiming.start)
						globalThis.fixtureTiming.start = performance.now();
				},
				{ once: true, capture: true },
			);
			new MutationObserver(inspect).observe(document, {
				childList: true,
				subtree: true,
				characterData: true,
			});
		},
		{ expected },
	);
}

export async function translate(browser, count, start, { warm = true } = {}) {
	const { page } = browser;
	await page.goto(`https://article.test/article?count=${count}&start=${start}`);
	if (warm) {
		await page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await page.waitForTimeout(300);
	}
	const expected = Array.from({ length: count }, (_, i) => start + i);
	await watchTranslations(page, expected);
	await page.keyboard.press("Alt+t");
	await page.waitForFunction(() => globalThis.fixtureTiming?.all > 0, null, {
		timeout: 120_000,
	});
	await page.waitForFunction(() => globalThis.fixtureTiming.paint > 0);
	await assertTranslations(page, expected);
	return page.evaluate(() => globalThis.fixtureTiming);
}

export async function assertTranslations(page, expected) {
	const result = await page.evaluate(() =>
		[...document.querySelectorAll("p[data-source]")].map((node) => ({
			id: Number(node.dataset.source),
			translations: [
				...node.querySelectorAll("[data-pt-translation-text]"),
			].flatMap((translation) =>
				[...translation.textContent.matchAll(/译文 (\d+)/g)].map((match) =>
					Number(match[1]),
				),
			),
		})),
	);
	for (const id of expected)
		assert.deepEqual(
			result.find((item) => item.id === id)?.translations,
			[id],
			`Paragraph ${id} must contain exactly its own translation`,
		);
}

export async function save(out, name, data) {
	await mkdir(out, { recursive: true });
	await writeFile(resolve(out, name), `${JSON.stringify(data, null, 2)}\n`);
}

export function pageMessage(browser, input) {
	return browser.worker.evaluate(async (input) => {
		const tab = (await chrome.tabs.query({})).find((tab) =>
			tab.url?.startsWith("https://article.test/"),
		);
		return chrome.tabs.sendMessage(
			tab.id,
			{ type: "pair-translate:page-translation", ...input },
			{ frameId: 0 },
		);
	}, input);
}
