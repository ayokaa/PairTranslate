export const UI_LOCALES = [
	"auto",
	"en",
	"zh_CN",
	"zh_TW",
	"ja",
	"ko",
	"de",
	"es",
	"fr",
	"pt_BR",
	"ru",
] as const;

export type UiLocale = (typeof UI_LOCALES)[number];

export const UI_LOCALE_LABELS: Record<Exclude<UiLocale, "auto">, string> = {
	en: "English",
	zh_CN: "简体中文",
	zh_TW: "繁體中文",
	ja: "日本語",
	ko: "한국어",
	de: "Deutsch",
	es: "Español",
	fr: "Français",
	pt_BR: "Português (Brasil)",
	ru: "Русский",
};
