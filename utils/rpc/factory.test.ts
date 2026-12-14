import { expect, mock, test } from "bun:test";
import type { Message, NoMetaMessage, Transportation } from "./core";

mock.module("~/utils/i18n", () => ({ t: (key: string) => key }));
const { Closed, createStateController } = await import("./core");
const { createClient } = await import("./factory");
const fixture = async (reply?: string, progress?: string) => {
	let receive: (message: Message<unknown, unknown, unknown>) => void = () => {};
	let close: (reason: string) => void = () => {};
	const started = Promise.withResolvers<void>();
	const sent: NoMetaMessage<unknown, unknown, unknown>[] = [];
	const transport: Transportation<unknown, unknown, unknown> = {
		onRecv: (callback) => {
			receive = callback;
		},
		onClose: (callback) => {
			close = callback;
		},
		dispose: () => {},
		send(message) {
			sent.push(message);
			if (message.type !== "start") return;
			started.resolve();
			if (progress)
				receive({
					id: message.id,
					type: "progress",
					payload: progress,
					metadata: undefined,
				});
			if (reply)
				receive({
					id: message.id,
					type: "end",
					payload: reply,
					metadata: undefined,
				});
		},
	};
	const controller = await createStateController(async () => transport);
	return {
		controller,
		sent,
		started: started.promise,
		close: () => close("Synthetic background restart"),
	};
};
type Services = { echo: () => Promise<string> };

test("a closed connection ends its active call and the next call uses a fresh controller", async () => {
	const original = await fixture();
	const fresh = await fixture("cached translation");
	let current = original.controller;
	const client = createClient<Services>(async () => current);
	const pending = Promise.resolve(client.echo());
	await original.started;
	original.close();
	await expect(pending).rejects.toBeInstanceOf(Closed);
	expect(original.controller.state.inc.size).toBe(0);
	expect(original.sent).toHaveLength(1);
	current = fresh.controller;
	expect(await client.echo()).toBe("cached translation");
	expect(fresh.sent).toHaveLength(1);
	await fresh.controller.dispose();
});
test("cancelling while a new connection is opening cannot send the old request", async () => {
	const transport = await fixture("unexpected");
	const connection = Promise.withResolvers<typeof transport.controller>();
	const client = createClient<Services>(() => connection.promise);
	const lifetime = new AbortController();
	const pending = Promise.resolve(client.echo(lifetime.signal));
	await Promise.resolve();
	lifetime.abort(new Error("Synthetic cancellation"));
	connection.resolve(transport.controller);
	await expect(pending).rejects.toThrow("Synthetic cancellation");
	expect(transport.sent).toHaveLength(0);
	await transport.controller.dispose();
});

type StreamingServices = { lease: () => AsyncGenerator<string> };

test("a paused subscription can abort and return without an unhandled rejection", async () => {
	const transport = await fixture(undefined, "lease-id");
	const client = createClient<StreamingServices>(transport.controller);
	const lifetime = new AbortController();
	const iterator = client.lease(lifetime.signal)[Symbol.asyncIterator]();
	expect((await iterator.next()).value).toBe("lease-id");
	lifetime.abort(new Error("Synthetic paused cancellation"));
	await iterator.return?.();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(transport.controller.state.inc.size).toBe(0);
	expect(
		transport.sent.filter((message) => message.type === "cancel"),
	).toHaveLength(1);
	await transport.controller.dispose();
});

test("a paused subscription rejects cancellation or disconnection when resumed", async () => {
	for (const disconnect of [false, true]) {
		const transport = await fixture(undefined, "lease-id");
		const client = createClient<StreamingServices>(transport.controller);
		const lifetime = new AbortController();
		const iterator = client.lease(lifetime.signal)[Symbol.asyncIterator]();
		expect((await iterator.next()).value).toBe("lease-id");
		const reason = new Error("Synthetic paused cancellation");
		if (disconnect) transport.close();
		else lifetime.abort(reason);
		if (disconnect)
			await expect(iterator.next()).rejects.toBeInstanceOf(Closed);
		else await expect(iterator.next()).rejects.toBe(reason);
		expect(transport.controller.state.inc.size).toBe(0);
		await transport.controller.dispose();
	}
});
