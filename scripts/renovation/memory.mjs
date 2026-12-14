import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	calls,
	configure,
	installModel,
	launch,
	metrics,
	pageMessage,
	save,
	translate,
} from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const extension = resolve(option("--extension", ".output/chrome-mv3"));
const out = resolve(
	option("--out", "docs/verification/renovation-independent/memory"),
);
const rounds = Number(option("--rounds", "5"));
const replacements = Number(option("--replacements", "125"));
const legacy = args.includes("--legacy");
const result = {
	extension,
	rounds,
	replacements,
	legacy,
	modes: {},
	errors: [],
	knownFailures: [],
};
await save(out, "results.json", result);

async function snapshot(browser, name) {
	const chunks = [];
	const capture = ({ chunk }) => chunks.push(chunk);
	await browser.session.send("HeapProfiler.enable");
	browser.session.on("HeapProfiler.addHeapSnapshotChunk", capture);
	await browser.session.send("HeapProfiler.takeHeapSnapshot", {
		reportProgress: false,
	});
	browser.session.off("HeapProfiler.addHeapSnapshotChunk", capture);
	const text = chunks.join("");
	await writeFile(resolve(out, `${name}.heapsnapshot`), text);
	const heap = JSON.parse(text);
	const fields = heap.snapshot.meta.node_fields;
	const width = fields.length;
	const type = fields.indexOf("type"),
		label = fields.indexOf("name"),
		id = fields.indexOf("id"),
		edgeCount = fields.indexOf("edge_count");
	const edgeFields = heap.snapshot.meta.edge_fields;
	const edgeWidth = edgeFields.length;
	const target = edgeFields.indexOf("to_node");
	const nodeTypes = heap.snapshot.meta.node_types[type];
	const liveSources = await browser.page.evaluate(() =>
		Array.from(document.querySelectorAll("p[data-source]"), (node) =>
			node.getAttribute("data-source"),
		),
	);
	assert.deepEqual(liveSources, ["1"]);
	const live = new Set(liveSources);
	const checked = [],
		unavailable = [],
		nativeSources = [];
	const paragraphObjects = [];
	let edgeOffset = 0;
	for (let offset = 0; offset < heap.nodes.length; offset += width) {
		const start = edgeOffset;
		edgeOffset += heap.nodes[offset + edgeCount] * edgeWidth;
		if (nodeTypes[heap.nodes[offset + type]] === "native") {
			const source = heap.strings[heap.nodes[offset + label]].match(
				/<p\b[^>]*\bdata-source="([^"]+)"/,
			);
			if (source) nativeSources.push(source[1]);
		}
		if (
			nodeTypes[heap.nodes[offset + type]] !== "object" ||
			heap.strings[heap.nodes[offset + label]] !== "HTMLParagraphElement"
		)
			continue;
		let source;
		for (let edge = start; edge < edgeOffset; edge += edgeWidth) {
			const node = heap.edges[edge + target];
			if (nodeTypes[heap.nodes[node + type]] !== "native") continue;
			source = heap.strings[heap.nodes[node + label]].match(
				/<p\b[^>]*\bdata-source="([^"]+)"/,
			)?.[1];
			if (source) break;
		}
		if (source && !live.has(source))
			checked.push({
				source,
				connected: false,
				heapId: heap.nodes[offset + id],
				method: "native-edge-and-live-dom",
			});
		else paragraphObjects.push(offset);
	}
	// Inspect every native node and wrapper edge. Only the live control and
	// wrappers without an identifiable native edge need a runtime lookup.
	// All source IDs are unique, and only source 1 remains in the live DOM.
	await Promise.all(
		paragraphObjects.map(async (offset) => {
			try {
				const object = await browser.session.send(
					"HeapProfiler.getObjectByHeapObjectId",
					{ objectId: String(heap.nodes[offset + id]) },
				);
				if (!object.result.objectId) return;
				try {
					const value = await browser.session.send("Runtime.callFunctionOn", {
						objectId: object.result.objectId,
						functionDeclaration:
							"function(){try{return {source:this.getAttribute('data-source'),connected:this.isConnected}}catch{return {prototype:true}}}",
						returnByValue: true,
					});
					if (value.result.value?.source)
						checked.push({
							...value.result.value,
							heapId: heap.nodes[offset + id],
							method: "runtime-object",
						});
				} finally {
					await browser.session.send("Runtime.releaseObject", {
						objectId: object.result.objectId,
					});
				}
			} catch {
				unavailable.push(heap.nodes[offset + id]);
			}
		}),
	);
	checked.sort((a, b) => a.heapId - b.heapId);
	await writeFile(
		resolve(out, `${name}-sources.json`),
		JSON.stringify({ checked, unavailable, nativeSources }, null, 2),
	);
	assert.ok(
		checked.some(
			(paragraph) => paragraph.source === "1" && paragraph.connected,
		),
		"Heap inspection must identify the live control paragraph",
	);
	if (!legacy)
		assert.deepEqual(
			checked.filter((paragraph) => !paragraph.connected),
			[],
			"No removed source paragraph may be retained",
		);
	assert.ok(
		nativeSources.includes("1"),
		"Native heap must retain the live control",
	);
	assert.equal(nativeSources.filter((source) => source === "1").length, 1);
	if (!legacy)
		assert.deepEqual(
			nativeSources.filter((source) => source !== "1"),
			[],
			"No removed native source paragraph may be retained",
		);
	if (
		legacy &&
		(checked.some((paragraph) => !paragraph.connected) ||
			nativeSources.some((source) => source !== "1"))
	)
		result.knownFailures.push({
			name: "removed-source-retained",
			snapshot: name,
			removedWrappers: checked.filter((paragraph) => !paragraph.connected)
				.length,
			removedNativeSources: nativeSources.filter((source) => source !== "1")
				.length,
		});
	return {
		checkedSources: checked,
		nativeSources,
		unavailableParagraphObjects: unavailable.length,
	};
}

for (const fullPage of [false, true]) {
	const mode = fullPage ? "full" : "visible";
	const browser = await launch(extension);
	result.browser = browser.context.browser().version();
	const raw = [];
	let polling = false;
	let peak = 0;
	let peakRSS = 0;
	let pendingPoll;
	const browserSession = await browser.context.browser().newBrowserCDPSession();
	const poll = async () => {
		while (polling) {
			peak = Math.max(peak, (await metrics(browser)).JSHeapUsedSize);
			const processes = await browserSession.send("SystemInfo.getProcessInfo");
			let rss = 0;
			for (const process of processes.processInfo.filter(
				(process) => process.type === "renderer",
			)) {
				try {
					rss +=
						Number(
							(await readFile(`/proc/${process.id}/status`, "utf8")).match(
								/VmRSS:\s+(\d+)/,
							)?.[1] ?? 0,
						) * 1024;
				} catch {
					/* A renderer may exit between samples. */
				}
			}
			peakRSS = Math.max(peakRSS, rss);
			await new Promise((done) => setTimeout(done, 100));
		}
	};
	try {
		await installModel(browser);
		await configure(browser, { translate: { translateFullPage: fullPage } });
		await translate(browser, 9, 1);
		await browser.page.evaluate(() => {
			for (const paragraph of document.querySelectorAll("p[data-source]"))
				if (paragraph.dataset.source !== "1") paragraph.remove();
			const activity = document.createElement("section");
			activity.id = "activity";
			document.body.appendChild(activity);
		});
		let requestCount = (await calls(browser)).calls.length;
		// Warm up one complete replacement round before recording the five
		// measured rounds, including cache eviction and JIT compilation.
		for (let round = -1; round < rounds; round++) {
			peak = 0;
			peakRSS = 0;
			polling = true;
			pendingPoll = poll();
			for (let iteration = 0; iteration < replacements; iteration++) {
				const start = 100 + (round + 1) * replacements * 8 + iteration * 8;
				await browser.page.evaluate((start) => {
					document.querySelector("#activity").innerHTML = Array.from(
						{ length: 8 },
						(_, i) =>
							`<p data-source="${start + i}">Article ${start + i} contains a short paragraph for the translation benchmark.</p>`,
					).join("");
				}, start);
				await browser.page.waitForFunction(
					(start) =>
						Array.from(
							{ length: 8 },
							(_, i) =>
								document.querySelector(
									`#activity p[data-source="${start + i}"] [data-pt-translation-text]`,
								)?.textContent === `译文 ${start + i}`,
						).every(Boolean),
					start,
					{ timeout: 15000 },
				);
				const actual = (await calls(browser)).calls.length;
				if (legacy) {
					assert.ok(actual > requestCount);
					if (actual !== requestCount + 1)
						result.knownFailures.push({
							name: "extra-model-call",
							mode,
							round,
							iteration,
							actual: actual - requestCount,
						});
					requestCount = actual;
					assert.equal(await browser.page.locator("p[data-source]").count(), 9);
				} else {
					assert.equal(
						actual,
						++requestCount,
						"Each replacement must translate exactly its eight new paragraphs once",
					);
					const state = await pageMessage(browser, { action: "inspect" });
					assert.equal(state.detached, 0);
					assert.equal(state.emptyBatches, 0);
					assert.equal(state.sections, 9);
					assert.equal(state.retainedMembers, 9);
				}
			}
			await browser.page.evaluate(() => {
				document.querySelector("#activity").innerHTML = "";
			});
			let state;
			if (legacy) {
				state = {
					sections: await browser.page.locator("p[data-source]").count(),
					inspection: "unavailable in original",
				};
				assert.equal(state.sections, 1);
			} else {
				for (;;) {
					state = await pageMessage(browser, { action: "inspect" });
					if (state.sections === 1 && state.batches === 1) break;
					await browser.page.waitForTimeout(10);
				}
				assert.equal(state.detached, 0);
				assert.equal(state.emptyBatches, 0);
				assert.equal(state.retainedMembers, 1);
				assert.equal(state.pending, 0);
				assert.equal(state.running, 0);
			}
			// Observe the same late-work window on both builds before collecting.
			await browser.page.waitForTimeout(1500);
			const model = await calls(browser);
			assert.deepEqual(model.unexpected, []);
			const activeRPC = model.active;
			if (!legacy) {
				assert.deepEqual(
					activeRPC,
					[],
					"Completed scans must release cache protection and active subscriptions",
				);
				assert.deepEqual(
					browser.errors,
					[],
					"No unhandled page errors may accumulate",
				);
			}
			await browser.session.send("HeapProfiler.collectGarbage");
			const heap = (await metrics(browser)).JSHeapUsedSize;
			polling = false;
			await pendingPoll;
			if (round < 0) continue;
			const entry = {
				activeRPC,
				round,
				state,
				peakHeap: peak,
				peakRendererRSS: peakRSS,
				retainedHeap: heap,
				dom: await browser.session.send("Memory.getDOMCounters"),
				requests: requestCount,
				browserErrors: browser.errors,
			};
			raw.push(entry);
			result.modes[mode] = raw;
			await save(out, "results.json", result);
			if (round === 0 || round === rounds - 1)
				entry.snapshot = await snapshot(browser, `${mode}-${round}`);
			await save(out, "results.json", result);
			console.log(
				JSON.stringify({
					mode,
					round,
					state,
					peakHeap: entry.peakHeap,
					retainedHeap: entry.retainedHeap,
					peakRendererRSS: entry.peakRendererRSS,
					dom: entry.dom,
				}),
			);
		}
	} catch (error) {
		result.errors.push({ mode, error: error.stack });
		polling = false;
		await pendingPoll;
	} finally {
		await browser.context.close();
		await save(out, "results.json", result);
	}
}
if (result.errors.length) process.exitCode = 1;
