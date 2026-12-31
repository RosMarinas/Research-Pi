import { Type } from "typebox";
import { companionRoot } from "./companion-twin.mjs";
import { searchTwinIndex } from "./companion-index.mjs";
import { leaderIdentity, projectDirectory, requestProjectAccess } from "./project-access.mjs";
import { projectAccessReport, revokeProjectGrant } from "./project-access-store.mjs";
import { recordProjectTransfer, suggestProjects } from "./project-transfer.mjs";

const text = (maxLength = 300) => Type.String({ minLength: 1, maxLength });
const optional = max => Type.Optional(text(max));
const choice = names => Type.Union(names.map(n => Type.Literal(n)));
const number = min => Type.Optional(Type.Integer({ minimum: min }));
const selector = {
	project: Type.String({ minLength: 1, maxLength: 500, description: "Exact directory ref preferred, or nodeId:projectName with branch. Never a filesystem path." }),
	branch: optional(160),
	reason: Type.String({ minLength: 1, maxLength: 800, description: "Tell the user which research decision this access would inform." }),
};
const response = details => ({ content: [{ type: "text", text: JSON.stringify(details, null, 2) }], details });
const label = p => p.nodeId + ":" + p.name + "/" + p.branch;

export function registerProjectAccessTools(pi, paths) {
	pi.registerTool({
		name: "research_portfolio_pulse", label: "Discover research projects",
		description: "List local and paired project identities, branches and user-assigned domains. Suggest transfers from shared Twin notes and outcomes. No private research content.",
		promptSnippet: "Find related projects on this device or its peers before requesting access",
		parameters: Type.Object({ query: optional(400), includeDiscovered: Type.Optional(Type.Boolean()),
			maxProjects: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
		async execute(_id, args, signal, _update, ctx) {
			const { source, snapshot } = await leaderIdentity(paths, ctx);
			const { projects, offline } = await projectDirectory(paths, { ...args, signal });
			const query = args.query || snapshot.projectState?.state?.researchQuestion || "";
			const notes = searchTwinIndex(companionRoot(paths), { query, docTypes: ["note"], limit: 12 });
			const recommendations = suggestProjects(paths, source, { notes, projects, query });
			return response({ source, offline, recommendations, total: projects.length, projects: projects.slice(0, args.maxProjects ?? 50) });
		},
	});
	pi.registerTool({
		name: "project_inspect", label: "Read another project",
		description: "Request read-only project evidence. Use state for ProjectView, recent_evidence for records/transitions or evidenceId. memory_search returns verifiable Leader hits; memory_read needs sessionId, entryId, contentHash and generation. sessions lists Leader sessions. session_read pages through one conversation using next as cursor. File paths are relative to the selected workspace.",
		promptSnippet: "Read approved project state, evidence, memory, session text or workspace files by exact project ref",
		promptGuidelines: [
			"Choose the narrowest scope. Use the target's original experiment or entry ref, device, branch, date and limitations. Never count copied evidence twice.",
			"Ask through project_inspect, consult_project_leader or propose_to_project_leader. Do not bypass a decision via shell, SSH, CodeMode, MCP, the Twin or a worker.",
		],
		parameters: Type.Object({ ...selector,
			op: choice(["state", "recent_evidence", "memory_search", "memory_read", "sessions", "session_read", "list_dir", "read_file", "search_text"]),
			path: optional(400), startLine: number(1), endLine: number(1), query: optional(300), evidenceId: optional(240),
			sessionId: optional(180), entryId: optional(180), contentHash: optional(100), generation: number(0), cursor: optional(220),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) }, { additionalProperties: false }),
		async execute(_id, args, signal, _update, ctx) {
			return response(await requestProjectAccess(paths, ctx, args, { signal }));
		},
	});
	pi.registerTool({
		name: "consult_project_leader", label: "Consult a shadow Leader",
		description: "Request a bounded, read-only model consultation on the target device, including that branch's evidence and workspace. Separate approval and model cost. Does not contact the active Leader.",
		parameters: Type.Object({ ...selector, question: text(2000) }, { additionalProperties: false }),
		async execute(_id, args, signal, _update, ctx) {
			return response(await requestProjectAccess(paths, ctx, { ...args, op: "consult" }, { signal }));
		},
	});
	pi.registerTool({
		name: "propose_to_project_leader", label: "Send project proposal",
		description: "Request separate approval to place a non-preemptive suggestion in another Leader's mailbox. For a reply, supply replyTo with the received proposal ID and the exact sender ref as project. Does not start work.",
		parameters: Type.Object({ ...selector, title: text(200), proposal: text(6000), suggestedDiagnostic: optional(2000),
			abstractionId: optional(200), replyTo: optional(160), references: Type.Optional(Type.Array(text(800), { maxItems: 12 })) }, { additionalProperties: false }),
		async execute(_id, args, signal, _update, ctx) {
			return response(await requestProjectAccess(paths, ctx, { ...args, op: "propose" }, { signal }));
		},
	});
	pi.registerTool({
		name: "record_project_transfer", label: "Record a transfer outcome",
		description: "Link a project_inspect accessId and exact reference to one original local experiment. Explain the tested analogy, mismatches and outcome. Shares the summary with the Twin under full scope. Read-only projects keep the outcome local. Do not copy private contents.",
		parameters: Type.Object({ accessId: text(80), reference: text(1500), localEvidenceId: text(240),
			hypothesis: text(900), boundary: text(900), outcome: choice(["success", "failure", "inconclusive"]) }),
		async execute(_id, args, _signal, _update, ctx) {
			return response(await recordProjectTransfer(paths, ctx, args));
		},
	});
	pi.registerCommand("project-access", {
		description: "Review active project permissions and recent access. /project-access revoke <id>",
		async handler(args, ctx) {
			const { source } = await leaderIdentity(paths, ctx);
			const [action, id] = args.trim().split(/\s+/);
			if (action === "revoke") {
				const revoked = id && revokeProjectGrant(paths, id, source.ref);
				ctx.ui.notify(revoked ? "Project permission revoked" : "No matching permission", revoked ? "info" : "warning");
				return;
			}
			const { grants, events, transfers } = projectAccessReport(paths, source.ref);
			ctx.ui.notify([label(source), ...grants.map(g => `${g.id} → ${label(g.target)} · ${g.kind} ${g.resource} · ${g.scope}`),
				...events.slice(0, 8).map(e => `${new Date(e.at).toISOString()} · ${e.status} · ${e.op} · ${label(e.target)}`),
				...transfers.slice(0, 3).map(t => t.outcome + " · " + t.boundary), "/project-access revoke <id>"].join("\n"), "info");
		},
	});
}
