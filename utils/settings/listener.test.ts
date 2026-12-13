import { afterEach, expect, mock, test } from "bun:test";
import { STORAGE_KEYS } from "~/utils/constants";
import type { SettingsSchema } from "./def";

const reads: ((value: Record<string, unknown>) => void)[] = [];
const listeners = new Set<
	(changes: Record<string, { newValue: unknown }>, area: string) => void
>();
mock.module("#imports", () => ({
	browser: {
		storage: {
			local: {
				get: (
					_keys: string[],
					callback: (value: Record<string, unknown>) => void,
				) => {
					reads.push(callback);
				},
			},
			onChanged: {
				addListener: (
					listener: (
						changes: Record<string, { newValue: unknown }>,
						area: string,
					) => void,
				) => {
					listeners.add(listener);
				},
				removeListener: (
					listener: (
						changes: Record<string, { newValue: unknown }>,
						area: string,
					) => void,
				) => {
					listeners.delete(listener);
				},
			},
		},
	},
}));
const { listenSettings } = await import("./helper");
const settings = (enabled: boolean) =>
	({ basic: { enabled } }) as SettingsSchema;
afterEach(() => {
	reads.length = 0;
	listeners.clear();
});

test("a storage change wins over an older pending initial read", () => {
	const seen: boolean[] = [];
	const stop = listenSettings((value) => {
		seen.push(value.basic.enabled);
	});
	for (const listener of listeners)
		listener(
			{ [STORAGE_KEYS.settings]: { newValue: settings(false) } },
			"local",
		);
	reads.pop()?.({ [STORAGE_KEYS.settings]: settings(true) });
	expect(seen).toEqual([false]);
	stop();
});

test("an unrelated storage change does not suppress settings initialization", () => {
	const seen: boolean[] = [];
	const stop = listenSettings((value) => {
		seen.push(value.basic.enabled);
	});
	for (const listener of listeners)
		listener({ [STORAGE_KEYS.pageState]: { newValue: {} } }, "local");
	reads.pop()?.({ [STORAGE_KEYS.settings]: settings(true) });
	expect(seen).toEqual([true]);
	stop();
});

test("disposing a settings listener cancels its pending initial notification", () => {
	const seen: boolean[] = [];
	const stop = listenSettings((value) => {
		seen.push(value.basic.enabled);
	});
	stop();
	reads.pop()?.({ [STORAGE_KEYS.settings]: settings(true) });
	expect(seen).toEqual([]);
});
