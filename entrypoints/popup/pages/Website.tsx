import { CheckCheck, Link, Plus, Trash2 } from "lucide-solid";
import {
	createEffect,
	createMemo,
	createResource,
	createSignal,
	Show,
} from "solid-js";
import { unwrap } from "solid-js/store";
import { Button } from "~/components/Button";
import { WebsiteRuleEditor } from "~/components/website-rule/Editor";
import { useSettings } from "~/hooks/settings";
import { t } from "~/utils/i18n";
import { generateId } from "~/utils/rpc/core";
import type { WebsiteRuleSettings } from "~/utils/settings";
import { findWebsiteRuleIndex } from "~/utils/website-rules";
import { getCurrentDomain } from "../get-current";

export default () => {
	const { settings, setSettings, setSettingsPatch } = useSettings();
	const [domain] = createResource(getCurrentDomain);
	const [selected, setSelected] = createSignal<string>();
	const [draft, setDraft] = createSignal<WebsiteRuleSettings>();
	let initialized = false;
	createEffect(() => {
		if (initialized || !domain()) return;
		initialized = true;
		const index = findWebsiteRuleIndex(settings.websiteRules, domain() ?? "");
		const rule =
			index === null
				? { id: generateId(), urlPatterns: [domain() ?? ""] }
				: settings.websiteRules[index];
		setSelected(index === null ? undefined : rule.id);
		setDraft(structuredClone(unwrap(rule)));
	});
	const existing = createMemo(() =>
		settings.websiteRules.find((rule) => rule.id === selected()),
	);
	const change = (value: WebsiteRuleSettings, before: WebsiteRuleSettings) => {
		setDraft(value);
		const id = selected();
		if (id) void setSettingsPatch(["websiteRules", { id }], before, value);
	};
	return (
		<div class="flex flex-col gap-3">
			<div class="flex items-center gap-2 rounded-box border border-base-200 px-3 py-2">
				<Link size={16} class="shrink-0 text-base-content/60" />
				<span class="min-w-0 flex-1 truncate font-mono text-sm">
					{domain()}
				</span>
				<Button
					class="btn-square shrink-0"
					variant="success"
					size="xs"
					aria-label={t("websiteRule.addRule")}
					disabled={Boolean(selected())}
					onClick={async () => {
						const rule = draft();
						if (!rule) return;
						try {
							await setSettings("websiteRules", (items) => [...items, rule]);
							setSelected(rule.id);
						} catch {
							/* Save status preserves the failed draft. */
						}
					}}
				>
					{selected() ? <CheckCheck size={16} /> : <Plus size={16} />}
				</Button>
				<Button
					class="btn-square shrink-0"
					variant="ghost"
					size="xs"
					aria-label={t("websiteRule.deleteRule")}
					disabled={!selected()}
					onClick={async () => {
						const id = selected();
						if (!id) return;
						try {
							await setSettings("websiteRules", (items) =>
								items.filter((rule) => rule.id !== id),
							);
							setSelected(undefined);
						} catch {
							/* Preserve the current editor on failure. */
						}
					}}
				>
					<Trash2 size={16} />
				</Button>
			</div>
			<Show when={draft()}>
				{(rule) => (
					<WebsiteRuleEditor
						s={existing() ?? rule()}
						onChange={change}
						compact
					/>
				)}
			</Show>
		</div>
	);
};
