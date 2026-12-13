import { browser } from "@wxt-dev/browser";
import { createSignal } from "solid-js";
import type { UiLocale } from "./i18n-locales";

export type MessageBundle = Record<string, { message: string }>;

const bundleCache = new Map<Exclude<UiLocale, "auto">, MessageBundle>();
const [uiLocale, setUiLocaleSignal] = createSignal<UiLocale>("auto");
const [activeMessages, setActiveMessages] = createSignal<MessageBundle | null>(
	null,
);

let localeLoadSeq = 0;

const sharedBundles = () => {
	if (typeof window === "undefined") return bundleCache;
	window.__ptLocaleBundles ??= new Map();
	return window.__ptLocaleBundles;
};

declare global {
	interface Window {
		__ptLocaleBundles?: Map<Exclude<UiLocale, "auto">, MessageBundle>;
	}
}

async function loadLocaleBundle(
	locale: Exclude<UiLocale, "auto">,
): Promise<MessageBundle | null> {
	const cached = sharedBundles().get(locale);
	if (cached) return cached;

	if (typeof browser?.runtime?.getURL !== "function") {
		return null;
	}

	try {
		const url = browser.runtime.getURL(`_locales/${locale}/messages.json`);
		const response = await fetch(url);
		if (!response.ok) return null;
		const parsed = (await response.json()) as MessageBundle;
		sharedBundles().set(locale, parsed);
		return parsed;
	} catch {
		return null;
	}
}

export async function setUiLocale(locale: UiLocale): Promise<void> {
	const seq = ++localeLoadSeq;
	if (locale === "auto") {
		setActiveMessages(null);
		setUiLocaleSignal("auto");
		return;
	}

	const bundle = await loadLocaleBundle(locale);
	if (seq !== localeLoadSeq) return;

	setActiveMessages(bundle);
	setUiLocaleSignal(locale);
}

export { activeMessages, uiLocale };
