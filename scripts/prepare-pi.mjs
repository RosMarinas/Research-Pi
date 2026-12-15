// Pi AI 1.10.0 uses input + cacheRead to infer silent context overflow, while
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

// Scope cancellation to the provider request. The outer run signal still owns
// Stop and tool execution. Plain upstream Agent instances keep native steering.
function prepareSteering(coreDir) {
	const agentPath = join(coreDir, "dist", "agent.js");
	const loopPath = join(coreDir, "dist", "agent-loop.js");
	const edit = (source, before, after) => {
		if (source.includes(after)) return source;
		if (source.split(before).length !== 2) throw Error("Pi sampling implementation changed; review the steering integration.");
		return source.replace(before, () => after);
	};
	const agent = readFileSync(agentPath, "utf8");
	let prepared = edit(agent, "this.steeringQueue.enqueue(message);", `this.steeringQueue.enqueue(message);
        if (message.role === "user") this.researchPiSample?.abort();`);
	prepared = edit(prepared, "getSteeringMessages: async () => {", `openResearchPiSample: this.researchPiInstantSteer ? () => {
                const sample = new AbortController();
                this.researchPiSample = sample;
                return { signal: sample.signal, close: () => { this.researchPiSample = undefined; } };
            } : undefined,
            getSteeringMessages: async () => {`);
	const loop = readFileSync(loopPath, "utf8");
	let updated = edit(loop,
		"const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);",
		`const sample = config.openResearchPiSample?.();
            const requestSignal = sample && signal ? AbortSignal.any([sample.signal, signal]) : sample?.signal ?? signal;
            let message;
            try {
                message = await streamAssistantResponse(currentContext, config, requestSignal, emit, streamFunction);
            } finally {
                sample?.close();
            }
            const steered = sample?.signal.aborted && !signal?.aborted && message.stopReason === "aborted";`);
	updated = edit(updated, 'if (message.stopReason === "error" || message.stopReason === "aborted") {',
		'if (message.stopReason === "error" || (message.stopReason === "aborted" && !steered)) {');
	updated = edit(updated, 'const toolCalls = message.content.filter((c) => c.type === "toolCall");',
		'const toolCalls = steered ? [] : message.content.filter((c) => c.type === "toolCall");');
	if (updated !== loop) writeFileSync(loopPath, updated);
	if (prepared !== agent) writeFileSync(agentPath, prepared);
}

function prepareSessionMediaExternalizer(codingAgentDir) {
	const managerPath = join(codingAgentDir, "dist", "core", "session-manager.js");
	const source = readFileSync(managerPath, "utf8");
	const helperHeader = `export const CURRENT_SESSION_VERSION = 3;
const RESEARCH_PI_EXTERNALIZE_ENTRY = Symbol.for("research-pi.externalize-session-entry");
function serializeResearchPiSessionEntry(entry, sessionFile) {
    const externalize = globalThis[RESEARCH_PI_EXTERNALIZE_ENTRY];
    if (typeof externalize === "function") {
        try {
            return JSON.stringify(externalize(entry, sessionFile));
        }
        catch { }
    }
    return JSON.stringify(entry);
}`;
	const edits = [
		[
			"export const CURRENT_SESSION_VERSION = 3;",
			helperHeader,
			"function serializeResearchPiSessionEntry(entry, sessionFile)",
		],
		[
			`        try {\n            for (const entry of this.fileEntries) {\n                writeFileSync(fd, \`\${JSON.stringify(entry)}\\n\`);\n            }\n        }`,
			`        try {\n            for (const entry of this.fileEntries) {\n                writeFileSync(fd, \`\${serializeResearchPiSessionEntry(entry, this.sessionFile)}\\n\`);\n            }\n        }`,
			"writeFileSync(fd, `${serializeResearchPiSessionEntry(entry, this.sessionFile)}\\n`);",
		],
		[
			`            try {\n                for (const e of this.fileEntries) {\n                    writeFileSync(fd, \`\${JSON.stringify(e)}\\n\`);\n                }\n            }`,
			`            try {\n                for (const e of this.fileEntries) {\n                    writeFileSync(fd, \`\${serializeResearchPiSessionEntry(e, this.sessionFile)}\\n\`);\n                }\n            }`,
			"writeFileSync(fd, `${serializeResearchPiSessionEntry(e, this.sessionFile)}\\n`);",
		],
		[
			`        else {\n            appendFileSync(this.sessionFile, \`\${JSON.stringify(entry)}\\n\`);\n        }`,
			`        else {\n            appendFileSync(this.sessionFile, \`\${serializeResearchPiSessionEntry(entry, this.sessionFile)}\\n\`);\n        }`,
			"appendFileSync(this.sessionFile, `${serializeResearchPiSessionEntry(entry, this.sessionFile)}\\n`);",
		],
		[
			`            for (const entry of sourceEntries) {\n                if (entry.type !== "session") {\n                    writeFileSync(fd, \`\${JSON.stringify(entry)}\\n\`);\n                }\n            }`,
			`            for (const entry of sourceEntries) {\n                if (entry.type !== "session") {\n                    writeFileSync(fd, \`\${serializeResearchPiSessionEntry(entry, newSessionFile)}\\n\`);\n                }\n            }`,
			"writeFileSync(fd, `${serializeResearchPiSessionEntry(entry, newSessionFile)}\\n`);",
		],
	];
	let updated = source;
	for (const [before, after, sentinel] of edits) {
		if (updated.includes(sentinel)) continue;
		if (updated.split(before).length !== 2) {
			throw new Error("Pi SessionManager implementation changed; review the media blob externalizer integration.");
		}
		updated = updated.replace(before, () => after);
	}
	if (updated !== source) writeFileSync(managerPath, updated);
}

export function preparePi() {
	const codingAgentManifest = realpathSync(findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url));
	if (JSON.parse(readFileSync(codingAgentManifest, "utf8")).version !== "1.10.0")
		throw new Error("Review the Pi SessionManager integration before updating Coding Agent.");
	prepareSessionMediaExternalizer(dirname(codingAgentManifest));
	const coreManifest = realpathSync(findPackageJSON("@earendil-works/pi-agent-core", import.meta.resolve("@earendil-works/pi-coding-agent")));
	if (JSON.parse(readFileSync(coreManifest, "utf8")).version !== "1.10.0")
		throw Error("Review the Pi sampling integration before updating Agent Core.");
	prepareSteering(dirname(coreManifest));
	const parents = [import.meta.url, import.meta.resolve("@earendil-works/pi-coding-agent"), import.meta.resolve("@earendil-works/pi-agent-core")];
	const manifests = new Set(parents.map(parent => realpathSync(findPackageJSON("@earendil-works/pi-ai", parent))));
	for (const manifest of manifests) {
		const { version } = JSON.parse(readFileSync(manifest, "utf8"));
		if (version !== "1.10.0") throw new Error(`Review the Pi AI context-usage correction for version ${version}.`);
		const path = join(dirname(manifest), "dist", "utils", "overflow.js");
		const source = readFileSync(path, "utf8");
		const prepared = prepareOverflowSource(source);
		if (prepared !== source) writeFileSync(path, prepared);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) preparePi();
