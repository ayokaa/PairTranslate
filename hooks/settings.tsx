import {
	type Accessor,
	createContext,
	createSignal,
	type JSX,
	onCleanup,
	onMount,
	Show,
	useContext,
} from "solid-js";
import {
	createStore,
	reconcile,
	type SetStoreFunction,
	unwrap,
} from "solid-js/store";
import { t } from "~/utils/i18n";
import { setUiLocale } from "~/utils/i18n-state";
import type { SettingsSchema } from "~/utils/settings/def";
import { generateDefaultSettings } from "~/utils/settings/default";
import {
	listenSettings,
	readCoordinatedSettings,
	submitSettingsPatches,
	replaceSettings as writeReplacement,
} from "~/utils/settings/helper";
import { migrateSettings } from "~/utils/settings/migration";
import {
	applySettingsPatches,
	assignSettingsIds,
	diffSettings,
	type SettingsPatch,
	type SettingsPath,
} from "~/utils/settings/patch";

interface SettingsContextType {
	settings: SettingsSchema;
	setSettings: SetStoreFunction<SettingsSchema>;
	setSettingsPatch: (
		path: SettingsPath,
		before: unknown,
		after: unknown,
	) => Promise<void>;
	replaceSettings: (settings: SettingsSchema) => Promise<void>;
	retrySave: () => Promise<void>;
	loading: Accessor<boolean>;
	error: Accessor<string | null>;
	readonly: Accessor<boolean>;
}
type Mutation =
	| { kind: "patch"; patches: SettingsPatch[] }
	| { kind: "replace"; settings: SettingsSchema };
const SettingsContext = createContext<SettingsContextType>();

export function SettingsProvider(props: {
	children: JSX.Element;
	initialSettings?: SettingsSchema;
}) {
	const [settings, setLocal] = createStore<SettingsSchema>(
		props.initialSettings
			? structuredClone(props.initialSettings)
			: ({} as SettingsSchema),
	);
	const [loading, setLoading] = createSignal(true);
	const [error, setError] = createSignal<string | null>(null);
	const [readonly, setReadonly] = createSignal(false);
	const [ready, setReady] = createSignal(false);
	let confirmed: SettingsSchema;
	let desired: SettingsSchema;
	let version = 0;
	let active = true;
	const failed = new Map<Mutation, string>();
	let saving: Promise<unknown> = Promise.resolve();
	const pending: Mutation[] = [];
	const publish = () => {
		if (!confirmed || !active) return;
		let view = structuredClone(confirmed);
		for (const mutation of pending) {
			if (mutation.kind !== "patch") continue;
			try {
				view = applySettingsPatches(view, mutation.patches);
			} catch {
				/* The server reports a stale item when it confirms this mutation. */
			}
		}
		desired = structuredClone(view);
		setLocal(reconcile(view));
	};
	const enqueue = (mutation: Mutation): Promise<void> => {
		pending.push(mutation);
		setLoading(true);
		if (!failed.size) setError(null);
		publish();
		const result = saving.then(async () => {
			const submittedVersion = version;
			try {
				const saved =
					mutation.kind === "patch"
						? await submitSettingsPatches(mutation.patches)
						: await writeReplacement(mutation.settings);
				if (version === submittedVersion) confirmed = saved;
				else {
					const readVersion = version;
					const latest = await readCoordinatedSettings();
					if (version === readVersion) confirmed = latest;
				}
				failed.delete(mutation);
				if (active) setError([...failed.values()].at(-1) ?? null);
			} catch (failure) {
				const message =
					failure instanceof Error
						? failure.message
						: t("settings.save.failed");
				failed.set(mutation, message);
				if (active) setError(message);
				throw failure;
			} finally {
				pending.splice(pending.indexOf(mutation), 1);
				publish();
				if (active) setLoading(pending.length > 0);
			}
		});
		saving = result.catch(() => {});
		return result;
	};
	const patch = (changes: SettingsPatch[]) => {
		if (readonly()) {
			const failure = new Error(t("settings.save.invalid"));
			setError(failure.message);
			const result = Promise.reject<void>(failure);
			void result.catch(() => {});
			return result;
		}
		return changes.length
			? enqueue({ kind: "patch", patches: changes })
			: Promise.resolve();
	};
	onMount(() => {
		const unlisten = listenSettings(
			(stored) => {
				version++;
				try {
					confirmed = assignSettingsIds(migrateSettings(stored));
					setReadonly(false);
				} catch {
					confirmed = assignSettingsIds(generateDefaultSettings());
					confirmed.basic.enabled = false;
					setReadonly(true);
					setError(t("settings.save.invalid"));
				}
				publish();
				void setUiLocale(confirmed.basic.language ?? "auto").finally(() => {
					if (!active) return;
					setReady(true);
					setLoading(pending.length > 0);
				});
			},
			props.initialSettings,
			readCoordinatedSettings,
		);
		onCleanup(() => {
			active = false;
			unlisten();
		});
	});
	const context: SettingsContextType = {
		settings,
		setSettings: ((...args: unknown[]) => {
			if (readonly()) return patch([]);
			const before = desired;
			// @ts-expect-error: preserve Solid's path setter overloads at the public boundary.
			setLocal(...args);
			const after = assignSettingsIds(structuredClone(unwrap(settings)));
			setLocal(reconcile(after));
			const result = patch(diffSettings(before, after));
			void result.catch(() => {});
			return result;
		}) as SetStoreFunction<SettingsSchema>,
		setSettingsPatch: (path, before, after) => {
			const result = patch(diffSettings(before, after, path));
			void result.catch(() => {});
			return result;
		},
		replaceSettings: (value) =>
			enqueue({ kind: "replace", settings: structuredClone(value) }),
		retrySave: async () => {
			await Promise.all([...failed.keys()].map(enqueue));
		},
		loading,
		error,
		readonly,
	};
	return (
		<SettingsContext.Provider value={context}>
			<Show when={ready()}>{props.children}</Show>
		</SettingsContext.Provider>
	);
}

export function useSettings() {
	const context = useContext(SettingsContext);
	if (!context)
		throw new Error("useSettings must be used within a SettingsProvider");
	return context;
}
export function useSetSettings() {
	return useSettings().setSettings;
}
