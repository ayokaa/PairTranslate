import {
	isContentRejectionError,
	isRateLimitError,
	TranslateErrorType,
} from "~/utils/errors";
import { createTokenBucket } from "~/utils/flow-control/token-bucket";
import type { StreamChunk } from "~/utils/llm";
import type { TranslateQueueStatus } from "~/utils/types";

/**
 * How long a model's queue starts nothing after the service rate limits one of
 * its requests. The value was chosen by the user; services such as MiniMax
 * send no Retry-After to derive it from.
 */
export const RATE_LIMIT_COOLDOWN_MS = 2000;

/**
 * Upper bound for exponential backoff when probing a primary model that keeps
 * failing (e.g. exhausted balance 429 or sustained outage). Sequence:
 * 2s -> 4s -> 8s -> 16s -> 30s. Chosen by the user.
 */
export const FALLBACK_BACKOFF_MAX_MS = 30000;

/**
 * Internal signal thrown when a fallback-capable task bypasses or is ejected
 * from a degraded primary model queue so it can immediately run on the
 * fallback model's own queue and rate limits.
 */
export class QueueFallbackBypassError extends Error {
	constructor(message = "Primary model queue bypassed for fallback") {
		super(message);
		this.name = "QueueFallbackBypassError";
	}
}

export const isQueueFallbackBypassError = (
	error: unknown,
): error is QueueFallbackBypassError =>
	error instanceof QueueFallbackBypassError ||
	(typeof error === "object" &&
		error !== null &&
		(error as { name?: unknown }).name === "QueueFallbackBypassError");

const isAbortError = (error: unknown): boolean =>
	(error instanceof Error && error.name === "AbortError") ||
	(typeof error === "object" &&
		error !== null &&
		(error as { name?: unknown }).name === "AbortError");

/**
 * Whether an error indicates the target model/channel is unavailable or
 * throttled (and should degrade the primary queue for fallback-capable callers)
 * rather than a localized single-request issue such as output validation or
 * cache I/O failure.
 */
export const isChannelFailureError = (error: unknown): boolean => {
	if (isAbortError(error)) return false;
	if (typeof error !== "object" || error === null) return false;
	if (isContentRejectionError(error)) return false;
	const type = (error as { type?: unknown }).type;
	return (
		type === TranslateErrorType.QUOTA_EXCEEDED ||
		type === TranslateErrorType.SERVICE_UNAVAILABLE ||
		type === TranslateErrorType.NETWORK_ERROR ||
		type === TranslateErrorType.API_ERROR ||
		type === TranslateErrorType.MODEL_NOT_FOUND
	);
};

export type QueueTaskOptions = {
	/**
	 * Caller has a valid fallback target and should bypass this queue while the
	 * primary model is cooling down or awaiting recovery verification.
	 */
	hasFallback?: boolean;
};

export type QueueLimits = {
	requestConcurrency: number;
	tokensPerMinute: number;
};

export type UnaryResult<T> = {
	value: T;
	completionTokens: number;
};

type StreamHandle = {
	iterator: AsyncGenerator<StreamChunk>;
	completion: Promise<number>;
};

export type UnaryRunner<T> = () => Promise<UnaryResult<T>>;
export type StreamRunner = () => Promise<StreamHandle>;

type PendingTask = {
	stopWaiting?: () => void;
	hasFallback?: boolean;
	signal?: AbortSignal;
} & (
	| {
			kind: "unary";
			estimatedTokens: number;
			run: UnaryRunner<unknown>;
			resolve: (value: unknown) => void;
			reject: (reason: unknown) => void;
	  }
	| {
			kind: "stream";
			estimatedTokens: number;
			run: StreamRunner;
			onReady: (iterator: AsyncGenerator<StreamChunk>) => void;
			reject: (reason: unknown) => void;
	  }
);

export type ModelQueue = {
	updateLimits(next: QueueLimits): void;
	resetFallbackCooldown?(): void;
	status(): TranslateQueueStatus;
	enqueueUnary<T>(
		runner: UnaryRunner<T>,
		estimatedTokens: number,
		signal?: AbortSignal,
		options?: QueueTaskOptions,
	): Promise<T>;
	enqueueStream(
		runner: StreamRunner,
		estimatedTokens: number,
		signal?: AbortSignal,
		options?: QueueTaskOptions,
	): Promise<AsyncGenerator<StreamChunk>>;
};

export const createModelQueue = (
	modelId: string,
	limits: QueueLimits,
	notify: (status: TranslateQueueStatus) => void,
): ModelQueue => {
	const bucket = createTokenBucket(limits.tokensPerMinute);
	const pending: PendingTask[] = [];
	let running = 0;
	let currentLimits = limits;
	let tokenTimer: ReturnType<typeof setTimeout> | undefined;
	// Rate limiting is counted in periods: a request only ends the recovery of
	// the period it was started in, so one that was already in flight when the
	// limit hit cannot reopen full concurrency by finishing late.
	let rateLimitPeriod = 0;
	let recovering = false;
	let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
	let cooldownResetVersion = 0;
	// Fallback bypass state is tracked separately from the 429 cooldown so
	// non-429 channel outages still bypass the primary queue for fallback-capable
	// callers without holding callers that have no fallback configured.
	let fallbackBypassPeriod = 0;
	let fallbackFailures = 0;
	let fallbackRecovering = false;
	let fallbackProbeInFlight = false;
	let fallbackCooldownTimer: ReturnType<typeof setTimeout> | undefined;

	const isFallbackDegraded = (): boolean =>
		Boolean(
			cooldownTimer ||
				fallbackCooldownTimer ||
				recovering ||
				fallbackRecovering,
		);

	// Without this, every queued request is started into the same limit and
	// fails within seconds. Hold the queue, then let one request through at a
	// time until the service accepts one again.
	const coolDown = () => {
		rateLimitPeriod += 1;
		recovering = true;
		clearTimeout(cooldownTimer);
		cooldownTimer = setTimeout(() => {
			cooldownTimer = undefined;
			process();
		}, RATE_LIMIT_COOLDOWN_MS);
	};

	const status = (): TranslateQueueStatus => ({
		modelId,
		queued: pending.length,
		running,
		tokensAvailable: Math.floor(bucket.available()),
		tokensPerMinute: currentLimits.tokensPerMinute,
		requestConcurrency: currentLimits.requestConcurrency,
		...(isFallbackDegraded() ? { fallbackDegraded: true } : {}),
	});

	const emit = () => {
		notify(status());
	};

	const ejectFallbackPending = () => {
		let ejected: PendingTask[] | undefined;
		for (let i = pending.length - 1; i >= 0; i--) {
			if (!pending[i].hasFallback) continue;
			const [removed] = pending.splice(i, 1);
			removed.stopWaiting?.();
			ejected ??= [];
			ejected.push(removed);
		}
		if (!ejected) return;
		if (pending.length === 0 && tokenTimer) {
			clearTimeout(tokenTimer);
			tokenTimer = undefined;
		}
		emit();
		// Reject in FIFO order so fallback execution preserves submission order.
		for (let i = ejected.length - 1; i >= 0; i--) {
			ejected[i].reject(new QueueFallbackBypassError());
		}
	};

	const enterFallbackCooldown = (taskPeriod: number) => {
		const isCurrentPeriod = taskPeriod === fallbackBypassPeriod;
		if (isCurrentPeriod) {
			fallbackFailures += 1;
			fallbackBypassPeriod += 1;
		}
		fallbackRecovering = true;
		fallbackProbeInFlight = false;
		if (isCurrentPeriod || !fallbackCooldownTimer) {
			const delay = Math.min(
				RATE_LIMIT_COOLDOWN_MS * 2 ** Math.max(0, fallbackFailures - 1),
				FALLBACK_BACKOFF_MAX_MS,
			);
			clearTimeout(fallbackCooldownTimer);
			fallbackCooldownTimer = setTimeout(() => {
				fallbackCooldownTimer = undefined;
			}, delay);
		}
		ejectFallbackPending();
	};

	const shouldBypassForFallback = (estimatedTokens: number): boolean => {
		if (!isFallbackDegraded()) return false;
		if (cooldownTimer || fallbackCooldownTimer || fallbackProbeInFlight) {
			return true;
		}
		// Cooldown elapsed: allow a single probe only if it can start immediately
		// without waiting behind queued tasks or a depleted token bucket.
		if (pending.length > 0 || running > 0) {
			return true;
		}
		return bucket.available() < estimatedTokens;
	};

	const finish = (additionalTokens: number) => {
		running = Math.max(0, running - 1);
		if (additionalTokens > 0) {
			bucket.forceConsume(additionalTokens);
		}
		emit();
		process();
	};

	const waitForTokens = (tokens: number) => {
		const delay = bucket.msUntil(tokens);
		if (tokenTimer || delay <= 0) return;
		tokenTimer = setTimeout(
			() => {
				tokenTimer = undefined;
				process();
			},
			Math.min(delay, 5000),
		);
	};

	const process = () => {
		while (pending.length > 0) {
			if (cooldownTimer) return;
			const concurrency = recovering ? 1 : currentLimits.requestConcurrency;
			if (running >= concurrency) return;
			const task = pending[0];
			if (!bucket.consume(task.estimatedTokens)) {
				waitForTokens(task.estimatedTokens);
				return;
			}

			pending.shift();
			task.stopWaiting?.();
			const isFallbackProbe = Boolean(
				task.hasFallback && (fallbackRecovering || recovering),
			);
			if (isFallbackProbe) {
				fallbackProbeInFlight = true;
			}
			running += 1;
			emit();

			let finished = false;
			const period = rateLimitPeriod;
			const fbPeriod = fallbackBypassPeriod;
			const resetVersion = cooldownResetVersion;
			const finishTask = (tokens: number) => {
				if (finished) return;
				finished = true;
				if (isFallbackProbe && fbPeriod === fallbackBypassPeriod) {
					fallbackProbeInFlight = false;
				}
				finish(tokens);
			};
			const succeed = (tokens: number) => {
				if (period === rateLimitPeriod) recovering = false;
				if (fbPeriod === fallbackBypassPeriod) {
					fallbackRecovering = false;
					fallbackProbeInFlight = false;
					fallbackFailures = 0;
					clearTimeout(fallbackCooldownTimer);
					fallbackCooldownTimer = undefined;
				}
				finishTask(tokens);
			};
			const fail = (error: unknown) => {
				// A failure from before the reset still belongs to its caller.
				// Only the current connection can put the queue in cooldown.
				const { signal } = task;
				if (!signal?.aborted && resetVersion === cooldownResetVersion) {
					if (isRateLimitError(error)) coolDown();
					if (isChannelFailureError(error)) enterFallbackCooldown(fbPeriod);
				}
				task.reject(signal?.aborted ? signal.reason : error);
				finishTask(0);
			};
			// A runner can throw before returning its promise.
			const run = <T>(runner: () => Promise<T>): Promise<T> => {
				try {
					return Promise.resolve(runner());
				} catch (error) {
					return Promise.reject(error);
				}
			};
			if (task.kind === "unary") {
				run(task.run)
					.then((result) => {
						task.resolve(result.value);
						const extra = Math.max(
							0,
							(result.completionTokens ?? task.estimatedTokens) -
								task.estimatedTokens,
						);
						succeed(extra);
					})
					.catch(fail);
			} else {
				run(task.run)
					.then(({ iterator, completion }) => {
						let streamClosedByConsumer = false;
						let streamSettled = false;
						// Closing a generator before its first next() skips its finally.
						// Release the slot after close even if completion never settles.
						const close = iterator.return.bind(iterator);
						iterator.return = async (...args) => {
							streamClosedByConsumer = true;
							try {
								return await close(...args);
							} finally {
								finishTask(0);
							}
						};
						task.onReady(iterator);
						completion
							.then((tokens) => {
								if (streamSettled || streamClosedByConsumer) return;
								streamSettled = true;
								const extra = Math.max(
									0,
									(tokens ?? task.estimatedTokens) - task.estimatedTokens,
								);
								succeed(extra);
							})
							.catch((error) => {
								if (streamSettled || streamClosedByConsumer) return;
								streamSettled = true;
								fail(error);
							});
					})
					.catch(fail);
			}
		}
	};

	const enqueue = (task: PendingTask, signal?: AbortSignal) => {
		if (signal?.aborted) {
			task.reject(signal.reason);
			return;
		}
		if (task.hasFallback && shouldBypassForFallback(task.estimatedTokens)) {
			task.reject(new QueueFallbackBypassError());
			return;
		}
		task.signal = signal;
		const cancel = () => {
			const index = pending.indexOf(task);
			if (index < 0) return;
			pending.splice(index, 1);
			task.stopWaiting?.();
			task.reject(signal?.reason);
			if (pending.length === 0 && tokenTimer) {
				clearTimeout(tokenTimer);
				tokenTimer = undefined;
			}
			emit();
			process();
		};
		task.stopWaiting = () => signal?.removeEventListener("abort", cancel);
		signal?.addEventListener("abort", cancel, { once: true });
		pending.push(task);
		emit();
		process();
	};

	return {
		updateLimits(next) {
			const previousTpm = currentLimits.tokensPerMinute;
			currentLimits = next;
			bucket.update(next.tokensPerMinute);
			if (next.tokensPerMinute < previousTpm) {
				// Re-clamp queued tasks that fit under the previous capacity so
				// lowering TPM never leaves a head task permanently unrunnable.
				for (const task of pending) {
					if (
						task.estimatedTokens <= previousTpm &&
						task.estimatedTokens > next.tokensPerMinute
					) {
						task.estimatedTokens = next.tokensPerMinute;
					}
				}
			}
			emit();
			process();
		},
		resetFallbackCooldown() {
			const wasDegraded = isFallbackDegraded();
			cooldownResetVersion += 1;
			clearTimeout(cooldownTimer);
			cooldownTimer = undefined;
			recovering = false;
			rateLimitPeriod += 1;
			clearTimeout(fallbackCooldownTimer);
			fallbackCooldownTimer = undefined;
			fallbackFailures = 0;
			fallbackRecovering = false;
			fallbackProbeInFlight = false;
			fallbackBypassPeriod += 1;
			if (wasDegraded !== isFallbackDegraded()) {
				emit();
			}
			process();
		},
		status,
		enqueueUnary(runner, estimatedTokens, signal, options) {
			return new Promise((resolve, reject) => {
				enqueue(
					{
						kind: "unary",
						estimatedTokens,
						hasFallback: options?.hasFallback,
						run: runner as UnaryRunner<unknown>,
						resolve: resolve as (value: unknown) => void,
						reject: reject as (reason: unknown) => void,
					},
					signal,
				);
			});
		},
		enqueueStream(runner, estimatedTokens, signal, options) {
			return new Promise((resolve, reject) => {
				enqueue(
					{
						kind: "stream",
						estimatedTokens,
						hasFallback: options?.hasFallback,
						run: runner,
						onReady: resolve,
						reject: reject as (reason: unknown) => void,
					},
					signal,
				);
			});
		},
	};
};
