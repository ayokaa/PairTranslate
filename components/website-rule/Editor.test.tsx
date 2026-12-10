import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import type { SettingsSchema, WebsiteRuleSettings } from "~/utils/settings";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
const selectPrototype = Object.getPrototypeOf(document.createElement("select"));
const valueDescriptor = Object.getOwnPropertyDescriptor(
	selectPrototype,
	"value",
);
if (!valueDescriptor) throw new Error("Expected select.value descriptor");
Object.defineProperty(selectPrototype, "value", {
	...valueDescriptor,
	set: () => {},
});
afterAll(() =>
	Object.defineProperty(selectPrototype, "value", valueDescriptor),
);

const { generateDefaultSettings } = await import("~/utils/settings/default");
const PRIMARY = "11111111-1111-4111-8111-111111111111";
const BACKUP = "22222222-2222-4222-8222-222222222222";
const defaults = generateDefaultSettings();
defaults.services.provider = {
	type: "llm",
	name: "OpenAI",
	apiSpec: "openai",
	models: {
		[PRIMARY]: { name: "gpt-5" },
		[BACKUP]: { name: "gpt-5-mini", supportedThinkingBudgets: ["low", "high"] },
	},
};
const [settings, setSettings] = createStore<SettingsSchema>(defaults);
mock.module("~/hooks/settings", () => ({
	useSettings: () => ({ settings, setSettings }),
}));
const { WebsiteRuleEditor } = await import("./Editor");

const disposers: (() => void)[] = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	document.body.replaceChildren();
});

test("settings mode exposes fallback picker while compact popup mode hides it", () => {
	Object.assign(globalThis, { window: { document } });
	const rule: WebsiteRuleSettings = {
		urlPatterns: ["example.com"],
		inTextTranslateModel: { modelId: PRIMARY },
	};

	const settingsHost = document.createElement("div");
	document.body.append(settingsHost);
	let latestRule: WebsiteRuleSettings | undefined;
	disposers.push(
		render(
			() => (
				<WebsiteRuleEditor
					s={rule}
					onChange={(next) => {
						latestRule = next;
					}}
				/>
			),
			settingsHost,
		),
	);
	expect(settingsHost.textContent).toContain(
		"settings.modelSelection.fallbackModel",
	);

	// Select BACKUP as fallback in settings mode.
	const DomEvent = (
		document as unknown as { defaultView: { Event: typeof Event } }
	).defaultView.Event;
	const fallbackSelect = [...settingsHost.querySelectorAll("select")].find(
		(select) =>
			[...select.options].some(
				(opt) => opt.textContent === "settings.modelSelection.noFallback",
			),
	);
	expect(fallbackSelect).toBeDefined();
	if (!fallbackSelect) return;
	Object.defineProperty(fallbackSelect, "value", {
		configurable: true,
		writable: true,
		value: BACKUP,
	});
	fallbackSelect.dispatchEvent(new DomEvent("change", { bubbles: true }));
	expect(latestRule?.inTextTranslateModel?.fallback?.modelId).toBe(BACKUP);
	expect(latestRule?.inTextTranslateModel?.fallback?.thinkingBudget).toBe(
		"low",
	);
	expect(settingsHost.textContent).toContain(
		"settings.modelSelection.fallbackThinkingBudget",
	);

	// Compact popup mode must hide fallback controls.
	const popupHost = document.createElement("div");
	document.body.append(popupHost);
	disposers.push(
		render(() => <WebsiteRuleEditor s={rule} compact />, popupHost),
	);
	expect(popupHost.textContent).not.toContain(
		"settings.modelSelection.fallbackModel",
	);
	expect(popupHost.textContent).not.toContain(
		"settings.modelSelection.fallbackThinkingBudget",
	);
});
