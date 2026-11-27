import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import subagentRunnersExtension from "../.pi/extensions/subagent-runners.ts";
import {
	getSubagentRuntimeAdapter,
	notifyLeaderAttachmentChanged,
	registerHostCapabilityUiAdapter,
} from "../.pi/lib/research-runtime-adapters.mjs";
import {
	claimRuntimeActorAttachment,
	detachRuntimeActor,
	initializeResearchRuntime,
	readRuntimeSnapshot,
	registerSubagentRuntimeJob,
	RESEARCH_LEADER_ACTOR_ID,
} from "../.pi/lib/research-runtime.mjs";
import { createSubagentOwners } from "../.pi/lib/subagent-owners.mjs";
import { disposeAllSubagentRegistries, getSubagentRegistry } from "../.pi/lib/subagent-registry.mjs";
import { createSubagentSessionManager } from "../.pi/lib/subagent-sessions.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, timeout = 3000) {
	const end = Date.now() + timeout;
	while (!check()) {
		assert.ok(Date.now() < end, "timed out");
		await pause(5);
	}
}

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-subagent-ownership-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const assistant = (text) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "fixture",
	model: "fixture",
	usage,
	stopReason: "stop",
	timestamp: Date.now(),
});

function createFakeChild(records, kills) {
	const child = new EventEmitter();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.stdin = new PassThrough();
	child.killed = false;
	child.kill = (signal = "SIGTERM") => {
		child.killed = true;
		kills.push(signal);
		return true;
	};
	let buffer = "";
	child.stdin.on("data", (data) => {
		buffer += data.toString();
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (line.trim()) records.push(JSON.parse(line));
		}
	});
	return child;
}

function createFakePiApi() {
	const handlers = new Map();
	return {
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		async emit(event, payload, ctx) {
			for (const handler of handlers.get(event) ?? []) {
				await handler(payload, ctx);
			}
		},
	};
}

function fakeCtx(cwd, sessionId) {
	return {
		cwd,
		hasUI: false,
		sessionManager: {
			getSessionId: () => sessionId,
		},
	};
}

test("subagent-owners releaseSession detaches context without losing job tracking and rebindWorkspaceJobs reattaches", () => {
	const owners = createSubagentOwners();
	const ctxA = fakeCtx("/tmp/ws", "leader-a");
	const ctxB = fakeCtx("/tmp/ws", "leader-b");
	const staleToken = owners.remember("job-1", ctxA);
	owners.remember("job-2", ctxA);
	assert.deepEqual(owners.stats(), { jobs: 2, sessions: 1 });
	assert.equal(owners.context("job-1"), ctxA);

	assert.equal(owners.releaseSession("leader-a"), true);
	assert.equal(owners.releaseSession("leader-a"), false);
	assert.equal(owners.context("job-1"), undefined);
	assert.equal(owners.context("job-2"), undefined);
	assert.deepEqual(owners.stats(), { jobs: 2, sessions: 0 });

	owners.rebindWorkspaceJobs(["job-1", "job-2", "job-rehydrated"], ctxB);
	assert.deepEqual(owners.stats(), { jobs: 3, sessions: 1 });
	assert.equal(owners.context("job-1"), ctxB);
	assert.equal(owners.context("job-2"), ctxB);
	assert.equal(owners.context("job-rehydrated"), ctxB);
	assert.equal(owners.release("job-1", staleToken), false);
	assert.equal(owners.context("job-1"), ctxB);
});

test("Pi subagent survives Leader A -> Leader B -> Leader A session switches with warm residency and nativeTerminal intact", async (t) => {
	const root = await fixture(t);
	const workspace = join(root, "workspace");
	const stateRoot = join(root, "state");
	const runtimeDir = join(root, "runtime-projects");
	await mkdir(workspace, { recursive: true });

	const prevStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const prevRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeDir;
	t.after(async () => {
		await disposeAllSubagentRegistries();
		if (prevStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = prevStateDir;
		if (prevRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = prevRuntimeDir;
	});

	const children = [];
	const records = [];
	const kills = [];
	getSubagentRegistry({
		stateRoot,
		managerOptions: {
			memoryPolicy: { idleMs: 0, warmLimit: 4 },
			spawn: (_bin, args) => {
				const child = createFakeChild(records, kills);
				children.push({ child, args });
				return child;
			},
		},
	});

	const runtime = await initializeResearchRuntime(workspace, { sessionId: "leader-a" });
	const ctxA1 = fakeCtx(workspace, "leader-a");
	const ctxB = fakeCtx(workspace, "leader-b");
	const ctxA2 = fakeCtx(workspace, "leader-a");

	const piA1 = createFakePiApi();
	subagentRunnersExtension(piA1);
	await piA1.emit("session_start", { type: "session_start", reason: "startup" }, ctxA1);

	const adapter = getSubagentRuntimeAdapter("pi");
	assert.ok(adapter);

	const started = await adapter.start({
		backend: "pi",
		role: "executor",
		mission: "ownership-survival",
		task: "Initial work",
		cwd: workspace,
		ctx: ctxA1,
		runtime,
		leaderSessionId: "leader-a",
	});
	const terminalInfo = { terminalSocket: join(root, "subagent.sock"), instance: "inst-1" };
	children[0].child.stdout.write(JSON.stringify({ type: "subagent_ready", nativeTerminal: terminalInfo }) + "\n");
	await until(() => adapter.list().find((j) => j.id === started.id)?.nativeTerminal?.instance === "inst-1");

	// Leader A shuts down (session switch away from A).
	await detachRuntimeActor(runtime, RESEARCH_LEADER_ACTOR_ID, "leader-a");
	await notifyLeaderAttachmentChanged({ type: "detached", runtime, sessionId: "leader-a" });
	await piA1.emit("session_shutdown", { type: "session_shutdown", reason: "new" }, ctxA1);
	assert.deepEqual(kills, [], "session_shutdown must NOT kill running subagents");
	assert.equal(getSubagentRuntimeAdapter("pi"), adapter, "adapters remain registered across session_shutdown");
	assert.equal(getSubagentRegistry({ stateRoot }).owners.context(started.id), undefined, "Leader A context is released");

	let current = await adapter.status({ jobId: started.id });
	assert.equal(current.residency, "warm");
	assert.equal(current.reusable, true);
	assert.deepEqual(current.nativeTerminal, terminalInfo);

	// Subagent finishes turn 1 while detached between sessions; ledger must still record result.
	children[0].child.stdout.write(
		JSON.stringify({ type: "message_end", message: assistant("Turn 1 complete while detached") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	await adapter.wait({ jobId: started.id });
	const snapshotAfterDetachedSettle = await readRuntimeSnapshot(runtime);
	assert.ok(
		snapshotAfterDetachedSettle.messages.some((m) => m.type === "result" && m.metadata?.jobId === started.id),
		"terminal result message is still recorded in runtime ledger even while detached",
	);

	// Leader B attaches in the ledger before/during session_start.
	await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: "leader-b", reason: "session_switch" });
	const piB = createFakePiApi();
	subagentRunnersExtension(piB);
	await piB.emit("session_start", { type: "session_start", reason: "new" }, ctxB);
	await notifyLeaderAttachmentChanged({ type: "attached", runtime, sessionId: "leader-b", ctx: ctxB });
	assert.equal(getSubagentRegistry({ stateRoot }).owners.context(started.id), ctxB);

	// Leader B dispatches a message to the existing warm subagent.
	const snapshotForB = await readRuntimeSnapshot(runtime);
	const actor = snapshotForB.actors.find((a) => a.id === started.actorId);
	const dispatchResult = await adapter.dispatch({
		runtime,
		actor,
		jobId: started.id,
		ctx: ctxB,
		message: {
			id: "msg-b-1",
			type: "steer",
			from: "research-leader",
			to: actor.id,
			body: "Follow up from Leader B",
		},
	});
	assert.equal(dispatchResult.status, "delivered");
	assert.equal(children.length, 1, "reuses the existing warm Pi process");
	children[0].child.stdout.write(
		JSON.stringify({ type: "message_end", message: assistant("Turn 2 from Leader B") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	await adapter.wait({ jobId: started.id });

	// Leader B shuts down; Leader A attaches again in the ledger.
	await detachRuntimeActor(runtime, RESEARCH_LEADER_ACTOR_ID, "leader-b");
	await notifyLeaderAttachmentChanged({ type: "detached", runtime, sessionId: "leader-b" });
	await piB.emit("session_shutdown", { type: "session_shutdown", reason: "resume" }, ctxB);
	assert.deepEqual(kills, [], "Leader B shutdown must NOT kill warm subagent");
	assert.equal(getSubagentRegistry({ stateRoot }).owners.context(started.id), undefined);

	await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: "leader-a", reason: "session_resume" });
	const piA2 = createFakePiApi();
	subagentRunnersExtension(piA2);
	await piA2.emit("session_start", { type: "session_start", reason: "resume" }, ctxA2);
	await notifyLeaderAttachmentChanged({ type: "attached", runtime, sessionId: "leader-a", ctx: ctxA2 });
	assert.equal(getSubagentRegistry({ stateRoot }).owners.context(started.id), ctxA2);

	current = await adapter.status({ jobId: started.id });
	assert.equal(current.residency, "warm");
	assert.deepEqual(current.nativeTerminal, terminalInfo);

	// Leader A resumes after switching back.
	await adapter.resume({
		jobId: started.id,
		followUp: "Turn 3 back in Leader A",
		ctx: ctxA2,
		runtime,
	});
	assert.equal(children.length, 1, "still uses the same warm Pi process");
	children[0].child.stdout.write(
		JSON.stringify({ type: "message_end", message: assistant("Turn 3 complete") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	const settled3 = await adapter.wait({ jobId: started.id });
	assert.equal(settled3.status, "completed");
	assert.equal(settled3.turn, 3);

	const activityLog = await readFile(join(stateRoot, "subagents", started.id, "events.jsonl"), "utf8");
	assert.match(activityLog, /Turn 1 complete while detached/);
	assert.match(activityLog, /Turn 3 complete/);

	// Real host shutdown tears down registries and subagents cleanly.
	await disposeAllSubagentRegistries();
	assert.equal(getSubagentRuntimeAdapter("pi"), undefined);
});

test("cold-hibernated Pi job persists job.json (0o600), rehydrates on a fresh manager, and wakes cleanly", async (t) => {
	const root = await fixture(t);
	const workspace = join(root, "workspace");
	const otherWorkspace = join(root, "other-workspace");
	const stateRoot = join(root, "state");
	await mkdir(workspace, { recursive: true });
	await mkdir(otherWorkspace, { recursive: true });

	let time = 0;
	const firstChildren = [];
	const firstRecords = [];
	const manager1 = createSubagentSessionManager({
		stateRoot,
		clock: () => time,
		memoryPolicy: { idleMs: 60000, warmLimit: 0 },
		spawn: (_bin, args) => {
			const child = createFakeChild(firstRecords, []);
			firstChildren.push({ child, args });
			return child;
		},
	});
	t.after(() => manager1.dispose());

	const job = await manager1.start({
		id: "pi-cold-persist",
		actorId: "pi:cold-persist",
		backend: "pi",
		cwd: workspace,
		projectKey: "proj-alpha",
		branchId: "branch-1",
		workspaceKey: "ws-alpha",
		role: "executor",
		mission: "cold-rehydrate",
		task: "Initial task",
		systemPrompt: "Assigned scope",
	});

	const jobJsonPath = join(stateRoot, "subagents", job.id, "job.json");
	const initialStat = await stat(jobJsonPath);
	assert.equal(initialStat.mode & 0o777, 0o600);
	let persisted = JSON.parse(await readFile(jobJsonPath, "utf8"));
	assert.equal(persisted.id, job.id);
	assert.equal(persisted.sessionId, job.sessionId);
	assert.equal(persisted.residency, "warm");

	const sessionDir = join(stateRoot, "subagents", "pi-sessions");
	const sessionFile = join(sessionDir, "cold-session.jsonl");
	await mkdir(sessionDir, { recursive: true });
	await writeFile(sessionFile, JSON.stringify({ type: "session", version: 3, id: job.sessionId, cwd: workspace }) + "\n");

	firstChildren[0].child.stdout.write(
		JSON.stringify({ type: "response", command: "get_state", success: true, data: { model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "high" } }) + "\n"
		+ JSON.stringify({ type: "message_end", message: assistant("First turn result") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	await manager1.wait(job.id);
	persisted = JSON.parse(await readFile(jobJsonPath, "utf8"));
	assert.equal(persisted.status, "completed");
	assert.equal(persisted.model, "openai/gpt-5");
	assert.equal(persisted.thinking, "high");

	time = 60001;
	await manager1.sweepIdle();
	const hibReq = firstRecords.find((r) => r.type === "hibernate");
	assert.ok(hibReq);
	firstChildren[0].child.stdout.write(
		JSON.stringify({ type: "hibernate_response", id: hibReq.id, accepted: true, sessionFile }) + "\n",
	);
	await until(() => firstRecords.some((r) => r.type === "hibernate_commit"));
	firstChildren[0].child.stdout.write(
		JSON.stringify({ type: "hibernate_committed", id: hibReq.id, accepted: true }) + "\n",
	);
	firstChildren[0].child.emit("close", 0, null);
	await until(() => manager1.get(job.id).residency === "cold");

	persisted = JSON.parse(await readFile(jobJsonPath, "utf8"));
	assert.equal(persisted.residency, "cold");
	assert.equal(persisted.resumeSessionFile, sessionFile);
	assert.equal(persisted.closed, true);
	assert.equal(persisted.retired, false);

	// Also place a retired cold job and a cold job with a missing session file to verify filtering.
	const retiredDir = join(stateRoot, "subagents", "pi-retired-cold");
	await mkdir(retiredDir, { recursive: true });
	await writeFile(join(retiredDir, "job.json"), JSON.stringify({
		...persisted,
		id: "pi-retired-cold",
		actorId: "pi:retired-cold",
		retired: true,
		residency: "retired",
	}));
	const missingFileDir = join(stateRoot, "subagents", "pi-missing-session");
	await mkdir(missingFileDir, { recursive: true });
	await writeFile(join(missingFileDir, "job.json"), JSON.stringify({
		...persisted,
		id: "pi-missing-session",
		actorId: "pi:missing-session",
		resumeSessionFile: join(sessionDir, "does-not-exist.jsonl"),
	}));

	// Simulate full host restart: dispose manager1 and create a brand-new manager2.
	await manager1.dispose();

	const secondChildren = [];
	const secondRecords = [];
	const manager2 = createSubagentSessionManager({
		stateRoot,
		spawn: (_bin, args) => {
			const child = createFakeChild(secondRecords, []);
			secondChildren.push({ child, args });
			return child;
		},
	});
	t.after(() => manager2.dispose());

	// Different workspace/branch should not rehydrate this job.
	assert.deepEqual(await manager2.rehydrate({ projectKey: "proj-alpha", branchId: "other-branch", workspaceKey: "ws-alpha" }), []);
	assert.deepEqual(await manager2.rehydrate({ projectKey: "other-project", branchId: "branch-1", workspaceKey: "ws-alpha" }), []);
	assert.deepEqual(await manager2.rehydrate({ projectKey: "proj-alpha", branchId: "branch-1", workspaceKey: "ws-other" }), []);

	const rehydrated = await manager2.rehydrate({ projectKey: "proj-alpha", branchId: "branch-1", workspaceKey: "ws-alpha" });
	assert.equal(rehydrated.length, 1);
	assert.equal(rehydrated[0].id, job.id);
	assert.equal(rehydrated[0].residency, "cold");
	assert.equal(rehydrated[0].reusable, true);

	// Idempotent on repeated rehydrate.
	assert.deepEqual(await manager2.rehydrate({ projectKey: "proj-alpha", branchId: "branch-1", workspaceKey: "ws-alpha" }), []);

	const savedResult = await manager2.readResult(job.id);
	assert.equal(savedResult.task, "Initial task");
	assert.equal(savedResult.result.summary, "First turn result");

	// Wake cleanly via resume (and verify --session argument & sessionId continuity).
	const woken = await manager2.resume(job.id, { followUp: "Continue after host restart" });
	assert.equal(woken.residency, "warm");
	assert.equal(woken.turn, 2);
	assert.equal(secondChildren.length, 1);
	assert.equal(secondChildren[0].args[secondChildren[0].args.indexOf("--session") + 1], sessionFile);
	assert.equal(secondRecords.find((r) => r.type === "prompt")?.message, "Continue after host restart");

	secondChildren[0].child.stdout.write(
		JSON.stringify({ type: "message_end", message: assistant("Woken after restart") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	const done2 = await manager2.wait(job.id);
	assert.equal(done2.status, "completed");
	assert.equal(done2.sessionId, job.sessionId);

	// Retire updates job.json on disk so future rehydrate skips it.
	await manager2.retire(job.id);
	persisted = JSON.parse(await readFile(jobJsonPath, "utf8"));
	assert.equal(persisted.retired, true);
	assert.equal(persisted.residency, "retired");

	const manager3 = createSubagentSessionManager({ stateRoot });
	t.after(() => manager3.dispose());
	assert.deepEqual(await manager3.rehydrate({ projectKey: "proj-alpha", branchId: "branch-1", workspaceKey: "ws-alpha" }), []);
});

test("subagentRunnersExtension session_start rehydrates persisted cold Pi job and rebinds ownership after host restart", async (t) => {
	const root = await fixture(t);
	const workspace = join(root, "workspace");
	const stateRoot = join(root, "state");
	const runtimeDir = join(root, "runtime-projects");
	await mkdir(workspace, { recursive: true });

	const prevStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const prevRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeDir;
	t.after(async () => {
		await disposeAllSubagentRegistries();
		if (prevStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = prevStateDir;
		if (prevRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = prevRuntimeDir;
	});

	const runtime = await initializeResearchRuntime(workspace, { sessionId: "leader-restart" });
	const sessionDir = join(stateRoot, "subagents", "pi-sessions");
	const jobId = "pi-2026-01-01-coldhost";
	const actorId = `pi:executor:${jobId}`;
	const sessionId = "00000000-0000-4000-8000-00000000abcd";
	const sessionFile = join(sessionDir, "coldhost.jsonl");
	const jobDir = join(stateRoot, "subagents", jobId);
	await mkdir(sessionDir, { recursive: true });
	await mkdir(jobDir, { recursive: true });
	await writeFile(sessionFile, JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: workspace }) + "\n");
	await writeFile(join(jobDir, "result.json"), JSON.stringify({
		result: { summary: "Before host stop" },
		task: "Initial task",
		systemPrompt: "Assigned scope",
	}), { mode: 0o600 });
	await writeFile(join(jobDir, "job.json"), JSON.stringify({
		version: 1,
		id: jobId,
		actionId: `action:${jobId}:turn-1`,
		actorId,
		backend: "pi",
		role: "executor",
		fullAccess: false,
		mission: "host-restart-cold",
		model: "inherit",
		thinking: "inherit",
		cwd: workspace,
		workspaceKey: runtime.workspaceKey,
		projectKey: runtime.projectKey,
		branchId: runtime.branchId ?? null,
		researchTrackRef: "project:initial",
		activityPath: join(jobDir, "events.jsonl"),
		status: "completed",
		progress: "Session saved; process hibernated",
		createdAt: "2026-01-01T00:00:00.000Z",
		startedAt: "2026-01-01T00:00:01.000Z",
		finishedAt: "2026-01-01T00:00:02.000Z",
		turn: 1,
		reportToLeader: true,
		result: { summary: "Before host stop" },
		resultPath: join(jobDir, "result.json"),
		error: null,
		backendSessionId: null,
		conversationId: null,
		sessionId,
		resumeSessionFile: sessionFile,
		residency: "cold",
		closed: true,
		retired: false,
	}), { mode: 0o600 });

	const children = [];
	const records = [];
	getSubagentRegistry({
		stateRoot,
		managerOptions: {
			spawn: (_bin, args) => {
				const child = createFakeChild(records, []);
				children.push({ child, args });
				return child;
			},
		},
	});

	const pi = createFakePiApi();
	const ctx = fakeCtx(workspace, "leader-restart");
	subagentRunnersExtension(pi);
	await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

	const registry = getSubagentRegistry({ stateRoot });
	assert.equal(registry.owners.context(jobId), ctx);
	assert.ok(registry.runtimes.has(jobId));

	const adapter = getSubagentRuntimeAdapter("pi");
	const listed = adapter.list();
	assert.equal(listed.length, 1);
	assert.equal(listed[0].id, jobId);
	assert.equal(listed[0].residency, "cold");

	await registerSubagentRuntimeJob(runtime, listed[0]);
	const woken = await adapter.resume({
		jobId,
		followUp: "Resume via adapter after restart",
		ctx,
		runtime,
	});
	assert.equal(woken.residency, "warm");
	assert.equal(children.length, 1);
	assert.equal(children[0].args[children[0].args.indexOf("--session") + 1], sessionFile);
	children[0].child.stdout.write(
		JSON.stringify({ type: "message_end", message: assistant("Resumed cleanly") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	const settled = await adapter.wait({ jobId });
	assert.equal(settled.status, "completed");
	assert.equal(settled.turn, 2);
});

test("Leader A -> Analysis (unattached) -> Leader A keeps subagent warm and blocks Analysis from stealing UI ownership", async (t) => {
	const root = await fixture(t);
	const workspace = join(root, "workspace");
	const stateRoot = join(root, "state");
	const runtimeDir = join(root, "runtime-projects");
	await mkdir(workspace, { recursive: true });

	const prevStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const prevRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeDir;
	t.after(async () => {
		registerHostCapabilityUiAdapter(undefined);
		await disposeAllSubagentRegistries();
		if (prevStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = prevStateDir;
		if (prevRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = prevRuntimeDir;
	});

	const children = [];
	const records = [];
	const kills = [];
	getSubagentRegistry({
		stateRoot,
		managerOptions: {
			memoryPolicy: { idleMs: 0, warmLimit: 4 },
			spawn: (_bin, args) => {
				const child = createFakeChild(records, kills);
				children.push({ child, args });
				return child;
			},
		},
	});

	let hostReviewCalls = 0;
	registerHostCapabilityUiAdapter({
		review: async () => {
			hostReviewCalls += 1;
			return "allow_once";
		},
	});

	let leaderConfirmCalls = 0;
	let analysisConfirmCalls = 0;
	const makeUiCtx = (sessionId, onConfirm) => ({
		cwd: workspace,
		hasUI: true,
		ui: {
			confirm: async () => {
				onConfirm();
				return true;
			},
			select: async () => "allow_once",
			editor: async () => "",
			input: async () => "ok",
		},
		sessionManager: {
			getSessionId: () => sessionId,
		},
	});

	const runtime = await initializeResearchRuntime(workspace, { sessionId: "leader-a" });
	const ctxA1 = makeUiCtx("leader-a", () => { leaderConfirmCalls += 1; });
	const ctxAnalysis = makeUiCtx("analysis-1", () => { analysisConfirmCalls += 1; });
	const ctxA2 = makeUiCtx("leader-a", () => { leaderConfirmCalls += 1; });

	const piA1 = createFakePiApi();
	subagentRunnersExtension(piA1);
	await piA1.emit("session_start", { type: "session_start", reason: "startup" }, ctxA1);
	const adapter = getSubagentRuntimeAdapter("pi");

	const started = await adapter.start({
		backend: "pi",
		role: "executor",
		mission: "analysis-isolation",
		task: "Run long experiment",
		cwd: workspace,
		ctx: ctxA1,
		runtime,
		leaderSessionId: "leader-a",
	});

	// Leader A detaches; read-only Analysis session starts in the same workspace without Leader ledger attachment.
	await detachRuntimeActor(runtime, RESEARCH_LEADER_ACTOR_ID, "leader-a");
	await notifyLeaderAttachmentChanged({ type: "detached", runtime, sessionId: "leader-a" });
	await piA1.emit("session_shutdown", { type: "session_shutdown", reason: "new" }, ctxA1);

	const piAnalysis = createFakePiApi();
	subagentRunnersExtension(piAnalysis);
	await piAnalysis.emit("session_start", { type: "session_start", reason: "new" }, ctxAnalysis);
	await notifyLeaderAttachmentChanged({ type: "detached", runtime, sessionId: "analysis-1" });

	const registry = getSubagentRegistry({ stateRoot });
	assert.deepEqual(kills, [], "switching to Analysis must NOT kill subagents");
	assert.equal(registry.owners.context(started.id), undefined, "unattached Analysis must NOT receive subagent UI ownership");
	assert.equal((await adapter.status({ jobId: started.id })).residency, "warm");

	// Subagent requests both host_capability and confirm UI while Analysis is active.
	children[0].child.stdout.write(
		JSON.stringify({
			type: "extension_ui_request",
			id: "cap-during-analysis",
			method: "host_capability",
			pendingRequest: { id: "cap-1", kind: "host_capability", question: "Allow SSH?" },
		}) + "\n",
	);
	await until(() => records.some((r) => r.type === "extension_ui_response" && r.id === "cap-during-analysis"));
	const capResp = records.find((r) => r.type === "extension_ui_response" && r.id === "cap-during-analysis");
	assert.equal(capResp.error, "Leader capability review is unavailable");
	assert.equal(hostReviewCalls, 0, "Analysis must not trigger host capability UI review");

	children[0].child.stdout.write(
		JSON.stringify({
			type: "extension_ui_request",
			id: "confirm-during-analysis",
			method: "confirm",
			title: "Confirm?",
			message: "Proceed?",
		}) + "\n",
	);
	await until(() => records.some((r) => r.type === "extension_ui_response" && r.id === "confirm-during-analysis"));
	const confirmResp = records.find((r) => r.type === "extension_ui_response" && r.id === "confirm-during-analysis");
	assert.equal(confirmResp.cancelled, true);
	assert.equal(analysisConfirmCalls, 0, "Analysis UI confirm must never be invoked");

	// Analysis shuts down and Leader A re-attaches in the ledger.
	await piAnalysis.emit("session_shutdown", { type: "session_shutdown", reason: "resume" }, ctxAnalysis);
	await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: "leader-a", reason: "session_resume" });
	const piA2 = createFakePiApi();
	subagentRunnersExtension(piA2);
	await piA2.emit("session_start", { type: "session_start", reason: "resume" }, ctxA2);
	await notifyLeaderAttachmentChanged({ type: "attached", runtime, sessionId: "leader-a", ctx: ctxA2 });

	assert.equal(registry.owners.context(started.id), ctxA2, "Leader A reclaims UI ownership upon verified ledger attachment");

	children[0].child.stdout.write(
		JSON.stringify({
			type: "extension_ui_request",
			id: "cap-back-in-leader",
			method: "host_capability",
			pendingRequest: { id: "cap-2", kind: "host_capability", question: "Allow SSH?" },
		}) + "\n",
	);
	await until(() => records.some((r) => r.type === "extension_ui_response" && r.id === "cap-back-in-leader"));
	const capRespLeader = records.find((r) => r.type === "extension_ui_response" && r.id === "cap-back-in-leader");
	assert.equal(capRespLeader.decision, "allow_once");
	assert.equal(hostReviewCalls, 1);

	children[0].child.stdout.write(
		JSON.stringify({
			type: "extension_ui_request",
			id: "confirm-back-in-leader",
			method: "confirm",
			title: "Confirm?",
			message: "Proceed?",
		}) + "\n",
	);
	await until(() => records.some((r) => r.type === "extension_ui_response" && r.id === "confirm-back-in-leader"));
	const confirmRespLeader = records.find((r) => r.type === "extension_ui_response" && r.id === "confirm-back-in-leader");
	assert.equal(confirmRespLeader.confirmed, true);
	assert.equal(leaderConfirmCalls, 1);

	// Settle turn 1 and resume in Leader A.
	children[0].child.stdout.write(
		JSON.stringify({ type: "message_end", message: assistant("Turn 1 done") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	await adapter.wait({ jobId: started.id });
	await adapter.resume({ jobId: started.id, followUp: "Turn 2", ctx: ctxA2, runtime });
	assert.equal(children.length, 1);
	children[0].child.stdout.write(
		JSON.stringify({ type: "message_end", message: assistant("Turn 2 done") }) + "\n"
		+ JSON.stringify({ type: "agent_settled" }) + "\n",
	);
	const settled2 = await adapter.wait({ jobId: started.id });
	assert.equal(settled2.status, "completed");
	assert.equal(settled2.turn, 2);
});

test("hung native UI dialog on Leader A detach unblocks approvalQueue, hands off to Leader B, and deduplicates workspace rehydrate", async (t) => {
	const root = await fixture(t);
	const workspace = join(root, "workspace");
	const stateRoot = join(root, "state");
	const runtimeDir = join(root, "runtime-projects");
	await mkdir(workspace, { recursive: true });

	const prevStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const prevRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeDir;
	t.after(async () => {
		await disposeAllSubagentRegistries();
		if (prevStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = prevStateDir;
		if (prevRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = prevRuntimeDir;
	});

	const children = [];
	const records = [];
	const registry = getSubagentRegistry({
		stateRoot,
		managerOptions: {
			memoryPolicy: { idleMs: 0, warmLimit: 4 },
			spawn: (_bin, args) => {
				const child = createFakeChild(records, []);
				children.push({ child, args });
				return child;
			},
		},
	});
	let rehydrateCalls = 0;
	const origRehydrate = registry.manager.rehydrate;
	registry.manager.rehydrate = async (...args) => {
		rehydrateCalls += 1;
		return await origRehydrate(...args);
	};

	let selectOnACalls = 0;
	let selectOnBCalls = 0;
	let confirmOnBCalls = 0;
	const ctxA = {
		cwd: workspace,
		hasUI: true,
		ui: {
			// Simulate Pi Core native select dialog whose Promise never resolves when session switches away.
			select: () => {
				selectOnACalls += 1;
				return new Promise(() => {});
			},
			confirm: async () => true,
			editor: async () => "",
			input: async () => "",
		},
		sessionManager: { getSessionId: () => "leader-a" },
	};
	const ctxB = {
		cwd: workspace,
		hasUI: true,
		ui: {
			select: async () => {
				selectOnBCalls += 1;
				return "option-b";
			},
			confirm: async () => {
				confirmOnBCalls += 1;
				return true;
			},
			editor: async () => "",
			input: async () => "",
		},
		sessionManager: { getSessionId: () => "leader-b" },
	};

	const runtime = await initializeResearchRuntime(workspace, { sessionId: "leader-a" });
	const piA1 = createFakePiApi();
	subagentRunnersExtension(piA1);
	await piA1.emit("session_start", { type: "session_start", reason: "startup" }, ctxA);
	await notifyLeaderAttachmentChanged({ type: "attached", runtime, sessionId: "leader-a", ctx: ctxA });
	const adapter = getSubagentRuntimeAdapter("pi");

	const worker1 = await adapter.start({
		backend: "pi",
		role: "executor",
		mission: "worker-1-hung-dialog",
		task: "Ask A",
		cwd: workspace,
		ctx: ctxA,
		runtime,
		leaderSessionId: "leader-a",
	});
	const worker2 = await adapter.start({
		backend: "pi",
		role: "executor",
		mission: "worker-2-subsequent",
		task: "Follow up on B",
		cwd: workspace,
		ctx: ctxA,
		runtime,
		leaderSessionId: "leader-a",
	});

	// Worker 1 opens a native select dialog on Leader A that never resolves.
	children[0].child.stdout.write(
		JSON.stringify({
			type: "extension_ui_request",
			id: "req-w1-select",
			method: "select",
			title: "Choose option",
			options: ["option-a", "option-b"],
		}) + "\n",
	);
	await until(() => selectOnACalls === 1);
	assert.equal(records.some((r) => r.id === "req-w1-select"), false);

	// Leader A detaches while Worker 1's dialog is open; Leader B attaches.
	await detachRuntimeActor(runtime, RESEARCH_LEADER_ACTOR_ID, "leader-a");
	await notifyLeaderAttachmentChanged({ type: "detached", runtime, sessionId: "leader-a" });
	await piA1.emit("session_shutdown", { type: "session_shutdown", reason: "new" }, ctxA);

	await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: "leader-b", reason: "session_switch" });
	const piB = createFakePiApi();
	subagentRunnersExtension(piB);
	await piB.emit("session_start", { type: "session_start", reason: "new" }, ctxB);
	await notifyLeaderAttachmentChanged({ type: "attached", runtime, sessionId: "leader-b", ctx: ctxB });

	// Worker 1's interrupted request must be re-presented to Leader B and resolved.
	await until(() => records.some((r) => r.type === "extension_ui_response" && r.id === "req-w1-select"));
	const w1Resp = records.find((r) => r.type === "extension_ui_response" && r.id === "req-w1-select");
	assert.equal(w1Resp.value, "option-b");
	assert.equal(selectOnBCalls, 1);

	// Worker 2's subsequent UI request must NOT be blocked by Leader A's orphaned dialog.
	children[1].child.stdout.write(
		JSON.stringify({
			type: "extension_ui_request",
			id: "req-w2-confirm",
			method: "confirm",
			title: "Confirm worker 2",
			message: "Proceed?",
		}) + "\n",
	);
	await until(() => records.some((r) => r.type === "extension_ui_response" && r.id === "req-w2-confirm"));
	const w2Resp = records.find((r) => r.type === "extension_ui_response" && r.id === "req-w2-confirm");
	assert.equal(w2Resp.confirmed, true);
	assert.equal(confirmOnBCalls, 1);

	// Switch back to Leader A and verify rehydrate() only ran once across A -> B -> A.
	await detachRuntimeActor(runtime, RESEARCH_LEADER_ACTOR_ID, "leader-b");
	await notifyLeaderAttachmentChanged({ type: "detached", runtime, sessionId: "leader-b" });
	await piB.emit("session_shutdown", { type: "session_shutdown", reason: "resume" }, ctxB);

	await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: "leader-a", reason: "session_resume" });
	const piA2 = createFakePiApi();
	subagentRunnersExtension(piA2);
	await piA2.emit("session_start", { type: "session_start", reason: "resume" }, ctxA);
	await notifyLeaderAttachmentChanged({ type: "attached", runtime, sessionId: "leader-a", ctx: ctxA });

	assert.equal(rehydrateCalls, 1, "rehydrate() should only scan subagents/ once per workspace");
	assert.equal(registry.owners.context(worker1.id), ctxA);
	assert.equal(registry.owners.context(worker2.id), ctxA);
});
