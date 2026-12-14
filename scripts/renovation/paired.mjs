import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { save } from "./browser.mjs";

const args = process.argv.slice(2);
const option = (key, fallback) =>
	args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const out = resolve(
	option("--out", "docs/verification/renovation-independent/final-paired"),
);
const baseline = resolve(option("--baseline", "/tmp/pt-renovation-original"));
const candidate = resolve(option("--extension", ".output/chrome-mv3"));
const suites = option("--suites", "idle,translation,startup,long,memory").split(
	",",
);
const result = { baseline, candidate, suites, jobs: [], errors: [] };
await mkdir(out, { recursive: true });
for (const suite of suites)
	for (const [label, extension] of [
		["baseline-1", baseline],
		["candidate", candidate],
		["baseline-2", baseline],
	]) {
		const name = `${suite}-${label}`;
		const path = resolve(out, name);
		await mkdir(path, { recursive: true });
		const script = suite === "idle" || suite === "translation" ? "run" : suite;
		const flags = ["--extension", extension, "--out", path];
		if (script === "run") flags.push("--suite", suite, "--samples", "5");
		if (suite === "startup")
			flags.push(
				"--timings-only",
				"--samples",
				"5",
				...(label.startsWith("baseline") ? ["--legacy"] : []),
			);
		if (suite === "long") flags.push("--samples", "5");
		if (suite === "memory")
			flags.push(
				"--rounds",
				"5",
				"--replacements",
				"125",
				...(label.startsWith("baseline") ? ["--legacy"] : []),
			);
		const entry = { name, started: new Date().toISOString() };
		console.log(JSON.stringify({ job: name, stage: "started" }));
		const log = createWriteStream(resolve(path, "run.log"));
		const child = spawn(
			process.execPath,
			[`scripts/renovation/${script}.mjs`, ...flags],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let pending = "";
		child.stdout.on("data", (data) => {
			log.write(data);
			pending += data.toString();
			const lines = pending.split("\n");
			pending = lines.pop();
			for (const line of lines) {
				try {
					const progress = JSON.parse(line);
					if (
						typeof progress.sample === "number" ||
						typeof progress.round === "number"
					)
						console.log(JSON.stringify({ job: name, ...progress }));
				} catch {
					/* Preserve all non-JSON output in the log. */
				}
			}
		});
		child.stderr.on("data", (data) => log.write(data));
		const completion = await new Promise((resolve) => {
			child.once("error", (error) =>
				resolve({ code: null, error: String(error) }),
			);
			child.once("close", (code, signal) => resolve({ code, signal }));
		});
		await new Promise((resolve) => log.end(resolve));
		Object.assign(entry, completion, { ended: new Date().toISOString() });
		try {
			const measurements = JSON.parse(
				await readFile(resolve(path, "results.json"), "utf8"),
			);
			entry.browser = measurements.browser;
			entry.errors = measurements.errors;
			entry.knownFailures = measurements.knownFailures?.length ?? 0;
			if (completion.code !== 0 || measurements.errors?.length)
				result.errors.push({
					name,
					...completion,
					errors: measurements.errors,
				});
		} catch (error) {
			result.errors.push({ name, ...completion, error: String(error) });
		}
		result.jobs.push(entry);
		await save(out, "results.json", result);
		console.log(
			JSON.stringify({
				job: name,
				stage: "completed",
				code: completion.code,
				knownFailures: entry.knownFailures,
			}),
		);
	}
if (result.errors.length) process.exitCode = 1;
