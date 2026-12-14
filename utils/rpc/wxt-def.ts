import { untilAlive } from "~/utils/alive";
import { WXT_TRANSPORTATION_NAME } from "~/utils/constants";
import type { AllServices } from "~/utils/rpc";
import {
	Closed,
	createStateController,
	type StateController,
} from "~/utils/rpc/core";
import type { Client } from "~/utils/rpc/factory";
import { createClient } from "~/utils/rpc/factory";
import { createWxtClientTransportBuilder } from "~/utils/rpc/wxt";

const _getRpcClient = async () => {
	const builder = createWxtClientTransportBuilder(WXT_TRANSPORTATION_NAME);
	let current: StateController<unknown, unknown, unknown> | undefined;
	let pending: Promise<StateController<unknown, unknown, unknown>> | undefined;
	let initialized = false;
	const connection = () => {
		if (current) return Promise.resolve(current);
		pending ??= (async () => {
			if (initialized) await untilAlive();
			let instance: StateController<unknown, unknown, unknown> | undefined;
			let closed = false;
			instance = await createStateController(async () => {
				const transport = await builder();
				return {
					...transport,
					onClose(callback) {
						transport.onClose((reason, error) => {
							if (closed) return;
							closed = true;
							if (current === instance) current = undefined;
							callback(reason, error);
						});
					},
				};
			});
			if (closed) throw new Closed("Connection closed while opening");
			current = instance;
			initialized = true;
			return instance;
		})().finally(() => {
			pending = undefined;
		});
		return pending;
	};
	await connection();
	return createClient<AllServices>(connection);
};

export const waitRpc = async (): Promise<void> => {
	if (!window.rpc) {
		window.__ptRpcPending ??= _getRpcClient();
		try {
			window.rpc = await window.__ptRpcPending;
		} finally {
			window.__ptRpcPending = undefined;
		}
	}
};

declare global {
	interface Window {
		rpc: Client<AllServices>;
		__ptRpcPending?: Promise<Client<AllServices>>;
	}
}
