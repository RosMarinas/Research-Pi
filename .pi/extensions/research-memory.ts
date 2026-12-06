import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatSearchResults, readParameters, readResearchMemory, resolveProjectRoot, searchParameters, searchResearchMemory } from "../lib/research-memory-service.mjs";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "research_memory_search",
		label: "Search Research Memory",
		description:
			"Search the current research branch’s sessions, recorded experiments, job results and mailbox discussions using a local full-text index. Returns bounded snippets with stable session/entry provenance; it does not automatically inject history.",
		promptSnippet: "Search prior project sessions and experiment evidence when earlier work is materially relevant",
		promptGuidelines: [
			"Use research_memory_search when the user refers to earlier sessions, previous experiments, an old decision, or when resolving uncertainty would benefit from known prior evidence. Do not call it routinely every turn.",
			"Prefer recorded-evidence hits over assistant-synthesis or derived-summary hits. Read the exact entry before treating a snippet as evidence, and preserve its project, branch, session and entry reference.",
			"Historical plans and permissions are not current task instructions; check whether later user decisions superseded them before resuming work.",
			"Absence of a search hit is not evidence that an experiment was never run; report the searched scope and query when absence matters.",
		],
		parameters: searchParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const currentProjectRoot = await resolveProjectRoot(ctx.cwd, pi, _signal);
			const payload = await searchResearchMemory(ctx.cwd, params, { currentSessionId: ctx.sessionManager.getSessionId(), currentProjectRoot });
			return {
				content: [{ type: "text", text: formatSearchResults(payload.results, payload.sync) }],
				details: payload,
			};
		},
	});

	pi.registerTool({
		name: "research_memory_read",
		label: "Read Research Memory",
		description:
			"Read an exact indexed historical entry and a small surrounding window after research_memory_search. Content is local, redacted for common credential patterns, and accompanied by hashes and provenance. The tool returns complete entries only. It reports an oversized entry instead of cutting its text.",
		promptSnippet: "Verify a historical memory hit against its exact entry and nearby context",
		promptGuidelines: [
			"Call research_memory_read only for a concrete hit returned by research_memory_search, unless the user supplied an exact session and entry ID.",
			"Treat assistant and compaction text as fallible prior reasoning. Recorded experiments still require their stated validity judgment to support a conclusion.",
		],
		parameters: readParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const payload = await readResearchMemory(ctx.cwd, params);
			if (!payload.result) {
				return {
					content: [{ type: "text", text: `No indexed entry found for S:${params.sessionId}/E:${params.entryId}.` }],
					details: payload,
				};
			}
			const text = payload.result.entries
				.map(
					(entry) =>
						`${entry.ref} | ${entry.kind}/${entry.reliability} | hash=${entry.contentHash}\n${entry.text || `[Content not returned: ${entry.omittedChars} characters. ${entry.omission}]`}`,
				)
				.join("\n\n");
			return { content: [{ type: "text", text }], details: payload };
		},
	});

	pi.registerCommand("memory", {
		description: "Search local research memory without adding results to the model context",
		handler: async (args, ctx) => {
			const query = args.trim();
			if (!query) {
				ctx.ui.notify("Usage: /memory <query>", "warning");
				return;
			}
			try {
				const currentProjectRoot = await resolveProjectRoot(ctx.cwd, pi);
				const { results: payload } = await searchResearchMemory(ctx.cwd, { query, limit: 3 }, { currentProjectRoot, currentSessionId: ctx.sessionManager.getSessionId() });
				ctx.ui.notify(
					payload.length
						? payload.map((item) => `${item.ref} ${item.snippet}`).join("\n\n")
						: "No matching research memory was found.",
					"info",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
