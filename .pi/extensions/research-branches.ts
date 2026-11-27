import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveResearchRuntime } from "../lib/research-runtime.mjs";
import { selectResearchBranch } from "../lib/research-branches.mjs";
import { readSiblingBranchSummaries } from "../lib/project-siblings.mjs";
import { importResearchEvidence, inspectResearchCheckpoint, researchBranchHistory } from "../lib/research-branch-history.mjs";

const ArtifactPointerSchema = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 200 }),
	path: Type.String({ minLength: 1, maxLength: 1000 }),
	kind: Type.Optional(Type.String({ maxLength: 80 })),
	summary: Type.Optional(Type.String({ maxLength: 500 })),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "research_branch_history", label: "Research Branch History",
		description: "Read a branch's checkpoint history, inspect its frozen research state, or pass branch=\"*\" for a read-only overview of active sibling branches in the project. Observation does not switch branches or transfer Leader ownership.",
		promptSnippet: "Inspect branch checkpoint history or active sibling worktrees read-only (branch=\"*\")",
		promptGuidelines: [
			"Use branch=\"*\" to inspect active sibling worktrees read-only instead of guessing cross-worktree status or asking the user to relay updates.",
			"Inspection is read-only and never switches branches or transfers Leader ownership.",
		],
		parameters: Type.Object({ branch: Type.Optional(Type.String()), checkpointId: Type.Optional(Type.String()) }),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const current = await resolveResearchRuntime(ctx.cwd);
			if (params.branch === "*") {
				if (params.checkpointId) throw new Error("checkpointId cannot be combined with branch \"*\"");
				const siblings = await readSiblingBranchSummaries(current, { maxBranches: null });
				const result = {
					projectKey: current.projectKey,
					branchId: current.branchId ?? null,
					branchName: current.branchName ?? null,
					siblings,
				};
				return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
			}
			const runtime = params.branch ? await selectResearchBranch(current, params.branch) : current;
			const result = params.checkpointId ? await inspectResearchCheckpoint(runtime, params.checkpointId) : await researchBranchHistory(runtime);
			return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
		},
	});
	pi.registerTool({
		name: "import_research_evidence", label: "Adopt Branch Evidence",
		description: "Explicitly adopt one evidence record from another branch in this project, preserving its source, code identity, artifact pointers and limitations. Adds evidence for the current Leader to synthesize; does not replace Project State or copy artifacts.",
		promptSnippet: "Adopt verified evidence and artifact pointers from a sibling research branch",
		promptGuidelines: [
			"Adopt verified cross-branch findings and up to 12 artifact pointers with provenance rather than copying files or overwriting Project State.",
			"State a concrete adoption reason; imported evidence still requires synthesis before changing claims.",
		],
		parameters: Type.Object({
			branch: Type.String(),
			evidenceId: Type.String(),
			reason: Type.String({ maxLength: 3000 }),
			checkpointId: Type.Optional(Type.String()),
			interpretation: Type.Optional(Type.String({ maxLength: 3000 })),
			artifacts: Type.Optional(Type.Array(ArtifactPointerSchema, { maxItems: 12 })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const target = await resolveResearchRuntime(ctx.cwd);
			const source = await selectResearchBranch(target, params.branch);
			const result = await importResearchEvidence(target, source, { ...params, sessionId: ctx.sessionManager.getSessionId() });
			const artifactNote = result.artifacts?.length ? ` (${result.artifacts.length} artifact pointer(s))` : "";
			return { content: [{ type: "text", text: `Adopted evidence ${result.id}${artifactNote}; source ${source.branchName}/${params.evidenceId}. Current research claims still require synthesis.` }], details: result };
		},
	});
}
