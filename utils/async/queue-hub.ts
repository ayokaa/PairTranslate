import {
	createModelQueue,
	type ModelQueue,
	type QueueLimits,
} from "~/utils/flow-control/model-queue";
import type { TranslateQueueStatus } from "~/utils/types";

type QueueFactory = (
	modelId: string,
	limits: QueueLimits,
	notify: (status: TranslateQueueStatus) => void,
) => ModelQueue;

export type QueueHubOptions = {
	createQueue?: QueueFactory;
};

export type QueueHub = {
	queue(modelId: string): ModelQueue;
	refresh(): void;
	resetFallbackCooldown(modelId: string): void;
	subscribe(
		modelId: string,
		signal?: AbortSignal,
	): AsyncGenerator<TranslateQueueStatus>;
};

export const createQueueHub = (
	limits: (modelId: string) => QueueLimits,
	options?: QueueHubOptions,
): QueueHub => {
	const queueFactory = options?.createQueue ?? createModelQueue;
	const queues = new Map<string, ModelQueue>();
	const subscribers = new Map<
		string,
		Set<(status: TranslateQueueStatus) => void>
	>();

	const getQueue = (modelId: string): ModelQueue => {
		let queue = queues.get(modelId);
		if (!queue) {
			queue = queueFactory(modelId, limits(modelId), (status) => {
				subscribers.get(modelId)?.forEach((listener) => {
					listener(status);
				});
			});
			queues.set(modelId, queue);
		}
		return queue;
	};

	return {
		queue: getQueue,
		refresh() {
			queues.forEach((queue, modelId) => {
				queue.updateLimits(limits(modelId));
			});
		},
		resetFallbackCooldown(modelId) {
			queues.get(modelId)?.resetFallbackCooldown?.();
		},
		subscribe(modelId, signal) {
			const queue = getQueue(modelId);
			const listeners = subscribers.get(modelId) ?? new Set();
			subscribers.set(modelId, listeners);

			let closed = Boolean(signal?.aborted);
			let resolver: ((status: TranslateQueueStatus | null) => void) | null =
				null;
			let last: TranslateQueueStatus | null = null;

			const listener = (status: TranslateQueueStatus) => {
				if (closed) return;
				if (resolver) {
					const resolve = resolver;
					resolver = null;
					resolve(status);
					return;
				}
				last = status;
			};

			const close = () => {
				if (closed) return;
				closed = true;
				listeners.delete(listener);
				signal?.removeEventListener("abort", close);
				if (resolver) {
					const resolve = resolver;
					resolver = null;
					resolve(null);
				}
			};

			const inner = (async function* generator(initial: TranslateQueueStatus) {
				if (closed) return;
				listeners.add(listener);
				signal?.addEventListener("abort", close, { once: true });
				yield initial;
				try {
					while (!closed) {
						if (last) {
							const next = last;
							last = null;
							yield next;
							continue;
						}
						const nextStatus = await new Promise<TranslateQueueStatus | null>(
							(resolve) => {
								if (closed) {
									resolve(null);
									return;
								}
								resolver = resolve;
							},
						);
						if (!nextStatus || closed) break;
						yield nextStatus;
					}
				} finally {
					close();
				}
			})(queue.status());

			const originalReturn = inner.return.bind(inner);
			inner.return = async (...args) => {
				close();
				return originalReturn(...args);
			};

			return inner;
		},
	};
};
