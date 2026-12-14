import type { Accessor, JSX } from "solid-js";
import {
	createContext,
	createEffect,
	createMemo,
	createSignal,
	onCleanup,
	useContext,
} from "solid-js";
import { TRANSLATION_ACTIVITY_EVENT } from "~/utils/constants";
import { findServiceForModelRef } from "~/utils/settings/services";
import type { TranslateQueueStatus } from "~/utils/types";
import { useSettings } from "./settings";

type TrackedRequest = {
	key: symbol;
	modelId: string;
	fallbackModelId?: string;
	kind: "page" | "panel";
};

type ProgressHub = {
	requests: Map<symbol, TrackedRequest>;
	listeners: Set<() => void>;
	/** Last completed page result; panel queue activity does not change it. */
	modelId?: string;
};
declare global {
	interface Window {
		__ptProgress?: ProgressHub;
	}
}

type ProgressIndicatorContextValue = {
	counter: Accessor<number>;
	modelId: Accessor<string | undefined>;
	status: Accessor<TranslateQueueStatus | undefined>;
	beginRequest(
		modelId: string,
		fallbackModelId?: string,
		kind?: "page" | "panel",
	): () => void;
	recordResult(modelId?: string): void;
	enabled: Accessor<boolean>;
};

const ProgressIndicatorContext = createContext<ProgressIndicatorContextValue>();

export function ProgressIndicatorProvider(props: { children: JSX.Element }) {
	const { settings } = useSettings();
	window.__ptProgress ??= { requests: new Map(), listeners: new Set() };
	const hub = window.__ptProgress;
	const [requests, setRequests] = createSignal<TrackedRequest[]>([
		...hub.requests.values(),
	]);
	const owned = new Set<symbol>();
	const update = () => setRequests([...hub.requests.values()]);
	hub.listeners.add(update);
	const announceActivity = () => {
		window.dispatchEvent(
			new CustomEvent<number>(TRANSLATION_ACTIVITY_EVENT, {
				detail: hub.requests.size,
			}),
		);
	};
	const publish = () => {
		for (const listener of hub.listeners) listener();
		announceActivity();
	};
	onCleanup(() => {
		hub.listeners.delete(update);
		for (const key of owned) hub.requests.delete(key);
		owned.clear();
		publish();
	});
	const [status, setStatus] = createSignal<TranslateQueueStatus>();
	const enabled = createMemo(() => settings.basic.progressIndicationEnabled);

	const beginRequest = (
		modelId: string,
		fallbackModelId?: string,
		kind: "page" | "panel" = "panel",
	) => {
		const key = Symbol();
		owned.add(key);
		hub.requests.set(key, { key, modelId, fallbackModelId, kind });
		publish();
		return () => {
			owned.delete(key);
			if (hub.requests.delete(key)) publish();
		};
	};

	const activeRequest = createMemo(
		() => {
			const reqs = requests();
			if (reqs.length === 0) return undefined;
			const latest = reqs[reqs.length - 1];
			return {
				modelId: latest.modelId,
				fallbackModelId: latest.fallbackModelId,
			};
		},
		undefined,
		{
			equals: (prev, next) =>
				prev?.modelId === next?.modelId &&
				prev?.fallbackModelId === next?.fallbackModelId,
		},
	);

	const activeModel = createMemo(() => {
		const current = activeRequest();
		if (!current) return undefined;
		const hasPrimary = Boolean(
			findServiceForModelRef(settings.services, current.modelId),
		);
		const hasFallback = Boolean(
			current.fallbackModelId &&
				current.fallbackModelId !== current.modelId &&
				findServiceForModelRef(settings.services, current.fallbackModelId),
		);
		if (!hasPrimary && hasFallback) {
			return current.fallbackModelId;
		}
		return current.modelId;
	});

	createEffect(() => {
		const current = activeRequest();
		if (!current) {
			setStatus(undefined);
			return;
		}

		const hasPrimary = Boolean(
			findServiceForModelRef(settings.services, current.modelId),
		);
		const fallbackId =
			current.fallbackModelId &&
			current.fallbackModelId !== current.modelId &&
			findServiceForModelRef(settings.services, current.fallbackModelId)
				? current.fallbackModelId
				: undefined;

		const primaryId = hasPrimary ? current.modelId : undefined;
		const targetId = primaryId ?? fallbackId;
		if (!targetId) {
			setStatus(undefined);
			return;
		}

		setStatus(undefined);
		const controller = new AbortController();
		let fallbackController: AbortController | undefined;
		let primaryStatus: TranslateQueueStatus | undefined;
		let fallbackStatus: TranslateQueueStatus | undefined;

		const isFallbackActive = (nextFallback?: TranslateQueueStatus) =>
			Boolean(
				nextFallback && (nextFallback.running > 0 || nextFallback.queued > 0),
			);

		const stopFallbackSub = () => {
			fallbackController?.abort();
			fallbackController = undefined;
			fallbackStatus = undefined;
		};

		const syncStatus = () => {
			if (controller.signal.aborted) return;
			const degraded = Boolean(primaryStatus?.fallbackDegraded);
			if (fallbackId && (degraded || isFallbackActive(fallbackStatus))) {
				if (fallbackStatus) {
					setStatus(fallbackStatus);
				}
				return;
			}
			if (primaryStatus) {
				setStatus(primaryStatus);
			}
		};

		const ensureFallbackSub = () => {
			if (!fallbackId || fallbackController || controller.signal.aborted) {
				return;
			}
			const subController = new AbortController();
			fallbackController = subController;
			const subscription = window.rpc.queueStatus(
				fallbackId,
				subController.signal,
			);
			void (async () => {
				try {
					for await (const update of subscription) {
						if (controller.signal.aborted || subController.signal.aborted) {
							break;
						}
						fallbackStatus = update;
						if (!primaryStatus?.fallbackDegraded && !isFallbackActive(update)) {
							stopFallbackSub();
							syncStatus();
							break;
						}
						syncStatus();
					}
				} catch (error) {
					if (!controller.signal.aborted && !subController.signal.aborted)
						console.debug("Fallback queue status subscription stopped", error);
				} finally {
					void subscription.return?.();
				}
			})();
		};

		const subscription = window.rpc.queueStatus(targetId, controller.signal);
		void (async () => {
			try {
				for await (const update of subscription) {
					if (controller.signal.aborted) break;
					if (!primaryId) {
						setStatus(update);
						continue;
					}
					primaryStatus = update;
					if (update.fallbackDegraded && fallbackId) {
						ensureFallbackSub();
					} else if (fallbackController && !isFallbackActive(fallbackStatus)) {
						stopFallbackSub();
					}
					syncStatus();
				}
			} catch (error) {
				if (!controller.signal.aborted)
					console.debug("Queue status subscription stopped", error);
			} finally {
				void subscription.return?.();
			}
		})();

		onCleanup(() => {
			controller.abort();
			stopFallbackSub();
			void subscription.return?.();
		});
	});

	const contextValue: ProgressIndicatorContextValue = {
		counter: () => requests().length,
		modelId: activeModel,
		status,
		beginRequest,
		recordResult(modelId) {
			if (modelId) hub.modelId = modelId;
			// Refresh errors and result status even when a cached batch uses the
			// same model. The request counter itself has not changed.
			announceActivity();
		},
		enabled,
	};

	return (
		<ProgressIndicatorContext.Provider value={contextValue}>
			{props.children}
		</ProgressIndicatorContext.Provider>
	);
}

export function useProgressIndicator() {
	const context = useContext(ProgressIndicatorContext);
	if (!context) {
		throw new Error(
			"useProgressIndicator must be used within a ProgressIndicatorProvider",
		);
	}
	return context;
}

export function mightUseProgressIndicator() {
	return useContext(ProgressIndicatorContext);
}
