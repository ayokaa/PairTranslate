import { afterEach, expect, mock, test } from "bun:test";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import type { ServicesSettings } from "~/utils/settings/def";
import type { ModelSelectionSettings } from "~/utils/settings/model-selection";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
const { ModelSelectionFields } = await import("./ModelSelectionFields");
const MODEL = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PLAIN = "33333333-3333-4333-8333-333333333333";
const services: ServicesSettings = {
	provider: {
		type: "llm",
		name: "Test",
		apiSpec: "openai",
		models: {
			[MODEL]: {
				name: "First",
				supportedThinkingBudgets: ["off", "low", "high"],
			},
			[OTHER]: {
				name: "Second",
				supportedThinkingBudgets: ["medium", "high"],
			},
			[PLAIN]: { name: "Plain" },
		},
	},
};
const disposers: (() => void)[] = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	document.body.replaceChildren();
});

test("binds effort to each model, remembers prior per-model effort, and hides effort for unsupported models", () => {
	const [state, setState] = createStore<{ model?: ModelSelectionSettings }>({
		model: { modelId: MODEL, thinkingBudget: "low" },
	});
	const host = document.createElement("div");
	document.body.append(host);
	disposers.push(
		render(
			() => (
				<ModelSelectionFields
					label="Model"
					services={services}
					value={state.model}
					options={[
						{ value: "", label: "None" },
						{ value: MODEL, label: "First" },
						{ value: OTHER, label: "Second" },
						{ value: PLAIN, label: "Plain" },
					]}
					onChange={(model) => setState("model", model)}
				/>
			),
			host,
		),
	);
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
	const selects = () => [...host.querySelectorAll("select")];

	// Initial model shows only its configured supported thinking levels.
	expect(selects()).toHaveLength(2);
	expect(selects().map((select) => select.value)).toEqual([MODEL, "low"]);
	expect([...selects()[1].options].map((option) => option.value)).toEqual([
		"off",
		"low",
		"high",
	]);

	// Switching to a never-configured model uses that model's default (first supported).
	change(selects()[0], OTHER);
	expect(state.model?.modelId).toBe(OTHER);
	expect(state.model?.thinkingBudget).toBe("medium");
	expect([...selects()[1].options].map((option) => option.value)).toEqual([
		"medium",
		"high",
	]);

	// Update OTHER's effort to "high", then switch back to MODEL -> restores "low".
	change(selects()[1], "high");
	expect(state.model?.thinkingBudget).toBe("high");
	change(selects()[0], MODEL);
	expect(state.model?.thinkingBudget).toBe("low");

	// Switching back to OTHER restores its remembered "high".
	change(selects()[0], OTHER);
	expect(state.model?.thinkingBudget).toBe("high");

	// Switching to a model with no supported thinking levels hides the effort picker.
	change(selects()[0], PLAIN);
	expect(selects()).toHaveLength(1);
	expect(state.model?.thinkingBudget).toBeUndefined();

	// Clearing selection removes the model.
	change(selects()[0], "");
	expect(selects()).toHaveLength(1);
	expect(state.model).toBeUndefined();
});
