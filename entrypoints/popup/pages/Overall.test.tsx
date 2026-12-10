import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import type { SettingsSchema } from "~/utils/settings";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
// The unrelated modifier selector assigns select.value on mount. linkedom
// lacks that setter; leave its real getter and the model pickers intact.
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
const MODEL = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PLAIN = "33333333-3333-4333-8333-333333333333";
const defaults = generateDefaultSettings();
defaults.services.provider = {
	type: "llm",
	name: "Test",
	apiSpec: "openai",
	models: {
		[MODEL]: {
			name: "First",
			supportedThinkingBudgets: ["off", "low"],
		},
		[OTHER]: {
			name: "Second",
			supportedThinkingBudgets: ["medium", "high"],
		},
		[PLAIN]: { name: "Plain" },
	},
};
defaults.translate.inTextTranslateModel = {
	modelId: MODEL,
	thinkingBudget: "low",
	fallback: { modelId: PLAIN },
};
defaults.translate.floatingTranslateModel = {
	modelId: MODEL,
	thinkingBudget: "off",
};
defaults.summary.summaryModel = {
	modelId: PLAIN,
};
const [settings, setSettings] = createStore<SettingsSchema>(defaults);
mock.module("~/hooks/settings", () => ({
	useSettings: () => ({ settings, setSettings }),
}));
const { default: Overall } = await import("./Overall");
let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	document.body.replaceChildren();
});

test("popup renders per-model thinking effort, binds effort to model switches, and clears on no-model", () => {
	Object.assign(globalThis, { window: { document } });
	const host = document.createElement("div");
	document.body.append(host);
	dispose = render(() => <Overall />, host);
	const DomEvent = (
		document as unknown as { defaultView: { Event: typeof Event } }
	).defaultView.Event;
	const change = (select: HTMLSelectElement, value: string) => {
		Object.defineProperty(select, "value", {
			configurable: true,
			writable: true,
			value,
		});
		select.dispatchEvent(new DomEvent("change", { bubbles: true }));
	};

	// First card has model pickers + thinking effort pickers for models with supported levels.
	const modelCard = host.querySelector(".card") ?? host;
	const cardSelects = () => [...modelCard.querySelectorAll("select")];
	// inText (model + effort), floating (model + effort), summary (model only because PLAIN has no supported levels)
	expect(cardSelects()).toHaveLength(5);

	// Change inText model from MODEL (low) -> OTHER (defaults to first supported: medium).
	// Popup does not expose fallback controls, and switching primary preserves distinct fallback.
	change(cardSelects()[0], OTHER);
	expect(settings.translate.inTextTranslateModel?.modelId).toBe(OTHER);
	expect(settings.translate.inTextTranslateModel?.thinkingBudget).toBe(
		"medium",
	);
	expect(settings.translate.inTextTranslateModel?.fallback?.modelId).toBe(
		PLAIN,
	);

	// Change inText effort on OTHER to high, then switch back to MODEL -> restores low.
	change(cardSelects()[1], "high");
	expect(settings.translate.inTextTranslateModel?.thinkingBudget).toBe("high");
	change(cardSelects()[0], MODEL);
	expect(settings.translate.inTextTranslateModel?.thinkingBudget).toBe("low");

	// Switch summary model from PLAIN -> OTHER: thinking effort selector appears with default medium.
	change(cardSelects()[4], OTHER);
	expect(cardSelects()).toHaveLength(6);
	expect(settings.summary.summaryModel?.thinkingBudget).toBe("medium");

	// Selecting No Model clears the selection.
	change(cardSelects()[0], "");
	expect(settings.translate.inTextTranslateModel).toBeUndefined();
});
