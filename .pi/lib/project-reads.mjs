import { join } from "node:path";
import { getGitSnapshot } from "./codex-jobs.mjs";
import { buildProjectView, readProjectAnchor, readRecentExperiments } from "./project-view.mjs";
import { consultResolvedProject, createReadOnlySandbox, proposeToResolvedProject } from "./companion-consult.mjs";
import { indexSessionHistory } from "./lazy-session-history.mjs";
import { redactConversationText } from "./sensitive-text.mjs";
import { searchResearchMemory, readResearchMemory } from "./research-memory-service.mjs";

const fields = (obj, names) => Object.fromEntries(names.filter(k => obj?.[k] !== undefined).map(k => [k, obj[k]]));
const scrub = value => JSON.parse(JSON.stringify(value, (_, v) => typeof v === "string" ? redactConversationText(v) : v));
const cap = n => Math.max(1, Math.min(20, Number(n) || 6));

export function evidenceOrigin(ref, item) {
	let origin = item.origin;
	while (origin?.prior) origin = origin.prior;
	const base = origin ? [origin.nodeId ?? ref.nodeId, origin.projectKey, origin.branchId ?? "legacy", origin.evidenceId]
		: [ref.nodeId, ref.projectKey, ref.branchId ?? "legacy", item.id];
	return "evidence:" + base.join("/");
}

async function experiments(runtime, snapshot) {
	const raw = await readRecentExperiments(join(runtime.workspaceRoot, ".pi", "research", "experiments.jsonl"), Infinity);
	const merged = new Map();
	for (const item of raw) if ((item.branchId ?? null) === runtime.branchId) merged.set(item.id, item);
	for (const item of snapshot.evidence) merged.set(item.id, { ...merged.get(item.id), ...item });
	return [...merged.values()].sort((a,b) => Date.parse(b.timestamp ?? b.recordedAt) - Date.parse(a.timestamp ?? a.recordedAt));
}

async function sessions(paths, runtime, sessionId, limit) {
	const { leaderSessions } = await import("./research-mcp-server.mjs");
	return leaderSessions(runtime.workspaceRoot, { sessionId, limit, targetRuntime: runtime, directory: join(paths.stateRoot, "sessions") });
}

// Only user/assistant text on the active path. No raw JSON, tool outputs,
// inactive branches or model reasoning. The cursor pins the next entry.
function transcript(path, cursor, limit) {
	const indexed = indexSessionHistory(path);
	if (!indexed) throw Error("Session is not a complete v3 history");
	const map = new Map(indexed.entries.slice(1).map(e => [e.id, e]));
	const branch = [];
	for (let e = indexed.entries.at(-1); e && map.delete(e.id); e = map.get(e.parentId)) {
		if (["user", "assistant"].includes(e.message?.role)) branch.push(e);
	}
	branch.reverse();
	const [start, offset = "0"] = (cursor || "").split("/");
	let i = start ? branch.findIndex(e => e.id === start) : 0;
	if (i < 0 || !/^\d+$/.test(offset)) throw Error("Invalid or stale transcript cursor");
	let skip = Number(offset), remaining = 24000;
	const entries = [];
	for (; i < branch.length && entries.length < limit && remaining > 0; i++) {
		const { message, id, timestamp } = branch[i];
		const raw = Array.isArray(message.content) ? message.content.filter(p => p.type === "text").map(p => p.text).join("\n") : message.content;
		const text = redactConversationText(String(raw || "")).slice(skip);
		if (text) entries.push({ entryId: id, timestamp, role: message.role, offset: skip, text: text.slice(0, remaining) });
		if (text.length > remaining) return { entries, next: id + "/" + (skip + remaining) };
		remaining -= text.length;
		skip = 0;
	}
	return { entries, next: branch[i]?.id ?? null };
}

export async function runProjectOperation(paths, target, req, { complete } = {}) {
	const { runtime, snapshot, workspaceRoot: cwd } = target;
	const { source, args: a, target: identity } = req;
	const { op } = a, limit = cap(a.limit);
	const git = await getGitSnapshot(cwd, { fresh: true });
	const provenance = { ...identity, revision: snapshot.revision, generation: snapshot.generation,
		readAt: new Date().toISOString(), git: fields(git, ["commit", "branch", "dirty"]) };
	const result = (data, refs = []) => scrub({ op, provenance, ...data, references: [...new Set(refs)] });
	if (op === "state" || op === "recent_evidence") {
		const records = await experiments(runtime, snapshot);
		if (op === "state") {
			const anchor = await readProjectAnchor(cwd);
			const view = buildProjectView({ runtime, snapshot, git, anchor, experiments: records });
			return result({ projectView: fields(view, ["anchor", "briefState", "state", "stateRevision", "currentTrack",
				"freshness", "freshnessReasons", "pendingEvidenceCount", "stateRouteStatus"]) }, [identity.ref + "#state/" + view.stateRevision]);
		}
		const selected = a.evidenceId ? records.filter(r => r.id === a.evidenceId) : records.slice(0, limit);
		const evidence = selected.map(e => ({
			...fields(e, ["id", "timestamp", "recordedAt", "question", "hypothesis", "prediction", "intervention", "metrics",
				"observation", "conclusion", "validityJudgment", "evidenceMode", "artifacts", "git", "nextStep", "trackRef"]),
			originalRef: evidenceOrigin(identity, e),
		}));
		const transitions = snapshot.transitions.slice(-limit).reverse().map(t => fields(t,
			["id", "timestamp", "recordedAt", "from", "to", "reason", "oldDisposition", "nextDecision"]));
		return result({ evidence, transitions }, [...evidence.map(e => e.originalRef), ...transitions.map(t => identity.ref + "#transition/" + t.id)]);
	}
	if (op === "sessions") {
		const list = await sessions(paths, runtime, undefined, limit);
		return result({ sessions: list.map(s => fields(s, ["sessionId", "generation", "timestamp", "updatedAt", "attached"])) });
	}
	if (op === "session_read") {
		const [session] = await sessions(paths, runtime, a.sessionId, 1);
		if (!session) throw Error("No matching Leader session in the selected branch");
		const page = transcript(session.path, a.cursor, limit);
		return result({ sessionId: a.sessionId, ...page }, page.entries.map(e => identity.ref + "#session/" + a.sessionId + "/" + e.entryId));
	}
	if (op === "memory_search" || op === "memory_read") {
		// The full-text index also contains other projects, Analysis and mailbox
		// entries. Restrict both search and exact reads to this Leader's sessions.
		const allowed = new Set((await sessions(paths, runtime, a.sessionId, Infinity)).map(s => s.sessionId));
		if (op === "memory_search") {
			const { results } = await searchResearchMemory(cwd, { query: a.query, kinds: ["user", "assistant"], limit: 20 });
			const hits = results.filter(h => allowed.has(h.sessionId) && h.branchId === runtime.branchId &&
				(!runtime.branchId || h.projectKey === runtime.projectKey)).slice(0, limit).map(h => fields(h,
					["sessionId", "entryId", "generation", "timestamp", "kind", "snippet", "reliability", "contentHash"]));
			return result({ hits }, hits.map(h => identity.ref + "#hit/" + h.sessionId + "/" + h.entryId + "/" + h.contentHash));
		}
		if (!allowed.has(a.sessionId)) throw Error("No matching Leader session");
		const { result: entry } = await readResearchMemory(cwd, { sessionId: a.sessionId, entryId: a.entryId,
			branchId: runtime.branchId, generation: a.generation, radius: 0, maxChars: 24000 });
		const hit = entry?.entries[0];
		if (!hit || !hit.activeBranch || !["user","assistant"].includes(hit.kind) || hit.contentHash !== a.contentHash ||
			(runtime.branchId && entry.projectKey !== runtime.projectKey)) throw Error("Missing or changed memory hit. Search again.");
		return result({ sessionId: a.sessionId, entry: hit }, [identity.ref + "#session/" + a.sessionId + "/" + hit.entryId]);
	}
	if (["read_file","list_dir","search_text"].includes(op)) {
		const data = createReadOnlySandbox(cwd, { restricted: true }).exec(a);
		return result(data, op === "read_file" ? [identity.ref + "#file/" + encodeURIComponent(data.path) + "/" + data.startLine + "-" + data.endLine + "@" + (git.commit || "working-tree")] : []);
	}
	if (op === "consult") {
		const reply = await consultResolvedProject(paths, target, { cleanQuestion: a.question, restricted: true, complete });
		return result({ ...reply, type: "shadow_leader", interpretation: "Verify the cited sources separately. This is a model summary." });
	}
	if (op === "propose") {
		const receipt = await proposeToResolvedProject(target, { cleanTitle: a.title, cleanProposal: a.proposal,
			fromProject: source.ref, suggestedDiagnostic: a.suggestedDiagnostic, abstractionId: a.abstractionId,
			originFingerprints: a.references, replyTo: a.replyTo });
		return result(receipt);
	}
	throw Error("Unknown project operation");
}
