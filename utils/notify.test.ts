import { expect, test } from "bun:test";
import { createNotifier } from "./notify";

test("waiting consumers still receive the original notification error", async () => {
	const notifier = createNotifier<string, Error>();
	const reason = new Error("Synthetic notification failure");
	const waiting = notifier.wait();
	notifier.throw(reason);
	await expect(waiting).rejects.toBe(reason);
	const next = notifier.wait();
	notifier.notify("ready");
	expect(await next).toBe("ready");
});

test("rejecting between waits does not emit an unhandled rejection", async () => {
	const notifier = createNotifier<string, Error>();
	notifier.throw(new Error("Synthetic idle cancellation"));
	await new Promise((resolve) => setTimeout(resolve, 0));
	const next = notifier.wait();
	notifier.notify("ready");
	expect(await next).toBe("ready");
});
