import { A, useLocation } from "@solidjs/router";
import { Check, CircleX } from "lucide-solid";
import { type JSX, splitProps } from "solid-js";
import { Loading } from "~/components/Loading";
import { Menu } from "~/components/Menu";
import { useSettings } from "~/hooks/settings";
import { cn } from "~/utils/cn";
import { t } from "~/utils/i18n";
import { resolveSettingsSection } from "~/utils/settings-search";

interface ItemProps {
	children?: JSX.Element;
	navId: string;
}

interface GroupProps {
	label: string;
}

interface RootProps extends JSX.HTMLAttributes<HTMLDivElement> {
	drawerId: string;
}

const Root = (props: RootProps) => {
	const [local, rest] = splitProps(props, ["children", "class", "drawerId"]);
	return (
		<div class="drawer-side" {...rest}>
			<label
				for={local.drawerId}
				aria-label={t("settings.navigation.closeMenu")}
				class="drawer-overlay"
			/>
			<aside
				class={cn(
					"min-h-full w-72 lg:w-80 bg-base-100 text-base-content border-r border-base-300",
					local.class,
				)}
			>
				<div class="sticky top-0 z-1 flex h-full flex-col bg-base-100">
					<div class="border-b border-base-200 px-6 py-5">
						<p class="text-2xl font-bold leading-tight text-base-content">
							{t("meta.name")}
						</p>
						<p class="mt-1 text-xs text-base-content/60">
							{t("meta.description")}
						</p>
					</div>
					<div class="px-4 pt-4">
						<Status />
					</div>
					<Menu.Root class="w-full menu-lg flex-1 gap-0.5 overflow-y-auto px-2 pb-6">
						{local.children}
					</Menu.Root>
				</div>
			</aside>
		</div>
	);
};

const Item = (props: ItemProps) => {
	const location = useLocation();
	const active = () => {
		const value = location.pathname.split("/")[2];
		return (
			(value === "debug" ? "debug" : resolveSettingsSection(value)) ===
			props.navId
		);
	};
	return (
		<Menu.Item>
			<A
				href={`/settings/${props.navId}`}
				aria-current={active() ? "page" : undefined}
				onClick={() => {
					const drawer = document.querySelector<HTMLInputElement>(
						"input.drawer-toggle",
					);
					if (drawer) drawer.checked = false;
				}}
				class={cn(
					"flex w-full items-center gap-3 rounded-box px-3 py-2 text-sm font-medium hover:bg-base-200",
					active() ? "bg-primary/10 text-primary" : "text-base-content/75",
				)}
			>
				{props.children}
			</A>
		</Menu.Item>
	);
};

interface StatusProps extends JSX.HTMLAttributes<HTMLDivElement> {}

const Status = (props: StatusProps) => {
	const [local, divProps] = splitProps(props, ["class"]);
	const { loading, error } = useSettings();
	return (
		<div
			{...divProps}
			class={cn(
				"flex items-center gap-2 rounded-box px-3 py-2 text-xs font-semibold",
				!loading() && !error() && "bg-success text-success-content",
				loading() && "bg-info text-info-content",
				error() && "bg-error text-error-content",
				local.class,
			)}
		>
			{loading() && <Loading size="xs" />}
			{error() && <CircleX size={16} />}
			{!loading() && !error() && <Check size={16} />}
			<span>
				{loading() && t("common.loading")}
				{error() && error()}
				{!loading() && !error() && t("common.allChangesSaved")}
			</span>
		</div>
	);
};

const Group = (props: GroupProps) => {
	return (
		<Menu.Title class="px-3 pb-1 pt-5 text-[0.65rem] font-semibold uppercase tracking-wider text-base-content/40 first:pt-1">
			{props.label}
		</Menu.Title>
	);
};

export default { Root, Group, Item, Status };
