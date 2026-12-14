export const CONTENT_COMMAND_EVENT = "pair-translate:content-command";
export const CONTENT_SELECTION_EVENT = "pair-translate:initial-selection";
export const CONTENT_SELECTION_ACTION_EVENT = "pair-translate:selection-action";
export const CONTENT_TRANSLATE_EVENT = "pair-translate:translate-page";
export const CONTENT_TRANSLATION_STATE_EVENT =
	"pair-translate:translation-state";
export const PAGE_TRANSLATION_MESSAGE = "pair-translate:page-translation";
export const PAGE_TRANSLATION_PORT = "pair-translate:page-status";
export type PageTranslationStatus = {
	enabled: boolean;
	translated: boolean;
	running?: number;
	failed?: number;
	modelId?: string;
	error?: string;
};

export type ContentSelectionAction = {
	kind: "selection";
	mode: "translate" | "explain";
	textContext: TextContext;
	position: Position;
	focusTarget?: HTMLElement;
};

export type ContentAction =
	| { kind: "inspect" }
	| { kind: "runtime" }
	| { kind: "controls"; visible: boolean }
	| { kind: "translate"; enabled?: boolean }
	| { kind: "event"; event: Event }
	| ContentSelectionAction
	| { kind: "summary" }
	| { kind: "adaptation" };

export interface ContentHandle {
	dispose: () => void;
	command?: (action: ContentAction) => Promise<unknown>;
}

export interface ContentStartOptions {
	settings?: SettingsSchema;
	translated?: boolean;
	signal: AbortSignal;
	onAction: (action: ContentAction) => void;
	onTranslationStateChange: (enabled: boolean) => void;
}

declare global {
	interface Window {
		__ptStartShell?: (options: ContentStartOptions) => Promise<ContentHandle>;
		__ptStartRuntime?: (options: ContentStartOptions) => Promise<ContentHandle>;
		__ptEmbeddedSummary?: (url: string) => Promise<unknown>;
	}
}

import type { SettingsSchema } from "~/utils/settings/def";
import type { TextContext } from "~/utils/types";
import type { Position } from "./types";
