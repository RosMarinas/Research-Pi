import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync } from "node:fs";

export function providerExtensionPaths(config) {
	return [...new Set((config.resources?.providerExtensions ?? []).map(path => path.startsWith("~/") ? join(homedir(), path.slice(2)) : path).filter(existsSync))];
}

// An explicit loadout: --no-extensions also disables Pi 1.0's built-ins.
export function researchPiExtensions(root, { search = false, anchor = false, trace = false, web = false } = {}) {
	const extensions = [
		"openai-codex-terra", "project-boundary", "runtime-performance", "tool-activity", "research-config", "research-mode",
		"record-experiment", "research-frontier", "research-transition", "amend-project-state",
		"research-checkpoint", "research-branches", "research-memory", "research-compaction",
		"research-runtime", "research-side", "subagent-runners", "subagent-watch", "run-supervisor", "codex-delegate", "cache-audit", "token-speed",
	];
	if (search) extensions.push("deepseek-web-search");
	if (anchor) extensions.push("deepseek-v4-pro-anchor");
	return [
		...(web ? [join(root, ".pi", "extensions", "research-web.ts")] : []),
		"builtin:tool-search", "builtin:mcp",
		...extensions.map((name) => join(root, ".pi", "extensions", `${name}.ts`)),
		...(trace ? [join(root, ".pi", "vendor", "pi-trace-extension-0.1.14", "trace", "index.ts")] : []),
	];
}
