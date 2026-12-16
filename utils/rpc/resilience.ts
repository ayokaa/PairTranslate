import { isRetryableTransportError } from "~/utils/errors";

/**
 * MV3 transport retry & wakeup budgets (shortest preset approved by user):
 * - Automatic RPC retries on transport disconnect: up to 2 retries
 *   (exponential backoff starting at 500ms, capped at 3000ms, with jitter)
 * - Background wakeup (`untilAlive`): up to 3 attempts, 3000ms timeout each
 */
export const RPC_RETRY_MAX_ATTEMPTS = 2;
export const RPC_RETRY_BASE_DELAY_MS = 500;
export const RPC_RETRY_MAX_DELAY_MS = 3_000;

export const ALIVE_MAX_ATTEMPTS = 3;
export const ALIVE_ATTEMPT_TIMEOUT_MS = 3_000;
export const ALIVE_RETRY_BASE_DELAY_MS = 250;

export const SUBSCRIPTION_RECONNECT_BASE_DELAY_MS = 500;
export const SUBSCRIPTION_RECONNECT_MAX_DELAY_MS = 3_000;

export const computeBackoffDelay = (
	attempt: number,
	baseMs = RPC_RETRY_BASE_DELAY_MS,
	maxMs = RPC_RETRY_MAX_DELAY_MS,
	random: () => number = Math.random,
): number => {
	const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
	// Equal jitter in [0.5 * exp, exp] spreads concurrent reconnect bursts.
	const factor = 0.5 + 0.5 * Math.min(1, Math.max(0, random()));
	return Math.max(0, Math.round(exp * factor));
};

export const waitWithSignal = (
	ms: number,
	signal?: AbortSignal,
): Promise<void> => {
	if (signal?.aborted) {
		return Promise.reject(
			signal.reason ?? new DOMException("Aborted", "AbortError"),
		);
	}
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
};

export interface ReconnectSubscriptionOptions {
	signal: AbortSignal;
	beforeReconnect?: (signal: AbortSignal) => Promise<void>;
	onDisconnect?: (error: unknown, attempt: number) => void;
	onFatalError?: (error: unknown) => void;
	baseDelayMs?: number;
	maxDelayMs?: number;
}

/**
 * Consume an async iterable RPC subscription and automatically re-subscribe
 * with exponential backoff + jitter whenever the extension transport closes
 * (for example when Chrome recycles the MV3 service worker).
 */
export async function subscribeWithReconnect<T>(
	open: (signal: AbortSignal) => AsyncIterable<T> & {
		return?: () => Promise<unknown>;
	},
	onValue: (value: T) => void,
	options: ReconnectSubscriptionOptions,
): Promise<void> {
	const {
		signal,
		beforeReconnect,
		onDisconnect,
		onFatalError,
		baseDelayMs = SUBSCRIPTION_RECONNECT_BASE_DELAY_MS,
		maxDelayMs = SUBSCRIPTION_RECONNECT_MAX_DELAY_MS,
	} = options;

	let consecutiveDisconnects = 0;

	while (!signal.aborted) {
		let received = false;
		const stream = open(signal);
		try {
			for await (const value of stream) {
				if (signal.aborted) break;
				received = true;
				consecutiveDisconnects = 0;
				onValue(value);
			}
			// A clean completion ends the subscription unless aborted.
			return;
		} catch (error) {
			if (signal.aborted) return;
			if (!isRetryableTransportError(error)) {
				onFatalError?.(error);
				return;
			}
			const attempt = received ? 0 : consecutiveDisconnects;
			consecutiveDisconnects = attempt + 1;
			onDisconnect?.(error, attempt);
			const delay = computeBackoffDelay(attempt, baseDelayMs, maxDelayMs);
			try {
				await waitWithSignal(delay, signal);
				await beforeReconnect?.(signal);
			} catch (reconnectError) {
				if (signal.aborted) return;
				if (!isRetryableTransportError(reconnectError)) {
					onFatalError?.(reconnectError);
					return;
				}
			}
		} finally {
			void stream.return?.().catch?.(() => {});
		}
	}
}
