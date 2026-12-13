import { afterEach, expect, mock, test } from "bun:test";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import { selectModelThinkingBudget } from "~/utils/settings/services";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
const { generateDefaultSettings } = await import("~/utils/settings/default");
const { QuickModelSelect } = await import("./QuickModelSelect");
const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const FALLBACK = "33333333-3333-4333-8333-333333333333";
let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	document.body.replaceChildren();
});

test("compact model switches preserve fallback and per-model thinking choices, and clear no-model", () => {
	const defaults = generateDefaultSettings();
	defaults.services.provider = {
		type: "llm",
		name: "Test",
		apiSpec: "openai",
		models: {
			[FIRST]: { name: "First", supportedThinkingBudgets: ["off", "low"] },
			[SECOND]: {
				name: "Second",
				supportedThinkingBudgets: ["medium", "high"],
			},
			[FALLBACK]: { name: "Fallback" },
		},
	};
	defaults.translate.inTextTranslateModel = {
		modelId: FIRST,
		thinkingBudget: "low",
		fallback: { modelId: FALLBACK },
	};
	const [settings, setSettings] = createStore(defaults);
	const host = document.createElement("div");
	document.body.append(host);
	dispose = render(
		() => (
			<QuickModelSelect
				services={settings.services}
				value={settings.translate.inTextTranslateModel}
				onChange={(selection) =>
					setSettings("translate", "inTextTranslateModel", selection)
				}
			/>
		),
		host,
	);
	const select = host.querySelector("select");
	if (!select) throw new Error("Expected compact model selector");
	const DomEvent = (
		document as unknown as { defaultView: { Event: typeof Event } }
	).defaultView.Event;
	const change = (value: string) => {
		Object.defineProperty(select, "value", { configurable: true, value });
		select.dispatchEvent(new DomEvent("change", { bubbles: true }));
	};
	change(SECOND);
	expect(settings.translate.inTextTranslateModel?.modelId).toBe(SECOND);
	expect(settings.translate.inTextTranslateModel?.thinkingBudget).toBe(
		"medium",
	);
	expect(settings.translate.inTextTranslateModel?.fallback?.modelId).toBe(
		FALLBACK,
	);
	setSettings(
		"translate",
		"inTextTranslateModel",
		selectModelThinkingBudget(settings.translate.inTextTranslateModel, "high"),
	);
	change(FIRST);
	expect(settings.translate.inTextTranslateModel?.thinkingBudget).toBe("low");
	change(SECOND);
	expect(settings.translate.inTextTranslateModel?.thinkingBudget).toBe("high");
	change("");
	expect(settings.translate.inTextTranslateModel).toBeUndefined();
});
