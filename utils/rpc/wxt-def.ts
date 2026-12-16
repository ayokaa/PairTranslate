import { WXT_TRANSPORTATION_NAME } from "~/utils/constants";
import type { AllServices } from "~/utils/rpc";
import type { Client } from "~/utils/rpc/factory";
import { createWxtRpcClient } from "~/utils/rpc/wxt";

export const waitRpc = async (): Promise<void> => {
	if (!window.rpc) {
		window.rpc = createWxtRpcClient<AllServices>(WXT_TRANSPORTATION_NAME);
	}
};

declare global {
	interface Window {
		rpc: Client<AllServices>;
		__ptRpcPending?: Promise<Client<AllServices>>;
	}
}
