import { Show } from "solid-js";
import { useSettings } from "~/hooks/settings";
import { t } from "~/utils/i18n";

export function SettingsSaveStatus(props: {
	compact?: boolean;
	showSaved?: boolean;
}) {
	const state = useSettings();
	return (
		<Show when={state.loading() || state.error() || props.showSaved}>
			<div
				class={
					props.compact
						? "text-xs"
						: "rounded-box border border-base-300 px-3 py-2 text-sm"
				}
				role={state.error() ? "alert" : "status"}
			>
				<Show
					when={state.error()}
					fallback={
						state.loading()
							? t("settings.save.saving")
							: t("settings.save.saved")
					}
				>
					<p class="wrap-break-word text-error">{state.error()}</p>
					<Show when={!state.readonly()}>
						<button
							type="button"
							class="btn btn-ghost btn-xs mt-1"
							disabled={state.loading()}
							onClick={() => {
								void state.retrySave().catch(() => {});
							}}
						>
							{t("settings.save.retry")}
						</button>
					</Show>
				</Show>
			</div>
		</Show>
	);
}
