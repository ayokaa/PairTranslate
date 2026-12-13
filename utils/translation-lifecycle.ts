import { onCleanup } from "solid-js";

type Lifecycle = {
	sections: number;
	detached: number;
	batches: number;
	emptyBatches: number;
	pending: number;
	running: number;
	misses: number;
	retainedMembers: number;
};
const reports = new Map<symbol, () => Lifecycle>();
export function reportTranslationLifecycle(report: () => Lifecycle) {
	const key = Symbol();
	reports.set(key, report);
	onCleanup(() => {
		reports.delete(key);
	});
}
export function getTranslationLifecycle(): Lifecycle {
	const total: Lifecycle = {
		sections: 0,
		detached: 0,
		batches: 0,
		emptyBatches: 0,
		pending: 0,
		running: 0,
		misses: 0,
		retainedMembers: 0,
	};
	for (const report of reports.values()) {
		const values = report();
		for (const key of Object.keys(total) as (keyof Lifecycle)[])
			total[key] += values[key];
	}
	return total;
}
