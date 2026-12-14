import { onCleanup, onMount, Show } from "solid-js";
import { ProgressIndicatorProvider } from "~/hooks/progress-indicator";
import { SettingsProvider, useSettings } from "~/hooks/settings";
import { createTheme } from "~/hooks/theme";
import { WebsiteRuleProvider } from "~/hooks/website-rule";
import type { SettingsSchema } from "~/utils/settings/def";
import { getThemeClass } from "~/utils/theme";
import FloatTranslation from "./components/FloatTranslation";
import { PopupProvider, PopupRenderer, usePopup } from "./components/Popup";
import ProgressIndicator from "./components/ProgressIndicator";
import SummaryHost from "./components/SummaryHost";
import TipRenderer from "./components/TipRenderer";
import TranslatorHost from "./components/TranslatorHost";
import {
	CONTENT_SELECTION_ACTION_EVENT,
	type ContentSelectionAction,
} from "./runtime-api";

interface Props {
	initialSettings?: SettingsSchema;
	initialTranslationState?: boolean;
	onReady?: () => void;
}

const Content = (props: Props) => {
	// Media query is not supported in shadow DOM, so manually apply theme class
	const theme = createTheme();
	const isTopFrame = window.top === window;
	const { settings } = useSettings();
	const { addPopup } = usePopup();
	const showSelection = (action: ContentSelectionAction) =>
		addPopup(
			{
				...action.position,
				pinned: settings.basic.autoPin,
				content: () => (
					<FloatTranslation
						mode={action.mode}
						textContext={action.textContext}
					/>
				),
			},
			{ focusTarget: action.focusTarget },
		);
	if (isTopFrame) {
		const selectionAction = (event: Event) =>
			showSelection((event as CustomEvent<ContentSelectionAction>).detail);
		window.addEventListener(CONTENT_SELECTION_ACTION_EVENT, selectionAction);
		onCleanup(() =>
			window.removeEventListener(
				CONTENT_SELECTION_ACTION_EVENT,
				selectionAction,
			),
		);
	}
	onMount(() => props.onReady?.());

	return (
		<div class="overlay-container" attr:data-theme={getThemeClass(theme())}>
			<Show when={isTopFrame}>
				<TranslatorHost
					initialTranslationState={props.initialTranslationState}
				/>
				<SummaryHost />
				<PopupRenderer />
				<TipRenderer onAction={showSelection} />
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
