export const SETTINGS_SECTIONS = [
	"basic",
	"translate",
	"models",
	"summary",
	"websiteRules",
	"promptSettings",
	"flowControl",
	"stats",
	"advanced",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
const aliases: Record<string, SettingsSection> = {
	llm: "models",
	traditional: "models",
	webAdaptation: "websiteRules",
	about: "advanced",
};
export function resolveSettingsSection(value?: string): SettingsSection {
	return (
		aliases[value ?? ""] ??
		(SETTINGS_SECTIONS.includes(value as SettingsSection)
			? (value as SettingsSection)
			: "basic")
	);
}
export type SettingsSearchEntry = {
	section: SettingsSection;
	labelKey: string;
	groupKey?: string;
	action?: string;
};
const fields = (
	section: SettingsSection,
	prefix: string,
	names: string[],
): SettingsSearchEntry[] =>
	names.map((name) => ({ section, labelKey: `${prefix}.${name}` }));
const selection = (
	section: SettingsSection,
	groupKey: string,
): SettingsSearchEntry[] => [
	{ section, labelKey: groupKey },
	...fields(section, "settings.modelSelection", [
		"thinkingBudget",
		"fallbackModel",
		"fallbackThinkingBudget",
	]).map((entry) => ({ ...entry, groupKey })),
];
export const SETTINGS_SEARCH: SettingsSearchEntry[] = [
	...fields("basic", "settings.basic", [
		"enableExtension",
		"selectionPopupEnabled",
		"floatingBallEnabled",
		"language",
		"theme",
		"floatingBallPosition",
		"keyboardShortcutEnabled",
		"keyboardShortcut",
		"keyboardShortcutConfigure",
		"autoPin",
		"inputTranslateEnabled",
		"keyboardShortcutSummarizes",
		"keyboardShortcutForSummary",
		"progressIndicationEnabled",
		"restorePageState",
		"selectionTranslateEnabled",
	]),
	{ section: "basic", labelKey: "settings.translation.styleTitle" },
	...fields("translate", "settings.translation", [
		"translationMode",
		"filterInteractive",
		"translateFullPage",
		"inTextTranslateIcon",
		"inTextTranslationActions",
		"sourceLanguage",
		"targetLanguage",
		"inputTargetLanguage",
	]),
	...selection("translate", "settings.translation.inTextTranslateModel"),
	...selection("translate", "settings.translation.floatingTranslateModel"),
	...selection("translate", "settings.translation.floatingExplainModel"),
	...selection("translate", "settings.translation.inputTranslateModel"),
	...selection("summary", "settings.summary.summaryModel"),
	...selection("summary", "settings.summary.pageContextModel"),
	...fields("summary", "settings.summary", [
		"summaryDefaultPinned",
		"summaryGeometryMaxEntries",
	]),
	...fields("flowControl", "settings.flowControl", [
		"requestConcurrency",
		"tokensPerMinute",
		"maxBatchSize",
		"maxTokensPerBatch",
		"cacheSize",
	]),
	...fields("websiteRules", "settings.webAdaptation", ["autoEnabled", "model"]),
	{
		section: "websiteRules",
		labelKey: "options.websiteRules.addRule",
		action: "add-rule",
	},
	{
		section: "models",
		labelKey: "settings.llmServices.addService",
		action: "add-llm",
	},
	{
		section: "models",
		labelKey: "settings.traditionalServices.addService",
		action: "add-traditional",
	},
	{
		section: "promptSettings",
		labelKey: "nav.promptSettings",
		action: "prompt",
	},
	{ section: "stats", labelKey: "nav.stats", action: "stats" },
	{
		section: "flowControl",
		labelKey: "settings.advanced.cleanCache",
		action: "cache-clear",
	},
	{
		section: "flowControl",
		labelKey: "settings.advanced.cacheUsage",
		action: "cache",
	},
	{
		section: "advanced",
		labelKey: "settings.advanced.exportSettings",
		action: "export",
	},
	{
		section: "advanced",
		labelKey: "settings.advanced.importSettings",
		action: "import",
	},
	{
		section: "advanced",
		labelKey: "settings.advanced.resetSettings",
		action: "reset-all",
	},
	{
		section: "basic",
		labelKey: "common.resetSection",
		action: "reset-section",
	},
];
const normalize = (value: string) =>
	value.normalize("NFKC").toLocaleLowerCase().trim();
export function searchSettings(
	query: string,
	label: (key: string) => string,
): SettingsSearchEntry[] {
	const terms = normalize(query).split(/\s+/).filter(Boolean);
	if (!terms.length) return [];
	return SETTINGS_SEARCH.filter((entry) => {
		const text = normalize(
			`${label(entry.labelKey)} ${entry.groupKey ? label(entry.groupKey) : ""} ${entry.labelKey}`,
		);
		return terms.every((term) => text.includes(term));
	});
}
