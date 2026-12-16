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
	/** Identifies the caller's lifetime port so teardown can abort the call. */
	callerId?: string;
};

type WxtUnaryCancelMessage = {
	__ptRpc: "cancel";
	channel: string;
	id: RpcId;
};

type WxtUnaryResponse =
	| { ok: true; payload: unknown }
	| { ok: false; error: unknown };

type WxtUnaryCallEntry = {
	controller: AbortController;
	response: Promise<WxtUnaryResponse>;
	callerId?: string;
	settledAt?: number;
};

const UNARY_CALLER_PORT_PREFIX = "#unary-caller:";
const UNARY_RESULT_RETENTION_MS = 60_000;
const MAX_RETAINED_UNARY_REQUESTS = 256;

const unaryCallerPortName = (connectionName: string, callerId: string) =>
	`${connectionName}${UNARY_CALLER_PORT_PREFIX}${callerId}`;

const parseUnaryCallerId = (
	connectionName: string,
	portName: string,
): string | undefined => {
	const prefix = `${connectionName}${UNARY_CALLER_PORT_PREFIX}`;
	if (!portName.startsWith(prefix)) return undefined;
	const callerId = portName.slice(prefix.length);
	return callerId.length > 0 && callerId.length <= 128 ? callerId : undefined;
};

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
	Array.isArray((msg as { payload?: unknown }).payload) &&
	(typeof (msg as { callerId?: unknown }).callerId === "undefined" ||
		typeof (msg as { callerId?: unknown }).callerId === "string");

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

class RpcApplicationError {
	constructor(readonly error: unknown) {}
}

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

	// Unary calls use one-shot sendMessage requests for retryability. A
	// lightweight port tracks the calling context's lifetime so the background
	// can abort in-flight unary work when that tab/frame/page goes away, even
	// though the caller can no longer send an explicit cancel message.
	let callerPort: Browser.runtime.Port | undefined;
	let callerPortId: string | undefined;
	let activeUnaryCalls = 0;

	const closeCallerPort = () => {
		const port = callerPort;
		callerPort = undefined;
		callerPortId = undefined;
		if (!port) return;
		try {
			port.disconnect();
		} catch {
			// Port may already be disconnected after a worker restart.
		}
	};

	const ensureCallerPort = (): string => {
		if (callerPort && callerPortId) return callerPortId;
		const callerId = generateId();
		let port: Browser.runtime.Port;
		try {
			port = connectPort(unaryCallerPortName(connectionName, callerId));
		} catch (error) {
			throw normalizeTransportError(error);
		}
		const onDisconnect = () => {
			void browser.runtime.lastError;
			port.onDisconnect.removeListener(onDisconnect);
			if (callerPort === port) {
				callerPort = undefined;
				callerPortId = undefined;
			}
		};
		port.onDisconnect.addListener(onDisconnect);
		callerPort = port;
		callerPortId = callerId;
		return callerId;
	};

	const sendUnaryOnce = async (
		method: string,
		payload: unknown[],
		id: RpcId,
		callerId: string,
		signal?: AbortSignal,
	): Promise<unknown> => {
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException("Aborted", "AbortError");
		}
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
			callerId,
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
						reject(new RpcApplicationError(response.error));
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
		// Keep one request id across retries so the background can deduplicate
		// non-idempotent replays (e.g. reserveWebAdaptationCheck) and return
		// the original result instead of executing the method twice.
		const id = generateId();
		let lastError: unknown;
		activeUnaryCalls++;
		try {
			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				if (signal?.aborted) {
					throw signal.reason ?? new DOMException("Aborted", "AbortError");
				}
				const attemptPayload = payloadForRetry(method, payload, attempt);
				try {
					const callerId = ensureCallerPort();
					return await sendUnaryOnce(
						method,
						attemptPayload,
						id,
						callerId,
						signal,
					);
				} catch (error) {
					if (error instanceof RpcApplicationError) {
						throw error.error;
					}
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
		} finally {
			activeUnaryCalls--;
			if (activeUnaryCalls === 0) closeCallerPort();
		}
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
						throw new RpcApplicationError(msg.error);
					}
					return;
				}
			}
		} catch (error) {
			if (error instanceof RpcApplicationError) {
				throw error.error;
			}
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

	const activeUnaryRequests = new Map<RpcId, WxtUnaryCallEntry>();
	const disconnectedCallers = new Map<string, number>();
	const abortedUnaryResponse = (): WxtUnaryResponse => ({
		ok: false,
		error: { name: "AbortError", message: "Aborted" },
	});

	// Retain settled unary responses briefly so a transport-level replay with
	// the same request id returns the original result without re-executing the
	// method. Active entries are never evicted; settled caches are bounded.
	const pruneUnaryState = () => {
		const now = Date.now();
		for (const [id, entry] of activeUnaryRequests) {
			if (
				entry.settledAt !== undefined &&
				now - entry.settledAt >= UNARY_RESULT_RETENTION_MS
			) {
				activeUnaryRequests.delete(id);
			}
		}
		for (const [callerId, disconnectedAt] of disconnectedCallers) {
			if (now - disconnectedAt >= UNARY_RESULT_RETENTION_MS) {
				disconnectedCallers.delete(callerId);
			}
		}
		for (const [id, entry] of activeUnaryRequests) {
			if (activeUnaryRequests.size <= MAX_RETAINED_UNARY_REQUESTS) break;
			if (entry.settledAt !== undefined) activeUnaryRequests.delete(id);
		}
		for (const callerId of disconnectedCallers.keys()) {
			if (disconnectedCallers.size <= MAX_RETAINED_UNARY_REQUESTS) break;
			disconnectedCallers.delete(callerId);
		}
	};

	// 1. One-shot unary calls + explicit cancellation via runtime.onMessage
	browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		const safeRespond = (response: WxtUnaryResponse) => {
			try {
				sendResponse(response);
			} catch {
				// Message channel already closed by caller.
			}
		};

		if (isWxtUnaryCancelMessage(message, connectionName)) {
			const entry = activeUnaryRequests.get(message.id);
			if (entry) {
				logger.debug(`[${message.id}] Unary call cancelled by client.`);
				if (entry.settledAt !== undefined) {
					activeUnaryRequests.delete(message.id);
				} else {
					entry.controller.abort();
				}
			}
			return;
		}
		if (!isWxtUnaryCallMessage(message, connectionName)) {
			return;
		}

		pruneUnaryState();
		const { id, method, payload } = message;
		const callerId =
			typeof message.callerId === "string" && message.callerId.length > 0
				? message.callerId
				: undefined;

		const existing = activeUnaryRequests.get(id);
		if (existing) {
			if (existing.settledAt === undefined && callerId) {
				// A replay from a recreated caller port takes over ownership.
				existing.callerId = callerId;
			}
			void existing.response.then(safeRespond);
			return true;
		}
		if (callerId && disconnectedCallers.has(callerId)) {
			safeRespond(abortedUnaryResponse());
			return true;
		}

		const controller = new AbortController();
		const entry: WxtUnaryCallEntry = {
			controller,
			callerId,
			response: Promise.resolve(abortedUnaryResponse()),
		};
		const execution = (async (): Promise<WxtUnaryResponse> => {
			try {
				const impl = await resolveImpl();
				if (controller.signal.aborted) {
					return abortedUnaryResponse();
				}
				const methodImpl = impl[method];
				if (!methodImpl) {
					return {
						ok: false,
						error: { message: `Method '${method}' not found.` },
					};
				}
				// Pass undefined for metadata (matching port transport) so optional
				// trailing parameters on RPC methods never receive a MessageSender.
				const result = await methodImpl(
					...payload,
					undefined,
					controller.signal,
				);
				return { ok: true, payload: result };
			} catch (error) {
				if (controller.signal.aborted || isAbortError(error)) {
					return abortedUnaryResponse();
				}
				logger.error(
					`[${id}] Error executing unary method '${method}':`,
					error,
				);
				return { ok: false, error: serializeRpcError(error) };
			}
		})();
		entry.response = execution.then((response) => {
			entry.settledAt = Date.now();
			return response;
		});
		activeUnaryRequests.set(id, entry);
		void entry.response.then(safeRespond);

		return true;
	});

	// 2. Short-lived streaming/subscription calls via runtime.onConnect
	browser.runtime.onConnect.addListener((port) => {
		const callerPortPrefix = `${connectionName}${UNARY_CALLER_PORT_PREFIX}`;
		if (port.name.startsWith(callerPortPrefix)) {
			const callerId = parseUnaryCallerId(connectionName, port.name);
			if (!callerId) {
				try {
					port.disconnect();
				} catch {
					// Ignore already closed port.
				}
				return;
			}
			pruneUnaryState();
			const onCallerDisconnect = () => {
				void browser.runtime.lastError;
				port.onDisconnect.removeListener(onCallerDisconnect);
				disconnectedCallers.set(callerId, Date.now());
				pruneUnaryState();
				for (const [id, entry] of activeUnaryRequests) {
					if (entry.callerId !== callerId || entry.settledAt !== undefined)
						continue;
					logger.debug(`[${id}] Unary caller disconnected; aborting request.`);
					entry.controller.abort();
				}
			};
			port.onDisconnect.addListener(onCallerDisconnect);
			return;
		}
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
