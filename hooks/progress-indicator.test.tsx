import { expect, mock, test } from "bun:test";
import { createStore } from "solid-js/store";
import { render } from "solid-js/web";
import type { SettingsSchema } from "~/utils/settings";
import type { TranslateQueueStatus } from "~/utils/types";

const PRIMARY_ID = "11111111-1111-4111-8111-111111111111";
const FALLBACK_ID = "22222222-2222-4222-8222-222222222222";
const SERVICE_ID = "33333333-3333-4333-8333-333333333333";

const [settings] = createStore({
	basic: { progressIndicationEnabled: true },
	services: {
		[SERVICE_ID]: {
			type: "llm",
			name: "OpenAI",
			apiSpec: "openai",
			models: {
				[PRIMARY_ID]: { name: "primary" },
				[FALLBACK_ID]: { name: "fallback" },
			},
		},
	},
} as unknown as SettingsSchema);

mock.module("./settings", () => ({
	useSettings: () => ({ settings }),
}));

const { ProgressIndicatorProvider, useProgressIndicator } = await import(
	"./progress-indicator"
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("switches progress queue status to fallback while primary is degraded and restores after recovery", async () => {
	const originalWindow = globalThis.window;
	const channels = new Map<
		string,
		{
			push: (status: TranslateQueueStatus) => void;
			aborted: boolean;
		}
	>();

	const queueStatus = mock((modelId: string, signal?: AbortSignal) => {
		const entry = {
			push: (_status: TranslateQueueStatus) => {},
			aborted: false,
		};
		channels.set(modelId, entry);
		signal?.addEventListener("abort", () => {
			entry.aborted = true;
		});
		return (async function* () {
			while (!signal?.aborted) {
				const next = await new Promise<TranslateQueueStatus | null>(
					(resolve) => {
						const onAbort = () => resolve(null);
						signal?.addEventListener("abort", onAbort, { once: true });
						entry.push = (value) => {
							signal?.removeEventListener("abort", onAbort);
							resolve(value);
						};
					},
				);
				if (!next) break;
				yield next;
			}
		})();
	});

	Object.assign(globalThis, {
		window: {
			dispatchEvent: () => true,
			rpc: { queueStatus },
		},
	});

	let ctx!: ReturnType<typeof useProgressIndicator>;
	const Capture = () => {
		ctx = useProgressIndicator();
		return null;
	};
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(
		() => (
			<ProgressIndicatorProvider>
				<Capture />
			</ProgressIndicatorProvider>
		),
		host,
	);

	try {
		const end1 = ctx.beginRequest(PRIMARY_ID, FALLBACK_ID);
		const end2 = ctx.beginRequest(PRIMARY_ID, FALLBACK_ID);
		await flush();
		// Same (primary, fallback) pair reuses a single subscription.
		expect(queueStatus).toHaveBeenCalledTimes(1);

		channels.get(PRIMARY_ID)?.push({
			modelId: PRIMARY_ID,
			queued: 1,
			running: 1,
			tokensAvailable: 900,
			tokensPerMinute: 1000,
			requestConcurrency: 1,
		});
		await flush();
		expect(ctx.status()?.modelId).toBe(PRIMARY_ID);

		// Primary degrades -> subscribes to fallback and switches displayed status.
		channels.get(PRIMARY_ID)?.push({
			modelId: PRIMARY_ID,
			queued: 0,
			running: 0,
			tokensAvailable: 900,
			tokensPerMinute: 1000,
			requestConcurrency: 1,
			fallbackDegraded: true,
		});
		await flush();
		expect(channels.has(FALLBACK_ID)).toBe(true);

		channels.get(FALLBACK_ID)?.push({
			modelId: FALLBACK_ID,
			queued: 2,
			running: 4,
			tokensAvailable: 9000,
			tokensPerMinute: 10000,
			requestConcurrency: 4,
		});
		await flush();
		expect(ctx.status()).toMatchObject({
			modelId: FALLBACK_ID,
			running: 4,
			requestConcurrency: 4,
		});

		// Primary recovers while fallback still has running work -> keeps showing fallback.
		channels.get(PRIMARY_ID)?.push({
			modelId: PRIMARY_ID,
			queued: 0,
			running: 1,
			tokensAvailable: 950,
			tokensPerMinute: 1000,
			requestConcurrency: 1,
		});
		await flush();
		expect(ctx.status()?.modelId).toBe(FALLBACK_ID);

		// Fallback drains -> switches back to primary and closes fallback subscription.
		channels.get(FALLBACK_ID)?.push({
			modelId: FALLBACK_ID,
			queued: 0,
			running: 0,
			tokensAvailable: 10000,
			tokensPerMinute: 10000,
			requestConcurrency: 4,
		});
		await flush();
		expect(ctx.status()?.modelId).toBe(PRIMARY_ID);
		expect(channels.get(FALLBACK_ID)?.aborted).toBe(true);

		// An immediate fallback result can finish before its queue status arrives.
		ctx.recordResult(FALLBACK_ID);
		end1();
		end2();
		await flush();
		expect(window.__ptProgress?.modelId).toBe(FALLBACK_ID);
		expect(channels.get(PRIMARY_ID)?.aborted).toBe(true);
		const endSummary = ctx.beginRequest(PRIMARY_ID);
		await flush();
		channels.get(PRIMARY_ID)?.push({
			modelId: PRIMARY_ID,
			queued: 0,
			running: 1,
			tokensAvailable: 900,
			tokensPerMinute: 1000,
			requestConcurrency: 1,
		});
		await flush();
		expect(ctx.status()?.modelId).toBe(PRIMARY_ID);
		expect(window.__ptProgress?.modelId).toBe(FALLBACK_ID);
		expect(
			Array.from(window.__ptProgress?.requests.values() ?? []).filter(
				(request) => request.kind === "page",
			),
		).toHaveLength(0);
		endSummary();
	} finally {
		dispose();
		host.remove();
		Object.assign(globalThis, { window: originalWindow });
	}
});

test("re-subscribes queue status after a transient Closed disconnect", async () => {
	const { Closed } = await import("~/utils/rpc/core");
	const originalWindow = globalThis.window;
	let opens = 0;
	const queueStatus = mock((_modelId: string, signal?: AbortSignal) => {
		opens++;
		const attempt = opens;
		return (async function* () {
			if (attempt === 1) {
				yield {
					modelId: PRIMARY_ID,
					queued: 2,
					running: 1,
					tokensAvailable: 800,
					tokensPerMinute: 1000,
					requestConcurrency: 1,
				};
				throw new Closed("SW recycled");
			}
			yield {
				modelId: PRIMARY_ID,
				queued: 0,
				running: 1,
				tokensAvailable: 950,
				tokensPerMinute: 1000,
				requestConcurrency: 1,
			};
			await new Promise<void>((resolve) => {
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
		})();
	});

	Object.assign(globalThis, {
		window: {
			dispatchEvent: () => true,
			rpc: { queueStatus },
		},
	});

	let ctx!: ReturnType<typeof useProgressIndicator>;
	const Capture = () => {
		ctx = useProgressIndicator();
		return null;
	};
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(
		() => (
			<ProgressIndicatorProvider>
				<Capture />
			</ProgressIndicatorProvider>
		),
		host,
	);

	try {
		const end = ctx.beginRequest(PRIMARY_ID);
		await new Promise((resolve) => setTimeout(resolve, 700));
		expect(opens).toBeGreaterThanOrEqual(2);
		expect(ctx.status()?.queued).toBe(0);
		expect(ctx.status()?.tokensAvailable).toBe(950);
		end();
	} finally {
		dispose();
		host.remove();
		Object.assign(globalThis, { window: originalWindow });
	}
});
