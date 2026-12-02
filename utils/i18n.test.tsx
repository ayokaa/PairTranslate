import { afterEach, expect, mock, test } from "bun:test";
import { createSignal, onMount } from "solid-js";
import { render } from "solid-js/web";

const originalFetch = globalThis.fetch;

mock.module("@wxt-dev/browser", () => ({
	browser: {
		runtime: {
			getURL: (path: string) => `chrome-extension://test/${path}`,
		},
		i18n: {
			getMessage: (key: string, subs?: string[]) =>
				subs ? `browser:${key}:${subs.join(",")}` : `browser:${key}`,
		},
	},
}));

const { setUiLocale, t, uiLocale } = await import("./i18n");

afterEach(async () => {
	globalThis.fetch = originalFetch;
	await setUiLocale("auto");
});

test("setUiLocale loads locale bundle, formats substitutions, and falls back on auto or missing key", async () => {
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input);
		if (url.endsWith("_locales/zh_CN/messages.json")) {
			return new Response(
				JSON.stringify({
					settings_basic_title: { message: "基础设置" },
					common_modelsLoaded: { message: "已加载 $1 个模型" },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}
		return new Response("Not Found", { status: 404 });
	}) as typeof fetch;

	expect(uiLocale()).toBe("auto");
	expect(t("settings.basic.title")).toBe("browser:settings_basic_title");

	await setUiLocale("zh_CN");
	expect(uiLocale()).toBe("zh_CN");
	expect(t("settings.basic.title")).toBe("基础设置");
	expect(t("common.modelsLoaded", ["5"])).toBe("已加载 5 个模型");
	// Missing key in bundle falls back to browser.i18n.getMessage.
	expect(t("common.save")).toBe("browser:common_save");

	await setUiLocale("auto");
	expect(uiLocale()).toBe("auto");
	expect(t("settings.basic.title")).toBe("browser:settings_basic_title");
});

test("changing UI locale updates rendered labels reactively without remounting", async () => {
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = String(input);
		if (url.endsWith("_locales/zh_CN/messages.json")) {
			return new Response(
				JSON.stringify({
					settings_basic_title: { message: "基础设置" },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}
		return new Response("Not Found", { status: 404 });
	}) as typeof fetch;

	let mounts = 0;
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(() => {
		const [draft, setDraft] = createSignal("keep-me");
		onMount(() => {
			mounts += 1;
			setDraft("edited-draft");
		});
		return (
			<div>
				<span data-label>{t("settings.basic.title")}</span>
				<span data-draft>{draft()}</span>
			</div>
		);
	}, host);

	try {
		expect(mounts).toBe(1);
		expect(host.querySelector("[data-label]")?.textContent).toBe(
			"browser:settings_basic_title",
		);
		expect(host.querySelector("[data-draft]")?.textContent).toBe(
			"edited-draft",
		);

		await setUiLocale("zh_CN");
		expect(mounts).toBe(1);
		expect(host.querySelector("[data-label]")?.textContent).toBe("基础设置");
		expect(host.querySelector("[data-draft]")?.textContent).toBe(
			"edited-draft",
		);
	} finally {
		dispose();
		document.body.replaceChildren();
	}
});
