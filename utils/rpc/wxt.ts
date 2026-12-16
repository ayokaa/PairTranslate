/** biome-ignore-all lint/suspicious/noExplicitAny: dynamic RPC proxy and message envelope */
// Using wxt/browser allows for cross-browser compatibility (Chrome, Firefox, etc.)
import { browser } from "wxt/browser";
import type { Browser } from "#imports";
import { untilAlive } from "~/utils/alive";
import {
	isExtensionContextInvalidatedError,
	isRetryableTransportError,
} from "~/utils/errors";
import {
	Closed,
	createStateController,
	generateId,
	internalCall,
	type Message,
	type NoMetaMessage,
	type RpcId,
	type Transportation,
	type TransportBuilder,
} from "./core";
import type { Client, RpcService, Server } from "./factory";
import { createServer } from "./factory";
import { createLogger, type Logger } from "./logger";
import {
	computeBackoffDelay,
	RPC_RETRY_BASE_DELAY_MS,
	RPC_RETRY_MAX_ATTEMPTS,
	RPC_RETRY_MAX_DELAY_MS,
	waitWithSignal,
} from "./resilience";

type WxtUnaryCallMessage = {
	__ptRpc: "call";
	channel: string;
	id: RpcId;
	method: string;
	payload: unknown[];
};

type WxtUnaryCancelMessage = {
	__ptRpc: "cancel";
	channel: string;
	id: RpcId;
};

type WxtUnaryResponse =
	| { ok: true; payload: unknown }
	| { ok: false; error: unknown };

const isWxtUnaryCallMessage = (
	msg: unknown,
	channel: string,
): msg is WxtUnaryCallMessage =>
	typeof msg === "object" &&
	msg !== null &&
	(msg as { __ptRpc?: unknown }).__ptRpc === "call" &&
	(msg as { channel?: unknown }).channel === channel &&
	typeof (msg as { id?: unknown }).id === "string" &&
	typeof (msg as { method?: unknown }).method === "string" &&
	Array.isArray((msg as { payload?: unknown }).payload);

const isWxtUnaryCancelMessage = (
	msg: unknown,
	channel: string,
): msg is WxtUnaryCancelMessage =>
	typeof msg === "object" &&
	msg !== null &&
	(msg as { __ptRpc?: unknown }).__ptRpc === "cancel" &&
	(msg as { channel?: unknown }).channel === channel &&
	typeof (msg as { id?: unknown }).id === "string";

const serializeRpcError = (error: unknown): unknown => {
	if (error instanceof Error) {
		const extra = error as Error & {
			code?: unknown;
			type?: unknown;
			details?: unknown;
		};
		return {
			name: error.name,
			message: error.message,
			...(extra.code !== undefined ? { code: extra.code } : {}),
			...(extra.type !== undefined ? { type: extra.type } : {}),
			...(extra.details !== undefined ? { details: extra.details } : {}),
		};
	}
	return error;
};

const isAbortError = (error: unknown): boolean =>
	(error instanceof Error && error.name === "AbortError") ||
	(typeof error === "object" &&
		error !== null &&
		(error as { name?: unknown }).name === "AbortError");

const normalizeTransportError = (error: unknown): unknown => {
	if (isExtensionContextInvalidatedError(error) || isAbortError(error)) {
		return error;
	}
	if (error instanceof Closed) return error;
	if (isRetryableTransportError(error)) {
		return new Closed(
			error instanceof Error ? error.message : String(error),
			error instanceof Error ? error : undefined,
		);
	}
	return error;
};

const payloadForRetry = (
	method: string,
	payload: unknown[],
	attempt: number,
): unknown[] => {
	if (attempt === 0 || method !== "unary" || payload.length < 2) {
		return payload;
	}
	const options = payload[1];
	if (
		options &&
		typeof options === "object" &&
		"cleanCache" in options &&
		(options as { cleanCache?: unknown }).cleanCache === true
	) {
		const next = payload.slice();
		next[1] = {
			...(options as Record<string, unknown>),
			cleanCache: false,
		};
		return next;
	}
	return payload;
};

/**
 * Creates a Transportation implementation using a browser.runtime.Port for
 * per-call streaming connections between different parts of a web extension.
 */
export function createWxtPortTransportation<M, P, E>(
	port: Browser.runtime.Port,
	initialMessages: Message<M, P, E>[] = [],
): Transportation<M, P, E> {
	let onRecvCallback: ((message: Message<M, P, E>) => void) | undefined;
	let onCloseCallback: (reason: string, error?: Error) => void = () => {};
	let isClosed = false;
	const buffered: Message<M, P, E>[] = [...initialMessages];

	const close = (reason: string, error?: Error): void => {
		if (isClosed) return;
		isClosed = true;
		onCloseCallback(reason, error);
	};

	const onMessage = (message: unknown) => {
		const typed = message as Message<M, P, E>;
		if (onRecvCallback) {
			onRecvCallback(typed);
		} else {
			buffered.push(typed);
		}
	};

	const onDisconnect = () => {
		const lastError = browser.runtime.lastError;
		port.onMessage.removeListener(onMessage);
		port.onDisconnect.removeListener(onDisconnect);
		if (lastError) {
			close("Port disconnected.", new Error(lastError.message));
		} else {
			close("Port disconnected.");
		}
	};

	port.onMessage.addListener(onMessage);
	port.onDisconnect.addListener(onDisconnect);

	return {
		onRecv(callback: (message: Message<M, P, E>) => void): void {
			onRecvCallback = callback;
			if (buffered.length > 0) {
				for (const msg of buffered.splice(0)) {
					callback(msg);
				}
			}
		},

		onClose(callback: (reason: string, error?: Error) => void): void {
			onCloseCallback = callback;
		},

		send(input: NoMetaMessage<M, P, E>): void {
			if (isClosed) {
				throw new Closed("Failed to send message: Port is already closed.");
			}
			try {
				port.postMessage(input);
			} catch (error) {
				close("Port disconnected during send.", error as Error);
				throw new Closed(
					"Failed to send message: Port is disconnected.",
					error as Error,
				);
			}
		},

		dispose() {
			if (isClosed) return;
			port.onMessage.removeListener(onMessage);
			port.onDisconnect.removeListener(onDisconnect);
			close("Transport disposed by user.");
			try {
				port.disconnect();
			} catch {
				// Port may already be disconnected.
			}
		},
	};
}

/**
 * Creates a single-use TransportBuilder for a client-side port connection.
 * Each invocation opens an independent short-lived Port that closes on dispose.
 */
export function createWxtClientTransportBuilder<M, E>(
	connectionName: string,
): TransportBuilder<M, unknown, E> {
	return async () => {
		let port: Browser.runtime.Port;
		try {
			port = browser.runtime.connect({ name: connectionName });
		} catch (error) {
			throw normalizeTransportError(error);
		}
		return createWxtPortTransportation<M, unknown, E>(port);
	};
}

export interface WxtRpcClientOptions {
	maxRetries?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	waitForAlive?: (signal?: AbortSignal) => Promise<void>;
	sendMessage?: (message: unknown) => Promise<unknown>;
	connect?: (name: string) => Browser.runtime.Port;
	random?: () => number;
}

/**
 * Creates an MV3-resilient RPC client:
 * - Unary calls (`.then`) use independent one-shot `runtime.sendMessage` calls
 *   paired with explicit `cancel` messages for AbortSignal support, plus
 *   bounded exponential-backoff + jitter retries on transient SW restarts.
 * - Streaming calls (`[Symbol.asyncIterator]` / `.next`) open an isolated,
 *   short-lived `runtime.Port` per call and disconnect it immediately on end
 *   or cancellation, avoiding shared long-lived ports and SW keep-alive timers.
 */
export function createWxtRpcClient<T extends RpcService>(
	connectionName: string,
	options?: WxtRpcClientOptions,
): Client<T> {
	const maxRetries = Math.max(0, options?.maxRetries ?? RPC_RETRY_MAX_ATTEMPTS);
	const baseDelayMs = options?.baseDelayMs ?? RPC_RETRY_BASE_DELAY_MS;
	const maxDelayMs = options?.maxDelayMs ?? RPC_RETRY_MAX_DELAY_MS;
	const waitForAlive = options?.waitForAlive ?? untilAlive;
	const sendMessage =
		options?.sendMessage ??
		((message: unknown) => browser.runtime.sendMessage(message));
	const connectPort =
		options?.connect ?? ((name: string) => browser.runtime.connect({ name }));
	const random = options?.random ?? Math.random;

	const sendUnaryOnce = async (
		method: string,
		payload: unknown[],
		signal?: AbortSignal,
	): Promise<unknown> => {
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException("Aborted", "AbortError");
		}
		const id = generateId();
		let settled = false;
		const cancelRemote = () => {
			const cancelMsg: WxtUnaryCancelMessage = {
				__ptRpc: "cancel",
				channel: connectionName,
				id,
			};
			void Promise.resolve(sendMessage(cancelMsg)).catch(() => {});
		};

		const message: WxtUnaryCallMessage = {
			__ptRpc: "call",
			channel: connectionName,
			id,
			method,
			payload,
		};

		return new Promise<unknown>((resolve, reject) => {
			const onAbort = () => {
				if (settled) return;
				settled = true;
				cancelRemote();
				reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
			};

			signal?.addEventListener("abort", onAbort, { once: true });

			const cleanup = () => {
				signal?.removeEventListener("abort", onAbort);
			};

			void Promise.resolve(sendMessage(message)).then(
				(raw) => {
					if (settled) return;
					settled = true;
					cleanup();
					if (
						!raw ||
						typeof raw !== "object" ||
						!("ok" in (raw as Record<string, unknown>))
					) {
						reject(new Closed("Empty response from background service worker"));
						return;
					}
					const response = raw as WxtUnaryResponse;
					if (response.ok) {
						resolve(response.payload);
					} else {
						reject(response.error);
					}
				},
				(error) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(normalizeTransportError(error));
				},
			);
		});
	};

	const invokeUnary = async (
		method: string,
		payload: unknown[],
		signal?: AbortSignal,
	): Promise<unknown> => {
		let lastError: unknown;
		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			if (signal?.aborted) {
				throw signal.reason ?? new DOMException("Aborted", "AbortError");
			}
			const attemptPayload = payloadForRetry(method, payload, attempt);
			try {
				return await sendUnaryOnce(method, attemptPayload, signal);
			} catch (error) {
				lastError = error;
				if (
					signal?.aborted ||
					isAbortError(error) ||
					isExtensionContextInvalidatedError(error) ||
					!isRetryableTransportError(error)
				) {
					throw error;
				}
				if (attempt >= maxRetries) {
					throw normalizeTransportError(error);
				}
				const delay = computeBackoffDelay(
					attempt,
					baseDelayMs,
					maxDelayMs,
					random,
				);
				await waitWithSignal(delay, signal);
				try {
					await waitForAlive(signal);
				} catch (aliveError) {
					if (
						signal?.aborted ||
						isAbortError(aliveError) ||
						isExtensionContextInvalidatedError(aliveError)
					) {
						throw aliveError;
					}
				}
			}
		}
		throw normalizeTransportError(
			lastError ?? new Closed("RPC connection closed"),
		);
	};

	const invokeStream = async function* (
		method: string,
		payload: unknown[],
		signal?: AbortSignal,
	): AsyncGenerator<unknown, void, unknown> {
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException("Aborted", "AbortError");
		}
		let controller:
			| Awaited<
					ReturnType<typeof createStateController<unknown, unknown, unknown>>
			  >
			| undefined;
		try {
			controller = await createStateController(async () => {
				let port: Browser.runtime.Port;
				try {
					port = connectPort(connectionName);
				} catch (error) {
					throw normalizeTransportError(error);
				}
				return createWxtPortTransportation(port);
			});

			const id = generateId();
			const startGenerator = (async function* () {
				yield {
					id,
					type: "start",
					method,
					payload,
				} as NoMetaMessage<unknown, unknown, unknown>;
			})();

			for await (const msg of internalCall(
				controller.state,
				startGenerator,
				signal,
			)) {
				if (msg.type === "progress") {
					yield msg.payload;
				} else if (msg.type === "end") {
					if ("error" in msg) {
						throw msg.error;
					}
					return;
				}
			}
		} catch (error) {
			throw normalizeTransportError(error);
		} finally {
			await controller?.dispose();
		}
	};

	const proxy: any = new Proxy(
		{},
		{
			get(_target, prop) {
				if (prop === "then") return undefined;
				const method = String(prop);
				return (...rawArgs: unknown[]) => {
					const payload = rawArgs.slice();
					let abortSignal: AbortSignal | undefined;
					if (
						payload.length > 0 &&
						payload[payload.length - 1] instanceof AbortSignal
					) {
						abortSignal = payload.pop() as AbortSignal;
					}

					let unaryPromise: Promise<unknown> | null = null;
					let streamIterator: AsyncGenerator<unknown, void, unknown> | null =
						null;
					const getStreamIterator = () => {
						streamIterator ??= invokeStream(method, payload, abortSignal);
						return streamIterator;
					};

					return {
						// biome-ignore lint/suspicious/noThenProperty: Dual unary/stream RPC handle
						then: (
							resolve: (value: unknown) => void,
							reject: (reason?: any) => void,
						) => {
							unaryPromise ??= invokeUnary(method, payload, abortSignal);
							return unaryPromise.then(resolve, reject);
						},
						[Symbol.asyncIterator]: () => getStreamIterator(),
						next: () => getStreamIterator().next(),
						return: (val?: unknown) =>
							streamIterator
								? streamIterator.return(val as undefined)
								: Promise.resolve({ value: val, done: true }),
						throw: (error: unknown) =>
							streamIterator
								? streamIterator.throw(error)
								: Promise.reject(error),
					};
				};
			},
		},
	);

	return proxy as Client<T>;
}

/**
 * Sets up synchronous top-level listeners in the background service worker to
 * handle both one-shot unary `runtime.onMessage` calls and isolated short-lived
 * streaming `runtime.onConnect` ports.
 *
 * Accepts either a ready `Server<T>` or an async resolver `() => Promise<Server<T>>`
 * so listeners are always registered synchronously at SW startup (MV3 requirement)
 * while service initialization remains lazy/shared.
 */
export function setupWxtServer<
	T extends RpcService,
	P extends unknown[] = unknown[],
	M = unknown,
	E = unknown,
>(
	implementation: Server<T> | (() => Promise<Server<T>>),
	connectionName: string,
	logger: Logger = createLogger(import.meta.env.DEV ? "debug" : "error"),
): void {
	const resolveImpl =
		typeof implementation === "function"
			? implementation
			: () => Promise.resolve(implementation);

	const activeUnaryRequests = new Map<RpcId, AbortController>();

	// 1. One-shot unary calls + explicit cancellation via runtime.onMessage
	browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
		if (isWxtUnaryCancelMessage(message, connectionName)) {
			const controller = activeUnaryRequests.get(message.id);
			if (controller) {
				logger.debug(`[${message.id}] Unary call cancelled by client.`);
				controller.abort();
				activeUnaryRequests.delete(message.id);
			}
			return;
		}
		if (!isWxtUnaryCallMessage(message, connectionName)) {
			return;
		}

		const { id, method, payload } = message;
		const controller = new AbortController();
		activeUnaryRequests.set(id, controller);

		const safeRespond = (response: WxtUnaryResponse) => {
			try {
				sendResponse(response);
			} catch {
				// Message channel already closed by caller.
			}
		};

		void (async () => {
			try {
				const impl = await resolveImpl();
				if (controller.signal.aborted) {
					safeRespond({
						ok: false,
						error: { name: "AbortError", message: "Aborted" },
					});
					return;
				}
				const methodImpl = impl[method];
				if (!methodImpl) {
					safeRespond({
						ok: false,
						error: { message: `Method '${method}' not found.` },
					});
					return;
				}
				const result = await methodImpl(...payload, sender, controller.signal);
				safeRespond({ ok: true, payload: result });
			} catch (error) {
				if (controller.signal.aborted || isAbortError(error)) {
					safeRespond({
						ok: false,
						error: { name: "AbortError", message: "Aborted" },
					});
					return;
				}
				logger.error(
					`[${id}] Error executing unary method '${method}':`,
					error,
				);
				safeRespond({ ok: false, error: serializeRpcError(error) });
			} finally {
				activeUnaryRequests.delete(id);
			}
		})();

		return true;
	});

	// 2. Short-lived streaming/subscription calls via runtime.onConnect
	browser.runtime.onConnect.addListener((port) => {
		if (port.name !== connectionName) return;

		logger.info(`New stream client connected to '${connectionName}' service.`);

		if (typeof implementation !== "function") {
			const transport = createWxtPortTransportation<M, P, E>(port);
			createServer(transport, implementation, logger, {
				heartbeatIntervalMs: 0,
			});
			return;
		}

		// Buffer messages arriving while async initialization completes so MV3
		// cold-start connects never drop their initial `start` frame.
		let disconnected = false;
		const earlyMessages: Message<M, P, E>[] = [];
		const onEarlyMessage = (msg: unknown) => {
			earlyMessages.push(msg as Message<M, P, E>);
		};
		const onEarlyDisconnect = () => {
			disconnected = true;
			port.onMessage.removeListener(onEarlyMessage);
			port.onDisconnect.removeListener(onEarlyDisconnect);
			earlyMessages.length = 0;
		};
		port.onMessage.addListener(onEarlyMessage);
		port.onDisconnect.addListener(onEarlyDisconnect);

		void resolveImpl().then(
			(impl) => {
				port.onMessage.removeListener(onEarlyMessage);
				port.onDisconnect.removeListener(onEarlyDisconnect);
				if (disconnected) return;
				const transport = createWxtPortTransportation<M, P, E>(
					port,
					earlyMessages,
				);
				createServer(transport, impl, logger, { heartbeatIntervalMs: 0 });
			},
			(error) => {
				port.onMessage.removeListener(onEarlyMessage);
				port.onDisconnect.removeListener(onEarlyDisconnect);
				earlyMessages.length = 0;
				logger.error("Failed to initialize RPC server for stream port:", error);
				if (!disconnected) {
					try {
						port.disconnect();
					} catch {
						// Ignore already closed port.
					}
				}
			},
		);
	});

	logger.info(
		`RPC server listener setup for '${connectionName}' in background script.`,
	);
}
