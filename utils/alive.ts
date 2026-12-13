import { browser } from "#imports";

export const untilAlive = (signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const abort = () => reject(new DOMException("Aborted", "AbortError"));
		if (signal?.aborted) {
			abort();
			return;
		}
		signal?.addEventListener("abort", abort, { once: true });
		browser.runtime.sendMessage("ping", (response) => {
			signal?.removeEventListener("abort", abort);
			if (signal?.aborted) return;
			const error = browser.runtime.lastError;
			if (error) reject(new Error(error.message));
			else if (response === "pong") resolve();
			else reject(new Error("Extension background is unavailable"));
		});
	});
