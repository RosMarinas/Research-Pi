// One event history, independent of the compacted scientific state. Project it
// for a worktree at read time so a late link cannot leak into an earlier view.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const clean = (value) => String(value ?? "").trim();
const brief = (value, n = 160) => clean(value).replace(/\s+/g, " ").slice(0, n);
const uid = (prefix) => prefix + randomUUID().slice(0, 8);
const uniq = (values) => [...new Set(values.filter(Boolean))];
const closed = new Set(["cancelled", "closed", "merged"]);
const live = new Set(["queued", "starting", "running", "input_required", "cancelling", "outcome_unknown"]);

export function visibleFrontierEvents(snapshot, scope) {
	return (snapshot.frontierEvents ?? []).filter(
		(e) => scope.branchId || !e.workspaceKey || e.workspaceKey === scope.workspaceKey,
	);
}

function trackSet(transitions) {
	const active = new Set(["project:initial"]);
	let last = "project:initial";
	for (const t of transitions) {
		if (t.oldDisposition !== "parallel") active.delete(t.fromTrackRef ?? last);
		last = t.trackRef ?? "transition:" + t.id;
		active.add(last);
	}
	return active;
}

export async function readScopedActiveWatches(stateRoot, scope) {
	if (!stateRoot) return [];
	let parsed;
	try {
		parsed = JSON.parse(await readFile(join(stateRoot, "supervisor", "watches.json"), "utf8"));
	} catch {
		return [];
	}
	const list = Array.isArray(parsed?.watches) ? parsed.watches : [];
	return list.filter((w) => {
		if (!w || (w.status !== "watching" && w.deliveryState !== "pending")) return false;
		if (!scope) return true;
		if (scope.projectKey && w.projectKey && w.projectKey !== scope.projectKey) return false;
		if (scope.branchId !== undefined && (w.branchId ?? null) !== (scope.branchId ?? null)) return false;
		if (scope.workspaceKey && w.workspaceKey) {
			if (w.workspaceKey !== scope.workspaceKey) return false;
		} else if (w.cwd && (scope.workspaceRoot || scope.cwd)) {
			const targetCwd = scope.workspaceRoot ?? scope.cwd;
			if (w.cwd !== targetCwd && w.cwd !== scope.cwd) return false;
		} else if (scope.projectKey && !w.projectKey) {
			return false;
		}
		return true;
	});
}

const normWatch = (w) => ({
	id: w.id ?? null,
	kind: w.kind ?? null,
	label: w.label ?? null,
	jobId: w.jobId ?? null,
	slurmState: w.slurmState ?? null,
	sshTarget: w.sshTarget ?? null,
	ownerActorId: w.ownerActorId ?? null,
	ownerJobId: w.ownerJobId ?? null,
	nextCheckAt: w.nextCheckAt ?? null,
	at: w.at ?? null,
	status: w.status ?? null,
	deliveryState: w.deliveryState ?? null,
});

// Watch state is updated by the supervisor outside the runtime event ledger.
// Ignore heartbeats and private command settings that never appear in the graph.
export function frontierWatchStamp(watches = []) {
	return JSON.stringify(
		watches
			.filter((w) => w.frontierRef || w.ownerJobId)
			.map((w) => ({ ...normWatch(w), frontierRef: w.frontierRef ?? null }))
			.sort((a, b) => String(a.id).localeCompare(String(b.id))),
	);
}

// Evidence links and trigger links are deliberately different. Valid evidence
// on A can make C worth reviewing. It cannot become a result of C.
export function buildFrontier(snapshot, scope = snapshot, options = {}) {
	const all = visibleFrontierEvents(snapshot, scope);
	const limit = options.through == null ? all.length : Math.max(0, Math.min(all.length, options.through));
	const past = limit < all.length;
	const nodes = new Map(),
		probes = new Map(),
		timeline = [],
		rawRecentEvents = [];
	if (!all.length) return { version: 0, nodes: [], invariants: [], recentEvents: [], timeline, past: false, cutoff: null };
	const evidence = new Map((snapshot.evidence ?? []).map((e) => [e.id, e]));
	function resolve(id) {
		let n = nodes.get(probes.get(id)?.node ?? id);
		const seen = new Set();
		while (n?.mergedInto && !seen.has(n.id)) {
			seen.add(n.id);
			n = nodes.get(n.mergedInto);
		}
		return n;
	}
	function create(id, question, e, k) {
		const n = {
			id,
			question,
			trackRef: e.trackRef,
			createdAt: e.at,
			version: k,
			disposition: "open",
			parent: null,
			invariant: null,
			revisitOn: [],
			history: [],
			links: [],
			jobs: [],
			watches: [],
			reviewed: [],
			sources: [],
		};
		nodes.set(id, n);
		return n;
	}
	function change(n, e, k, what) {
		n.version = k;
		n.updatedAt = e.at;
		n.history.push({ at: e.at, index: k, kind: e.kind, what, source: e.source });
	}
	for (const [i, e] of all.entries()) {
		const k = i + 1;
		if (options.timeline) timeline.push({ index: k, at: e.at, label: e.label, kind: e.kind });
		if (k > limit) continue;
		if (e.kind === "probe") {
			const p = e.probe;
			if (probes.has(p.probeRef)) continue;
			const n = resolve(p.ref) ?? create(p.probeRef, p.question, e, k);
			probes.set(p.probeRef, { ...p, node: n.id, at: e.at, index: k });
			if (n.id === p.probeRef) n.provisional = true;
			n.lastDispatch = k;
			rawRecentEvents.push({ index: k, kind: "probe", ref: p.probeRef, nodeId: n.id });
			change(n, e, k, `派工 · ${p.question}`);
		}
		for (const edit of e.edits ?? []) {
			const n = nodes.get(edit.id) ?? create(edit.id, edit.question, e, k);
			const { link, sources, reviewed, ...set } = edit;
			// Replacing one condition must not acknowledge another prerequisite.
			if (edit.revisitOn) {
				set.revisitOn = edit.revisitOn.map((dep) => {
					const previous = n.revisitOn.find((old) => old.ref === dep.ref);
					return { ...dep, since: previous?.since ?? k };
				});
			}
			Object.assign(n, set);
			if (sources) n.sources = uniq([...n.sources, ...sources]);
			if (reviewed) {
				n.reviewed = uniq([...n.reviewed, ...reviewed]);
				// Keep the decision's evidence after a prerequisite is replaced or removed.
				for (const id of reviewed) {
					if (!n.links.some((x) => x.id === id)) n.links.push({ id, role: "review", at: e.at, index: k });
				}
			}
			if (!reviewed?.length && ["defer", "closed", "cancelled"].includes(edit.disposition)) n.reviewIndex = k;
			if (link) {
				n.links = n.links.filter((x) => x.id !== link.id);
				if (link.role !== "unlink") n.links.push({ ...link, at: e.at, index: k });
			}
			change(
				n,
				e,
				k,
				edit.why ||
					(link
						? `${link.role} · ${link.id}`
						: edit.invariant !== undefined
							? edit.invariant
								? `invariant · ${brief(edit.invariant, 100)}`
								: "unpin invariant"
							: edit.question || e.label),
			);
		}
		if (e.kind === "evidence") {
			const n = resolve(e.ref);
			if (!n || n.links.some((x) => x.id === e.evidenceId)) continue;
			n.links.push({ id: e.evidenceId, role: "test", index: k, at: e.at, ref: e.ref });
			rawRecentEvents.push({ index: k, kind: "evidence", ref: e.ref, evidenceId: e.evidenceId, nodeId: n.id });
			change(n, e, k, `实验 · ${brief(evidence.get(e.evidenceId)?.question ?? e.evidenceId)}`);
		}
	}
	const cutoff = past ? (all[limit - 1]?.at ?? "") : null;
	const active = trackSet((snapshot.transitions ?? []).filter((t) => !past || t.recordedAt <= cutoff));
	for (const n of nodes.values()) {
		if (!n.mergedInto) continue;
		const dst = resolve(n.id);
		if (dst && dst !== n) {
			for (const x of n.links) if (!dst.links.some((y) => y.id === x.id)) dst.links.push(x);
			dst.sources = uniq([...dst.sources, ...n.sources, n.id]);
			if (!dst.invariant && n.invariant) {
				dst.invariant = n.invariant;
				dst.invariantSource = n.invariantSource;
			}
		}
	}
	const list = [...nodes.values()];
	for (const n of list) {
		n.active = active.has(n.trackRef) && !closed.has(n.disposition);
		n.invariant = clean(n.invariant) || null;
		n.invariantSource = n.invariant ? (n.invariantSource ?? { kind: "leader" }) : null;
		n.probes = [];
		n.pending = [];
		n.conditions = [];
		n.watches = [];
		if (n.parent) n.parent = resolve(n.parent)?.id ?? n.parent;
	}
	for (const p of probes.values()) resolve(p.node)?.probes.push(p);
	const activeWatches =
		!past && Array.isArray(options.watches)
			? options.watches.filter((w) => w && (w.status === "watching" || w.deliveryState === "pending"))
			: [];
	// A checkpoint inherits research, never a live job or its authority.
	const jobs = new Map();
	if (!past && probes.size)
		for (const a of snapshot.actions ?? []) {
			const ref = a.metadata?.probeRef;
			if (!ref || !probes.has(ref) || (a.metadata.generation ?? 0) !== (snapshot.generation ?? 0)) continue;
			const key = ref + "|" + a.externalId;
			if (!jobs.has(key) || jobs.get(key).updatedAt <= a.updatedAt) jobs.set(key, a);
		}
	for (const a of jobs.values()) {
		const p = probes.get(a.metadata.probeRef);
		const runs = a.metadata.externalRuns ?? [];
		const jobWatches = activeWatches.filter((w) => w.ownerJobId && w.ownerJobId === a.externalId).map(normWatch);
		resolve(p.node)?.jobs.push({
			id: a.externalId,
			actorId: a.actorId,
			mission: a.label,
			status: a.status,
			report: a.status === "completed" ? brief(a.metadata.summary, 240) : "",
			active:
				live.has(a.status) ||
				runs.some((r) => !["completed", "failed", "cancelled"].includes(r.status)) ||
				jobWatches.length > 0,
			runs: runs.map((r) => ({ id: r.id, status: r.status })),
			watches: jobWatches,
			ref: p.probeRef,
		});
	}
	for (const n of list) {
		n.hypotheses = (past ? [] : (snapshot.projectState?.state?.hypotheses ?? []))
			.filter((h) => n.hypothesisRefs?.includes(h.id))
			.map(({ id, status, statement }) => ({ id, status, statement }));
		const nodeWatches = [];
		const seenWatchIds = new Set();
		const pushWatch = (nw) => {
			const key = nw.id ? String(nw.id) : null;
			if (key && seenWatchIds.has(key)) return;
			if (key) seenWatchIds.add(key);
			nodeWatches.push(nw);
		};
		for (const w of activeWatches) {
			if (w.frontierRef && resolve(w.frontierRef)?.id === n.id) pushWatch(normWatch(w));
		}
		for (const j of n.jobs) {
			for (const nw of j.watches ?? []) pushWatch(nw);
		}
		n.watches = nodeWatches;
		n.running = n.jobs.some((j) => j.active) || n.watches.length > 0;
		n.evidence = n.links.map((link) => {
			const r = evidence.get(link.id);
			return {
				...link,
				question: r?.question,
				conclusion: r?.conclusion,
				...(r?.observation ? { observation: brief(r.observation, 320) } : {}),
				...(r?.metrics ? { metrics: r.metrics } : {}),
				validity: r?.validityJudgment,
				mode: r?.evidenceMode,
			};
		});
		n.results = n.evidence.filter((x) => x.role === "test");
		n.unlinkedJobs = n.jobs.filter((job) => {
			if (job.status !== "completed" || job.active) return false;
			const design = probes.get(job.ref);
			return !n.results.some(
				(test) =>
					test.ref === job.ref || (test.index > design.index && (!test.ref || test.ref === n.id) && n.probes.length === 1),
			);
		});
	}
	for (const n of list) {
		for (const dep of n.revisitOn) {
			const parent = resolve(dep.ref);
			if (!parent) continue;
			const hits = parent.results.filter((x) => x.validity === "valid" && x.mode !== "validity_failure");
			n.conditions.push({ ref: parent.id, when: dep.when, evidenceIds: hits.map((x) => x.id) });
			if (!n.active || (!parent.active && parent.disposition !== "closed")) continue;
			for (const x of hits) {
				if (x.index <= Math.max(dep.since ?? 0, n.reviewIndex ?? 0) || n.reviewed.includes(x.id)) continue;
				n.pending.push({ ref: parent.id, when: dep.when, id: x.id, at: x.at, index: x.index });
			}
		}
		n.pending.sort((x, y) => y.index - x.index);
		if (n.pending.length) n.version = Math.max(n.version, n.pending[0].index);
		n.status = !n.active
			? n.disposition === "open"
				? "retired"
				: n.disposition
			: n.pending.length
				? "review"
				: n.disposition === "defer"
					? "defer"
					: n.running
						? "running"
						: n.results.length
							? "evidence"
							: n.probes.length
								? "dispatched"
								: n.revisitOn.length
									? "waiting"
									: "open";
	}
	const invariants = list
		.filter(
			(n) =>
				active.has(n.trackRef) &&
				n.disposition !== "cancelled" &&
				n.disposition !== "merged" &&
				!n.mergedInto &&
				clean(n.invariant),
		)
		.sort((a, b) => b.version - a.version)
		.map((n) => ({
			id: n.id,
			...(n.key ? { key: n.key } : {}),
			text: n.invariant,
			source: n.invariantSource,
			question: n.question,
			disposition: n.disposition,
			...(n.updatedAt ? { updatedAt: n.updatedAt } : {}),
		}));
	const recentEvents = rawRecentEvents.slice(-24).map((ev) => ({
		...ev,
		nodeId: resolve(ev.nodeId)?.id ?? ev.nodeId,
	}));
	return { version: limit, nodes: list, invariants, recentEvents, timeline, past, cutoff };
}

export function findQuestion(graph, ref) {
	const n = graph.nodes.find((n) => n.id === ref || n.probes.some((p) => p.probeRef === ref));
	if (!n) throw Error(`Unknown question or design ${ref}. Use research_frontier(view).`);
	return n.mergedInto ? findQuestion(graph, n.mergedInto) : n;
}

function checkGraph(nodes) {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	for (const related of [(n) => [n.parent, n.mergedInto], (n) => [n.mergedInto, ...n.revisitOn.map((d) => d.ref)]]) {
		const path = new Set(),
			done = new Set();
		function visit(id) {
			if (!id || done.has(id)) return;
			if (path.has(id)) throw Error("Cyclic research relationship at " + id);
			const n = byId.get(id);
			if (!n) throw Error("Unknown research reference " + id);
			path.add(id);
			related(n).forEach(visit);
			path.delete(id);
			done.add(id);
		}
		for (const id of byId.keys()) visit(id);
	}
}

export function frontierChange(snapshot, scope, input, source, trackRef, entries = []) {
	const graph = buildFrontier(snapshot, scope);
	const aliases = new Map(),
		edits = [];
	const prior = new Map(graph.nodes.map((n) => [n.id, n]));
	const existing = (id) => findQuestion(graph, id).id;
	const idFor = (key) => {
		if (aliases.has(key)) return aliases.get(key);
		const id = existing(key);
		if (prior.get(id).trackRef !== trackRef) throw Error("Cannot bind a question across research tracks");
		return id;
	};
	const next = () => uid("Q");
	const directions = input.directions ?? [];
	const text = (value) => {
		const q = clean(value);
		if (!q) throw Error("Provide a research question");
		return q;
	};
	let values;
	if (input.action === "plan") {
		const id = next();
		const adoptedIds = uniq((input.adopt ?? []).map((adoptedRef) => idFor(adoptedRef)));
		values = [
			{
				id,
				question: text(input.question),
				parent: input.parent,
				sourceRefs: input.sourceRefs,
				why: input.why,
				...(input.invariant !== undefined ? { invariant: input.invariant } : {}),
			},
			...directions.map((d) => {
				if (!d.key || aliases.has(d.key) || prior.has(d.key)) throw Error("Each direction needs a distinct local key");
				const child = next();
				aliases.set(d.key, child);
				return { ...d, id: child, parent: id };
			}),
			...adoptedIds.map((adoptedId) => ({ id: adoptedId, parent: id })),
		];
	} else {
		const rawChanges = input.changes ?? [];
		if (!rawChanges.length) throw Error("Specify at least one change");
		values = rawChanges.map((c) => {
			if (c.ref) return { ...c, id: existing(c.ref) };
			const id = next();
			if (c.key !== undefined) {
				const k = clean(c.key);
				if (!k || aliases.has(k) || prior.has(k)) throw Error("Each new question key must be distinct");
				aliases.set(k, id);
				return { ...c, key: k, id };
			}
			return { ...c, id };
		});
	}
	for (const v of values) {
		const old = prior.get(v.id);
		if (old && v.version != null && old.version !== v.version) throw Error(`${v.ref} changed. View before revising.`);
		if (v.parent && prior.has(v.parent) && prior.get(v.parent).trackRef !== trackRef)
			throw Error("Parent belongs to a different route");
		if (old && old.trackRef !== trackRef) throw Error("Use the question's own trackRef");
		const edit = { id: v.id };
		if (v.key) edit.key = v.key;
		if (!old || v.question !== undefined) edit.question = text(v.question);
		if (v.parent !== undefined)
			edit.parent =
				v.parent === null || v.parent === "" ? null : edits.some((t) => t.id === v.parent) ? v.parent : idFor(v.parent);
		if (v.test !== undefined) edit.test = clean(v.test);
		if (v.disposition) {
			if (v.disposition !== "open" && !clean(v.why)) throw Error("State why this question is deferred, closed or cancelled");
			edit.disposition = v.disposition;
		}
		if (v.why) edit.why = clean(v.why);
		if (v.sourceRefs?.length) edit.sources = v.sourceRefs;
		if (v.revisitOn) edit.revisitOn = v.revisitOn.map((c) => ({ ref: idFor(c.ref), when: text(c.when) }));
		if (v.mergeInto) {
			edit.mergedInto = idFor(v.mergeInto);
			edit.disposition = "merged";
		}
		if (v.hypothesisRefs) {
			const known = new Set((snapshot.projectState?.state?.hypotheses ?? []).map((h) => h.id));
			if (v.hypothesisRefs.some((id) => !known.has(id))) throw Error("Only reference existing hypotheses");
			edit.hypothesisRefs = v.hypothesisRefs;
		}
		const validId = (id) => {
			const e = snapshot.evidence.find((x) => x.id === id);
			if (
				!e ||
				(!scope.branchId &&
					(e.source?.workspaceKey
						? e.source.workspaceKey !== scope.workspaceKey
						: e.source?.workspaceRoot !== scope.workspaceRoot))
			)
				throw Error("Unknown experiment in this workspace: " + id);
			if (e.trackRef && e.trackRef !== trackRef && v.link?.role === "test")
				throw Error("Evidence from another route is context only");
			return id;
		};
		if (v.invariant !== undefined) {
			const pin = v.invariant;
			if (pin === false) {
				edit.invariant = null;
				edit.invariantSource = null;
			} else if (pin?.kind === "user_rule") {
				const entry = entries.find((e) => e.id === pin.entryId && e.type === "message" && e.message?.role === "user");
				const content = entry?.message?.content;
				const parts =
					typeof content === "string" ? [content] : (content ?? []).filter((b) => b.type === "text").map((b) => b.text);
				const quote = clean(pin.quote);
				if (!quote || !parts.some((part) => part.includes(quote)))
					throw Error("A user rule requires an exact quote from a user entry in this session");
				edit.invariant = quote;
				edit.invariantSource = { kind: "user_rule", sessionId: source.sessionId, entryId: entry.id };
			} else if (pin?.kind === "experiment") {
				const id = validId(pin.evidenceId);
				const record = snapshot.evidence.find((e) => e.id === id);
				if (
					record.validityJudgment !== "valid" ||
					record.evidenceMode === "validity_failure" ||
					(record.trackRef && record.trackRef !== trackRef) ||
					!clean(record.conclusion)
				)
					throw Error("An experimental invariant needs a valid result with a conclusion on this research track");
				edit.invariant = clean(record.conclusion);
				edit.invariantSource = { kind: "experiment", evidenceId: id, evidenceMode: record.evidenceMode };
			} else {
				const value = pin === true ? clean(v.why || old?.why) : typeof pin === "string" ? clean(pin) : "";
				if (!value) throw Error("Pin a specific statement or provide why. A question alone is not a finding.");
				edit.invariant = value;
				edit.invariantSource = { kind: "leader" };
			}
		}
		if (v.reviewed) edit.reviewed = v.reviewed.map(validId);
		if (v.link || v.origin) edit.link = { id: validId(v.link?.id ?? v.origin), role: v.link?.role ?? "origin" };
		if (Object.keys(edit).length < 2) throw Error("Specify what changed");
		edits.push(edit);
	}
	const preview = new Map(prior);
	for (const edit of edits) {
		const n = { revisitOn: [], ...preview.get(edit.id), ...edit };
		preview.set(edit.id, n);
	}
	checkGraph([...preview.values()]);
	return {
		kind: input.action,
		trackRef,
		workspaceKey: scope.workspaceKey,
		source,
		edits,
		label: brief(input.question ?? input.why ?? edits[0].why ?? edits[0].question ?? edits[0].id),
		aliases: Object.fromEntries(aliases),
	};
}

export function resolveDesign(input, graph, trackRef) {
	const e = input.experiment;
	if (!e) return input;
	const n = e.ref ? findQuestion(graph, e.ref) : null;
	if (n && (!n.active || n.trackRef !== trackRef || n.disposition === "defer"))
		throw Error("Question is paused or belongs to a different route. Review before dispatch.");
	const question = clean(e.question) || n?.question;
	if (!question) throw Error("Experiment requires a question or ref");
	const design = { ...e, question, probeRef: uid("P"), ...(n ? { ref: n.id } : {}) };
	if (n) {
		const parent = graph.nodes.find((x) => x.id === n.parent);
		const context = [
			parent?.question,
			parent?.test,
			parent?.why,
			n.test,
			n.why,
			...n.revisitOn.map((d) => d.when),
			...n.conditions.flatMap((d) => {
				const target = findQuestion(graph, d.ref);
				return target.results
					.filter((r) => d.evidenceIds.includes(r.id))
					.slice(-1)
					.map((r) => `Related evidence ${r.id}: ${brief(r.conclusion)}`);
			}),
			...n.results.slice(-2).map((r) => `${r.id} (${r.validity}): ${brief(r.conclusion)}`),
		]
			.filter(Boolean)
			.join("\n");
		if (context) design.context = context;
	}
	return { ...input, experiment: design };
}

export function resolveEvidenceQuestion(input, graph) {
	if (typeof input === "string") return { question: input.trim() };
	const n = findQuestion(graph, input.ref);
	const p = n.probes.find((p) => p.probeRef === input.ref);
	const question = clean(input.detail) || p?.question || n.question;
	return { question, frontierRef: input.ref, trackRef: n.trackRef };
}

function formatWatchTag(w) {
	if (w.kind === "slurm") return `watch slurm:${w.jobId ?? brief(w.label, 40)}${w.slurmState ? ` (${w.slurmState})` : ""}`;
	return `watch ${w.kind}:${brief(w.label ?? w.id, 60)}`;
}

export function frontierSummary(graph, { ref, limit = 6, details = false, offset = 0, includeInvariants = true } = {}) {
	const ranked = graph.nodes
		.filter((n) => n.active)
		.sort((a, b) => Number(!!b.pending.length) - Number(!!a.pending.length) || b.version - a.version);
	const n = ref ? findQuestion(graph, ref) : null;
	const selected = n
		? [
				n,
				...ranked.filter(
					(x) => x !== n && (x.parent === n.id || (x.parent && x.parent === n.parent) || x.pending.some((v) => v.ref === n.id)),
				),
			]
		: ranked;
	const invLines =
		includeInvariants && !ref && offset === 0 && graph.invariants?.length
			? [
					"INVARIANTS (pinned project rules/findings):",
					...graph.invariants.map(
						(inv) =>
							`- ${inv.id}${inv.key ? ` [${inv.key}]` : ""} (${inv.source?.kind ?? "leader"}): ${brief(inv.text, details ? 300 : 140)}`,
					),
				]
			: [];
	const lines = selected.slice(offset, offset + limit).map((q) => {
		const p = q.probes.at(-1),
			r = q.results.at(-1);
		return [
			`${q.id} v${q.version} [${q.key ? q.key + " · " : ""}${q.status}${q.parent ? " / " + q.parent : ""}] ${brief(q.question, details ? 600 : 128)}`,
			q.invariant ? `INVARIANT (${q.invariantSource?.kind ?? "leader"}) ${brief(q.invariant, 140)}` : null,
			q.test ? `test ${brief(q.test)}` : null,
			...q.hypotheses.map((h) => `${h.id} [${h.status}] ${brief(h.statement, 100)}`),
			...q.conditions.map((d) => `wait ${d.ref} · ${brief(d.when, 100)}`),
			q.pending.length
				? `REVIEW ${uniq(q.pending.map((x) => x.id))
						.slice(0, 3)
						.join(
							", ",
						)} · Review the specific prerequisite. Separate a narrower test from full success. If waiting on another branch, state what it must resolve and update revisitOn. This is neither a result nor permission.`
				: null,
			p ? `design ${p.probeRef}` : null,
			...(q.watches ?? []).slice(0, 3).map(formatWatchTag),
			...q.unlinkedJobs
				.slice(-2)
				.map(
					(job) => `${job.ref} worker returned, no linked test yet. ${job.report || "Inspect the receipt before using it."}`,
				),
			r ? `${r.id} [${r.validity}] ${brief(r.conclusion)}` : null,
			q.why ? brief(q.why) : null,
		]
			.filter(Boolean)
			.join(" · ");
	});
	if (selected.length > limit + offset)
		lines.push(`+${selected.length - limit - offset} more · research_frontier(action="view", offset=${offset + limit})`);
	return [...invLines, ...lines].join("\n");
}

export function unplannedProvisionalHint(graph) {
	const provisionals = (graph?.nodes ?? []).filter((n) => n.active && n.provisional && !n.parent);
	if (provisionals.length < 2) return "";
	const ids = provisionals
		.slice(0, 6)
		.map((n) => n.id)
		.join(", ");
	const extra = provisionals.length > 6 ? ` (+${provisionals.length - 6} more)` : "";
	return `Unplanned provisional designs (${provisionals.length}): ${ids}${extra}. Organize them under a shared question with research_frontier(action="plan", adopt=[...]) or research_frontier(action="revise") so sibling tradeoffs stay visible.`;
}

export function deepFocusHint(graph, targetRef) {
	const nodes = graph?.nodes ?? [];
	if (!nodes.length) return "";
	const events = (graph?.recentEvents ?? []).filter((ev) => ev && (ev.kind === "probe" || ev.kind === "evidence") && ev.nodeId);
	if (events.length < 3) return "";
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const resolveId = (id) => {
		let n = byId.get(id);
		const seen = new Set();
		while (n?.mergedInto && !seen.has(n.id)) {
			seen.add(n.id);
			n = byId.get(n.mergedInto);
		}
		return n?.id ?? null;
	};
	const chain = (id) => {
		const out = [];
		const seen = new Set();
		let cur = resolveId(id);
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			out.push(cur);
			cur = byId.get(cur)?.parent ?? null;
			if (cur) cur = resolveId(cur);
		}
		return out;
	};
	const tail3 = events.slice(-3);
	const chains = tail3.map((ev) => chain(ev.nodeId));
	if (chains.some((c) => !c.length)) return "";
	const common = chains[0].find((id) => chains[1].includes(id) && chains[2].includes(id));
	if (!common) return "";
	const focus = byId.get(common);
	if (!focus || !focus.active) return "";
	if (targetRef) {
		let target = null;
		try {
			target = findQuestion(graph, targetRef);
		} catch {
			target = null;
		}
		if (!target) return "";
		if (!chain(target.id).includes(focus.id) && !chain(focus.id).includes(target.id)) return "";
	}
	const activeParents = new Set(nodes.filter((n) => n.active && n.parent).map((n) => n.parent));
	const isLeaf = !activeParents.has(focus.id);
	const isNonRoot = Boolean(focus.parent);
	if (!isLeaf && !isNonRoot) return "";
	let streak = 0;
	for (let i = events.length - 1; i >= 0; i -= 1) {
		if (chain(events[i].nodeId).includes(focus.id)) streak += 1;
		else break;
	}
	if (streak < 3) return "";
	const focusLineage = new Set(chain(focus.id));
	const siblings = nodes
		.filter((n) => {
			if (!n.active || n.running) return false;
			if (n.status !== "open" && n.status !== "review") return false;
			if (n.id === focus.id || focusLineage.has(n.id)) return false;
			if (chain(n.id).includes(focus.id)) return false;
			return true;
		})
		.sort((a, b) => Number(b.status === "review") - Number(a.status === "review") || b.version - a.version);
	if (!siblings.length) return "";
	const rootId = chain(focus.id).at(-1);
	const rootNode = rootId && rootId !== focus.id ? byId.get(rootId) : null;
	const goalText = rootNode ? `${rootNode.id} ("${brief(rootNode.question, 70)}")` : "the root goal";
	const sibText = siblings
		.slice(0, 3)
		.map((s) => `${s.id} [${s.status}] ${brief(s.question, 60)}`)
		.join(" | ");
	return [
		`Deep-focus check (${streak} consecutive steps on ${focus.id} "${brief(focus.question, 80)}"): if ${focus.id} is completely solved, how much does it move ${goalText}?`,
		`Open/review sibling ${siblings.length === 1 ? "branch" : "branches"}: ${sibText}.`,
	].join("\n");
}

export function nextFrontierAction(graph) {
	const choices = graph?.nodes.filter((n) => n.active) ?? [];
	const pending = choices.filter((n) => n.pending.length);
	if (pending.length)
		return pending.map((n) => `Review ${n.id} · ${n.question} (${n.pending[0].ref}: ${n.pending[0].when})`).join(" | ");
	const parents = new Set(choices.map((n) => n.parent));
	const leaves = choices.filter((n) => !parents.has(n.id) && n.status !== "defer");
	return leaves
		.sort((a, b) => b.version - a.version)
		.slice(0, 4)
		.map((n) => `${n.id} [${n.status}] ${brief(n.question, 78)}`)
		.join(" | ");
}

// Only attach unseen changes at an existing call boundary. Keep prior prompt
// bytes immutable; the receipt is part of the ordinary persisted conversation.
export function frontierDelta(graph, since) {
	if (graph.version <= since) return "";
	return graph.nodes
		.filter((n) => n.active && (n.version > since || n.pending.some((x) => x.index > since)))
		.sort((a, b) => Number(!!b.pending.length) - Number(!!a.pending.length) || b.version - a.version)
		.slice(0, 5)
		.map((n) => {
			const items = [n.id + " [" + n.status + "] " + brief(n.question, 100)];
			if (n.pending.length) items.push("REVIEW " + n.pending[0].id + " · " + brief(n.pending[0].when, 110));
			else if (n.probes.length) items.push("design " + n.probes.at(-1).probeRef);
			return items.join(" · ");
		})
		.join("\n");
}

// The supervisor can tell us a watch settled. It cannot tell us whether a
// particular device is idle, nor authorize a new job.
export function frontierOpportunity(graph) {
	const parents = new Set(graph.nodes.map((n) => n.parent));
	const candidates = graph.nodes.filter(
		(n) => n.active && !n.running && !parents.has(n.id) && (n.status === "review" || n.status === "open"),
	);
	if (!candidates.length) return "";
	return (
		"Review independent options if resources are actually available and work is authorized: " +
		candidates
			.slice(0, 4)
			.map((n) => `${n.id} [${n.status}] ${brief(n.question, 90)}`)
			.join(" | ")
	);
}

export function currentFrontierQuestion(graph) {
	const roots = graph.nodes.filter((n) => n.active && !n.parent && !n.provisional);
	const focus = graph.nodes.filter((n) => n.active && n.pending.length).sort((a, b) => b.version - a.version)[0];
	if (focus?.parent) {
		const parent = graph.nodes.find((n) => n.id === focus.parent && n.active);
		if (parent) return parent.question;
	}
	return roots.sort((a, b) => b.version - a.version)[0]?.question;
}

// A project opened after upgrade may have designs only in retained job files.
// Surface a few for orientation. No inferred graph links or history rewrites.
export async function priorDesigns(snapshot, scope, root = join(scope.runtimeRoot, "..", "..")) {
	const candidates = new Map();
	for (const a of [...(snapshot.actions ?? [])].reverse()) {
		if (
			a.kind !== "subagent" ||
			a.metadata?.workspaceKey !== scope.workspaceKey ||
			(a.metadata?.generation ?? 0) !== (snapshot.generation ?? 0) ||
			!/^[a-z0-9_-][a-z0-9_.-]*$/i.test(a.externalId ?? "")
		)
			continue;
		candidates.set(a.externalId, a.metadata.backend);
		if (candidates.size === 12) break;
	}
	const designs = await Promise.all(
		[...candidates].map(async ([id, backend]) => {
			const folder = backend === "codex" ? join(root, "codex", "jobs") : join(root, "subagents");
			const job = await readFile(join(folder, id, "job.json"), "utf8")
				.then(JSON.parse)
				.catch(() => null);
			if (
				!job?.experiment?.question ||
				job.workspaceKey !== scope.workspaceKey ||
				job.projectKey !== scope.projectKey ||
				(job.branchId ?? null) !== (scope.branchId ?? null)
			)
				return null;
			return { id, question: job.experiment.question, outcomes: job.experiment.distinguishingOutcomes ?? [] };
		}),
	);
	return designs.filter(Boolean).slice(0, 5);
}
