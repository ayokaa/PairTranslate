import { useLocation } from "@solidjs/router";
import { createEffect, createSignal, Show } from "solid-js";
import { Button } from "~/components/Button";
import { SettingsCard } from "~/components/settings/SettingsCard";
import { formatBytes } from "~/utils/format";
import { t } from "~/utils/i18n";
import { useCacheStats } from "../hooks/useCacheStats";

const CacheDetails = () => {
	const stats = useCacheStats();
	const [clearing, setClearing] = createSignal(false);
	const [message, setMessage] = createSignal("");
	const usage = () => {
		const current = stats.stats();
		return stats.loading()
			? t("common.loading")
			: current
				? `${current.entries.toLocaleString()} · ${formatBytes(current.bytes)}`
				: t("settings.advanced.cacheUsageUnavailable");
	};
	const clear = async () => {
		setClearing(true);
		setMessage("");
		try {
			await window.rpc.clearCache();
			await stats.refresh();
			setMessage(t("settings.advanced.clearCacheSuccess"));
		} catch {
			setMessage(t("settings.advanced.clearCacheFailed"));
		} finally {
			setClearing(false);
		}
	};
	return (
		<div class="space-y-3" data-testid="cache-details">
			<p class="text-sm" role="status">
				{usage()}
			</p>
			<Button
				size="sm"
				variant="warning"
				onClick={() => void clear()}
				loading={clearing()}
				data-setting-action="cache-clear"
			>
				{t("settings.advanced.cleanCache")}
			</Button>
			<Show when={message()}>
				<p class="text-sm" role="status">
					{message()}
				</p>
			</Show>
		</div>
	);
};
export default (props: { navId: string }) => {
	const location = useLocation();
	const [expanded, setExpanded] = createSignal(false);
	createEffect(() => {
		const action = new URLSearchParams(location.search).get("action");
		if (action === "cache" || action === "cache-clear") setExpanded(true);
	});
	return (
		<SettingsCard title={t("settings.advanced.cacheUsage")} navId={props.navId}>
			<p class="text-sm text-base-content/70">
				{t("settings.advanced.cleanCacheDesc")}
			</p>
			<Button
				size="sm"
				variant="ghost"
				data-setting-action="cache"
				aria-expanded={expanded()}
				onClick={() => setExpanded((value) => !value)}
			>
				{t("settings.advanced.cacheUsage")}
			</Button>
			<Show when={expanded()}>
				<CacheDetails />
			</Show>
		</SettingsCard>
	);
};
