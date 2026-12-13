import type katex from "katex";
import { browser } from "#imports";

declare global {
	interface Window {
		__ptKatex?: typeof katex;
	}
}

let pending: Promise<typeof katex> | undefined;

export function loadKatex(): typeof katex | Promise<typeof katex> {
	if (window.__ptKatex) return window.__ptKatex;
	pending ??= import(
		/* @vite-ignore */ browser.runtime.getURL("/content-math.js")
	)
		.then(() => {
			if (!window.__ptKatex) throw new Error("Math renderer did not register");
			return window.__ptKatex;
		})
		.catch((error) => {
			pending = undefined;
			throw error;
		});
	return pending;
}
