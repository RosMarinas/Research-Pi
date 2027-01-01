// node --test scripts/verify-research-frontier.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Check } from "typebox/value";
import { executeActorWatch } from "../.pi/lib/subagent-run-watch.mjs";
import { createSubagentSessionManager } from "../.pi/lib/subagent-sessions.mjs";
import { CODEX_ADVISOR_PROFILE } from "../.pi/lib/project-boundary.mjs";
import { startCodexJob, waitForCodexJob, resumeCodexJob } from "../.pi/lib/codex-jobs.mjs";
import { planLeaderMailboxBatch } from "../.pi/lib/runtime-mailbox-delivery.mjs";
import { captureTwinSignal } from "../.pi/lib/companion-twin.mjs";
import registerFrontier, { pinSignal } from "../.pi/extensions/research-frontier.ts";
import registerEvidence from "../.pi/extensions/record-experiment.ts";
import {
	initializeResearchRuntime,
	readRuntimeSnapshot,
	resolveResearchRuntime,
	projectRuntimeEvents,
	registerSubagentRuntimeJob,
	recordSubagentRuntimeEvent,
	attachRuntimeActor,
	readRuntimeEvents,
	recordResearchTransition,
	runtimeActorAttachment,
} from "../.pi/lib/research-runtime.mjs";
import researchRuntimeExtension from "../.pi/extensions/research-runtime.ts";
import { getRuntimeUiAdapter, registerSubagentRuntimeAdapter } from "../.pi/lib/research-runtime-adapters.mjs";
import { dispatchRuntimeSubagent, selectRuntimeSubagent } from "../.pi/lib/runtime-subagents.mjs";
import { buildFrontier, findQuestion, frontierDelta, frontierSummary } from "../.pi/lib/research-frontier.mjs";
import { buildProjectView, renderProjectView } from "../.pi/lib/project-view.mjs";
import { activeWatches, experimentHistory, frontierPanel, frontierCursor } from "../web/runtime-panel.mjs";
import { analysisSessionToolBlockReason } from "../.pi/extensions/research-runtime-sanitize.ts";

test("ACP can advertise experiment metrics as a scalar map alongside linked questions", () => {
	let tool;
	registerEvidence({ registerTool(definition) { tool = definition; } });
	const schema = tool.parameters;
	assert.equal(tool.name, "record_experiment");
	assert.doesNotMatch(JSON.stringify(schema), /"patternProperties":/);
	const record = {
		question: { ref: "P1", alsoAffects: [{ ref: "Q2", role: "context" }] },
		intervention: "paired replay",
		observation: "43 of 48",
		validityJudgment: "valid",
		validityChecks: ["paired"],
		conclusion: "local only",
	};
	assert.ok(Check(schema, record));
	assert.ok(Check(schema, { ...record, metrics: { correct: 43, unit: "notes" } }));
	for (const value of [false, [43], { correct: 43 }, null]) {
		assert.equal(Check(schema, { ...record, metrics: { invalid: value } }), false);
	}
});

async function fixture(t, legacy = false) {
	const root = mkdtempSync(join(tmpdir(), "pi-frontier-"));
	const saved = { ...process.env };
	t.after(() => {
		for (const k of ["RESEARCH_PI_RUNTIME_DIR", "RESEARCH_PI_STATE_DIR", "RESEARCH_PI_DEV_MODE"]) {
			if (saved[k] == null) delete process.env[k];
			else process.env[k] = saved[k];
		}
		rmSync(root, { recursive: true, force: true });
	});
	const cwd = join(root, "workspace");
	mkdirSync(cwd);
	Object.assign(process.env, {
		RESEARCH_PI_RUNTIME_DIR: join(root, "runtime"),
		RESEARCH_PI_STATE_DIR: join(root, "state"),
		RESEARCH_PI_DEV_MODE: "0",
	});
	const sessionId = "isolated";
	const runtime = legacy ? await resolveResearchRuntime(cwd) : await initializeResearchRuntime(cwd, { sessionId });
	if (legacy) await attachRuntimeActor(runtime, "research-leader", { sessionId });
	const tools = {},
		history = [];
	const ctx = {
		cwd,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => history,
			getLeafId: () => null,
			getSessionFile: () => null,
		},
	};
	const api = {
		registerTool(d) {
			tools[d.name] = d;
		},
		appendEntry(kind, data) {
			history.push({ type: "custom", customType: kind, data });
		},
		exec: async () => ({ code: 1 }),
	};
	registerFrontier(api);
	registerEvidence(api);
	let callId = 0;
	const call = (name, x) => tools[name].execute(String(++callId), x, undefined, undefined, ctx);
	const plan = (x) => call("research_frontier", x);
	const record = (question, overrides = {}) =>
		call("record_experiment", {
			question,
			intervention: "matched trials",
			observation: "43 of 48",
			conclusion: "local only",
			validityChecks: ["paired"],
			validityJudgment: "valid",
			...overrides,
		});
	const read = () => readRuntimeSnapshot(runtime);
	const graph = async () => buildFrontier(await read(), runtime);
	const start = async (experiment, mission = "test") => {
		const { job } = await dispatchRuntimeSubagent({
			runtime,
			backend: "pi",
			defaults: { model: "fake" },
			mission,
			role: "advisor",
			leaderSessionId: sessionId,
			cwd,
			ctx,
			task: "probe",
			researchTrackRef: "project:initial",
			workspaceKey: runtime.workspaceKey,
			branchId: runtime.branchId,
			projectKey: runtime.projectKey,
			experiment,
		});
		return job;
	};
	let serial = 0;
	t.after(
		registerSubagentRuntimeAdapter("pi", {
			list: async () => [],
			start: async (job) => ({ ...job, branchId: job.runtime.branchId, id: "job-" + ++serial, status: "running" }),
		}),
	);
	return { read, graph, start, runtime, plan, record, cwd, history, api, call, ctx };
}
const proposal = {
	action: "plan",
	question: "Improve performance",
	directions: [
		{ key: "A", question: "Find solutions?", test: "replay" },
		{ key: "B", question: "Use feedback?" },
		{ key: "C", question: "Learn solutions?", revisitOn: [{ ref: "A", when: "replicable gains" }] },
	],
};
for (const legacy of [false, true])
	test(`${legacy ? "legacy" : "branch"} · A/B independent, A triggers a review of C without evidence transfer`, async (t) => {
		const { plan, read, record, graph, runtime, start, cwd } = await fixture(t, legacy);
		const { A, B, C } = (await plan(proposal)).details.aliases;
		assert.equal((await read()).revision, 0);
		const job = await start({ ref: A });
		const probe = job.experiment.probeRef;
		assert.match(job.experiment.context, /replay/);
		assert.equal(findQuestion(await graph(), probe).id, A);
		await registerSubagentRuntimeJob(runtime, {
			...job,
			status: "completed",
			externalRuns: [{ id: "s1", status: "running" }],
		});
		assert.equal(findQuestion(await graph(), A).running, true);
		assert.equal(findQuestion(await graph(), C).status, "waiting");
		await record({ ref: B });
		await record({ ref: probe, detail: "setup failure" }, { validityJudgment: "invalid" });
		assert.equal(findQuestion(await graph(), C).status, "waiting");
		const before = (await graph()).version;
		const q = { ref: probe, detail: "matched replay" };
		const r = await record(q, { runId: "14886" });
		assert.match(r.content[0].text, /REVIEW/);
		assert.equal(r.details.question, q.detail);
		const id = r.details.id;
		const view = await graph();
		assert.equal(findQuestion(view, C).results.length, 0);
		assert.equal(findQuestion(view, C).pending[0].id, id);
		assert.match(frontierDelta(view, before), /REVIEW/);
		assert.equal(frontierDelta(view, view.version), "");
		const old = frontierPanel(await read(), runtime, before);
		assert.equal(findQuestion(old, C).status, "waiting");
		assert.equal(findQuestion(old, A).jobs.length, 0);
		assert.equal(old.timeline[before - 1].index, before);
		assert.equal(findQuestion(view, A).probes.length, 1);
		const pv = buildProjectView({ runtime, snapshot: await read() });
		assert.match(renderProjectView(pv, { snapshot: true }), /replicable gains/);
		assert.ok(pv.researchNext.includes(C));
		await plan({
			action: "revise",
			changes: [
				{ ref: C, disposition: "defer", why: "need safe demos", reviewed: [id] },
				{ question: "Roll search?", origin: id, parent: A },
			],
		});
		const after = await graph();
		assert.equal(findQuestion(after, C).status, "defer");
		assert.equal((await record(q, { runId: "14886" })).details.duplicateSkipped, true);
		assert.equal((await graph()).version, after.version);
		const records = experimentHistory(await read(), runtime, [], cwd);
		assert.deepEqual(
			records
				.find((x) => x.id === id)
				.links.map((x) => x.role)
				.sort(),
			["origin", "review", "test"],
		);
		await record({ ref: A, detail: "independent set" });
		assert.equal(findQuestion(await graph(), C).status, "review");
		await plan({ action: "revise", changes: [{ ref: C, disposition: "cancelled", why: "stop" }] });
		await record({ ref: A, detail: "late reply" });
		assert.equal(findQuestion(await graph(), C).pending.length, 0);
		const replay = projectRuntimeEvents(runtime, await readRuntimeEvents(runtime));
		assert.deepEqual(buildFrontier(replay, runtime), await graph());
	});
test("Independent design, delayed association, grouping and merge survive projection", async (t) => {
	const { start, read, record, plan, graph } = await fixture(t);
	await start(undefined);
	assert.equal((await graph()).nodes.length, 0);
	const job = await start({ question: "States?", validityChecks: [], distinguishingOutcomes: [] });
	const ref = job.experiment.probeRef;
	assert.ok(findQuestion(await graph(), ref).provisional);
	const e = await record("same snapshots", { runId: "142" });
	const rev = (await read()).revision;
	await record({ ref, detail: "same snapshots" }, { runId: "142" });
	assert.equal(findQuestion(await graph(), ref).links[0].id, e.details.id);
	assert.equal((await read()).revision, rev);
	const { A, B } = (await plan(proposal)).details.aliases;
	await plan({ action: "revise", changes: [{ ref, parent: B }] });
	await assert.rejects(plan({ action: "revise", changes: [{ ref: B, parent: ref }] }), /Cyclic/);
	await plan({ action: "revise", changes: [{ ref, mergeInto: A }] });
	assert.equal(findQuestion(await graph(), ref).id, A);
	assert.equal(findQuestion(await graph(), A).results.length, 1);
	assert.match(frontierSummary(await graph()), /Find solutions/);
});
test("Version, route, clean, Analysis and owner isolation", async (t) => {
	const { plan, graph, read, runtime, history, start } = await fixture(t);
	const { A } = (await plan(proposal)).details.aliases;
	await assert.rejects(plan({ action: "revise", changes: [{ ref: A, why: "stale", version: 0 }] }), /changed/);
	assert.match(analysisSessionToolBlockReason("analysis", "research_frontier", { action: "plan" }), /cannot/);
	assert.equal(analysisSessionToolBlockReason("analysis", "research_frontier", { action: "view" }), null);
	const epoch = runtimeActorAttachment(await read(), "research-leader", "isolated").epoch;
	await recordResearchTransition(runtime, {
		sessionId: "isolated",
		attachmentEpoch: epoch,
		id: "other",
		to: "different goal",
		oldDisposition: "superseded",
		reason: "new requirement",
		authorityRefs: ["user:1"],
	});
	assert.equal(frontierSummary(await graph()), "");
	await assert.rejects(start({ ref: A }), /paused|different route/);
	await attachRuntimeActor(runtime, "research-leader", { sessionId: "another" });
	await assert.rejects(plan(proposal), /attach|session|owner/i);
	history.push({ type: "custom", customType: "research-runtime-session-policy", data: { policy: "clean" } });
	await assert.rejects(plan({ action: "view" }), /Clean/);
});
test("Board prefers newer structured plans to an old transition and preserves decision conditions", () => {
	const runtime = { projectKey: "x", workspaceRoot: "/example" };
	const state = {
		researchQuestion: "current?",
		nextExperiment: { question: "new?", distinguishingOutcomes: ["revisit transfer"] },
	};
	const transition = { id: "old", to: "main", revision: 1, nextDecision: "ancient" };
	const view = buildProjectView({
		runtime,
		snapshot: {
			projectState: { state, revision: 2, source: { trackRef: "transition:old" } },
			activeTransition: transition,
			transitions: [transition],
			evidence: [],
			actions: [],
			messages: [],
			actors: [],
			revision: 2,
		},
	});
	assert.equal(view.researchNext, "new?");
	assert.doesNotMatch(renderProjectView(view), /ancient/);
	assert.match(renderProjectView(view), /revisit transfer/);
});

test("Changing the question map preserves evidence and does not grant work to a fork or rewound branch", async (t) => {
	const { runtime, plan, record, start, read, graph } = await fixture(t);
	const { A, B, C } = (await plan(proposal)).details.aliases;
	await start({ ref: A });
	const {
		details: { id },
	} = await record({ ref: A });
	const state = await read();
	const history = state.frontierEvents;
	const frozen = {
		...state,
		projectState: { state: { hypotheses: [{ id: "H1", status: "active", statement: "possible" }] } },
	};
	const fork = projectRuntimeEvents({ ...runtime, branchId: "fork" }, [
		{
			type: "branch.forked",
			id: "fork",
			at: new Date().toISOString(),
			data: { research: frozen, checkpoint: { branchId: runtime.branchId, checkpointId: "cp" } },
		},
	]);
	const copy = buildFrontier(fork, { ...runtime, branchId: "fork" });
	assert.equal(findQuestion(copy, A).jobs.length, 0);
	assert.equal(findQuestion(copy, A).results[0].id, id);
	assert.equal(findQuestion(copy, C).pending[0].id, id);
	await plan({
		action: "revise",
		changes: [{ ref: C, revisitOn: [{ ref: B, when: "test another prerequisite" }], disposition: "defer", why: "wait for B" }],
	});
	await record({ ref: A, detail: "A again" });
	assert.equal(findQuestion(await graph(), C).pending.length, 0);
	await record({ ref: B, detail: "feedback" });
	assert.equal(findQuestion(await graph(), C).pending.length, 1);
	const rewind = projectRuntimeEvents(
		runtime,
		[
			{
				type: "branch.rewound",
				id: "rewind",
				at: new Date().toISOString(),
				data: { research: frozen, checkpoint: { branchId: runtime.branchId, checkpointId: "cp" } },
			},
		],
		await read(),
	);
	assert.equal(rewind.frontierEvents.length, history.length);
	assert.equal(findQuestion(buildFrontier(rewind, runtime), A).jobs.length, 0);
	assert.equal(findQuestion(buildFrontier(rewind, runtime), C).pending[0].ref, A);
});

test("Legacy worktrees do not receive each other's question graph", async (t) => {
	const { read, plan, record, runtime } = await fixture(t, true);
	const { A } = (await plan(proposal)).details.aliases;
	await record({ ref: A });
	const foreign = { ...runtime, workspaceKey: "workspace-foreign", workspaceRoot: "/foreign" };
	const graph = frontierPanel(await read(), foreign);
	assert.deepEqual(graph.nodes, []);
	assert.equal(graph.unlinkedCount, 0);
});

test("Availability hints mention only independent open directions, not a waiting or running branch", async (t) => {
	const { frontierOpportunity } = await import("../.pi/lib/research-frontier.mjs");
	const { plan, start, record, graph } = await fixture(t);
	const { A, B, C } = (await plan(proposal)).details.aliases;
	await start({ ref: A });
	const hint = frontierOpportunity(await graph());
	assert.ok(hint.includes(B) && !hint.includes(C) && !hint.includes(A));
	await record({ ref: A });
	assert.ok(frontierOpportunity(await graph()).includes(C));
});

test("Real delegation tool returns a usable experiment reference and retains independent review", async (t) => {
	const { default: register } = await import("../.pi/extensions/codex-delegate.ts");
	const { api, call, plan, record, graph } = await fixture(t);
	register({ ...api, on() {}, registerCommand() {} });
	const { A, C } = (await plan(proposal)).details.aliases;
	const answer = await call("subagent", {
		action: "start",
		backend: "pi",
		role: "advisor",
		mission: "inspect",
		task: "compare controls",
		experiment: { ref: A },
	});
	assert.equal(answer.isError, undefined, answer.content[0].text);
	const ref = answer.details.experiment.probeRef;
	assert.ok(answer.content[0].text.includes(ref));
	assert.ok(answer.content[0].text.includes(C));
	await record({ ref });
	assert.equal(findQuestion(await graph(), C).status, "review");
});

test("Unfiled reports are visible, do not become scientific evidence, and disappear on filing", async (t) => {
	const { runtime, plan, start, graph, record } = await fixture(t);
	const { A, C } = (await plan(proposal)).details.aliases;
	const job = await start({ ref: A });
	await registerSubagentRuntimeJob(runtime, {
		...job,
		status: "completed",
		result: { summary: "worker thinks the intervention worked" },
	});
	const g = await graph();
	assert.equal(findQuestion(g, A).unlinkedJobs.length, 1);
	assert.match(frontierSummary(g), /no linked test/);
	assert.equal(findQuestion(g, C).status, "waiting");
	await record({ ref: job.experiment.probeRef });
	assert.equal(findQuestion(await graph(), A).unlinkedJobs.length, 0);
});

test("Reviewing one dependency leaves all other evidence pending across a defer, new condition and replay", async (t) => {
	const { plan, read, runtime, record, graph } = await fixture(t);
	const input = structuredClone(proposal);
	input.directions[2].revisitOn.push({ ref: "B", when: "control gains" });
	const { A, B, C } = (await plan(input)).details.aliases;
	const a = (await record({ ref: A })).details.id;
	const b = (await record({ ref: B })).details.id;
	const revise = (change) => plan({ action: "revise", changes: [{ ref: C, ...change }] });
	const pending = (g) => findQuestion(g, C).pending.map((p) => p.id);
	assert.deepEqual(pending(await graph()), [b, a]);
	await revise({ reviewed: [a], disposition: "defer", why: "reviewed only A" });
	assert.deepEqual(pending(await graph()), [b]);
	await revise({
		revisitOn: [
			{ ref: B, when: "matched control gains" },
			{ ref: A, when: "longer windows" },
		],
	});
	const projected = projectRuntimeEvents(runtime, await readRuntimeEvents(runtime));
	assert.deepEqual(pending(buildFrontier(projected, runtime)), [b]);
	assert.equal(findQuestion(frontierPanel(await read(), runtime), C).status, "review");
	await revise({ reviewed: [b], why: "now considered B" });
	assert.equal(findQuestion(await graph(), C).status, "defer");
	assert.equal(findQuestion(await graph(), C).results.length, 0);
	const next = await record({ ref: B, detail: "replicate" });
	assert.deepEqual(pending(await graph()), [next.details.id]);
});

test("Only quoted user messages and valid experiments qualify for Twin pins", async (t) => {
	const { plan, read, runtime, record, history, graph, cwd } = await fixture(t);
	const { A } = (await plan(proposal)).details.aliases;
	const pin = (invariant, extra = {}) => plan({ action: "revise", changes: [{ ref: A, invariant, ...extra }] });
	const signal = async () => pinSignal((await read()).frontierEvents.at(-1).edits[0], runtime);
	await assert.rejects(pin(true), /question alone/);
	await pin(true, { why: "a tentative constraint" });
	assert.equal(await signal(), null);
	assert.equal((await graph()).invariants[0].source.kind, "leader");
	await pin("local heuristic");
	assert.equal(await signal(), null);
	assert.deepEqual(
		await captureTwinSignal(join(cwd, "twin"), {
			kind: "user_rule",
			proposer: "leader",
			text: "local heuristic",
			source: "research_frontier",
		}),
		{ captured: false },
	);
	const quote = "Do not use the evaluation set for training";
	history.push(
		{ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: quote + "." }] } },
		{ type: "message", id: "a1", message: { role: "assistant", content: quote } },
	);
	const rule = { kind: "user_rule", entryId: "u1", quote };
	await assert.rejects(pin({ ...rule, entryId: "a1" }), /exact quote/);
	await assert.rejects(pin({ ...rule, quote: "invented" }), /exact quote/);
	await pin(rule);
	const user = await signal();
	assert.equal(user.proposer, "user");
	assert.equal(user.quote, quote);
	assert.ok(user.refs.includes("user:isolated:u1"));
	const bad = await record({ ref: A }, { validityJudgment: "invalid" });
	await assert.rejects(pin({ kind: "experiment", evidenceId: bad.details.id }), /valid result/);
	const good = await record({ ref: A, detail: "paired trials" }, { conclusion: "Effect on 48 trials only." });
	await pin({ kind: "experiment", evidenceId: good.details.id });
	const evidence = await signal();
	assert.equal(evidence.kind, "experiment");
	assert.equal(evidence.proposer, "experiment");
	assert.ok(evidence.refs.includes(good.details.id));
	assert.match(evidence.text, /Effect on 48 trials only/);
	await pin(false);
	assert.equal((await graph()).invariants.length, 0);
});

test("Async by default, explicit waves hold only their own replies and release on interruption or timeout", () => {
	const now = 1_000_000;
	const reply = (id, metadata = {}) => ({
		id,
		type: "result",
		from: "pi:" + id,
		to: "research-leader",
		body: "report " + id,
		metadata: { jobId: id, status: "completed", waveId: "pair", waveStartedAt: now, ...metadata },
	});
	const one = reply("a", { waitForWave: 2 });
	const other = reply("other", { waveId: "other-wave" });
	const batch = (...messages) => planLeaderMailboxBatch(messages, { now, wakeOnly: true });
	assert.equal(batch(reply("a")).triggerTurn, true);
	assert.equal(batch(reply("a", { waveId: null })).triggerTurn, true);
	assert.equal(batch(one).triggerTurn, false, "a fast first result must wait even before B registers");
	assert.deepEqual(batch(one, other).delivery.messageIds, ["other"]);
	assert.deepEqual(batch(one, other).heldMessageIds, ["a"]);
	assert.deepEqual(batch(one, reply("b", { waitForWave: 2 })).delivery.messageIds, ["a", "b"]);
	for (const state of [{ status: "failed" }, { status: "cancelled" }, { outcome: "blocked" }, { outcome: "partial" }]) {
		assert.deepEqual(batch(reply("b", { waitForWave: 2, ...state })).delivery.messageIds, ["b"]);
	}
	const stopped = { id: "action:b", externalId: "b", status: "cancelled", metadata: { ...one.metadata, jobId: "b" } };
	assert.equal(planLeaderMailboxBatch([one], { actions: [stopped], now }).triggerTurn, true);
	assert.equal(planLeaderMailboxBatch([one], { now: now + 300_000 }).triggerTurn, true);
});

test("Mailbox respects the actual action and message metadata of a blocked sibling", async (t) => {
	const { runtime, read } = await fixture(t);
	const now = Date.now();
	const job = (id) => ({
		id,
		backend: "pi",
		actorId: "pi:" + id,
		role: "executor",
		status: "completed",
		readOnly: true,
		workspaceKey: runtime.workspaceKey,
		branchId: runtime.branchId,
		researchTrackRef: "project:initial",
		waveId: "group",
		waitForWave: 3,
		waveStartedAt: now,
		result: { outcome: "succeeded", summary: "ok" },
	});
	const check = async () => {
		const snapshot = await read();
		return planLeaderMailboxBatch(snapshot.messages, { actions: snapshot.actions, wakeOnly: true, now });
	};
	await recordSubagentRuntimeEvent(runtime, job("first"));
	assert.equal((await check()).heldByWaveBarrier, true);
	await recordSubagentRuntimeEvent(runtime, { ...job("second"), result: { outcome: "blocked", summary: "missing input" } });
	assert.equal((await check()).delivery.messageIds.length, 2);
});

test("A supervisor-only update changes the Web cursor and graph while preserving historical views", async (t) => {
	const { plan, runtime, read, cwd } = await fixture(t);
	const { A, B } = (await plan(proposal)).details.aliases;
	const snapshot = await read();
	const watch = { id: "timer", kind: "timer", status: "watching", frontierRef: A, cwd, branchId: runtime.branchId };
	const scoped = (w) => activeWatches([w], runtime, cwd, snapshot);
	const cursor = (w) => frontierCursor(snapshot, scoped(w));
	const live = cursor(watch);
	assert.notEqual(live, frontierCursor(snapshot, []));
	assert.equal(live, cursor({ ...watch, lastCheckedAt: new Date().toISOString(), command: "private" }));
	assert.notEqual(live, cursor({ ...watch, frontierRef: B }));
	assert.notEqual(live, cursor({ ...watch, status: "cancelled" }));
	assert.notEqual(live, cursor({ ...watch, slurmState: "PENDING" }));
	assert.equal(findQuestion(frontierPanel(snapshot, runtime, undefined, scoped(watch)), A).running, true);
	assert.equal(findQuestion(frontierPanel(snapshot, runtime, snapshot.frontierEvents.length, scoped(watch)), A).running, false);
});

test("The live Dock tracks starting and cancelling a monitor with no model turn or ledger event", async (t) => {
	const { plan, runtime, read, ctx, api } = await fixture(t);
	const { A } = (await plan(proposal)).details.aliases;
	const state = join(process.env.RESEARCH_PI_STATE_DIR, "supervisor");
	mkdirSync(state, { recursive: true });
	const update = (watches) => writeFileSync(join(state, "watches.json"), JSON.stringify({ watches }));
	update([]);
	const shutdown = [];
	let dock;
	const noop = () => {};
	const ui = {
		setStatus: noop,
		notify: noop,
		getEditorText: () => "",
		setWidget: (key, build) => {
			dock = build?.({ requestRender: noop }, {});
		},
	};
	Object.assign(ctx, { hasUI: true, isIdle: () => true, getContextUsage: () => null, ui });
	researchRuntimeExtension({
		...api,
		registerCommand: noop,
		registerMessageRenderer: noop,
		registerEntryRenderer: noop,
		on(name, fn) {
			if (name === "session_shutdown") shutdown.push(fn);
		},
		getActiveTools: () => [],
		getAllTools: () => [],
		sendMessage: noop,
	});
	try {
		const adapter = getRuntimeUiAdapter();
		await adapter.refresh(ctx);
		const version = (await read()).frontierEvents.length;
		const count = () => dock?.model.frontier.runningCount ?? 0;
		assert.equal(count(), 0);
		const w = {
			id: "watcher",
			status: "watching",
			frontierRef: A,
			projectKey: runtime.projectKey,
			workspaceKey: runtime.workspaceKey,
			branchId: runtime.branchId,
		};
		for (const running of [1, 0]) {
			update(running ? [w] : []);
			for (let i = 0; i < 30 && count() !== running; i++) await new Promise((done) => setTimeout(done, 100));
			assert.equal(count(), running);
			assert.equal((await adapter.snapshot(ctx)).frontier.runningCount, running);
		}
		assert.equal((await read()).frontierEvents.length, version);
	} finally {
		for (const fn of shutdown) await fn({ reason: "quit" }, ctx);
	}
});

test("Pi and Antigravity reuse only the same access mode, even on explicit resume", async (t) => {
	const { runtime, cwd } = await fixture(t);
	for (const backend of ["pi", "antigravity"]) {
		const input = {
			runtime,
			cwd,
			backend,
			role: "executor",
			mission: "coverage",
			branchId: runtime.branchId,
			workspaceKey: runtime.workspaceKey,
		};
		for (const readOnly of [false, true]) {
			const job = { ...input, status: "completed", readOnly, writeScope: readOnly ? [] : ["."] };
			assert.equal(selectRuntimeSubagent([job], { ...input, readOnly }), job);
			assert.equal(selectRuntimeSubagent([job], { ...input, readOnly: !readOnly }), null);
		}
	}
	const launched = [];
	const manager = createSubagentSessionManager({
		stateRoot: process.env.RESEARCH_PI_STATE_DIR,
		coreCli: "/fake/pi.js",
		spawn(_bin, args, options) {
			const child = Object.assign(new EventEmitter(), {
				stdin: new PassThrough(),
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				kill() {
					queueMicrotask(() => child.emit("close", null, "SIGTERM"));
				},
			});
			launched.push({ child, args, env: options.env });
			return child;
		},
	});
	try {
		for (const readOnly of [false, true]) {
			const id = "antigravity-" + (readOnly ? "inspect" : "write");
			const job = await manager.start({
				id,
				actorId: "antigravity:" + id,
				role: "executor",
				backend: "antigravity",
				cwd,
				task: "probe",
				readOnly,
				fullAccess: true,
				waveId: "joint",
				waitForWave: 2,
				waveStartedAt: Date.now(),
			});
			const { child, args } = launched.at(-1);
			assert.equal(args.includes("--dangerously-skip-permissions"), !readOnly);
			assert.equal(args.includes("plan"), readOnly);
			child.stdout.write(JSON.stringify({ event: "init", conversation_id: id }) + "\n");
			child.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } }) + "\n");
			await manager.wait(job.id, AbortSignal.timeout(5000));
			await assert.rejects(manager.resume(id, { followUp: "flip", writeScope: readOnly ? ["."] : [] }), /access mode/);
			assert.equal(manager.get(id).readOnly, readOnly);
			const next = await manager.resume(id, { followUp: "continue" });
			assert.equal(next.readOnly, readOnly);
			assert.equal(next.waitForWave, null);
			assert.equal(next.waveId, null);
		}
		await manager.start({
			id: "pi-probe",
			actorId: "pi:probe",
			role: "executor",
			backend: "pi",
			cwd,
			task: "probe",
			writeScope: [],
			fullAccess: true,
		});
		const { env } = launched.at(-1);
		assert.equal(env.RESEARCH_PI_INITIAL_SESSION_MODE, "analysis");
		assert.equal(env.RESEARCH_PI_FULL_ACCESS, "0");
		assert.equal(JSON.parse(env.RESEARCH_PI_SUBAGENT).readOnly, true);
		await assert.rejects(manager.resume("pi-probe", { followUp: "flip", readOnly: false }), /access mode/);
	} finally {
		await manager.dispose();
	}
});

test("The actual Codex Worker selects read-only preflight, app server, thread, turn and host capabilities for an executor", async (t) => {
	const { cwd } = await fixture(t);
	const root = process.env.RESEARCH_PI_STATE_DIR;
	const codexBin = join(root, "capture.mjs"),
		jobRoot = join(root, "codex", "jobs");
	mkdirSync(root, { recursive: true });
	// End the turn intentionally after observing the RPC. A read-only interruption
	// must not mark a project write as started or leave an unknown write outcome.
	writeFileSync(
		codexBin,
		`#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const log = value => appendFileSync(import.meta.dirname + "/calls.jsonl", JSON.stringify(value) + "\\n");
const args = process.argv.slice(2);
log({ args });
if (args.includes("sandbox")) { console.log("research-pi-codex-preflight=ok"); process.exit(0); }
createInterface({ input:process.stdin }).on("line", line => {
	const { id, method, params } = JSON.parse(line);
	if (id == null) return;
	log({ method, params });
	if (method === "turn/start") {
		console.log(JSON.stringify({ id, result:{ turn:{ id:"probe", status:"inProgress" } } }));
		setTimeout(() => console.log(JSON.stringify({ method:"turn/completed",
			params:{ threadId:"test", turn:{ id:"probe", status:"failed", items:[], error:{ message:"end of capture" } } }
		})), 75);
	} else {
		const result = method === "initialize" ? { userAgent:"fake" } : { thread:{ id:"test", turns:[] } };
		console.log(JSON.stringify({ id, result }));
	}
});
`,
		{ mode: 0o755 },
	);
	const job = await startCodexJob({
		cwd,
		jobRoot,
		codexBin,
		mode: "executor",
		role: "executor",
		task: "inspect project",
		readOnly: true,
		fullAccess: true,
	});
	const done = await waitForCodexJob(job.id, { jobRoot, signal: AbortSignal.timeout(15_000) });
	assert.equal(done.mode, "executor");
	assert.equal(done.sandbox, CODEX_ADVISOR_PROFILE);
	assert.equal(done.sideEffect.state, "not_applicable");
	assert.equal(done.status, "failed");
	const calls = readFileSync(join(root, "calls.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(calls.filter((c) => c.args?.includes("sandbox")).length, 2);
	for (const { args } of calls.filter((c) => c.args)) {
		assert.match(args.join(" "), /research_pi_advisor/);
		assert.doesNotMatch(args.join(" "), /research_pi_executor|research_pi_full_access/);
	}
	const thread = calls.find((c) => c.method === "thread/start").params;
	assert.equal(thread.permissions, CODEX_ADVISOR_PROFILE);
	assert.equal(calls.find((c) => c.method === "turn/start").params.permissions, CODEX_ADVISOR_PROFILE);
	assert.equal(
		thread.dynamicTools.some((t) => t.name === "research_pi_run"),
		false,
	);
	assert.deepEqual(thread.dynamicTools.find((t) => t.name === "research_pi_host").inputSchema.properties.action.enum, ["read"]);
	await assert.rejects(resumeCodexJob(job.id, { jobRoot, codexBin, writeScope: ["."], followUp: "flip" }), /access mode/);
});

test("The real subagent tool requires an explicit complete wait request, never auto-groups same-turn work", async (t) => {
	const { default: register } = await import("../.pi/extensions/codex-delegate.ts");
	const { api, call, read } = await fixture(t);
	register({ ...api, on() {}, registerCommand() {} });
	const start = (mission, extra) =>
		call("subagent", {
			action: "start",
			backend: "pi",
			role: "executor",
			readOnly: true,
			task: "inspect",
			mission,
			...extra,
		});
	const first = await start("inspect-A");
	const next = await start("inspect-B", { role: "advisor" });
	assert.equal(first.details.waveId, undefined);
	assert.equal(next.details.waveId, undefined);
	const label = await start("inspect-C", { waveId: "analysis" });
	assert.equal(label.details.waitForWave, undefined);
	for (const args of [
		{ waitForWave: 2 },
		{ waveId: "trial", waitForWave: 1 },
		{ waveId: "trial", waitForWave: 2, background: false },
	]) {
		await assert.rejects(start("invalid", args), /waitForWave requires/);
	}
	const pair = { waveId: "trial", waitForWave: 2 };
	for (const mission of ["first", "second"]) {
		const task = await start(mission, pair);
		assert.equal(task.details.waitForWave, 2);
		assert.ok(task.details.waveStartedAt > 0);
	}
	const actions = (await read()).actions.filter((a) => a.metadata?.waveId === "trial");
	assert.equal(actions.length, 2);
	assert.ok(actions.every((a) => a.metadata.waitForWave === 2));
});

test("Two distinct unlinked inspections invite a decision once on an empty graph, without auto-creating questions", async (t) => {
	const { ctx, api, graph } = await fixture(t);
	const handlers = [];
	const noop = () => {};
	researchRuntimeExtension({
		...api,
		registerCommand: noop,
		registerMessageRenderer: noop,
		registerEntryRenderer: noop,
		on(name, fn) {
			if (name === "tool_result") handlers.push(fn);
		},
		getActiveTools: () => [],
		getAllTools: () => [],
		sendMessage: noop,
	});
	const inspect = async (mission, extra = {}, isError = false) => {
		const event = {
			toolName: "subagent",
			isError,
			input: { action: "start", role: "executor", readOnly: true, mission, ...extra },
			content: [{ type: "text", text: "receipt" }],
		};
		for (const fn of handlers) {
			const update = await fn(event, ctx);
			if (update?.content) event.content = update.content;
		}
		return event.content.map((x) => x.text).join("\n");
	};
	assert.equal(await inspect("replay-path"), "receipt");
	assert.equal(await inspect("replay-path"), "receipt");
	assert.equal(await inspect("failed", {}, true), "receipt");
	assert.equal(await inspect("editing", { readOnly: false }), "receipt");
	assert.match(await inspect("critic-path", { readOnly: undefined, writeScope: [] }), /research_frontier/);
	assert.equal(await inspect("follow-up"), "receipt");
	assert.equal((await graph()).nodes.length, 0);
});

test("Read-only executors keep timer watches without receiving command or full-access authority", async (t) => {
	const { runtime, cwd, plan } = await fixture(t);
	const { A } = (await plan(proposal)).details.aliases;
	const owner = {
		...runtime, cwd, actorId: "pi:inspector", id: "inspect",
		role: "executor", writeScope: [], fullAccess: true,
	};
	const start = (params) => executeActorWatch(process.env.RESEARCH_PI_STATE_DIR, owner, { action: "start", ref: A, ...params });
	await assert.rejects(start({ kind: "command", command: ["echo", "running"], intervalMs: 60_000 }), /Read-only workers/);
	const { watch } = await start({ kind: "timer", label: "check progress", afterMs: 60_000 });
	assert.equal(watch.frontierRef, A);
	const saved = JSON.parse(readFileSync(join(process.env.RESEARCH_PI_STATE_DIR, "supervisor", "watches.json"), "utf8"));
	assert.equal(saved.watches.find((w) => w.id === watch.id).ownerFullAccess, false);
});
