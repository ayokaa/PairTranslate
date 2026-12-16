/** biome-ignore-all lint/style/noNonNullAssertion: checked length */

import { t } from "~/utils/i18n";
import { createNotifier, type Notifier } from "~/utils/notify";
import { createLogger, type Logger } from "./logger";

export type RpcId = ReturnType<typeof generateId>;

export type TransportBuilder<M, T, E> = (
	options?: T,
) => Promise<Transportation<M, T, E>>;

export interface Transportation<M, T, E> {
	send(input: NoMetaMessage<M, T, E>): void;
	/** Sets a callback to be invoked for each incoming message. */
	onRecv(callback: (message: Message<M, T, E>) => void): void;
	/** Sets a callback for when the connection is terminated, either gracefully or with an error. */
	onClose(callback: (reason: string, error?: Error) => void): void;
	dispose(): void;
}

export type NoMetaMessage<M, T, E> = Omit<Message<M, T, E>, "metadata">;

export type Message<M, T, E> = {
	id: RpcId;
	metadata: M;
} & MessageBody<T, E>;

export type MessageStart<T> = {
	type: "start";
	method: string;
	payload: T;
};

export type MessageProgress<T> = {
	type: "progress";
	payload: T;
};

export type MessageEnd<T, E> = {
	type: "end";
} & ({ payload: T } | { error: E });

export type MessageCancel = {
	type: "cancel";
};

export type MessageHeartbeat = {
	type: "heartbeat";
};

export type MessageBody<T, E> =
	| MessageStart<T>
	| MessageProgress<T>
	| MessageEnd<T, E>
	| MessageHeartbeat
	| MessageCancel;

export type MessageListener<M, T, E> = (
	message: Message<M, T, E>,
) => Promise<MessageBody<T, E>> | MessageBody<T, E>;

interface IncMessageQueue<M, T, E> {
	notifier: Notifier;
	queue: Array<Message<M, T, E>>;
}

interface OutMessageQueue<M, T, E> {
	notifier: Notifier;
	queue: Array<NoMetaMessage<M, T, E>>;
}

export interface State<M, T, E> {
	transportation: Transportation<M, T, E>;
	inc: Map<RpcId, IncMessageQueue<M, T, E>>;
	out: OutMessageQueue<M, T, E>;
	logger: Logger;
	closed?: Closed;
}

const generateUUIDv4Fallback = (): string => {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	// Version 4: 0100xxxx
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	// Variant 10: 10xxxxxx
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
		"",
	);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const generateId = () => {
	if (
		typeof crypto !== "undefined" &&
		typeof crypto.randomUUID === "function"
	) {
		return crypto.randomUUID();
	}
	// crypto.randomUUID is restricted to secure contexts. Use getRandomValues
	// (available in non-secure contexts like HTTP pages) to produce a v4 UUID.
	if (
		typeof crypto !== "undefined" &&
		typeof crypto.getRandomValues === "function"
	) {
		return generateUUIDv4Fallback();
	}
	// Last-resort fallback for environments without any crypto API.
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
};

export class TransportationError extends Error {
	constructor(error: unknown) {
		if (error instanceof Error) {
			super(`Error when transporting RPC: ${error.message}`);
			this.stack = error.stack;
		} else {
			super(`Error when transporting RPC: ${String(error)}`);
		}
		this.name = "TransportationError";
	}
}

const safeConnectionClosedMessage = () => {
	try {
		return t("errors.rpc.connectionClosed");
	} catch {
		return "Connection closed. Please retry.";
	}
};

export class Closed extends Error {
	reason: string;
	cause?: Error;

	constructor(reason: string, cause?: Error) {
		super(safeConnectionClosedMessage());
		this.name = "Closed";
		this.reason = reason;
		this.cause = cause;
	}
}

export interface StateController<M, T, E> {
	readonly state: State<M, T, E>;
	dispose(): Promise<void>;
}

export async function createStateController<M, T, E>(
	transportBuilder: TransportBuilder<M, T, E>,
	logger: Logger = createLogger(import.meta.env.DEV ? "debug" : "error"),
	options?: T,
): Promise<StateController<M, T, E>> {
	const transportation = await transportBuilder(options);
	const state: State<M, T, E> = {
		transportation,
		inc: new Map(),
		out: {
			notifier: createNotifier(),
			queue: [],
		},
		logger,
	};
	let isDisposed = false;

	const initializeStreams = (): void => {
		const { logger, transportation, inc } = state;

		sendStream(state).catch((error) => {
			if (!(error instanceof Closed)) {
				state.logger.error("Send stream crashed unexpectedly.", error);
			}
			dispose(`Send stream ended: ${error.message ?? error}`);
		});

		transportation.onRecv((msg) => {
			const queue = inc.get(msg.id);
			if (queue) {
				queue.queue.push(msg);
				queue.notifier.notify();
			} else {
				if (msg.type === "end" || msg.type === "progress") {
					logger.debug(
						`Received a late '${msg.type}' message for a completed or cancelled call.`,
						msg,
					);
				} else if (msg.type === "heartbeat") {
					try {
						transportation.send({ type: "heartbeat", id: msg.id });
					} catch {
						// Ignore send errors if the port disconnected concurrently.
					}
				} else if (msg.type !== "cancel") {
					// A 'start' message with an unknown ID, or other unexpected types,
					// should still be warned about. We also ignore late 'cancel' messages.
					logger.warn("Received message with unknown id:", msg);
				}
			}
		});

		transportation.onClose((reason, error) => {
			if (error) {
				logger.error("Transport connection closed with error.", reason, error);
			} else {
				logger.info("Transport connection closed.", reason);
			}
			dispose(`Transport closed: ${reason}`);
		});
	};

	const dispose = async (
		reason: string = "User initiated dispose",
	): Promise<void> => {
		if (isDisposed) {
			return;
		}
		isDisposed = true;
		state.logger.info("Disposing transportation:", reason);

		const closed = new Closed(reason);
		state.closed = closed;
		state.out.queue.length = 0;
		state.out.notifier.notify();
		state.inc.forEach((val) => {
			val.notifier.notify();
		});

		state.transportation.dispose();
	};

	initializeStreams();

	return {
		state,
		dispose,
	};
}

async function sendStream<M, T, E>(state: State<M, T, E>): Promise<void> {
	const { transportation, out, logger } = state;

	try {
		while (true) {
			await out.notifier.wait();
			if (state.closed) throw state.closed;
			while (out.queue.length > 0) {
				const msg = out.queue.shift();
				if (msg) {
					transportation.send(msg);
				}
			}
		}
	} catch (error) {
		if (error instanceof Closed) {
			throw error;
		} else {
			logger.error(t("errors.rpc.streamError"), error);
			throw new TransportationError(error);
		}
	}
}

export async function* internalCall<M, T, E>(
	state: State<M, T, E>,
	generator: AsyncGenerator<NoMetaMessage<M, T, E>, void, unknown>,
	signal?: AbortSignal,
): AsyncGenerator<Message<M, T, E>> {
	const { inc, out, logger } = state;
	const checkState = () => {
		signal?.throwIfAborted();
		if (state.closed) throw state.closed;
	};
	checkState();
	let id: RpcId | undefined;
	let isEnded = false;

	const sendMessage = (msg: NoMetaMessage<M, T, E>) => {
		out.queue.push(msg);
		out.notifier.notify();
	};

	const notifier = createNotifier();
	const queue: Message<M, T, E>[] = [];
	const abort = () => notifier.throw(signal!.reason);
	if (signal) {
		if (signal.aborted) {
			notifier.throw(signal.reason);
		} else {
			signal.addEventListener("abort", abort);
		}
	}

	try {
		const firstMessageResult = await generator.next();
		checkState();
		if (firstMessageResult.done) {
			return;
		}

		id = firstMessageResult.value.id;
		inc.set(id, {
			notifier,
			queue,
		});
		sendMessage(firstMessageResult.value);

		while (true) {
			checkState();
			const winner = await Promise.race([generator.next(), notifier.wait()]);
			checkState();

			if (winner && typeof winner === "object" && "done" in winner) {
				const sendResult = winner as IteratorResult<NoMetaMessage<M, T, E>>;
				if (sendResult.done) {
					break;
				}
				sendMessage(sendResult.value);
			} else {
				while (queue.length > 0) {
					checkState();
					yield queue.shift()!;
				}
			}
		}

		while (true) {
			checkState();
			while (queue.length > 0) {
				checkState();
				const msg = queue.shift()!;
				if (msg.type === "end") {
					isEnded = true;
				}
				yield msg;
				if (isEnded) {
					return;
				}
			}
			checkState();
			await notifier.wait();
		}
	} catch (error) {
		if (signal?.aborted) {
			logger.debug(`[${id!}] Aborted.`);
		} else if (error instanceof Closed) {
			logger.info(
				"Transport closed during an active call.",
				error.reason,
				error.cause,
			);
		}
		throw error;
	} finally {
		if (id !== undefined && !isEnded && !state.closed) {
			logger.debug(
				`[${id!}] Call cancelled by client, sending 'cancel' message.`,
			);
			sendMessage({ id: id!, type: "cancel" });
		}
		inc.delete(id!);
		signal?.removeEventListener("abort", abort);
		generator.return();
	}
}
