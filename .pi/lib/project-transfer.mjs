import { randomUUID } from "node:crypto";
import { accessSettings, leaderIdentity, projectNodes } from "./project-access.mjs";
import { withAccessStore } from "./project-access-store.mjs";
import { evidenceOrigin } from "./project-reads.mjs";
import { captureTwinSignal, companionRoot } from "./companion-twin.mjs";
import { searchTwinIndex } from "./companion-index.mjs";
import { isSpokeRole } from "./companion-settings.mjs";
import { flushSpokeToHub } from "./companion-federation.mjs";
import { redactConversationText } from "./sensitive-text.mjs";

// Suggestions consume only the directory, existing Twin note metadata and
// local feedback. They never trigger inspection, a model call or a proposal.
export function suggestProjects(paths, source, { projects, notes = [], query = "" } = {}) {
	const settings = accessSettings(paths);
	const allowedNodes = new Set([settings.federation.nodeId, ...projectNodes(settings).keys()]);
	const history = withAccessStore(paths, db => {
		const rows = projects ? [] : db.prepare("SELECT * FROM directory WHERE at>?").all(Date.now() - 3600000);
		const feedback = db.prepare("SELECT data FROM transfers WHERE source=? ORDER BY at DESC").all(source.ref);
		return { projects: rows.filter(r => allowedNodes.has(r.node)).flatMap(r => JSON.parse(r.data)),
			feedback: feedback.map(r => JSON.parse(r.data)) };
	}, { existingOnly: true });
	const keywords = String(query).toLowerCase();
	const associated = searchTwinIndex(companionRoot(paths), { projectKey: source.projectKey, docTypes: ["note"], limit: 30 });
	const allNotes = [...new Map([...notes, ...associated].map(n => [n.path, n])).values()];
	const motifs = new Set(associated.flatMap(n => n.structuralMotifs || []));
	const topics = new Set([...source.domains, ...associated.flatMap(n => n.domains || [])].map(d => d.toLowerCase()));
	const ranked = [];
	for (const p of projects ?? history?.projects ?? []) {
		if (p.ref === source.ref || p.mode === "excluded" || !allowedNodes.has(p.nodeId)) continue;
		const reasons = [];
		const tags = p.domains.filter(d => topics.has(d.toLowerCase()) || keywords.includes(d.toLowerCase()));
		if (tags.length) reasons.push("shared topic " + tags.slice(0, 3).join(", "));
		// Never match grants or transfer outcomes by a name.
		const note = allNotes.find(n => n.projects?.includes(p.projectKey) &&
			(n.projects.includes(source.projectKey) || n.structuralMotifs?.some(m => motifs.has(m) || keywords.includes(m.toLowerCase()))
				|| n.domains?.some(d => keywords.includes(d.toLowerCase()))));
		if (note) reasons.push("Twin " + note.path + " (" + note.status + (note.staleFlag ? ", stale" : "") + ") · " +
			(note.structuralMotifs?.slice(0, 2).join(", ") || note.title || "related project"));
		const outcomes = (history?.feedback || []).filter(f => f.target.ref === p.ref);
		if (outcomes.length) reasons.push("latest transfer " + outcomes[0].outcome + " · " + outcomes[0].boundary.slice(0, 160));
		if (!reasons.length) continue;
		ranked.push({ ref: p.ref, label: p.nodeId + ":" + p.name + "/" + p.branch, reasons,
			priority: 2 * Number(!!note) + Number(tags.length > 0) + Number(outcomes.length > 0) });
	}
	return ranked.sort((a,b) => b.priority - a.priority).slice(0, 5);
}

export async function recordProjectTransfer(paths, ctx, input) {
	const { source, snapshot } = await leaderIdentity(paths, ctx);

	const event = withAccessStore(paths, db => db.prepare(
		"SELECT data FROM events WHERE source=? AND json_extract(data,'$.requestId')=? AND json_extract(data,'$.status')='allowed'"
	).get(source.ref, input.accessId));
	const prior = event && JSON.parse(event.data);
	if (!prior?.references.includes(input.reference) || prior.op === "memory_search")
		throw Error("Cite an exact source returned by a verified project read, not a search snippet");
	const local = snapshot.evidence.find(e => e.id === input.localEvidenceId && !e.origin);
	if (!["success", "failure", "inconclusive"].includes(input.outcome)) throw Error("Invalid transfer outcome");
	if (!local || (input.outcome !== "inconclusive" && local.validityJudgment !== "valid"))
		throw Error("Record a local experiment first. Only valid local evidence can support success or failure.");
	const settings = accessSettings(paths);
	const item = {
		id: randomUUID(), at: Date.now(), source, target: prior.target, reference: input.reference,
		localRef: evidenceOrigin(source, local), outcome: input.outcome,
		hypothesis: redactConversationText(input.hypothesis.trim()), boundary: redactConversationText(input.boundary.trim()),
	};
	if (!item.hypothesis || !item.boundary) throw Error("Describe the transfer hypothesis and the limits of the comparison");
	const duplicate = withAccessStore(paths, db => {
		const test = "SELECT data FROM transfers WHERE source=? AND json_extract(data,'$.reference')=? AND json_extract(data,'$.localRef')=?";
		const key = [source.ref, item.reference, item.localRef];
		const { changes } = db.prepare("INSERT INTO transfers SELECT ?,?,?,? WHERE NOT EXISTS (" + test + ")")
			.run(item.id, item.at, source.ref, JSON.stringify(item), ...key);
		if (!changes) return JSON.parse(db.prepare(test).get(...key).data);
	});
	if (duplicate) return { duplicate: true, transfer: duplicate };
	if (source.mode !== "full") return { transfer: item, sharedWithTwin: false };
	const root = companionRoot(paths);
	const signal = await captureTwinSignal(root, {
		kind: "transfer_outcome", proposer: "leader", source: "leader", projectKey: source.projectKey,
		projectName: source.name, branchName: source.branch, nodeId: source.nodeId,
		text: `[${item.outcome}] ${prior.target.ref} → ${source.ref}. ${item.hypothesis}\nConditions and mismatches · ${item.boundary}`,
		refs: [item.reference, item.localRef],
	});
	if (signal.captured && isSpokeRole(settings)) void flushSpokeToHub(root, paths, { includeEpisodes: false, includePulse: false }).catch(() => {});
	return { transfer: item, signalId: signal.id };
}
