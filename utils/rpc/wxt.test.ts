import { expect, mock, test } from "bun:test";
import type { Browser } from "#imports";
import { TranslateErrorType } from "~/utils/errors";
import { Closed } from "./core";
import { subscribeWithReconnect } from "./resilience";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));

type MessageListener = (
	message: unknown,
	sender: unknown,
	sendResponse: (response?: unknown) => void,
) => boolean | undefined;
type ConnectListener = (port: Browser.runtime.Port) => void;

const messageListeners: MessageListener[] = [];
const connectListeners: ConnectListener[] = [];

const createPortPair = (name: string) => {
	const clientMsg = new Set<(msg: unknown) => void>();
	const serverMsg = new Set<(msg: unknown) => void>();
	const clientDisc = new Set<() => void>();
	const serverDisc = new Set<() => void>();
	let closed = false;
	let clientDisconnected = false;
	let serverDisconnected = false;

	const disconnectBoth = () => {
		if (closed) return;
		closed = true;
		if (!clientDisconnected) {
			clientDisconnected = true;
			for (const cb of [...clientDisc]) cb();
		}
		if (!serverDisconnected) {
			serverDisconnected = true;
			for (const cb of [...serverDisc]) cb();
		}
	};

	const clientPort = {
		name,
		onMessage: {
			addListener: (cb: (msg: unknown) => void) => clientMsg.add(cb),
			removeListener: (cb: (msg: unknown) => void) => clientMsg.delete(cb),
		},
		onDisconnect: {
			addListener: (cb: () => void) => clientDisc.add(cb),
			removeListener: (cb: () => void) => clientDisc.delete(cb),
		},
		postMessage: (msg: unknown) => {
			if (closed)
				throw new Error("Attempting to use a disconnected port object");
			queueMicrotask(() => {
				if (closed) return;
				for (const cb of [...serverMsg]) cb(msg);
			});
		},
		disconnect: () => {
			clientDisconnected = true;
			disconnectBoth();
		},
	} as unknown as Browser.runtime.Port;

	const serverPort = {
		name,
		onMessage: {
			addListener: (cb: (msg: unknown) => void) => serverMsg.add(cb),
			removeListener: (cb: (msg: unknown) => void) => serverMsg.delete(cb),
		},
		onDisconnect: {
			addListener: (cb: () => void) => serverDisc.add(cb),
			removeListener: (cb: () => void) => serverDisc.delete(cb),
		},
		postMessage: (msg: unknown) => {
			if (closed)
				throw new Error("Attempting to use a disconnected port object");
			queueMicrotask(() => {
				if (closed) return;
				for (const cb of [...clientMsg]) cb(msg);
			});
		},
		disconnect: () => {
			serverDisconnected = true;
			disconnectBoth();
		},
	} as unknown as Browser.runtime.Port;

	return {
		clientPort,
		serverPort,
		isClosed: () => closed,
	};
};

mock.module("wxt/browser", () => ({
	browser: {
		runtime: {
			lastError: undefined,
			onMessage: {
				addListener: (cb: MessageListener) => messageListeners.push(cb),
			},
			onConnect: {
				addListener: (cb: ConnectListener) => connectListeners.push(cb),
			},
			sendMessage: async (msg: unknown) =>
				new Promise((resolve) => {
					for (const listener of messageListeners) {
						let responded = false;
						const keptOpen = listener(msg, {}, (reply) => {
							responded = true;
							resolve(reply);
						});
						if (keptOpen || responded) return;
					}
					resolve(undefined);
				}),
			connect: ({ name }: { name: string }) => {
				const { clientPort, serverPort } = createPortPair(name);
				for (const listener of connectListeners) listener(serverPort);
				return clientPort;
			},
		},
	},
}));

const { createWxtRpcClient, setupWxtServer } = await import("./wxt");

type DemoService = {
	unary: (
		ctx: Record<string, unknown>,
		options: { cleanCache?: boolean },
		texts: string[],
	) => Promise<{ output: string[] }>;
	failApi: () => Promise<string>;
	slow: () => Promise<string>;
	stream: () => AsyncGenerator<string>;
};

test("unary retries transient SW disconnects, downgrades cleanCache on replay, and does not retry API errors", async () => {
	const receivedOptions: Array<{ cleanCache?: boolean }> = [];
	let attempts = 0;

	const client = createWxtRpcClient<DemoService>("retry-channel", {
		maxRetries: 2,
		baseDelayMs: 5,
		maxDelayMs: 10,
		random: () => 0.5,
		waitForAlive: async () => {},
		sendMessage: async (raw) => {
			const msg = raw as {
				__ptRpc: string;
				method?: string;
				payload?: unknown[];
			};
			if (msg.__ptRpc !== "call") return undefined;
			if (msg.method === "unary") {
				attempts++;
				receivedOptions.push(
					(msg.payload?.[1] as { cleanCache?: boolean }) ?? {},
				);
				if (attempts === 1) {
					throw new Error(
						"The message port closed before a response was received.",
					);
				}
				return { ok: true, payload: { output: ["recovered"] } };
			}
			if (msg.method === "failApi") {
				return {
					ok: false,
					error: {
						type: TranslateErrorType.QUOTA_EXCEEDED,
						message: "429 rate limited",
					},
				};
			}
			return { ok: false, error: new Error("Extension context invalidated.") };
		},
	});

	const res = await client.unary({}, { cleanCache: true }, ["hello"]);
	expect(res).toEqual({ output: ["recovered"] });
	expect(attempts).toBe(2);
	expect(receivedOptions).toEqual([
		{ cleanCache: true },
		{ cleanCache: false },
	]);

	// API errors must propagate immediately without retrying.
	await expect(Promise.resolve(client.failApi())).rejects.toMatchObject({
		type: TranslateErrorType.QUOTA_EXCEEDED,
	});
});

test("unary AbortSignal cancels the in-flight server handler via explicit cancel message", async () => {
	messageListeners.length = 0;
	connectListeners.length = 0;

	const started = Promise.withResolvers<void>();
	let serverAborted = false;

	setupWxtServer<DemoService>(
		async () => ({
			unary: async () => ({ output: [] }),
			failApi: async () => "",
			slow: async (...args: unknown[]) => {
				const signal = args.at(-1) as AbortSignal;
				started.resolve();
				return new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						serverAborted = true;
						reject(new DOMException("Aborted", "AbortError"));
					});
				});
			},
			stream: async function* () {
				yield "ok";
			},
		}),
		"cancel-channel",
	);

	const client = createWxtRpcClient<DemoService>("cancel-channel", {
		baseDelayMs: 5,
	});
	const ac = new AbortController();
	const call = Promise.resolve(client.slow(ac.signal));
	await started.promise;
	ac.abort(new DOMException("User cancelled", "AbortError"));
	await expect(call).rejects.toThrow("User cancelled");
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(serverAborted).toBe(true);
});

test("streaming calls use isolated short-lived ports, buffer during async init, and disconnect on close", async () => {
	messageListeners.length = 0;
	connectListeners.length = 0;

	const initGate = Promise.withResolvers<void>();
	const trackedPorts: Array<{ isClosed: () => boolean }> = [];

	setupWxtServer<DemoService>(async () => {
		await initGate.promise;
		return {
			unary: async () => ({ output: [] }),
			failApi: async () => "",
			slow: async () => "done",
			stream: async function* () {
				yield "chunk-1";
				yield "chunk-2";
			},
		};
	}, "stream-channel");

	const client = createWxtRpcClient<DemoService>("stream-channel", {
		baseDelayMs: 5,
		connect: (name) => {
			const pair = createPortPair(name);
			trackedPorts.push(pair);
			for (const listener of connectListeners) listener(pair.serverPort);
			return pair.clientPort;
		},
	});

	// Direct `.next()` + `.return()` (as used by Debug.tsx) must work even when
	// connecting before async initialization finishes.
	const iterator = client.stream();
	const firstPromise = iterator.next();
	initGate.resolve();
	const first = await firstPromise;
	expect(first).toEqual({ value: "chunk-1", done: false });
	await iterator.return?.();
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(trackedPorts).toHaveLength(1);
	expect(trackedPorts[0].isClosed()).toBe(true);
});

test("subscribeWithReconnect automatically re-subscribes after Closed and stops on abort", async () => {
	const received: string[] = [];
	let opens = 0;
	const ac = new AbortController();

	const task = subscribeWithReconnect(
		() => {
			opens++;
			const currentOpen = opens;
			return (async function* () {
				if (currentOpen === 1) {
					yield "before-restart";
					throw new Closed("SW recycled");
				}
				yield "after-restart";
				ac.abort();
			})();
		},
		(value) => received.push(value),
		{
			signal: ac.signal,
			baseDelayMs: 5,
			maxDelayMs: 10,
		},
	);

	await task;
	expect(opens).toBe(2);
	expect(received).toEqual(["before-restart", "after-restart"]);
});

test("unary waits for background liveness before replaying after a disconnect", async () => {
	const events: string[] = [];
	const client = createWxtRpcClient<DemoService>("alive-channel", {
		maxRetries: 2,
		baseDelayMs: 5,
		maxDelayMs: 10,
		random: () => 0.5,
		waitForAlive: async () => {
			events.push("alive");
		},
		sendMessage: async (raw) => {
			const msg = raw as { __ptRpc?: string; method?: string };
			if (msg.__ptRpc !== "call" || msg.method !== "unary") return undefined;
			events.push("send");
			if (events.filter((entry) => entry === "send").length === 1) {
				throw new Error(
					"The message port closed before a response was received.",
				);
			}
			return { ok: true, payload: { output: ["ok"] } };
		},
	});
	const res = await client.unary({}, {}, ["hello"]);
	expect(res).toEqual({ output: ["ok"] });
	expect(events).toEqual(["send", "alive", "send"]);
});

test("server application errors mentioning connection closed are neither retried nor rewritten as Closed", async () => {
	const { isRetryableTransportError } = await import("~/utils/errors");
	let unaryCalls = 0;
	const upstreamError = {
		type: TranslateErrorType.NETWORK_ERROR,
		message: "upstream connection closed by proxy",
	};
	expect(isRetryableTransportError(upstreamError)).toBe(false);
	expect(
		isRetryableTransportError({
			type: TranslateErrorType.NETWORK_ERROR,
			message: "Connection closed",
			code: "RPC_CLOSED",
		}),
	).toBe(true);

	const client = createWxtRpcClient<DemoService>("app-error-channel", {
		maxRetries: 2,
		baseDelayMs: 5,
		maxDelayMs: 10,
		waitForAlive: async () => {},
		sendMessage: async (raw) => {
			const msg = raw as { __ptRpc?: string; method?: string };
			if (msg.__ptRpc !== "call") return undefined;
			unaryCalls++;
			return { ok: false, error: upstreamError };
		},
	});

	await expect(
		Promise.resolve(client.unary({}, {}, ["hello"])),
	).rejects.toEqual(upstreamError);
	expect(unaryCalls).toBe(1);

	messageListeners.length = 0;
	connectListeners.length = 0;
	setupWxtServer<DemoService>(
		{
			unary: async () => ({ output: [] }),
			failApi: async () => "",
			slow: async () => "",
			stream: async function* () {
				yield "partial";
				throw upstreamError;
			},
		},
		"stream-app-error-channel",
	);
	const streamClient = createWxtRpcClient<DemoService>(
		"stream-app-error-channel",
		{
			connect: (name) => {
				const pair = createPortPair(name);
				for (const listener of connectListeners) listener(pair.serverPort);
				return pair.clientPort;
			},
		},
	);
	const streamIter = streamClient.stream();
	expect(await streamIter.next()).toEqual({ value: "partial", done: false });
	await expect(streamIter.next()).rejects.toEqual(upstreamError);
});

test("setupWxtServer does not inject MessageSender into optional trailing unary parameters", async () => {
	messageListeners.length = 0;
	connectListeners.length = 0;

	type OptionalParamService = {
		deleteRule: (id: string, baseline?: { id: string }) => Promise<boolean>;
	};
	let seenBaseline: unknown = "sentinel";

	setupWxtServer<OptionalParamService>(
		{
			deleteRule: async (_id: string, baseline?: { id: string }) => {
				seenBaseline = baseline;
				return baseline === undefined;
			},
		},
		"optional-param-channel",
	);

	const client = createWxtRpcClient<OptionalParamService>(
		"optional-param-channel",
	);
	const deleted = await client.deleteRule("rule-1");
	expect(deleted).toBe(true);
	expect(seenBaseline).toBeUndefined();
});

test("unary retries reuse the request id and return the original result without re-executing non-idempotent work", async () => {
	messageListeners.length = 0;
	connectListeners.length = 0;

	type ReserveService = {
		reserve: (key: string) => Promise<boolean>;
	};
	let executions = 0;
	const reserved = new Set<string>();
	setupWxtServer<ReserveService>(
		{
			reserve: async (key: string) => {
				executions++;
				if (reserved.has(key)) return false;
				reserved.add(key);
				return true;
			},
		},
		"dedupe-channel",
	);

	const ids: string[] = [];
	let deliveries = 0;
	const client = createWxtRpcClient<ReserveService>("dedupe-channel", {
		maxRetries: 2,
		baseDelayMs: 1,
		maxDelayMs: 2,
		waitForAlive: async () => {},
		sendMessage: async (raw) => {
			const msg = raw as { __ptRpc?: string; id?: string };
			if (msg.__ptRpc !== "call") return undefined;
			ids.push(msg.id ?? "");
			deliveries++;
			if (deliveries === 1) {
				// Deliver the call to the server but drop the reply channel,
				// then fail with a retryable transport error.
				for (const listener of messageListeners) listener(msg, {}, () => {});
				throw new Error(
					"The message port closed before a response was received.",
				);
			}
			return new Promise((resolve) => {
				for (const listener of messageListeners) {
					const keptOpen = listener(msg, {}, resolve);
					if (keptOpen) return;
				}
				resolve(undefined);
			});
		},
	});

	expect(await client.reserve("deadbeef")).toBe(true);
	expect(executions).toBe(1);
	expect(ids).toHaveLength(2);
	expect(ids[1]).toBe(ids[0]);
});

test("unary replay joins an in-flight request instead of starting it twice", async () => {
	messageListeners.length = 0;
	connectListeners.length = 0;

	type SlowReserveService = {
		slowReserve: (key: string) => Promise<boolean>;
	};
	let executions = 0;
	let release: ((value: boolean) => void) | undefined;
	setupWxtServer<SlowReserveService>(
		{
			slowReserve: async () => {
				executions++;
				return new Promise<boolean>((resolve) => {
					release = resolve;
				});
			},
		},
		"inflight-dedupe-channel",
	);

	const replayStarted = Promise.withResolvers<void>();
	let deliveries = 0;
	const client = createWxtRpcClient<SlowReserveService>(
		"inflight-dedupe-channel",
		{
			maxRetries: 2,
			baseDelayMs: 1,
			maxDelayMs: 2,
			waitForAlive: async () => {},
			sendMessage: async (raw) => {
				const msg = raw as { __ptRpc?: string };
				if (msg.__ptRpc !== "call") return undefined;
				deliveries++;
				if (deliveries === 1) {
					for (const listener of messageListeners) listener(msg, {}, () => {});
					throw new Error(
						"The message port closed before a response was received.",
					);
				}
				replayStarted.resolve();
				return new Promise((resolve) => {
					for (const listener of messageListeners) {
						const keptOpen = listener(msg, {}, resolve);
						if (keptOpen) return;
					}
					resolve(undefined);
				});
			},
		},
	);

	const pending = Promise.resolve(client.slowReserve("cafe1234"));
	await replayStarted.promise;
	expect(executions).toBe(1);
	release?.(true);
	expect(await pending).toBe(true);
	expect(executions).toBe(1);
});

test("server aborts unary work when the caller lifetime port disconnects", async () => {
	messageListeners.length = 0;
	connectListeners.length = 0;

	type SlowService = {
		slow: () => Promise<string>;
	};
	const started = Promise.withResolvers<void>();
	let serverAborted = false;
	setupWxtServer<SlowService>(
		{
			slow: async (...args: unknown[]) => {
				const signal = args.at(-1) as AbortSignal;
				started.resolve();
				return new Promise<string>((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						serverAborted = true;
						reject(new DOMException("Aborted", "AbortError"));
					});
				});
			},
		},
		"caller-lifetime-channel",
	);

	let callerPair: ReturnType<typeof createPortPair> | undefined;
	const client = createWxtRpcClient<SlowService>("caller-lifetime-channel", {
		baseDelayMs: 1,
		maxDelayMs: 2,
		waitForAlive: async () => {},
		sendMessage: async (raw) => {
			const msg = raw as { __ptRpc?: string };
			if (msg.__ptRpc !== "call") return undefined;
			return new Promise((resolve) => {
				for (const listener of messageListeners) {
					const keptOpen = listener(msg, {}, resolve);
					if (keptOpen) return;
				}
				resolve(undefined);
			});
		},
		connect: (name) => {
			const pair = createPortPair(name);
			if (name.includes("#unary-caller:")) callerPair = pair;
			for (const listener of connectListeners) listener(pair.serverPort);
			return pair.clientPort;
		},
	});

	const pending = Promise.resolve(client.slow());
	await started.promise;
	expect(callerPair).toBeDefined();
	// Simulate the tab/frame being torn down: no explicit cancel message can
	// be sent, only the lifetime port disconnect is observable.
	callerPair?.clientPort.disconnect();
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect(serverAborted).toBe(true);
});
