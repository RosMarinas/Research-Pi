import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	DEFAULT_WORKSTREAM_ID,
	WORKSTREAM_ENTRY_KIND,
	extractWorkstreamMemoryFromCompaction,
	messageWorkstreamId,
	normalizeWorkstreamId,
	resolveSessionWorkstream,
} from "../.pi/lib/research-workstreams.mjs";
import { RESEARCH_COMPACTION_KIND, RESEARCH_COMPACTION_VERSION } from "../.pi/lib/research-compact.mjs";
import { planLeaderMailboxBatch } from "../.pi/lib/runtime-mailbox-delivery.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RuntimeAttachmentChangedError,
	claimRuntimeActorAttachment,
	commitWorkstreamMemory,
	createRuntimeMessage,
	ensureRuntimeActor,
	initializeResearchRuntime,
	projectRuntimeEvents,
	readRuntimeEvents,
	readRuntimeSnapshot,
	recordRuntimeHandoff,
	recordSubagentRuntimeEvent,
	runtimeActorAttachment,
	upsertRuntimeAction,
	upsertRuntimeWorkstream,
} from "../.pi/lib/research-runtime.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-workstreams-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

async function setupExtensionHarness(t, { sessionId = "leader-ws-1", initialIdle = true, hasUI = true } = {}) {
	const root = await fixture(t);
	const runtimeRoot = join(root, "runtime");
	const cwd = join(root, "project");
	await mkdir(cwd);
	const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	t.after(() => {
		if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
	});

	const { default: researchRuntimeExtension } = await import("../.pi/extensions/research-runtime.ts");
	const handlers = new Map();
	const commands = new Map();
	const entries = [];
	const sentMessages = [];
	const statuses = new Map();
	const notifications = [];
	const widgets = new Map();
	let idle = initialIdle;
	let currentSessionId = sessionId;

	const pi = {
		on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		registerTool() {},
		registerCommand(name, command) { commands.set(name, command); },
		registerMessageRenderer() {},
		registerEntryRenderer() {},
		getActiveTools: () => [],
		appendEntry(customType, data) { entries.push({ type: "custom", id: `entry-${entries.length}`, customType, data }); },
		sendMessage(message, options) { sentMessages.push({ message, options }); },
	};
	researchRuntimeExtension(pi);

	const ctx = {
		cwd,
		hasUI,
		isIdle: () => idle,
		abort() {},
		getContextUsage: () => null,
		ui: {
			setStatus(key, value) { statuses.set(key, value); },
			setWorkingMessage() {},
			notify(message, level) { notifications.push({ message, level }); },
			setWidget(key, factory) { widgets.set(key, factory); },
		},
		sessionManager: {
			getSessionId: () => currentSessionId,
			getLeafId: () => null,
			getSessionFile: () => undefined,
			getBranch: () => entries,
		},
	};

	const emit = async (name, event = {}) => {
		let result;
		for (const handler of handlers.get(name) ?? []) result = await handler(event, ctx);
		return result;
	};
	const runCommand = async (name, args = "") => await commands.get(name).handler(args, ctx);

	t.after(async () => { await emit("session_shutdown", {}); });
	return {
		root,
		runtimeRoot,
		cwd,
		entries,
		sentMessages,
		statuses,
		notifications,
		widgets,
		ctx,
		emit,
		runCommand,
		setIdle(value) { idle = value; },
		setSessionId(value) { currentSessionId = value; },
	};
}

test("research-workstreams helpers normalize ids, resolve session entries, read message workstreamId, and extract scoped memory", () => {
	assert.equal(DEFAULT_WORKSTREAM_ID, "default");
	assert.equal(normalizeWorkstreamId("Experiments"), "experiments");
	assert.equal(normalizeWorkstreamId("  Paper Draft_v2! "), "paper-draft_v2");
	assert.equal(normalizeWorkstreamId(""), "default");
	assert.equal(normalizeWorkstreamId("!!!", null), null);
	assert.equal(normalizeWorkstreamId("a".repeat(64)).length, 48);

	assert.equal(resolveSessionWorkstream([]), "default");
	assert.equal(
		resolveSessionWorkstream([
			{ type: "custom", customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: "experiments" } },
			{ type: "custom", customType: "other", data: { workstreamId: "ignored" } },
			{ type: "custom", customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: "Paper Draft" } },
		]),
		"paper-draft",
	);

	assert.equal(messageWorkstreamId({ metadata: { workstreamId: "Experiments" }, workstreamId: "paper" }), "experiments");
	assert.equal(messageWorkstreamId({ workstreamId: "paper" }), "paper");
	assert.equal(messageWorkstreamId({ metadata: {} }), null);

	const branchCore = {
		projectBrief: { overview: "Study", finalGoal: "Publish", overallApproach: "Ablations", userPriorities: [], previousPhases: [] },
		researchQuestion: "Write related work and ablation section",
		currentClaim: "Draft section 3 outlines rank-16 findings",
		hypotheses: [{ id: "H1", statement: "Rank 16 saturates", status: "supported", predictions: [], rationale: "", evidenceRefs: [] }],
		observations: [{ statement: "Acc 0.91", interpretation: "Stable", validity: "valid", evidenceRefs: [] }],
		decisions: [{ decision: "Freeze seed", rationale: "Reproducibility", reversible: true, evidenceRefs: [] }],
		openQuestions: ["Include Table 2 error bars?"],
		nextExperiment: { question: "Regenerate plots", intervention: "python plot.py", distinguishingOutcomes: [], validityChecks: [] },
		criticalContext: ["8-page limit"],
	};
	const extracted = extractWorkstreamMemoryFromCompaction(branchCore, "Paper");
	assert.equal(extracted.workstreamId, "paper");
	assert.equal(extracted.goal, "Write related work and ablation section");
	assert.equal(extracted.nextStep, "Regenerate plots");
	assert.deepEqual(extracted.openQuestions, ["Include Table 2 error bars?"]);
	assert.equal(extracted.nextExperiment.intervention, "python plot.py");
	assert.match(extracted.summary, /Draft section 3 outlines rank-16 findings/);
	assert.equal("hypotheses" in extracted, false);
	assert.equal("observations" in extracted, false);
	assert.equal("decisions" in extracted, false);
	assert.equal("currentClaim" in extracted, false);
	assert.equal("researchQuestion" in extracted, false);
});

test("workstream ledger mutations require Leader attachment, support workstreamId on messages/handoffs/actions, and keep trackRef compatible", async (t) => {
	const root = await fixture(t);
	const runtime = await initializeResearchRuntime(root, { sessionId: "leader-1" }, { runtimeRoot: join(root, "runtime") });
	const initialAttachment = runtimeActorAttachment(await readRuntimeSnapshot(runtime), RESEARCH_LEADER_ACTOR_ID);

	const upserted = await upsertRuntimeWorkstream(runtime, {
		id: "paper",
		label: "Paper Writing",
		goal: "Draft results section",
		sessionId: "leader-1",
		attachmentEpoch: initialAttachment.epoch,
	});
	assert.equal(upserted.status, "appended");

	const msg = await createRuntimeMessage(runtime, {
		type: "notify",
		from: "user",
		to: RESEARCH_LEADER_ACTOR_ID,
		body: "Check experiment plot",
		workstreamId: "experiments",
		trackRef: "project:initial",
	});
	assert.equal(msg.workstreamId, "experiments");
	assert.equal(msg.metadata.workstreamId, "experiments");
	assert.equal(msg.trackRef, "project:initial");

	const handoff = await recordRuntimeHandoff(runtime, {
		task: "Run ablation",
		summary: "Completed baseline run",
		sessionId: "leader-1",
		workstreamId: "experiments",
	});
	assert.equal(handoff.data.workstreamId, "experiments");
	assert.equal(handoff.data.trackRef, "project:initial");

	const action = await upsertRuntimeAction(runtime, {
		id: "act-ws-1",
		status: "running",
		label: "Train model",
		workstreamId: "experiments",
	});
	assert.equal(action.workstreamId, "experiments");
	assert.equal(action.trackRef, "project:initial");

	await recordSubagentRuntimeEvent(runtime, {
		id: "pi-job-ws",
		actorId: "pi:worker",
		backend: "pi",
		status: "completed",
		turn: 1,
		branchId: runtime.branchId,
		cwd: root,
		workstreamId: "experiments",
		result: { summary: "Experiment completed" },
	});

	// Takeover fences stale attachment for workstream mutations.
	await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: "leader-2" }, { force: true });
	await assert.rejects(
		() => upsertRuntimeWorkstream(runtime, { id: "paper", goal: "stale", sessionId: "leader-1", attachmentEpoch: initialAttachment.epoch }),
		RuntimeAttachmentChangedError,
	);
	await assert.rejects(
		() => commitWorkstreamMemory(runtime, {
			workstreamId: "paper",
			researchState: { researchQuestion: "stale" },
			sessionId: "leader-1",
			attachmentEpoch: initialAttachment.epoch,
		}),
		RuntimeAttachmentChangedError,
	);

	// Revision conflict check when basedOnRevision is explicitly passed.
	const leader2Attachment = runtimeActorAttachment(await readRuntimeSnapshot(runtime), RESEARCH_LEADER_ACTOR_ID);
	const conflict = await commitWorkstreamMemory(runtime, {
		workstreamId: "paper",
		researchState: { researchQuestion: "draft" },
		sessionId: "leader-2",
		attachmentEpoch: leader2Attachment.epoch,
		basedOnRevision: 99,
	});
	assert.equal(conflict.status, "conflict");

	const snapshot = await readRuntimeSnapshot(runtime);
	const events = await readRuntimeEvents(runtime);
	assert.deepEqual(snapshot.workstreams, projectRuntimeEvents(runtime, events).workstreams);
	assert.equal(snapshot.workstreams.find((w) => w.id === "paper").goal, "Draft results section");
	assert.equal(snapshot.messages.find((m) => m.metadata?.jobId === "pi-job-ws").metadata.workstreamId, "experiments");
	assert.equal(snapshot.actions.find((a) => a.externalId === "pi-job-ws").workstreamId, "experiments");
});

test("A (experiments/default) and B (paper) in same branch: B compacting updates paper workstream memory without overwriting Branch projectState.nextExperiment or currentClaim", async (t) => {
	const harness = await setupExtensionHarness(t, { sessionId: "session-branch" });
	await harness.emit("session_start", { reason: "startup" });

	// Compact on default workstream ("experiments" scientific core).
	await harness.emit("session_compact", {
		compactionEntry: {
			type: "compaction",
			id: "cmp-default-1",
			details: {
				kind: RESEARCH_COMPACTION_KIND,
				version: RESEARCH_COMPACTION_VERSION,
				projectRevision: 0,
				researchState: {
					projectBrief: {
						overview: "Optimization study",
						finalGoal: "Reduce perplexity below 12",
						overallApproach: "Rank ablations",
						userPriorities: ["No synthetic shortcuts"],
						previousPhases: [],
					},
					researchQuestion: "Does rank 32 beat rank 16 on WikiText?",
					currentClaim: "Rank 16 achieves 12.4 PPL with 0.2 variance.",
					hypotheses: [{ id: "H1", statement: "Rank 32 reduces PPL further", status: "active", predictions: [], rationale: "", evidenceRefs: [] }],
					observations: [],
					decisions: [],
					unresolvedConfounders: [],
					openQuestions: ["Check learning rate warmup for rank 32"],
					nextExperiment: {
						question: "Run rank 32 vs rank 16 controlled sweep",
						intervention: "python train.py --rank 32 --seed 42",
						distinguishingOutcomes: ["PPL < 12.1"],
						validityChecks: ["Match step budget"],
					},
					criticalContext: ["Use fp16 baseline"],
				},
			},
		},
	});

	const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: "session-branch" }, { runtimeRoot: harness.runtimeRoot, attach: false });
	let snapshot = await readRuntimeSnapshot(runtime);
	assert.equal(snapshot.projectState.state.currentClaim, "Rank 16 achieves 12.4 PPL with 0.2 variance.");
	assert.equal(snapshot.projectState.state.nextExperiment.question, "Run rank 32 vs rank 16 controlled sweep");
	const revAfterDefaultCompact = snapshot.revision;

	// Switch to workstream B ("paper") via /workstream use.
	await harness.runCommand("workstream", "use paper Draft NeurIPS methods and results");
	assert.equal(resolveSessionWorkstream(harness.entries), "paper");
	assert.match(harness.statuses.get("research_runtime") ?? "", /ws:paper/);

	// Compact B ("paper"): must update "paper" workstream memory without overwriting Branch Scientific Core.
	await harness.emit("session_compact", {
		compactionEntry: {
			type: "compaction",
			id: "cmp-paper-1",
			details: {
				kind: RESEARCH_COMPACTION_KIND,
				version: RESEARCH_COMPACTION_VERSION,
				projectRevision: revAfterDefaultCompact,
				researchState: {
					projectBrief: {
						overview: "Paper prose",
						finalGoal: "Submit camera-ready PDF",
						overallApproach: "Write methods first",
						userPriorities: [],
						previousPhases: [],
					},
					researchQuestion: "Finalize Section 3 narrative and figure captions",
					currentClaim: "Draft of Section 3 is 80% complete",
					hypotheses: [],
					observations: [],
					decisions: [],
					unresolvedConfounders: [],
					openQuestions: ["Should Table 1 move to appendix?"],
					nextExperiment: {
						question: "Build LaTeX PDF and check page count",
						intervention: "make paper.pdf",
						distinguishingOutcomes: ["Fits in 9 pages"],
						validityChecks: ["Verify citation keys"],
					},
					criticalContext: ["Check NeurIPS style file"],
				},
			},
		},
	});

	snapshot = await readRuntimeSnapshot(runtime);
	assert.equal(snapshot.projectState.state.currentClaim, "Rank 16 achieves 12.4 PPL with 0.2 variance.");
	assert.equal(snapshot.projectState.state.nextExperiment.question, "Run rank 32 vs rank 16 controlled sweep");
	assert.equal(snapshot.revision, revAfterDefaultCompact);

	const paperWs = snapshot.workstreams.find((w) => w.id === "paper");
	assert.ok(paperWs, "paper workstream should exist in snapshot.workstreams");
	assert.equal(paperWs.goal, "Finalize Section 3 narrative and figure captions");
	assert.equal(paperWs.nextStep, "Build LaTeX PDF and check page count");
	assert.deepEqual(paperWs.openQuestions, ["Should Table 1 move to appendix?"]);
	assert.equal(paperWs.nextExperiment.intervention, "make paper.pdf");
	assert.match(paperWs.summary, /Draft of Section 3 is 80% complete/);

	// Restarting session restores active workstream from "research-workstream" entry.
	await harness.emit("session_shutdown", {});
	await harness.emit("session_start", { reason: "resume" });
	assert.match(harness.statuses.get("research_runtime") ?? "", /ws:paper/);
});

test("mailbox routing: experiments result does not wake paper workstream, counts in deferredOtherWorkstreamMessages, delivers on switch back, and blocking ask still surfaces", async (t) => {
	const harness = await setupExtensionHarness(t, { sessionId: "leader-routing", initialIdle: true });
	await harness.emit("session_start", { reason: "startup" });
	const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: "leader-routing" }, { runtimeRoot: harness.runtimeRoot, attach: false });
	await ensureRuntimeActor(runtime, { id: "pi:exp-worker", kind: "subagent", label: "pi · exp-worker" });

	// Switch active workstream to "paper".
	await harness.runCommand("workstream", "new paper Write introduction");
	const afterPaperSwitchCount = harness.sentMessages.length;
	assert.equal(afterPaperSwitchCount, 1);
	assert.equal(harness.sentMessages[0].message.customType, "research-workstream-context");
	assert.equal(harness.sentMessages[0].options.triggerTurn, false);

	// Record an "experiments" result while active workstream is "paper".
	const expResult = await recordSubagentRuntimeEvent(runtime, {
		id: "pi-exp-job-1",
		actorId: "pi:exp-worker",
		backend: "pi",
		status: "completed",
		turn: 1,
		branchId: runtime.branchId,
		cwd: harness.cwd,
		workstreamId: "experiments",
		result: { summary: "Rank 32 achieved 11.9 PPL." },
	});

	await harness.emit("agent_settled", {});
	assert.equal(harness.sentMessages.length, afterPaperSwitchCount, "experiments result must NOT wake Leader while active workstream is paper");
	assert.match(harness.statuses.get("research_runtime") ?? "", /1 other-ws/);

	let snapshot = await readRuntimeSnapshot(runtime);
	assert.equal(snapshot.messages.find((m) => m.id === expResult.id).status, "queued");
	const batchWhilePaper = planLeaderMailboxBatch(
		snapshot.messages.filter((m) => m.status === "queued"),
		{ activeWorkstreamId: "paper", wakeOnly: true },
	);
	assert.equal(batchWhilePaper.shouldWake, false);
	assert.deepEqual(batchWhilePaper.deferredOtherWorkstreamMessages.map((m) => m.id), [expResult.id]);

	// Blocking ask with requestId from "experiments" still surfaces safely even while on "paper".
	const blockingAsk = await recordSubagentRuntimeEvent(runtime, {
		id: "codex-exp-ask-1",
		actorId: "codex:exp-asker",
		backend: "codex",
		status: "input_required",
		turn: 1,
		branchId: runtime.branchId,
		cwd: harness.cwd,
		workstreamId: "experiments",
		pendingRequest: { id: "req-exp-99", kind: "decision", question: "Approve checkpoint overwrite?" },
	});

	await harness.emit("agent_settled", {});
	assert.equal(harness.sentMessages.length, afterPaperSwitchCount + 1, "blocking ask with requestId must surface even across workstreams");
	const askDelivery = harness.sentMessages.at(-1);
	assert.equal(askDelivery.options.triggerTurn, true);
	assert.equal(askDelivery.message.details.messageId, blockingAsk.id);
	assert.match(askDelivery.message.content, /Request: req-exp-99/);

	// The non-blocking "experiments" result is still queued until we switch back to "experiments".
	snapshot = await readRuntimeSnapshot(runtime);
	assert.equal(snapshot.messages.find((m) => m.id === expResult.id).status, "queued");

	// Switch back to "experiments": deferred result delivers immediately.
	const beforeExpSwitchCount = harness.sentMessages.length;
	await harness.runCommand("workstream", "use experiments");
	const expSwitchMessages = harness.sentMessages.slice(beforeExpSwitchCount);
	const deliveredResult = expSwitchMessages.find((entry) => entry.message.customType === "research-runtime-message");
	assert.ok(deliveredResult, "switching back to experiments should drain deferred experiments result immediately");
	assert.equal(deliveredResult.options.triggerTurn, true);
	assert.match(deliveredResult.message.content, /Rank 32 achieved 11\.9 PPL\./);
	assert.doesNotMatch(harness.statuses.get("research_runtime") ?? "", /other-ws/);

	snapshot = await readRuntimeSnapshot(runtime);
	assert.equal(snapshot.messages.find((m) => m.id === expResult.id).status, "delivered");
});

test("/workstream use paper injects a model-visible research-workstream-context message with saved goal, nextStep, openQuestions, nextExperiment, and summary", async (t) => {
	const harness = await setupExtensionHarness(t, { sessionId: "leader-ws-ctx", initialIdle: true });
	await harness.emit("session_start", { reason: "startup" });
	const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: "leader-ws-ctx" }, { runtimeRoot: harness.runtimeRoot, attach: false });
	const attachment = runtimeActorAttachment(await readRuntimeSnapshot(runtime), RESEARCH_LEADER_ACTOR_ID, "leader-ws-ctx");

	await commitWorkstreamMemory(runtime, {
		workstreamId: "paper",
		sessionId: "leader-ws-ctx",
		attachmentEpoch: attachment.epoch,
		researchState: {
			researchQuestion: "Finalize NeurIPS Section 4 ablation narrative",
			currentClaim: "Section 4 draft covers rank-16 and rank-32 comparisons.",
			openQuestions: ["Move Table 3 to appendix?"],
			nextExperiment: {
				question: "Rebuild paper PDF and check 9-page limit",
				intervention: "make paper.pdf",
				distinguishingOutcomes: ["<= 9 pages"],
				validityChecks: ["All references resolved"],
			},
		},
	});

	const beforeCount = harness.sentMessages.length;
	await harness.runCommand("workstream", "use paper");
	assert.equal(resolveSessionWorkstream(harness.entries), "paper");
	assert.equal(harness.sentMessages.length, beforeCount + 1);
	const injected = harness.sentMessages.at(-1);
	assert.equal(injected.options.triggerTurn, false);
	assert.equal(injected.message.customType, "research-workstream-context");
	assert.equal(injected.message.display, true);
	assert.deepEqual(injected.message.details, { workstreamId: "paper", transient: false });
	assert.match(injected.message.content, /Finalize NeurIPS Section 4 ablation narrative/);
	assert.match(injected.message.content, /Rebuild paper PDF and check 9-page limit/);
	assert.match(injected.message.content, /Move Table 3 to appendix\?/);
	assert.match(injected.message.content, /make paper\.pdf/);
	assert.match(injected.message.content, /Section 4 draft covers rank-16 and rank-32 comparisons\./);
});

test("subagent started in experiments inherits workstreamId automatically via codex-delegate and does not wake paper", async (t) => {
	const harness = await setupExtensionHarness(t, { sessionId: "leader-subagent-ws", initialIdle: true });
	const { default: codexDelegateExtension } = await import("../.pi/extensions/codex-delegate.ts");
	const { disposeAllSubagentRegistries, getSubagentRegistry } = await import("../.pi/lib/subagent-registry.mjs");
	const { EventEmitter } = await import("node:events");
	const { PassThrough } = await import("node:stream");

	const children = [];
	const registry = getSubagentRegistry({
		stateRoot: join(harness.root, "state"),
		managerOptions: {
			spawn: () => {
				const child = new EventEmitter();
				child.stdout = new PassThrough();
				child.stderr = new PassThrough();
				child.stdin = new PassThrough();
				child.kill = () => true;
				children.push(child);
				return child;
			},
		},
	});
	registry.ensureAdapters();
	t.after(() => disposeAllSubagentRegistries());

	const delegateTools = new Map();
	codexDelegateExtension({
		on() {},
		registerTool(tool) { delegateTools.set(tool.name, tool); },
		registerCommand() {},
	});

	await harness.emit("session_start", { reason: "startup" });
	await harness.runCommand("workstream", "use experiments");

	const subagentTool = delegateTools.get("subagent");
	assert.ok(subagentTool, "subagent tool should be registered");
	const started = await subagentTool.execute(
		"tc-start-exp",
		{ action: "start", backend: "pi", role: "general", task: "Run experiment sweep", background: true },
		new AbortController().signal,
		undefined,
		harness.ctx,
	);
	assert.equal(started.details.workstreamId, "experiments");

	// Switch to paper before the experiments subagent finishes.
	await harness.runCommand("workstream", "new paper Draft paper");
	const sentBeforeFinish = harness.sentMessages.length;

	const child = children[0];
	child.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: "Experiments sweep finished: rank 32 won.", stopReason: "stop" } }) + "\n");
	child.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\n");
	await registry.manager.wait(started.details.id);
	await new Promise((resolve) => setTimeout(resolve, 20));
	await harness.emit("agent_settled", {});

	assert.equal(harness.sentMessages.length, sentBeforeFinish, "experiments subagent result must NOT wake paper");

	const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: "leader-subagent-ws" }, { runtimeRoot: harness.runtimeRoot, attach: false });
	const snapshot = await readRuntimeSnapshot(runtime);
	const expMsg = snapshot.messages.find((m) => m.metadata?.jobId === started.details.id && m.type === "result");
	assert.ok(expMsg, "terminal result should be recorded in runtime");
	assert.equal(expMsg.workstreamId, "experiments");
	assert.equal(expMsg.metadata.workstreamId, "experiments");
	assert.equal(expMsg.status, "queued");

	// Switching back to experiments delivers the deferred result immediately.
	await harness.runCommand("workstream", "use experiments");
	const delivered = harness.sentMessages.slice(sentBeforeFinish).find((entry) =>
		entry.message.customType === "research-runtime-message" && /Experiments sweep finished: rank 32 won\./.test(entry.message.content),
	);
	assert.ok(delivered, "switching back to experiments should deliver the deferred experiments subagent result");
	assert.equal(delivered.options.triggerTurn, true);
});

test("P1-1: paper compaction completing after /workstream use default still commits to paper without overwriting Branch projectState", async (t) => {
	const harness = await setupExtensionHarness(t, { sessionId: "session-p1-1" });
	await harness.emit("session_start", { reason: "startup" });

	await harness.emit("session_compact", {
		compactionEntry: {
			type: "compaction",
			id: "cmp-default-base",
			details: {
				kind: RESEARCH_COMPACTION_KIND,
				version: RESEARCH_COMPACTION_VERSION,
				projectRevision: 0,
				workstreamId: "default",
				researchState: {
					projectBrief: { overview: "Study", finalGoal: "Goal", overallApproach: "Ablations", userPriorities: [], previousPhases: [] },
					researchQuestion: "Default baseline question",
					currentClaim: "Default baseline claim",
					hypotheses: [],
					observations: [],
					decisions: [],
					unresolvedConfounders: [],
					openQuestions: [],
					nextExperiment: { question: "Run baseline", intervention: "python train.py", distinguishingOutcomes: [], validityChecks: [] },
					criticalContext: [],
				},
			},
		},
	});

	const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: "session-p1-1" }, { runtimeRoot: harness.runtimeRoot, attach: false });
	let snapshot = await readRuntimeSnapshot(runtime);
	const baseRevision = snapshot.revision;

	// Switch to paper, then switch back to default while paper compaction is in flight.
	await harness.runCommand("workstream", "use paper Draft paper");
	await harness.runCommand("workstream", "use default");
	assert.equal(resolveSessionWorkstream(harness.entries), "default");

	// In-flight paper compaction finishes and carries details.workstreamId = "paper".
	await harness.emit("session_compact", {
		compactionEntry: {
			type: "compaction",
			id: "cmp-paper-inflight",
			details: {
				kind: RESEARCH_COMPACTION_KIND,
				version: RESEARCH_COMPACTION_VERSION,
				projectRevision: baseRevision,
				workstreamId: "paper",
				researchState: {
					projectBrief: { overview: "Paper", finalGoal: "Submit", overallApproach: "Draft", userPriorities: [], previousPhases: [] },
					researchQuestion: "Paper in-flight question",
					currentClaim: "Paper section 2 drafted",
					hypotheses: [],
					observations: [],
					decisions: [],
					unresolvedConfounders: [],
					openQuestions: ["Check appendix?"],
					nextExperiment: { question: "Compile PDF", intervention: "make pdf", distinguishingOutcomes: [], validityChecks: [] },
					criticalContext: [],
				},
			},
		},
	});

	snapshot = await readRuntimeSnapshot(runtime);
	assert.equal(snapshot.projectState.state.researchQuestion, "Default baseline question");
	assert.equal(snapshot.revision, baseRevision);
	const paperWs = snapshot.workstreams.find((w) => w.id === "paper");
	assert.ok(paperWs, "paper workstream should receive the in-flight compaction");
	assert.equal(paperWs.goal, "Paper in-flight question");
	assert.match(paperWs.summary, /Paper section 2 drafted/);
});

test("P2-2: /workstream new with goal and switching back to empty default both emit research-workstream-context", async (t) => {
	const harness = await setupExtensionHarness(t, { sessionId: "session-p2-2" });
	await harness.emit("session_start", { reason: "startup" });

	await harness.runCommand("workstream", "new paper Draft paper text");
	const paperContext = harness.sentMessages.at(-1);
	assert.ok(paperContext);
	assert.equal(paperContext.options.triggerTurn, false);
	assert.equal(paperContext.message.customType, "research-workstream-context");
	assert.equal(paperContext.message.display, true);
	assert.deepEqual(paperContext.message.details, { workstreamId: "paper", transient: false });
	assert.match(paperContext.message.content, /\[Research Workstream: paper\]/);
	assert.match(paperContext.message.content, /Draft paper text/);

	// Switch back to an empty default (no stored memory or projectState yet).
	const beforeDefaultCount = harness.sentMessages.length;
	await harness.runCommand("workstream", "use default");
	assert.equal(harness.sentMessages.length, beforeDefaultCount + 1);
	const defaultContext = harness.sentMessages.at(-1);
	assert.equal(defaultContext.options.triggerTurn, false);
	assert.equal(defaultContext.message.customType, "research-workstream-context");
	assert.equal(defaultContext.message.display, true);
	assert.deepEqual(defaultContext.message.details, { workstreamId: "default", transient: false });
	assert.match(defaultContext.message.content, /\[Research Workstream: default\]/);
});
