import { onMount, Show } from "solid-js";
import { ContentStyle } from "~/components/Style";
import { ProgressIndicatorProvider } from "~/hooks/progress-indicator";
import { SettingsProvider } from "~/hooks/settings";
import { createTheme } from "~/hooks/theme";
import { WebsiteRuleProvider } from "~/hooks/website-rule";
import { getThemeClass } from "~/utils/theme";
import InTextTranslator from "./components/InTextTranslator";
import { PopupProvider, PopupRenderer } from "./components/Popup";
import ProgressIndicator from "./components/ProgressIndicator";
import SummaryHost from "./components/SummaryHost";
import TipRenderer from "./components/TipRenderer";
import TranslatorHost from "./components/TranslatorHost";

interface Props {
	onReady?: () => void;
	onTranslationStateChange?: (enabled: boolean) => void;
}

const Content = (props: Props) => {
	// Media query is not supported in shadow DOM, so manually apply theme class
	const theme = createTheme();
	const isTopFrame = window.top === window;
	onMount(() => props.onReady?.());

	return (
		<div class="overlay-container" attr:data-theme={getThemeClass(theme())}>
			<ContentStyle />
			<Show when={isTopFrame} fallback={<InTextTranslator />}>
				<TranslatorHost
					onTranslationStateChange={props.onTranslationStateChange}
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
		<SettingsProvider>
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
