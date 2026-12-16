/**
 * Request timeout budgets (fast-fail defaults approved by user):
 * - LLM unary calls: 90s
 * - LLM streaming idle gap (TTFT or between chunks): 45s
 * - Traditional translation API calls: 30s
 */
export const REQUEST_TIMEOUT_LLM_UNARY_MS = 90_000;
export const REQUEST_TIMEOUT_LLM_STREAM_IDLE_MS = 45_000;
export const REQUEST_TIMEOUT_TRADITIONAL_MS = 30_000;

export class RequestTimeoutError extends Error {
	readonly code = "TIMEOUT";
	readonly timeoutMs: number;

	constructor(timeoutMs: number, label = "Request") {
		super(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
		this.name = "RequestTimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

export interface TimeoutSignalHandle {
	signal: AbortSignal;
	isTimedOut: () => boolean;
	/** Stop the timeout timer while keeping parent abort forwarding active. */
	disarm: () => void;
	/** Stop the timeout timer and detach the parent abort listener. */
	cleanup: () => void;
}

/**
 * Create a combined AbortSignal that aborts when either the parent signal
 * aborts or `timeoutMs` elapses, while letting callers distinguish user
 * cancellation from an internal timeout.
 */
export function createTimeoutSignal(
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
	label?: string,
): TimeoutSignalHandle {
	const controller = new AbortController();
	let timedOut = false;

	const onParentAbort = () => {
		if (!controller.signal.aborted) {
			controller.abort(
				parentSignal?.reason ?? new DOMException("Aborted", "AbortError"),
			);
		}
	};

	if (parentSignal?.aborted) {
		onParentAbort();
		return {
			signal: controller.signal,
			isTimedOut: () => false,
			disarm: () => {},
			cleanup: () => {},
		};
	}

	parentSignal?.addEventListener("abort", onParentAbort, { once: true });

	let timer =
		timeoutMs > 0
			? setTimeout(() => {
					timer = undefined;
					if (controller.signal.aborted) return;
					timedOut = true;
					controller.abort(new RequestTimeoutError(timeoutMs, label));
				}, timeoutMs)
			: undefined;

	const disarm = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};

	return {
		signal: controller.signal,
		isTimedOut: () => timedOut,
		disarm,
		cleanup: () => {
			disarm();
			parentSignal?.removeEventListener("abort", onParentAbort);
		},
	};
}

/**
 * Wrap an async generator so waiting for the first chunk or any subsequent
 * chunk fails with `RequestTimeoutError` after `idleTimeoutMs`, aborting the
 * underlying request via `onTimeout`, and immediately exits if `parentSignal`
 * aborts while awaiting the next chunk.
 */
export async function* withIdleTimeout<T, TReturn = void>(
	source: AsyncGenerator<T, TReturn, unknown>,
	idleTimeoutMs: number,
	onTimeout: (error: RequestTimeoutError) => void,
	parentSignal?: AbortSignal,
	label = "Stream",
): AsyncGenerator<T, TReturn, unknown> {
	try {
		while (true) {
			if (parentSignal?.aborted) {
				throw parentSignal.reason ?? new DOMException("Aborted", "AbortError");
			}
			const nextPromise = source.next();
			const result = await new Promise<IteratorResult<T, TReturn>>(
				(resolve, reject) => {
					let settled = false;
					let timer: ReturnType<typeof setTimeout> | undefined;
					const onParentAbort = () => {
						finish(() =>
							reject(
								parentSignal?.reason ??
									new DOMException("Aborted", "AbortError"),
							),
						);
					};
					const finish = (cb: () => void) => {
						if (settled) return;
						settled = true;
						if (timer !== undefined) clearTimeout(timer);
						parentSignal?.removeEventListener("abort", onParentAbort);
						cb();
					};
					if (parentSignal?.aborted) {
						onParentAbort();
						return;
					}
					parentSignal?.addEventListener("abort", onParentAbort, {
						once: true,
					});
					if (idleTimeoutMs > 0) {
						timer = setTimeout(() => {
							const err = new RequestTimeoutError(idleTimeoutMs, label);
							onTimeout(err);
							finish(() => reject(err));
						}, idleTimeoutMs);
					}
					void nextPromise.then(
						(value) => finish(() => resolve(value)),
						(error) => finish(() => reject(error)),
					);
				},
			);

			if (result.done) {
				return result.value;
			}
			yield result.value;
		}
	} finally {
		void source.return(undefined as TReturn).catch(() => {});
	}
}
