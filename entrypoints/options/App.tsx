import {
	HashRouter,
	Navigate,
	Route,
	useBeforeLeave,
	useParams,
} from "@solidjs/router";
import {
	Activity,
	BrainCircuit,
	Bug,
	ChartColumn,
	Cog,
	FileText,
	Globe,
	Languages,
	Menu as MenuIcon,
	MessageSquare,
	ScrollText,
} from "lucide-solid";
import {
	createEffect,
	createMemo,
	createSignal,
	For,
	type JSX,
	lazy,
	Match,
	Suspense,
	Switch,
} from "solid-js";
import { SettingsRecoveryBanner } from "~/components/SettingsRecoveryBanner";
import { SettingsSaveStatus } from "~/components/SettingsSaveStatus";
import { SettingsProvider, useSettings } from "~/hooks/settings";
import { t } from "~/utils/i18n";
import {
	resolveSettingsSection,
	SETTINGS_SECTIONS,
} from "~/utils/settings-search";
import { getThemeClass } from "~/utils/theme";
import Nav from "./components/Nav";
import { SECTION_LABELS, SettingsSearch } from "./components/SettingsSearch";

const Basic = lazy(() => import("./pages/Basic"));
const Translation = lazy(() => import("./pages/Translation"));
const Summary = lazy(() => import("./pages/Summary"));
const LLM = lazy(() => import("./pages/LLM"));
const Traditional = lazy(() => import("./pages/Traditional"));
const WebsiteRules = lazy(() => import("./pages/WebsiteRules"));
const WebAdaptation = lazy(() => import("./pages/WebAdaptation"));
const PromptSettings = lazy(() => import("./pages/PromptSettings"));
const FlowControl = lazy(() => import("./pages/FlowControl"));
const Cache = lazy(() => import("./pages/Cache"));
const Stats = lazy(() => import("./pages/Stats"));
const Advanced = lazy(() => import("./pages/Advanced"));
const About = lazy(() => import("./pages/About"));
const Debug = lazy(() => import("./pages/Debug"));
const PromptPage = lazy(() => import("./pages/Prompt"));

const OptionsRoot = (props: { children?: JSX.Element }) => {
	const { settings } = useSettings();
	createEffect(() => {
		const theme = getThemeClass(settings.basic.theme);
		document.body.removeAttribute("data-theme");
		if (theme) document.body.setAttribute("data-theme", theme);
	});
	useBeforeLeave((event) => {
		if (document.querySelector("dialog[open],[data-setting-invalid]")) {
			event.preventDefault();
			if (confirm(t("settings.navigation.discard"))) event.retry(true);
		}
	});
	return (
		<div class="min-h-screen bg-base-200 text-base-content">
			{props.children}
		</div>
	);
};
const DEBUG_TAPS_REQUIRED = 5;
const icons = {
	basic: Cog,
	translate: Languages,
	models: BrainCircuit,
	summary: ScrollText,
	websiteRules: Globe,
	promptSettings: MessageSquare,
	flowControl: Activity,
	stats: ChartColumn,
	advanced: FileText,
};
const SettingsPage = () => {
	const params = useParams();
	const [debugTapCount, setDebugTapCount] = createSignal(0);
	const debugVisible = createMemo(
		() => import.meta.env.DEV || debugTapCount() >= DEBUG_TAPS_REQUIRED,
	);
	const tapsRemaining = () =>
		debugVisible() ? 0 : Math.max(0, DEBUG_TAPS_REQUIRED - debugTapCount());
	const section = () =>
		params.section === "debug" && debugVisible()
			? "debug"
			: resolveSettingsSection(params.section);
	const drawerId = "settings-nav-drawer";
	return (
		<div class="drawer min-h-screen lg:drawer-open">
			<input id={drawerId} type="checkbox" class="drawer-toggle" />
			<div class="drawer-content min-w-0 p-4 lg:p-8">
				<div class="mx-auto flex w-full max-w-5xl flex-col gap-5 pb-12">
					<header class="flex items-center gap-3">
						<label
							for={drawerId}
							class="btn btn-square btn-ghost lg:hidden"
							aria-label={t("settings.navigation.openMenu")}
						>
							<MenuIcon size={18} />
						</label>
						<SettingsSearch />
					</header>
					<SettingsRecoveryBanner />
					<SettingsSaveStatus />
					<Suspense fallback={<p role="status">{t("common.loading")}</p>}>
						<Switch>
							<Match when={section() === "basic"}>
								<Basic navId="basic" />
							</Match>
							<Match when={section() === "translate"}>
								<Translation navId="translate" />
							</Match>
							<Match when={section() === "models"}>
								<LLM navId="llm" />
								<Traditional navId="traditional" />
							</Match>
							<Match when={section() === "summary"}>
								<Summary navId="summary" />
							</Match>
							<Match when={section() === "websiteRules"}>
								<WebsiteRules navId="websiteRules" />
								<WebAdaptation navId="webAdaptation" />
							</Match>
							<Match when={section() === "promptSettings"}>
								<PromptSettings navId="promptSettings" />
							</Match>
							<Match when={section() === "flowControl"}>
								<FlowControl navId="flowControl" />
								<Cache navId="cache" />
							</Match>
							<Match when={section() === "stats"}>
								<div data-setting-action="stats">
									<Stats navId="stats" />
								</div>
							</Match>
							<Match when={section() === "advanced"}>
								<Advanced navId="advanced" />
								<About
									navId="about"
									onRevealDebug={() =>
										setDebugTapCount((count) =>
											Math.min(DEBUG_TAPS_REQUIRED, count + 1),
										)
									}
									debugVisible={debugVisible}
									debugTapsRemaining={tapsRemaining}
								/>
							</Match>
							<Match when={section() === "debug"}>
								<Debug navId="debug" />
							</Match>
						</Switch>
					</Suspense>
				</div>
			</div>
			<Nav.Root drawerId={drawerId}>
				<For each={SETTINGS_SECTIONS}>
					{(section) => {
						const Icon = icons[section];
						return (
							<Nav.Item navId={section}>
								<Icon size={16} />
								{t(SECTION_LABELS[section])}
							</Nav.Item>
						);
					}}
				</For>
				{debugVisible() && (
					<Nav.Item navId="debug">
						<Bug size={16} />
						{t("nav.debug")}
					</Nav.Item>
				)}
			</Nav.Root>
		</div>
	);
};
export default () => (
	<SettingsProvider>
		<HashRouter root={OptionsRoot}>
			<Route path="" component={() => <Navigate href="/settings" />} />
			<Route path="/settings/:section?" component={SettingsPage} />
			<Route path="/prompt" component={PromptPage} />
			<Route path="/prompt/:promptId" component={PromptPage} />
			<Route path="*" component={() => <Navigate href="/settings" />} />
		</HashRouter>
	</SettingsProvider>
);
