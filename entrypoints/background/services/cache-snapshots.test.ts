import { expect, test } from "bun:test";
import { createCacheSnapshots } from "./cache-snapshots";

const key = (value: number) => new Uint8Array([value]).buffer;

test("leases start empty and retain only actual evictions by binary key", async () => {
	const cache = createCacheSnapshots<string>();
	expect(cache.prepareEviction(key(1))).toBeUndefined();
	const lease = cache.capture(new AbortController().signal);
	const { value: id } = await lease.next();
	expect(cache.stats()).toEqual({ leases: 1, entries: 0 });
	cache.prepareEviction(key(1))?.("evicted");
	expect(cache.get(id, key(1))).toBe("evicted");
	expect(cache.get(id, key(2))).toBeUndefined();
	await lease.return(undefined);
	expect(cache.stats()).toEqual({ leases: 0, entries: 0 });
});

test("independent leases share evicted values and deletion affects only its key", async () => {
	const cache = createCacheSnapshots<string>();
	const first = cache.capture(new AbortController().signal);
	const second = cache.capture(new AbortController().signal);
	const a = (await first.next()).value;
	const b = (await second.next()).value;
	cache.prepareEviction(key(1))?.("first");
	cache.prepareEviction(key(2))?.("second");
	cache.delete(key(1));
	expect(cache.get(a, key(1))).toBeUndefined();
	expect(cache.get(b, key(1))).toBeUndefined();
	expect(cache.get(a, key(2))).toBe("second");
	await first.return(undefined);
	expect(cache.get(b, key(2))).toBe("second");
	await second.return(undefined);
	expect(cache.stats()).toEqual({ leases: 0, entries: 0 });
});

test("forced deletion invalidates a pending eviction but allows a later fresh value", async () => {
	const cache = createCacheSnapshots<string>();
	const lease = cache.capture(new AbortController().signal);
	const { value: id } = await lease.next();
	const pending = cache.prepareEviction(key(1));
	cache.delete(key(1));
	pending?.("stale");
	expect(cache.get(id, key(1))).toBeUndefined();
	cache.prepareEviction(key(1))?.("fresh");
	expect(cache.get(id, key(1))).toBe("fresh");
	await lease.return(undefined);
});

test("clearing invalidates both retained entries and pending eviction reads", async () => {
	const cache = createCacheSnapshots<string>();
	const lease = cache.capture(new AbortController().signal);
	const { value: id } = await lease.next();
	cache.prepareEviction(key(1))?.("cached");
	const pending = cache.prepareEviction(key(2));
	cache.clear();
	pending?.("stale");
	expect(cache.get(id, key(1))).toBeUndefined();
	expect(cache.get(id, key(2))).toBeUndefined();
	expect(cache.prepareEviction(key(3))).toBeUndefined();
	await lease.return(undefined);
});

test("RPC cancellation releases retained entries and invalidates late eviction reads", async () => {
	const cache = createCacheSnapshots<string>();
	const controller = new AbortController();
	const lease = cache.capture(controller.signal);
	const { value: id } = await lease.next();
	cache.prepareEviction(key(1))?.("cached");
	const pending = cache.prepareEviction(key(2));
	const completion = lease.next();
	controller.abort();
	pending?.("stale");
	expect(cache.get(id, key(1))).toBeUndefined();
	expect(cache.stats()).toEqual({ leases: 0, entries: 0 });
	expect((await completion).done).toBe(true);
	await expect(cache.capture(controller.signal).next()).rejects.toThrow();
});
