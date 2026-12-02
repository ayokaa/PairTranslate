import { createI18n } from "@wxt-dev/i18n";
import type { GeneratedI18nStructure } from "../.wxt/i18n/structure";
import { activeMessages, setUiLocale, uiLocale } from "./i18n-state";

export {
	UI_LOCALE_LABELS,
	UI_LOCALES,
	type UiLocale,
} from "./i18n-locales";
export { setUiLocale, uiLocale };

const baseI18n = createI18n<GeneratedI18nStructure>();

function formatBundleMessage(template: string, args: unknown[]): string {
	let sub: unknown[] | undefined;
	let namedSub: Record<string, unknown> | undefined;
	let count: number | undefined;

	for (const arg of args) {
		if (arg == null) continue;
		if (typeof arg === "number") count = arg;
		else if (Array.isArray(arg)) sub = arg;
		else if (typeof arg === "object") {
			namedSub = arg as Record<string, unknown>;
		}
	}

	if (count != null && sub == null) {
		sub = [String(count)];
	}

	let message = template;
	if (sub?.length) {
		const stringSubs = sub.map((item) => String(item));
		message = message.replace(/\$\$|\$([1-9]\d*)/g, (match, indexStr) => {
			if (match === "$$") return "$";
			const index = Number.parseInt(indexStr, 10) - 1;
			return index >= 0 && index < stringSubs.length
				? stringSubs[index]
				: match;
		});
	}

	if (count != null) {
		const plural = message.split(" | ");
		switch (plural.length) {
			case 1:
				message = plural[0];
				break;
			case 2:
				message = plural[count === 1 ? 0 : 1];
				break;
			case 3:
				message = plural[count === 0 || count === 1 ? count : 2];
				break;
		}
	}

	if (namedSub) {
		for (const [name, value] of Object.entries(namedSub)) {
			message = message.replaceAll(`{${name}}`, String(value));
		}
	}

	return message;
}

const translate: typeof baseI18n.t = ((key: string, ...args: unknown[]) => {
	const bundle = activeMessages();
	if (bundle) {
		const entry = bundle[key.replaceAll(".", "_")];
		if (entry?.message !== undefined) {
			return formatBundleMessage(entry.message, args);
		}
	}
	return (baseI18n.t as (k: string, ...a: unknown[]) => string)(key, ...args);
}) as typeof baseI18n.t;

export const i18n = {
	...baseI18n,
	t: translate,
};
export const t = translate;
