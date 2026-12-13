import { useLocation, useNavigate } from "@solidjs/router";
import { Search } from "lucide-solid";
import {
	createEffect,
	createMemo,
	createSignal,
	For,
	onCleanup,
	Show,
} from "solid-js";
import { t } from "~/utils/i18n";
import {
	type SettingsSearchEntry,
	searchSettings,
} from "~/utils/settings-search";

const label = (key: string) => t(key as Parameters<typeof t>[0]);
export const SECTION_LABELS = {
	basic: "settings.navigation.general",
	translate: "settings.navigation.translation",
	models: "settings.navigation.models",
	summary: "settings.navigation.summary",
	websiteRules: "settings.navigation.websites",
	promptSettings: "settings.navigation.prompts",
	flowControl: "settings.navigation.performance",
	stats: "settings.navigation.stats",
	advanced: "settings.navigation.advanced",
} as const;

export function SettingsSearch() {
	const location = useLocation();
	const navigate = useNavigate();
	const [query, setQuery] = createSignal("");
	const entries = createMemo(() => searchSettings(query(), label));
	const select = (entry: SettingsSearchEntry) => {
		setQuery("");
		navigate(
			`/settings/${entry.section}?focus=${encodeURIComponent(entry.labelKey)}${entry.groupKey ? `&group=${encodeURIComponent(entry.groupKey)}` : ""}${entry.action ? `&action=${entry.action}` : ""}`,
		);
	};
	createEffect(() => {
		const params = new URLSearchParams(location.search);
		const key = params.get("focus");
		if (!key) return;
		const group = params.get("group");
		const action = params.get("action");
		let highlighted: HTMLElement | undefined;
		const focus = () => {
			const root = group
				? Array.from(
						document.querySelectorAll<HTMLElement>("[data-setting-group]"),
					).find((node) => node.dataset.settingGroup === label(group))
				: document;
			if (!root) return false;
			const field = action
				? Array.from(
						root.querySelectorAll<HTMLElement>("[data-setting-action]"),
					).find((node) => node.dataset.settingAction === action)
				: Array.from(
						root.querySelectorAll<HTMLElement>("[data-setting-label]"),
					).find((node) => node.dataset.settingLabel === label(key));
			const fallback = Array.from(
				root.querySelectorAll<HTMLElement>("button,a"),
			).find((node) => node.textContent?.trim() === label(key));
			const target =
				field ?? fallback ?? (group ? (root as HTMLElement) : undefined);
			if (!target) return false;
			const control =
				action === "stats"
					? target
					: target.matches("input,select,textarea,button,a")
						? target
						: (target.querySelector<HTMLElement>(
								"input,select,textarea,button,a",
							) ?? target);
			if (!control.matches("input,select,textarea,button,a"))
				control.tabIndex = -1;
			control.focus({ preventScroll: true });
			target.scrollIntoView({ block: "center" });
			target.classList.add(
				"outline",
				"outline-2",
				"outline-offset-4",
				"outline-primary",
			);
			target.dataset.searchTarget = key;
			highlighted = target;
			return true;
		};
		const observer = new MutationObserver(() => {
			if (focus()) observer.disconnect();
		});
		if (!focus())
			observer.observe(document.body, { childList: true, subtree: true });
		onCleanup(() => {
			observer.disconnect();
			if (highlighted) {
				highlighted.classList.remove(
					"outline",
					"outline-2",
					"outline-offset-4",
					"outline-primary",
				);
				delete highlighted.dataset.searchTarget;
			}
		});
	});
	return (
		<div class="relative min-w-0 flex-1">
			<label class="input flex w-full items-center gap-2 border-base-300 bg-base-100">
				<Search size={16} class="shrink-0 text-base-content/50" />
				<input
					class="min-w-0 flex-1"
					type="search"
					aria-label={t("settings.navigation.search")}
					placeholder={t("settings.navigation.search")}
					value={query()}
					onInput={(event) => setQuery(event.currentTarget.value)}
					onKeyDown={(event) => {
						if (event.key === "Escape") setQuery("");
						if (event.key === "Enter" && entries()[0]) {
							event.preventDefault();
							select(entries()[0]);
						}
					}}
				/>
			</label>
			<Show when={query().trim()}>
				<div
					class="absolute inset-x-0 top-full z-20 mt-2 max-h-80 overflow-y-auto rounded-box border border-base-300 bg-base-100 p-2 shadow-xl"
					role="listbox"
					aria-label={t("settings.navigation.search")}
				>
					<Show
						when={entries().length}
						fallback={
							<p class="p-3 text-sm text-base-content/65">
								{t("settings.navigation.noResults")}
							</p>
						}
					>
						<For each={entries()}>
							{(entry) => (
								<button
									type="button"
									class="flex w-full flex-col gap-1 rounded-box px-3 py-2 text-left hover:bg-base-200 focus-visible:outline-primary"
									role="option"
									data-search-key={entry.labelKey}
									data-search-group={entry.groupKey}
									aria-selected="false"
									onClick={() => select(entry)}
								>
									<span class="text-sm font-medium">
										{label(entry.labelKey)}
									</span>
									<span class="text-xs text-base-content/60">
										{t(SECTION_LABELS[entry.section])}
										{entry.groupKey ? ` · ${label(entry.groupKey)}` : ""}
									</span>
								</button>
							)}
						</For>
					</Show>
				</div>
			</Show>
		</div>
	);
}
