import { generateId } from "~/utils/rpc/core";
import type { SettingsSchema } from "./def";

export class SettingsUpdateError extends Error {
	constructor(readonly code: "invalid" | "stale") {
		super(code);
	}
}
export type SettingsPath = Array<string | { id: string }>;
export type SettingsPatch =
	| { op: "set"; path: SettingsPath; value: unknown }
	| { op: "unset"; path: SettingsPath }
	| { op: "add"; path: SettingsPath; value: { id: string } }
	| { op: "remove"; path: SettingsPath; id: string }
	| { op: "order"; path: SettingsPath; ids: string[] };

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);
const collection = (path: SettingsPath) =>
	(path.length === 1 && path[0] === "websiteRules") ||
	(path.length === 2 && path[0] === "webAdaptation" && path[1] === "rules") ||
	(path.length === 3 && path[0] === "prompts" && path[2] === "steps");

export function assignSettingsIds(settings: SettingsSchema): SettingsSchema {
	const assign = (items: Array<{ id?: string }>, generate: boolean) => {
		const seen = new Set<string>();
		for (const item of items) {
			if (!item.id && generate) item.id = generateId();
			if (!item.id || seen.has(item.id))
				throw new SettingsUpdateError("invalid");
			seen.add(item.id);
		}
	};
	assign(settings.websiteRules, true);
	for (const prompt of Object.values(settings.prompts))
		assign(prompt.steps, true);
	assign(settings.webAdaptation.rules, false);
	return settings;
}

export function diffSettings(
	before: unknown,
	after: unknown,
	path: SettingsPath = [],
): SettingsPatch[] {
	if (Object.is(before, after)) return [];
	if (Array.isArray(before) && Array.isArray(after) && collection(path)) {
		const oldItems = new Map(
			before.map((item: { id: string }) => [item.id, item]),
		);
		const newItems = new Map(
			after.map((item: { id: string }) => [item.id, item]),
		);
		const changes: SettingsPatch[] = [];
		for (const id of oldItems.keys())
			if (!newItems.has(id)) changes.push({ op: "remove", path, id });
		for (const [id, value] of newItems) {
			if (!id) throw new SettingsUpdateError("invalid");
			if (!oldItems.has(id))
				changes.push({ op: "add", path, value: structuredClone(value) });
			else
				changes.push(
					...diffSettings(oldItems.get(id), value, [...path, { id }]),
				);
		}
		const oldOrder = [...oldItems.keys()].filter((id) => newItems.has(id));
		const newOrder = [...newItems.keys()].filter((id) => oldItems.has(id));
		if (JSON.stringify(oldOrder) !== JSON.stringify(newOrder))
			changes.push({ op: "order", path, ids: [...newItems.keys()] });
		return changes;
	}
	if (record(before) && record(after)) {
		return [
			...new Set([...Object.keys(before), ...Object.keys(after)]),
		].flatMap((key) => diffSettings(before[key], after[key], [...path, key]));
	}
	if (JSON.stringify(before) === JSON.stringify(after)) return [];
	return after === undefined
		? [{ op: "unset", path }]
		: [{ op: "set", path, value: structuredClone(after) }];
}

export function applySettingsPatches(
	settings: SettingsSchema,
	patches: SettingsPatch[],
): SettingsSchema {
	const next = structuredClone(settings);
	const read = (path: SettingsPath): unknown => {
		let value: unknown = next;
		for (const segment of path) {
			if (typeof segment === "string") {
				if (!record(value) || !Object.hasOwn(value, segment))
					throw new SettingsUpdateError("stale");
				value = value[segment];
			} else {
				if (!Array.isArray(value) || typeof segment?.id !== "string")
					throw new SettingsUpdateError("invalid");
				value = value.find((item: { id?: string }) => item.id === segment.id);
				if (value === undefined) throw new SettingsUpdateError("stale");
			}
		}
		return value;
	};
	for (const patch of patches) {
		if (!Array.isArray(patch.path) || !patch.path.length)
			throw new SettingsUpdateError("invalid");
		if (patch.op === "add" || patch.op === "remove" || patch.op === "order") {
			if (!collection(patch.path)) throw new SettingsUpdateError("invalid");
			const items = read(patch.path);
			if (!Array.isArray(items)) throw new SettingsUpdateError("invalid");
			if (patch.op === "add") {
				if (!record(patch.value) || typeof patch.value.id !== "string")
					throw new SettingsUpdateError("invalid");
				// An acknowledged add can still be present in the local pending view.
				if (!items.some((item: { id?: string }) => item.id === patch.value.id))
					items.push(structuredClone(patch.value));
			} else if (patch.op === "remove") {
				const index = items.findIndex(
					(item: { id?: string }) => item.id === patch.id,
				);
				if (index !== -1) items.splice(index, 1);
			} else {
				if (
					!Array.isArray(patch.ids) ||
					patch.ids.some((id) => typeof id !== "string") ||
					new Set(patch.ids).size !== patch.ids.length
				)
					throw new SettingsUpdateError("invalid");
				const ordered = patch.ids.flatMap((id) =>
					items.filter((item: { id?: string }) => item.id === id),
				);
				items.splice(
					0,
					items.length,
					...ordered,
					...items.filter(
						(item: { id: string }) => !patch.ids.includes(item.id),
					),
				);
			}
			continue;
		}
		if (patch.op !== "set" && patch.op !== "unset")
			throw new SettingsUpdateError("invalid");
		let parent: unknown = next;
		for (let index = 0; index < patch.path.length - 1; index++) {
			const segment = patch.path[index];
			if (typeof segment === "string") {
				if (!record(parent)) throw new SettingsUpdateError("invalid");
				if (!Object.hasOwn(parent, segment) || parent[segment] === undefined) {
					const existingItem =
						(index === 1 &&
							(patch.path[0] === "services" || patch.path[0] === "prompts")) ||
						(index === 3 &&
							patch.path[0] === "services" &&
							patch.path[2] === "models");
					if (existingItem) throw new SettingsUpdateError("stale");
					if (patch.op === "unset") {
						parent = undefined;
						break;
					}
					Object.defineProperty(parent, segment, {
						value: {},
						enumerable: true,
						writable: true,
						configurable: true,
					});
				}
				parent = parent[segment];
			} else {
				if (!Array.isArray(parent) || typeof segment?.id !== "string")
					throw new SettingsUpdateError("invalid");
				parent = parent.find((item: { id?: string }) => item.id === segment.id);
				if (parent === undefined) throw new SettingsUpdateError("stale");
			}
		}
		if (parent === undefined && patch.op === "unset") continue;
		const key = patch.path.at(-1);
		if (!record(parent) || typeof key !== "string")
			throw new SettingsUpdateError("invalid");
		if (patch.op === "unset") delete parent[key];
		else
			Object.defineProperty(parent, key, {
				value: structuredClone(patch.value),
				enumerable: true,
				writable: true,
				configurable: true,
			});
	}
	return next;
}
