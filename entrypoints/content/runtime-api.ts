export const CONTENT_COMMAND_EVENT = "pair-translate:content-command";
export const CONTENT_TRANSLATE_EVENT = "pair-translate:translate-page";
export const PAGE_TRANSLATION_MESSAGE = "pair-translate:page-translation";

export type ContentAction =
	| { kind: "inspect" }
	| { kind: "translate"; enabled?: boolean }
	| { kind: "event"; event: Event }
	| { kind: "summary" }
	| { kind: "adaptation" };

export interface ContentHandle {
	dispose: () => void;
	command?: (action: ContentAction) => Promise<unknown>;
}

export interface ContentStartOptions {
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
