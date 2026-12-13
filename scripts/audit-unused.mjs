import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = process.cwd();
// Read Git's file list from stdin, preserving ignore and tracking rules.
const files = readFileSync(0, "utf8")
	.trim()
	.split("\n")
	.filter((file) => /\.(tsx?|mjs|html|css)$/.test(file) && existsSync(file));
const references = new Map();
for (const file of files) {
	const source = readFileSync(file, "utf8");
	for (const match of source.matchAll(/["']((?:[~@]\/|\.\.?\/)[^"']+)["']/g)) {
		const specifier = match[1].split("?")[0];
		const base =
			specifier.startsWith("~/") || specifier.startsWith("@/")
				? resolve(root, specifier.slice(2))
				: resolve(dirname(resolve(root, file)), specifier);
		for (const suffix of [
			"",
			".ts",
			".tsx",
			".mjs",
			"/index.ts",
			"/index.tsx",
		]) {
			const target = `${base}${suffix}`;
			if (!existsSync(target)) continue;
			const owners = references.get(target) ?? new Set();
			owners.add(file);
			references.set(target, owners);
		}
	}
}
const unused = files.filter(
	(file) =>
		/^(components|hooks|utils)\/.*\.(ts|tsx)$/.test(file) &&
		!/\.test\.|\/test\//.test(file) &&
		!references.has(resolve(root, file)),
);
for (const file of unused) console.log(`Review unreferenced module: ${file}`);
console.log(
	`${unused.length} modules require manual review; WXT entrypoints and test infrastructure are excluded.`,
);
