import { browser } from "#imports";
import { isExtensionContextInvalidatedError } from "~/utils/errors";
import { Closed } from "~/utils/rpc/core";
import {
	ALIVE_ATTEMPT_TIMEOUT_MS,
	ALIVE_MAX_ATTEMPTS,
	ALIVE_RETRY_BASE_DELAY_MS,
	computeBackoffDelay,
	waitWithSignal,
} from "~/utils/rpc/resilience";

const sendPing = (): Promise<unknown> =>
	new Promise((resolve, reject) => {
		try {
			const maybePromise = browser.runtime.sendMessage("ping");
			if (
				maybePromise &&
				typeof (maybePromise as Promise<unknown>).then === "function"
			) {
				void (maybePromise as Promise<unknown>).then(resolve, reject);
				return;
			}
			resolve(maybePromise);
		} catch (error) {
			reject(error);
		}
	});

const pingOnce = (signal?: AbortSignal, timeoutMs = ALIVE_ATTEMPT_TIMEOUT_MS) =>
	new Promise<void>((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const finish = (cb: () => void) => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			cb();
		};

		const onAbort = () =>
			finish(() =>
				reject(signal?.reason ?? new DOMException("Aborted", "AbortError")),
			);

		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				finish(() =>
					reject(
						new Closed(
							`Background ping timed out after ${Math.round(timeoutMs / 1000)}s`,
						),
					),
				);
			}, timeoutMs);
		}

		void sendPing().then(
			(response) => {
				if (response === "pong") {
					finish(resolve);
				} else {
					finish(() =>
						reject(new Closed("Extension background is unavailable")),
					);
				}
			},
			(error) => {
				finish(() =>
					reject(
						isExtensionContextInvalidatedError(error)
							? error
							: new Closed(
									error instanceof Error ? error.message : String(error),
									error instanceof Error ? error : undefined,
								),
					),
				);
			},
		);
	});

export const untilAlive = async (
	signal?: AbortSignal,
	options?: {
		maxAttempts?: number;
		attemptTimeoutMs?: number;
		baseDelayMs?: number;
	},
): Promise<void> => {
	const maxAttempts = Math.max(1, options?.maxAttempts ?? ALIVE_MAX_ATTEMPTS);
	const attemptTimeoutMs =
		options?.attemptTimeoutMs ?? ALIVE_ATTEMPT_TIMEOUT_MS;
	const baseDelayMs = options?.baseDelayMs ?? ALIVE_RETRY_BASE_DELAY_MS;

	let lastError: unknown;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException("Aborted", "AbortError");
		}
		try {
			await pingOnce(signal, attemptTimeoutMs);
			return;
		} catch (error) {
			lastError = error;
			if (signal?.aborted || isExtensionContextInvalidatedError(error)) {
				throw error;
			}
			if (attempt + 1 < maxAttempts) {
				const delay = computeBackoffDelay(attempt, baseDelayMs, 1_500);
				await waitWithSignal(delay, signal);
			}
		}
	}
	throw lastError ?? new Closed("Extension background is unavailable");
};
