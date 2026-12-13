import { trackDeep } from "@solid-primitives/deep";
import type { Accessor } from "solid-js";
import { createEffect, createSignal } from "solid-js";
import { unwrap } from "solid-js/store";
import type { WebsiteRuleSettings } from "~/utils/settings/def";
import type { SettingsPath } from "~/utils/settings/patch";

export interface UseWebsiteRuleManagementReturn {
	rules: Accessor<[number, WebsiteRuleSettings][]>;
	showModal: Accessor<boolean>;
	editingRule: Accessor<[number, WebsiteRuleSettings] | undefined>;
	handleAddRule: () => void;
	handleEditRule: (index: number) => void;
	handleDeleteRule: (index: number) => void;
	handleSaveRule: (config: WebsiteRuleSettings) => Promise<void>;
	handleCloseModal: () => void;
}

export function useWebsiteRuleManagement(
	getRules: () => WebsiteRuleSettings[],
	setRules: (
		updater: (data: WebsiteRuleSettings[]) => WebsiteRuleSettings[],
	) => void,
	patchRule?: (
		path: SettingsPath,
		before: unknown,
		after: unknown,
	) => Promise<void>,
): UseWebsiteRuleManagementReturn {
	const [showModal, setShowModal] = createSignal(false);
	const [editingRule, setEditingRule] = createSignal<
		[number, WebsiteRuleSettings] | undefined
	>();
	const [rules, setRulesList] = createSignal<[number, WebsiteRuleSettings][]>(
		[],
	);

	createEffect(() => {
		const rulesData = getRules();
		const unwrapped = unwrap(trackDeep(rulesData));
		setRulesList(unwrapped.map((rule, index) => [index, rule]));
	});

	const handleAddRule = () => {
		setEditingRule(undefined);
		setShowModal(true);
	};

	const handleEditRule = (index: number) => {
		const rulesData = getRules();
		const rule = rulesData[index];
		if (rule) {
			setEditingRule([index, structuredClone(unwrap(rule))]);
			setShowModal(true);
		}
	};

	const handleDeleteRule = (index: number) => {
		setRules((data) => {
			const newData = [...data];
			newData.splice(index, 1);
			return newData;
		});
	};

	const handleSaveRule = async (config: WebsiteRuleSettings) => {
		const e = editingRule();
		if (e) {
			const [index, before] = e;
			if (patchRule && before.id) {
				await patchRule(["websiteRules", { id: before.id }], before, config);
				return;
			}
			await Promise.resolve(
				setRules((data) => {
					const newData = [...data];
					newData[index] = config;
					return newData;
				}),
			);
		} else {
			await Promise.resolve(setRules((data) => [...data, config]));
		}
	};

	const handleCloseModal = () => {
		setShowModal(false);
		setEditingRule(undefined);
	};

	return {
		rules,
		showModal,
		editingRule,
		handleAddRule,
		handleEditRule,
		handleDeleteRule,
		handleSaveRule,
		handleCloseModal,
	};
}
