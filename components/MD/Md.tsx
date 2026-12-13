import { createEffect, createMemo, onCleanup, onMount, Show } from "solid-js";
import { browser } from "#imports";
import type { InlineTokenMap } from "~/utils/markdown";

export type MarkdownProps = {
	text?: string;
	tokens?: InlineTokenMap;
	onError?: (error: unknown) => void;
	styled?: boolean;
};
export type MarkdownHandle = {
	update: (props: MarkdownProps) => void;
	dispose: () => void;
};
export type MarkdownRenderer = {
	mount: (host: HTMLElement, props: MarkdownProps) => MarkdownHandle;
};
declare global {
	interface Window {
		__ptMarkdown?: MarkdownRenderer;
	}
}

let pending: Promise<MarkdownRenderer> | undefined;
const loadMarkdown = () => {
	if (window.__ptMarkdown) return Promise.resolve(window.__ptMarkdown);
	pending ??= import(
		/* @vite-ignore */ browser.runtime.getURL("/content-markdown.js")
	)
		.then(() => {
			if (!window.__ptMarkdown)
				throw new Error("Markdown renderer did not register");
			return window.__ptMarkdown;
		})
		.catch((error) => {
			pending = undefined;
			throw error;
		});
	return pending;
};
const MARKUP =
	/[\r\n\t\\`*_#[\]<>$~＃＞＊＋－｀～【】（．]|^ {4}|^(?:[-+]|\d+[.)])\s/;

const MarkdownView = (props: MarkdownProps) => {
	let host: HTMLSpanElement | undefined;
	let handle: MarkdownHandle | undefined;
	let loading = false;
	let active = true;
	let current: MarkdownProps;
	onCleanup(() => {
		active = false;
		handle?.dispose();
	});
	onMount(() =>
		createEffect(() => {
			current = {
				text: props.text,
				tokens: props.tokens,
				onError: props.onError,
				styled: props.styled,
			};
			if (handle) {
				handle.update(current);
				return;
			}
			if (loading) return;
			loading = true;
			void loadMarkdown().then(
				(renderer) => {
					if (active && host) handle = renderer.mount(host, current);
				},
				(error) => {
					loading = false;
					if (active && host) {
						host.textContent = current.text ?? "";
						current.onError?.(error);
					}
				},
			);
		}),
	);
	return <span ref={host} style={{ display: "contents" }} />;
};
export const Md = (props: MarkdownProps) => {
	const formatted = createMemo(
		() => Boolean(props.tokens?.size) || MARKUP.test(props.text ?? ""),
	);
	return (
		<Show when={formatted()} fallback={props.text ?? ""}>
			<MarkdownView {...props} />
		</Show>
	);
};
export const MdStyled = (props: MarkdownProps) => (
	<MarkdownView {...props} styled />
);
