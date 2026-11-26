// Pi AI 1.4.0 uses input + cacheRead to infer silent context overflow, while
// calculateContextTokens() uses totalTokens. ACP retains cumulative billing
// counters but reports its current context in totalTokens. Use that same upper
// bound here, without changing the provider's usage or cancelling compaction.
// Keep this version-scoped source correction until the pinned Core includes it.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const original = "const inputTokens = message.usage.input + message.usage.cacheRead;";
const corrected = `// Bound cumulative provider counters by the authoritative context total.
        const inputTokens = Math.min(message.usage.input + message.usage.cacheRead,
            Number.isFinite(message.usage.totalTokens) && message.usage.totalTokens > 0
                ? message.usage.totalTokens : Infinity);`;

export function prepareOverflowSource(source) {
	if (source.split(corrected).length === 3 && !source.includes(original)) return source;
	if (source.split(original).length !== 3 || source.includes(corrected)) {
		throw new Error("Pi AI overflow implementation changed; review the context-usage correction before updating Core.");
	}
	return source.replaceAll(original, corrected);
}

export function preparePi() {
	const parents = [import.meta.url, import.meta.resolve("@earendil-works/pi-coding-agent"), import.meta.resolve("@earendil-works/pi-agent-core")];
	const manifests = new Set(parents.map(parent => realpathSync(findPackageJSON("@earendil-works/pi-ai", parent))));
	for (const manifest of manifests) {
		const { version } = JSON.parse(readFileSync(manifest, "utf8"));
		if (version !== "1.4.0") throw new Error(`Review the Pi AI context-usage correction for version ${version}.`);
		const path = join(dirname(manifest), "dist", "utils", "overflow.js");
		const source = readFileSync(path, "utf8");
		const prepared = prepareOverflowSource(source);
		if (prepared !== source) writeFileSync(path, prepared);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) preparePi();
