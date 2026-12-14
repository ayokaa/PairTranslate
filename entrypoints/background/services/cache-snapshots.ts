const keyId = (key: ArrayBuffer) => Array.from(new Uint8Array(key)).join(",");

// A lease retains only entries actually evicted while its scan is active.
// It contains values and keys, never DOM nodes, and dies with its RPC request.
export function createCacheSnapshots<T>() {
	const active = new Map<
		string,
		{
			values: Map<string, T>;
			pending: Map<string, object>;
			discarded: boolean;
		}
	>();
	return {
		async *capture(signal: AbortSignal): AsyncGenerator<string> {
			signal.throwIfAborted();
			const id = crypto.randomUUID();
			const snapshot = {
				values: new Map<string, T>(),
				pending: new Map<string, object>(),
				discarded: false,
			};
			active.set(id, snapshot);
			const aborted = Promise.withResolvers<void>();
			const release = () => {
				snapshot.discarded = true;
				snapshot.values.clear();
				snapshot.pending.clear();
				active.delete(id);
				aborted.resolve();
			};
			signal.addEventListener("abort", release, { once: true });
			try {
				yield id;
				await aborted.promise;
			} finally {
				signal.removeEventListener("abort", release);
				release();
			}
		},
		prepareEviction(key: ArrayBuffer): ((value: T) => void) | undefined {
			const snapshots = Array.from(active.values()).filter(
				(snapshot) => !snapshot.discarded,
			);
			if (!snapshots.length) return;
			const encoded = keyId(key);
			const reservations = snapshots.map((snapshot) => {
				const token = {};
				snapshot.pending.set(encoded, token);
				return { snapshot, token };
			});
			return (value) => {
				for (const { snapshot, token } of reservations) {
					// Deletion, clearing or cancellation invalidates pending reads.
					if (snapshot.pending.get(encoded) !== token) continue;
					snapshot.pending.delete(encoded);
					snapshot.values.set(encoded, value);
				}
			};
		},
		get(id: string | undefined, key: ArrayBuffer): T | undefined {
			return id ? active.get(id)?.values.get(keyId(key)) : undefined;
		},
		delete(key: ArrayBuffer) {
			const encoded = keyId(key);
			for (const snapshot of active.values()) {
				snapshot.values.delete(encoded);
				snapshot.pending.delete(encoded);
			}
		},
		clear() {
			for (const snapshot of active.values()) {
				snapshot.discarded = true;
				snapshot.values.clear();
				snapshot.pending.clear();
			}
		},
		stats: () => ({
			leases: active.size,
			entries: Array.from(active.values()).reduce(
				(sum, snapshot) => sum + snapshot.values.size,
				0,
			),
		}),
	};
}
