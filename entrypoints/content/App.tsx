import { onMount, Show } from "solid-js";
import { ContentStyle } from "~/components/Style";
import { ProgressIndicatorProvider } from "~/hooks/progress-indicator";
import { SettingsProvider } from "~/hooks/settings";
import { createTheme } from "~/hooks/theme";
import { WebsiteRuleProvider } from "~/hooks/website-rule";
import type { SettingsSchema } from "~/utils/settings/def";
import { getThemeClass } from "~/utils/theme";
import { PopupProvider, PopupRenderer } from "./components/Popup";
import ProgressIndicator from "./components/ProgressIndicator";
import SummaryHost from "./components/SummaryHost";
import TipRenderer from "./components/TipRenderer";
import TranslatorHost from "./components/TranslatorHost";

interface Props {
	initialSettings?: SettingsSchema;
	initialTranslationState?: boolean;
	onReady?: () => void;
}

const Content = (props: Props) => {
	// Media query is not supported in shadow DOM, so manually apply theme class
	const theme = createTheme();
	const isTopFrame = window.top === window;
	onMount(() => props.onReady?.());

	return (
		<div class="overlay-container" attr:data-theme={getThemeClass(theme())}>
			<ContentStyle />
			<Show when={isTopFrame}>
				<TranslatorHost
					initialTranslationState={props.initialTranslationState}
				/>
				<SummaryHost />
				<PopupRenderer />
				<TipRenderer />
				<ProgressIndicator />
			</Show>
		</div>
	);
};

export default (props: Props) => {
	return (
		<SettingsProvider initialSettings={props.initialSettings}>
			<ProgressIndicatorProvider>
				<PopupProvider>
					<WebsiteRuleProvider>
						<Content {...props} />
					</WebsiteRuleProvider>
				</PopupProvider>
			</ProgressIndicatorProvider>
		</SettingsProvider>
	);
};
