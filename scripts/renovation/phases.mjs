import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	calls,
	configure,
	installModel,
	launch,
	save,
	translate,
	watchTranslations,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) =>
	args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const count = Number(option("--count", "1000"));
const capacity = Number(option("--capacity", "3000"));
const seedCount = Number(option("--seed-count", "1000"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/memory-phases"),
);
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const result = {
	count,
	capacity,
	seedCount,
	extension,
	instrumented: true,
	phases: {},
	errors: [],
};
const browser = await launch(extension);
const root = await browser.context.browser().newBrowserCDPSession();
result.browser = browser.context.browser().version();
const { targetInfos } = await root.send("Target.getTargets");
const target = targetInfos.find(
	(target) =>
		target.type === "service_worker" && target.url === browser.worker.url(),
);
assert.ok(target);
const { sessionId } = await root.send("Target.attachToTarget", {
	targetId: target.targetId,
	flatten: false,
});
let nextId = 0;
const pending = new Map();
const listeners = new Map();
root.on("Target.receivedMessageFromTarget", (event) => {
	if (event.sessionId !== sessionId) return;
	const message = JSON.parse(event.message);
	if (message.id) {
		const entry = pending.get(message.id);
		if (!entry) return;
		pending.delete(message.id);
		if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
		else entry.resolve(message.result);
	} else
		for (const listener of listeners.get(message.method) ?? [])
			listener(message.params);
});
const workerSend = async (method, params = {}) => {
	const id = ++nextId;
	const response = Promise.withResolvers();
	pending.set(id, response);
	await root.send("Target.sendMessageToTarget", {
		sessionId,
		message: JSON.stringify({ id, method, params }),
	});
	return response.promise;
};

async function processIds() {
	const events = [];
	const collect = ({ value }) => events.push(...value);
	root.on("Tracing.dataCollected", collect);
	const done = new Promise((resolve) =>
		root.once("Tracing.tracingComplete", resolve),
	);
	await root.send("Tracing.start", {
		categories: "devtools.timeline",
		transferMode: "ReportEvents",
	});
	await browser.page.evaluate(() => console.timeStamp("PT_MEMORY_PAGE"));
	await browser.worker.evaluate(() =>
		console.timeStamp("PT_MEMORY_BACKGROUND"),
	);
	await root.send("Tracing.end");
	await done;
	root.off("Tracing.dataCollected", collect);
	const pid = (marker) =>
		events.find((event) => JSON.stringify(event.args).includes(marker))?.pid;
	return {
		page: pid("PT_MEMORY_PAGE"),
		background: pid("PT_MEMORY_BACKGROUND"),
	};
}

let pids;
async function memory() {
	const [page, background, dom, processes] = await Promise.all([
		browser.session.send("Runtime.getHeapUsage"),
		workerSend("Runtime.getHeapUsage"),
		browser.session.send("Memory.getDOMCounters"),
		root.send("SystemInfo.getProcessInfo"),
	]);
	const rss = {};
	for (const process of processes.processInfo.filter(
		(process) => process.type === "renderer",
	)) {
		try {
			rss[process.id] =
				Number(
					(await readFile(`/proc/${process.id}/status`, "utf8")).match(
						/VmRSS:\s+(\d+)/,
					)?.[1] ?? 0,
				) * 1024;
		} catch {
			/* A renderer can exit between samples. */
		}
	}
	return {
		page,
		background,
		dom,
		rss: {
			page: rss[pids?.page],
			background: rss[pids?.background],
			allRenderers: Object.values(rss).reduce((sum, value) => sum + value, 0),
		},
		pids,
	};
}
async function checkpoint(name) {
	pids = await processIds();
	result.phases[name] = await memory();
	await save(out, "results.json", result);
	console.log(JSON.stringify({ phase: name, ...result.phases[name] }));
}
async function gc() {
	await browser.session.send("HeapProfiler.collectGarbage");
	await workerSend("HeapProfiler.collectGarbage");
}

// Read all graph edges, including weak-edge classification. Retained data is
// measured by removing the protected-value maps from the strong root graph.
function exclusiveBytes(heap, excludedIds) {
	const meta = heap.snapshot.meta;
	const nf = meta.node_fields,
		ef = meta.edge_fields,
		width = nf.length,
		edgeWidth = ef.length;
	const edgeCount = nf.indexOf("edge_count"),
		id = nf.indexOf("id"),
		size = nf.indexOf("self_size");
	const to = ef.indexOf("to_node"),
		type = ef.indexOf("type");
	const weak = meta.edge_types[type].indexOf("weak");
	const total = heap.nodes.length / width;
	const starts = new Uint32Array(total + 1);
	const excluded = new Set();
	for (let node = 0; node < total; node++) {
		starts[node + 1] =
			starts[node] + heap.nodes[node * width + edgeCount] * edgeWidth;
		if (excludedIds.has(String(heap.nodes[node * width + id])))
			excluded.add(node);
	}
	const reachable = (skip) => {
		const seen = new Uint8Array(total),
			queue = new Uint32Array(total);
		let read = 0,
			end = 1;
		seen[0] = 1;
		while (read < end) {
			const node = queue[read++];
			for (
				let edge = starts[node];
				edge < starts[node + 1];
				edge += edgeWidth
			) {
				if (heap.edges[edge + type] === weak) continue;
				const next = heap.edges[edge + to] / width;
				if (seen[next] || skip.has(next)) continue;
				seen[next] = 1;
				queue[end++] = next;
			}
		}
		return seen;
	};
	const all = reachable(new Set()),
		without = reachable(excluded);
	let bytes = 0;
	for (let node = 0; node < total; node++)
		if (all[node] && !without[node]) bytes += heap.nodes[node * width + size];
	return bytes;
}

async function protection(name) {
	const chunks = [];
	listeners.set("HeapProfiler.addHeapSnapshotChunk", [
		(event) => chunks.push(event.chunk),
	]);
	await workerSend("HeapProfiler.enable");
	await workerSend("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
	listeners.delete("HeapProfiler.addHeapSnapshotChunk");
	const heap = JSON.parse(chunks.join(""));
	const meta = heap.snapshot.meta,
		nf = meta.node_fields,
		ef = meta.edge_fields;
	const width = nf.length,
		ew = ef.length,
		type = nf.indexOf("type"),
		id = nf.indexOf("id"),
		count = nf.indexOf("edge_count");
	const et = ef.indexOf("type"),
		en = ef.indexOf("name_or_index"),
		names = meta.edge_types[et],
		nt = meta.node_types[type];
	let edge = 0,
		helper;
	for (let node = 0; node < heap.nodes.length; node += width) {
		const end = edge + heap.nodes[node + count] * ew;
		if (nt[heap.nodes[node + type]] === "object") {
			const properties = new Set();
			for (let offset = edge; offset < end; offset += ew)
				if (names[heap.edges[offset + et]] === "property")
					properties.add(heap.strings[heap.edges[offset + en]]);
			if (
				["capture", "get", "delete", "clear"].every((property) =>
					properties.has(property),
				)
			) {
				helper = String(heap.nodes[node + id]);
				break;
			}
		}
		edge = end;
	}
	assert.ok(
		helper,
		"Cache protection helper must be present in the worker heap",
	);
	const group = "pt-memory-protection";
	try {
		const object = await workerSend("HeapProfiler.getObjectByHeapObjectId", {
			objectId: helper,
			objectGroup: group,
		});
		const props = await workerSend("Runtime.getProperties", {
			objectId: object.result.objectId,
			ownProperties: true,
		});
		const get = props.result.find((property) => property.name === "get").value;
		const internals = await workerSend("Runtime.getProperties", {
			objectId: get.objectId,
		});
		const scopes = internals.internalProperties.find(
			(property) => property.name === "[[Scopes]]",
		).value;
		const scopeList = await workerSend("Runtime.getProperties", {
			objectId: scopes.objectId,
			ownProperties: true,
		});
		let active;
		for (const scope of scopeList.result.filter((property) =>
			/^\d+$/.test(property.name),
		)) {
			const values = await workerSend("Runtime.getProperties", {
				objectId: scope.value.objectId,
				ownProperties: true,
			});
			active = values.result.find(
				(property) => property.value?.subtype === "map",
			)?.value;
			if (active) break;
		}
		assert.ok(
			active,
			"Protection leases must be identifiable in function scopes",
		);
		const stats = await workerSend("Runtime.callFunctionOn", {
			objectId: active.objectId,
			functionDeclaration:
				"function(){return {leases:this.size,entries:Array.from(this.values()).reduce((n,s)=>n+s.values.size,0)}}",
			returnByValue: true,
		});
		assert.equal(typeof stats.result.value?.entries, "number");
		const maps = await workerSend("Runtime.callFunctionOn", {
			objectId: active.objectId,
			functionDeclaration:
				"function(){return Array.from(this.values()).flatMap(s=>[s.values,s.pending].filter(v=>v instanceof Map))}",
			objectGroup: group,
		});
		const list = await workerSend("Runtime.getProperties", {
			objectId: maps.result.objectId,
			ownProperties: true,
		});
		const mapIds = new Set();
		for (const item of list.result.filter((property) =>
			/^\d+$/.test(property.name),
		)) {
			const entry = await workerSend("HeapProfiler.getHeapObjectId", {
				objectId: item.value.objectId,
			});
			mapIds.add(entry.heapSnapshotObjectId);
		}
		assert.ok(
			!mapIds.has("0"),
			"Protected maps must exist in the heap snapshot",
		);
		const value = {
			...stats.result.value,
			exclusiveDataBytes: exclusiveBytes(heap, mapIds),
			measurement:
				"strong-root graph excluding protected value and pending-read maps; shared data remains reachable",
		};
		result.protection ??= {};
		result.protection[name] = value;
		await save(out, "results.json", result);
		console.log(JSON.stringify({ protection: name, ...value }));
	} finally {
		await workerSend("Runtime.releaseObjectGroup", { objectGroup: group });
	}
}

try {
	await installModel(browser);
	await configure(browser, {
		translate: { translateFullPage: true },
		queue: { cacheSize: capacity },
	});
	if (args.includes("--cost")) {
		// Let one four-request wave write its results, then hold every later
		// model response. The protected maps must remain unchanged while the
		// heap snapshot and its object IDs are inspected over several CDP calls.
		await browser.worker.evaluate(
			(firstHeldId) => {
				const fetch = globalThis.fetch.bind(globalThis);
				const waiting = new Set();
				let holding = true;
				globalThis.fixtureCostHeld = 0;
				globalThis.fixtureCostRelease = () => {
					holding = false;
					for (const resume of waiting) resume();
				};
				globalThis.fetch = async (input, init) => {
					const request = new Request(input, init);
					if (!request.url.startsWith("https://model.test/"))
						return fetch(input, init);
					const payload = JSON.parse(await request.clone().text());
					const held = payload.messages.some((message) =>
						Array.from(
							message.content.matchAll(/Article (\d+) contains/g),
						).some((match) => Number(match[1]) >= firstHeldId),
					);
					if (holding && held) {
						await new Promise((resolve) => {
							waiting.add(resolve);
							globalThis.fixtureCostHeld = waiting.size;
						});
					}
					return fetch(request);
				};
			},
			seedCount + 4 * 8,
		);
		// Install the gate before warming the model: SDK clients keep the
		// fetch implementation selected when their cached client is created.
		await translate(browser, seedCount, 0);
		console.log(JSON.stringify({ phase: "seed-complete", count, seedCount }));
		await browser.page.goto(
			`https://article.test/article?count=${count}&start=${seedCount}`,
		);
		await browser.page.waitForFunction(() =>
			document.querySelector("[data-pt-container]"),
		);
		await watchTranslations(
			browser.page,
			Array.from({ length: count }, (_, index) => seedCount + index),
		);
		await browser.page.keyboard.press("Alt+t");
		let previousHeld = -1;
		while (
			(await browser.worker.evaluate(() => globalThis.fixtureCostHeld)) < 4
		) {
			const state = await browser.worker.evaluate(() => ({
				held: globalThis.fixtureCostHeld,
				calls: globalThis.fixtureCalls.length,
			}));
			if (state.held !== previousHeld) {
				previousHeld = state.held;
				console.log(
					JSON.stringify({ phase: "waiting-for-model-gate", ...state }),
				);
			}
			assert.deepEqual(browser.errors, []);
			await browser.page.waitForTimeout(10);
		}
		await protection("model-gated");
		if (capacity >= seedCount + count)
			assert.equal(
				result.protection["model-gated"].entries,
				0,
				"A cache miss without eviction must not copy unrelated cache values",
			);
		await browser.worker.evaluate(() => globalThis.fixtureCostRelease());
		await browser.page.waitForFunction(() => globalThis.fixtureTiming.all > 0);
		await protection("cold-complete");
		assert.equal(result.protection["cold-complete"].leases, 0);
		assert.equal(result.protection["cold-complete"].entries, 0);
		assert.equal(result.protection["cold-complete"].exclusiveDataBytes, 0);
	} else {
		await checkpoint("initialized");
		await translate(browser, seedCount, 0);
		await browser.page.goto(
			`https://article.test/article?count=${count}&start=${seedCount}`,
		);
		await browser.page.waitForTimeout(500);
		await checkpoint("source-loaded");
		await gc();
		await checkpoint("source-after-gc");
		const baseline = result.phases["source-after-gc"];
		const samples = [];
		let polling = true;
		const poll = (async () => {
			while (polling) {
				samples.push(await memory());
				await browser.page.waitForTimeout(100);
			}
		})();
		await watchTranslations(
			browser.page,
			Array.from({ length: count }, (_, index) => seedCount + index),
		);
		const before = (await calls(browser)).calls.length;
		await browser.page.keyboard.press("Alt+t");
		await browser.page.waitForFunction(() => globalThis.fixtureTiming.all > 0);
		assert.equal(
			(await calls(browser)).calls.length - before,
			Math.ceil(count / 8),
		);
		polling = false;
		await poll;
		result.coldPeak = {
			pageHeapDelta:
				Math.max(...samples.map((sample) => sample.page.usedSize)) -
				baseline.page.usedSize,
			backgroundHeapDelta:
				Math.max(...samples.map((sample) => sample.background.usedSize)) -
				baseline.background.usedSize,
			rendererRSSDelta:
				Math.max(...samples.map((sample) => sample.rss.allRenderers)) -
				baseline.rss.allRenderers,
			samples,
		};
		await checkpoint("cold-translated");
		const after = (await calls(browser)).calls.length;
		await translate(browser, count, seedCount);
		assert.equal((await calls(browser)).calls.length, after);
		await checkpoint("hot-translated");
		await browser.page.keyboard.press("Alt+t");
		await browser.page.waitForFunction(
			() => !document.querySelector("[data-pt-translation-text]"),
		);
		await checkpoint("translation-closed");
		await gc();
		await checkpoint("after-gc");
	}
	assert.deepEqual((await calls(browser)).unexpected, []);
} catch (error) {
	result.errors.push(error.stack);
} finally {
	result.browserErrors = browser.errors;
	await save(out, "results.json", result);
	await browser.context.close();
}
if (result.errors.length) process.exitCode = 1;
