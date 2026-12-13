import { createSignal, onCleanup, Show } from "solid-js";
import { createKeyboardShortcut } from "~/hooks/keyboard-shortcut";
import { useSettings } from "~/hooks/settings";
import { useWebsiteRule } from "~/hooks/website-rule";
import {
	CONTENT_TRANSLATE_EVENT,
	CONTENT_TRANSLATION_STATE_EVENT,
} from "../runtime-api";
import FloatingBall from "./FloatingBall";
import FourFingerTap from "./FourFingerTap";
import InputTranslator from "./InputTranslator";
import SelectionInTextTranslator from "./SelectionInTextTranslator";

interface Props {
	initialTranslationState?: boolean;
}

export default (props: Props) => {
	const { settings } = useSettings();
	const websiteRule = useWebsiteRule();
	const [inTextTranslateEnabled, setInTextTranslateEnabled] = createSignal(
		props.initialTranslationState ?? false,
	);
	const [inputTranslateElement, setInputTranslateElement] = createSignal<
		HTMLElement | undefined
	>(undefined, { equals: false });

	const toggleTranslate = (next?: boolean) =>
		window.dispatchEvent(
			new CustomEvent(CONTENT_TRANSLATE_EVENT, { detail: next }),
		);
	const update = (event: Event) =>
		setInTextTranslateEnabled((event as CustomEvent<boolean>).detail);
	window.addEventListener(CONTENT_TRANSLATION_STATE_EVENT, update);
	onCleanup(() =>
		window.removeEventListener(CONTENT_TRANSLATION_STATE_EVENT, update),
	);

	// Handle keyboard shortcut
	createKeyboardShortcut(
		() => settings.basic.keyboardShortcut,
		(event, inInput) => {
			if (inInput && settings.basic.inputTranslateEnabled) {
				setInputTranslateElement(event.target as HTMLElement);
			} else {
				toggleTranslate();
			}
		},
		{
			enabled: () => settings.basic.keyboardShortcutEnabled,
			allowInInput: true,
		},
	);

	return (
		<>
			<Show
				when={
					websiteRule.floatingBallEnabled ?? settings.basic.floatingBallEnabled
				}
				keyed
			>
				<FloatingBall
					translateEnabled={inTextTranslateEnabled()}
					onSwitch={() => toggleTranslate()}
				/>
			</Show>

			<FourFingerTap onToggle={() => toggleTranslate()} />

			<Show when={settings.basic.inputTranslateEnabled} keyed>
				<InputTranslator
					element={inputTranslateElement()}
					onClose={() => setInputTranslateElement(undefined)}
				/>
			</Show>

			<Show when={settings.basic.selectionTranslateEnabled} keyed>
				<SelectionInTextTranslator />
			</Show>
		</>
	);
};
