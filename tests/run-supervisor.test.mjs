import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import runSupervisorExtension, { RUN_SUPERVISOR_ACTOR_ID } from "../.pi/extensions/run-supervisor.ts";
import { createCapabilityGrant, resolveCapabilityContext } from "../.pi/lib/host-capabilities.mjs";
import { researchPiExtensions } from "../.pi/lib/research-extensions.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RUNTIME_SESSION_POLICY_ENTRY_KIND,
	initializeResearchRuntime,
	readRuntimeSnapshot,
	unconsumedRuntimeMessages,
} from "../.pi/lib/research-runtime.mjs";
import { WORKSTREAM_ENTRY_KIND } from "../.pi/lib/research-workstreams.mjs";
import { authorizeWatchReadPath, createRunSupervisor, disposeAllRunSupervisors, getRunSupervisor } from "../.pi/lib/run-supervisor.mjs";
import { classifyLeaderMessage } from "../.pi/lib/runtime-mailbox-delivery.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-run-supervisor-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

function createFakePiApi() {
	const handlers = new Map();
	const tools = new Map();
	return {
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		async emit(event, payload, ctx) {
			for (const handler of handlers.get(event) ?? []) {
				await handler(payload, ctx);
			}
		},
		tool(name) {
			return tools.get(name);
		},
	};
}

function fakeCtx(cwd, sessionId, branchEntries = []) {
	return {
		cwd,
		hasUI: false,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => branchEntries,
		},
	};
}

test("researchPiExtensions includes run-supervisor statically", () => {
	const list = researchPiExtensions("/tmp/harness");
	assert.ok(list.includes("/tmp/harness/.pi/extensions/run-supervisor.ts"));
});

test("Leader timers deliver delayed, absolute and recurring tasks across Host restarts", async (t) => {
	const stateRoot = await fixture(t);
	const runtimeRoot = join(stateRoot, "runtime", "projects");
	const previous = process.env.RESEARCH_PI_STATE_DIR;
	const previousRuntime = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	t.after(async () => {
		await disposeAllRunSupervisors();
		if (previous === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = previous;
		if (previousRuntime === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = previousRuntime;
	});
	const runtime = await initializeResearchRuntime(stateRoot, { sessionId: "leader" }, { runtimeRoot });
	const ctx = fakeCtx(stateRoot, "leader");
	const startTime = Date.parse("2026-11-29T00:00:00Z");
	let now = startTime;
	async function startHost() {
		const supervisor = getRunSupervisor({ stateRoot, now: () => now, intervalMs: 60_000 });
		const pi = createFakePiApi();
		runSupervisorExtension(pi);
		await pi.emit("session_start", {}, ctx);
		const run = (params) => pi.tool("watch_run").execute("timer", params, undefined, undefined, ctx);
		return { supervisor, run };
	}
	const first = await startHost();
	const timer = { action: "start", kind: "timer", workstreamId: "training" };
	await first.run({ ...timer, afterMs: 1000, label: "Check loss" });
	await first.run({ ...timer, at: "2026-11-29T09:00:02+09:00", label: "Report metrics" });
	const recurring = await first.run({ ...timer, everyMs: 3000, label: "Check progress" });
	assert.deepEqual(await first.supervisor.pollOnce(), []);
	now += 1000;
	assert.deepEqual((await first.supervisor.pollOnce()).map(w => w.label), ["Check loss"]);
	await first.supervisor.dispose();

	const { supervisor, run } = await startHost();
	now += 12_000;
	assert.deepEqual((await supervisor.pollOnce()).map(w => w.label).sort(), ["Check progress", "Report metrics"]);
	assert.deepEqual(await supervisor.pollOnce(), []);
	const id = recurring.details.watch.id;
	assert.equal(supervisor.list().find(w => w.id === id).at, new Date(startTime + 15_000).toISOString());
	now += 2000;
	await supervisor.pollOnce();
	await run({ action: "cancel", id });
	now += 3000;
	assert.deepEqual(await supervisor.pollOnce(), []);
	const inbox = unconsumedRuntimeMessages(await readRuntimeSnapshot(runtime), { to: RESEARCH_LEADER_ACTOR_ID });
	assert.deepEqual(inbox.map(m => m.metadata.label).sort(), ["Check loss", "Check progress", "Check progress", "Report metrics"]);
	assert.ok(inbox.every(m => m.body.includes(m.metadata.label) && m.workstreamId === "training" && classifyLeaderMessage(m) === "waking"));
});

test("file watch waits until path exists, is non-empty, and matches regex pattern", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const logPath = join(root, "train.log");
	const settled = [];
	const supervisor = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async (watch) => settled.push(watch),
	});
	t.after(() => supervisor.dispose());

	const watch = await supervisor.start({
		kind: "file",
		path: logPath,
		nonEmpty: true,
		matchPattern: /epoch=5\s+loss=/,
		label: "epoch-5-log",
		workstreamId: "ws-file",
	});
	assert.equal(watch.status, "watching");

	assert.deepEqual(await supervisor.pollOnce(), []);
	await writeFile(logPath, "", "utf8");
	assert.deepEqual(await supervisor.pollOnce(), []);

	await writeFile(logPath, "epoch=1 loss=1.4\n", "utf8");
	assert.deepEqual(await supervisor.pollOnce(), []);

	await writeFile(logPath, "epoch=1 loss=1.4\nepoch=5 loss=0.31\n", "utf8");
	const done = await supervisor.pollOnce();
	assert.equal(done.length, 1);
	assert.equal(done[0].id, watch.id);
	assert.equal(done[0].status, "completed");
	assert.equal(settled.length, 1);
	assert.match(settled[0].summary, /matches pattern/);
});

test("pid watch probes process existence and distinguishes completed vs failed via exitCodeFile and successFile", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const exitOkFile = join(root, "ok.exit");
	const exitFailFile = join(root, "fail.exit");
	const successMarker = join(root, "ok.flag");
	const alivePids = new Set([101, 102, 103]);
	const epermPids = new Set([102]);
	const settled = [];

	const supervisor = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		probes: {
			kill(pid, signal) {
				assert.equal(signal, 0);
				if (epermPids.has(pid)) {
					const err = new Error("Operation not permitted");
					err.code = "EPERM";
					throw err;
				}
				if (!alivePids.has(pid)) {
					const err = new Error("No such process");
					err.code = "ESRCH";
					throw err;
				}
				return true;
			},
		},
		onSettled: async (watch) => settled.push(watch),
	});
	t.after(() => supervisor.dispose());

	const wPlain = await supervisor.start({ kind: "pid", pid: 101, label: "plain-pid" });
	const wOk = await supervisor.start({ kind: "pid", pid: 102, exitCodeFile: exitOkFile, successFile: successMarker, label: "ok-pid" });
	const wFail = await supervisor.start({ kind: "pid", pid: 103, exitCodeFile: exitFailFile, label: "fail-pid" });

	assert.deepEqual(await supervisor.pollOnce(), []);

	alivePids.delete(101);
	epermPids.delete(102);
	alivePids.delete(102);
	alivePids.delete(103);
	await writeFile(exitOkFile, "0\n", "utf8");
	await writeFile(successMarker, "ok\n", "utf8");
	await writeFile(exitFailFile, "137\n", "utf8");

	const done = await supervisor.pollOnce();
	assert.equal(done.length, 3);
	const byId = new Map(settled.map((item) => [item.id, item]));
	assert.equal(byId.get(wPlain.id).status, "completed");
	assert.equal(byId.get(wOk.id).status, "completed");
	assert.equal(byId.get(wOk.id).exitCode, 0);
	assert.equal(byId.get(wFail.id).status, "failed");
	assert.equal(byId.get(wFail.id).exitCode, 137);
	assert.match(byId.get(wFail.id).summary, /exitCode=137/);
});

test("pid watch works with real process.kill(pid, 0) on a spawned child process", async (t) => {
	const root = await fixture(t);
	const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
	const exited = new Promise((resolve) => child.once("exit", resolve));
	const supervisor = createRunSupervisor({ stateRoot: join(root, "state"), intervalMs: 60_000 });
	t.after(() => supervisor.dispose());

	const watch = await supervisor.start({ kind: "pid", pid: child.pid });
	await exited;
	const done = await supervisor.pollOnce();
	assert.equal(done.length, 1);
	assert.equal(done[0].id, watch.id);
	assert.equal(done[0].status, "completed");
});

test("slurm watch probes squeue and sacct for RUNNING -> COMPLETED and FAILED/TIMEOUT/CANCELLED/OUT_OF_MEMORY", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const calls = [];
	const squeueResponses = new Map([
		["1001", "RUNNING\n"],
		["1002", "PENDING\n"],
		["1003", ""],
		["1004", ""],
		["1005", ""],
	]);
	const sacctResponses = new Map([
		["1001", "COMPLETED\n"],
		["1002", "FAILED+\n"],
		["1003", "TIMEOUT\n"],
		["1004", "CANCELLED by 1000\n"],
		["1005", "OUT_OF_MEMORY\n"],
	]);
	const settled = [];

	const supervisor = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		probes: {
			async exec(command, args) {
				calls.push([command, ...args]);
				const jobId = args[args.indexOf("-j") + 1];
				if (command === "squeue") {
					return { code: 0, stdout: squeueResponses.get(jobId) ?? "", stderr: "" };
				}
				if (command === "sacct") {
					return { code: 0, stdout: sacctResponses.get(jobId) ?? "", stderr: "" };
				}
				throw new Error(`Unexpected command: ${command}`);
			},
		},
		onSettled: async (watch) => settled.push(watch),
	});
	t.after(() => supervisor.dispose());

	const j1 = await supervisor.start({ kind: "slurm", jobId: "1001", label: "run-1" });
	const j2 = await supervisor.start({ kind: "slurm", jobId: "1002", label: "run-2" });

	const firstPoll = await supervisor.pollOnce();
	assert.deepEqual(firstPoll, []);
	assert.ok(calls.some((cmd) => cmd.join(" ") === "squeue -h -j 1001 -o %T"));

	squeueResponses.set("1001", "");
	squeueResponses.set("1002", "");
	const j3 = await supervisor.start({ kind: "slurm", jobId: "1003" });
	const j4 = await supervisor.start({ kind: "slurm", jobId: "1004" });
	const j5 = await supervisor.start({ kind: "slurm", jobId: "1005" });

	const secondPoll = await supervisor.pollOnce();
	assert.equal(secondPoll.length, 5);
	assert.ok(calls.some((cmd) => cmd.join(" ") === "sacct -n -X -j 1001 -o State"));

	const byId = new Map(settled.map((item) => [item.id, item]));
	assert.equal(byId.get(j1.id).status, "completed");
	assert.equal(byId.get(j1.id).slurmState, "COMPLETED");
	assert.equal(byId.get(j2.id).status, "failed");
	assert.equal(byId.get(j2.id).slurmState, "FAILED");
	assert.equal(byId.get(j3.id).status, "failed");
	assert.equal(byId.get(j4.id).status, "failed");
	assert.equal(byId.get(j5.id).status, "failed");
});

test("timeoutMs settles unfinished watches as timed_out", async (t) => {
	const root = await fixture(t);
	let currentMs = 1_000;
	const settled = [];
	const supervisor = createRunSupervisor({
		stateRoot: join(root, "state"),
		intervalMs: 60_000,
		now: () => currentMs,
		probes: {
			file: async () => ({ settled: false }),
		},
		onSettled: async (watch) => settled.push(watch),
	});
	t.after(() => supervisor.dispose());

	const watch = await supervisor.start({
		kind: "file",
		path: join(root, "never.txt"),
		timeoutMs: 5_000,
		label: "slow-job",
	});

	currentMs = 5_500;
	assert.deepEqual(await supervisor.pollOnce(), []);

	currentMs = 6_000;
	const done = await supervisor.pollOnce();
	assert.equal(done.length, 1);
	assert.equal(done[0].id, watch.id);
	assert.equal(done[0].status, "timed_out");
	assert.equal(settled.length, 1);
	assert.equal(settled[0].status, "timed_out");
});

test("watches persist atomically with 0o600 permissions and rehydrate in a fresh supervisor instance", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const targetFile = join(root, "done.txt");
	const watchesFile = join(stateRoot, "supervisor", "watches.json");

	const first = createRunSupervisor({ stateRoot, intervalMs: 60_000 });
	const w1 = await first.start({ kind: "file", path: targetFile, label: "persisted-file", workstreamId: "ws-persist" });
	const w2 = await first.start({ kind: "slurm", jobId: "777", label: "persisted-slurm" });

	const fileInfo = await stat(watchesFile);
	assert.equal(fileInfo.mode & 0o777, 0o600);
	const persisted = JSON.parse(await readFile(watchesFile, "utf8"));
	assert.equal(persisted.watches.length, 2);

	await first.dispose();

	const settled = [];
	const second = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		probes: {
			async exec() {
				return { code: 0, stdout: "RUNNING\n", stderr: "" };
			},
		},
		onSettled: async (watch) => settled.push(watch),
	});
	t.after(() => second.dispose());

	const rehydrated = await second.rehydrate();
	assert.equal(rehydrated.length, 2);
	assert.deepEqual(await second.rehydrate(), []);
	assert.equal(second.list({ activeOnly: true }).length, 2);

	await writeFile(targetFile, "ready\n", "utf8");
	const done = await second.pollOnce();
	assert.equal(done.length, 1);
	assert.equal(done[0].id, w1.id);
	assert.equal(settled.length, 1);

	const afterSettle = JSON.parse(await readFile(watchesFile, "utf8"));
	assert.deepEqual(afterSettle.watches.map((item) => item.id), [w2.id]);

	const cancelled = await second.cancel(w2.id);
	assert.equal(cancelled.status, "cancelled");
	assert.equal(settled.length, 1, "explicit cancel does not fire onSettled");
	const afterCancel = JSON.parse(await readFile(watchesFile, "utf8"));
	assert.deepEqual(afterCancel.watches, []);
});

test("watch_run enforces Leader gating, allows Analysis read-only list, survives session_shutdown, and wakes Leader mailbox", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const runtimeRoot = join(stateRoot, "runtime", "projects");
	const cwd = join(root, "workspace");
	const artifactPath = join(cwd, "artifacts", "metrics.json");
	await mkdir(join(cwd, "artifacts"), { recursive: true });

	const priorStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	t.after(async () => {
		await disposeAllRunSupervisors();
		if (priorStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = priorStateDir;
		if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
	});

	const runtime = await initializeResearchRuntime(cwd, { sessionId: "leader-1" }, { runtimeRoot });
	const leaderCtx = fakeCtx(cwd, "leader-1");
	const analysisCtx = fakeCtx(cwd, "analysis-1", [
		{ type: "custom", customType: RUNTIME_SESSION_POLICY_ENTRY_KIND, data: { policy: "analysis" } },
	]);
	const detachedCtx = fakeCtx(cwd, "other-session");

	const pi = createFakePiApi();
	runSupervisorExtension(pi);
	await pi.emit("session_start", {}, leaderCtx);
	const watchTool = pi.tool("watch_run");
	assert.ok(watchTool, "watch_run tool registered");

	await assert.rejects(
		() => watchTool.execute("t1", { action: "start", kind: "file", path: artifactPath }, undefined, undefined, analysisCtx),
		/Analysis Session cannot start/,
	);
	await assert.rejects(
		() => watchTool.execute("t2", { action: "cancel", id: "watch-missing" }, undefined, undefined, analysisCtx),
		/Analysis Session cannot cancel/,
	);
	await assert.rejects(
		() => watchTool.execute("t3", { action: "start", kind: "file", path: artifactPath }, undefined, undefined, detachedCtx),
		/does not hold its Leader attachment/,
	);

	const started = await watchTool.execute(
		"t4",
		{
			action: "start",
			kind: "file",
			path: "artifacts/metrics.json",
			nonEmpty: true,
			label: "metrics-ready",
			workstreamId: "ws-alpha",
		},
		undefined,
		undefined,
		leaderCtx,
	);
	const watchId = started.details.watch.id;
	assert.equal(started.details.watch.status, "watching");

	const analysisListed = await watchTool.execute("t5", { action: "list" }, undefined, undefined, analysisCtx);
	assert.equal(analysisListed.details.count, 1);
	assert.equal(analysisListed.details.watches[0].id, watchId);

	await pi.emit("session_shutdown", {}, leaderCtx);
	assert.equal(getRunSupervisor({ stateRoot }).list({ activeOnly: true }).length, 1);

	await writeFile(artifactPath, JSON.stringify({ loss: 0.25 }), "utf8");
	await getRunSupervisor({ stateRoot }).pollOnce();

	const snapshot = await readRuntimeSnapshot(runtime);
	const inbox = unconsumedRuntimeMessages(snapshot, { to: RESEARCH_LEADER_ACTOR_ID });
	assert.equal(inbox.length, 1);
	assert.equal(inbox[0].type, "result");
	assert.equal(inbox[0].from, RUN_SUPERVISOR_ACTOR_ID);
	assert.equal(inbox[0].to, RESEARCH_LEADER_ACTOR_ID);
	assert.equal(inbox[0].metadata.watchId, watchId);
	assert.equal(inbox[0].metadata.kind, "file");
	assert.equal(inbox[0].metadata.status, "completed");
	assert.equal(inbox[0].metadata.label, "metrics-ready");
	assert.equal(inbox[0].metadata.workstreamId, "ws-alpha");
	assert.match(inbox[0].metadata.summary, /metrics\.json/);
	assert.equal(classifyLeaderMessage(inbox[0]), "waking");

	const secondStart = await watchTool.execute(
		"t6",
		{ action: "start", kind: "slurm", jobId: "9090", label: "cancel-me" },
		undefined,
		undefined,
		leaderCtx,
	);
	const secondId = secondStart.details.watch.id;
	await disposeAllRunSupervisors();

	const piRestarted = createFakePiApi();
	runSupervisorExtension(piRestarted);
	await piRestarted.emit("session_start", {}, leaderCtx);
	const restartedListed = await piRestarted.tool("watch_run").execute("t7", { action: "list" }, undefined, undefined, analysisCtx);
	assert.equal(restartedListed.details.count, 1);
	assert.equal(restartedListed.details.watches[0].id, secondId);

	const cancelled = await piRestarted.tool("watch_run").execute("t8", { action: "cancel", id: secondId }, undefined, undefined, leaderCtx);
	assert.equal(cancelled.details.watch.status, "cancelled");
});

test("P1-1: watch_run(action='start') inherits active session workstream when workstreamId is omitted", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const runtimeRoot = join(stateRoot, "runtime", "projects");
	const cwd = join(root, "workspace");
	await mkdir(cwd, { recursive: true });

	const priorStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	t.after(async () => {
		await disposeAllRunSupervisors();
		if (priorStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = priorStateDir;
		if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
	});

	const runtime = await initializeResearchRuntime(cwd, { sessionId: "leader-ws" }, { runtimeRoot });
	const branchEntries = [
		{ type: "custom", customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: "experiments" } },
	];
	const leaderCtx = fakeCtx(cwd, "leader-ws", branchEntries);

	const pi = createFakePiApi();
	runSupervisorExtension(pi);
	await pi.emit("session_start", {}, leaderCtx);

	const outFile = join(cwd, "run.done");
	const started = await pi.tool("watch_run").execute(
		"ws-1",
		{ action: "start", kind: "file", path: "run.done", label: "inherited-ws" },
		undefined,
		undefined,
		leaderCtx,
	);
	assert.equal(started.details.watch.workstreamId, "experiments");

	await writeFile(outFile, "ok\n", "utf8");
	await getRunSupervisor({ stateRoot }).pollOnce();

	const snapshot = await readRuntimeSnapshot(runtime);
	const inbox = unconsumedRuntimeMessages(snapshot, { to: RESEARCH_LEADER_ACTOR_ID });
	assert.equal(inbox.length, 1);
	assert.equal(inbox[0].metadata.workstreamId, "experiments");
});

test("P1-3: two independent supervisors sharing stateRoot merge watches via lock and respect scope ownership", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const fileA = join(root, "a.done");
	const fileB = join(root, "b.done");
	await writeFile(fileA, "ready\n", "utf8");
	await writeFile(fileB, "ready\n", "utf8");

	const settledA = [];
	const settledB = [];
	const supA = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async (w) => settledA.push(w),
	});
	const supB = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async (w) => settledB.push(w),
	});
	t.after(async () => {
		await supA.dispose();
		await supB.dispose();
	});

	supA.registerScope({ projectKey: "proj-1", branchId: "branch-a", workspaceKey: "ws-a" });
	supB.registerScope({ projectKey: "proj-1", branchId: "branch-b", workspaceKey: "ws-b" });

	const [wA, wB] = await Promise.all([
		supA.start({ kind: "file", path: fileA, projectKey: "proj-1", branchId: "branch-a", workspaceKey: "ws-a" }),
		supB.start({ kind: "file", path: fileB, projectKey: "proj-1", branchId: "branch-b", workspaceKey: "ws-b" }),
	]);

	await supA.dispose();
	await supB.dispose();

	const third = createRunSupervisor({ stateRoot, intervalMs: 60_000 });
	t.after(() => third.dispose());
	const allLoaded = await third.rehydrate();
	assert.deepEqual(
		new Set(allLoaded.map((item) => item.id)),
		new Set([wA.id, wB.id]),
	);
	await third.dispose();

	const hostAOnly = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async (w) => settledA.push(w),
	});
	t.after(() => hostAOnly.dispose());
	const loadedForA = await hostAOnly.rehydrate({ projectKey: "proj-1", branchId: "branch-a", workspaceKey: "ws-a" });
	assert.deepEqual(loadedForA.map((item) => item.id), [wA.id]);

	const doneForA = await hostAOnly.pollOnce();
	assert.deepEqual(doneForA.map((item) => item.id), [wA.id]);
	assert.equal(settledA.length, 1);
	assert.equal(settledB.length, 0);

	const persistedAfterA = JSON.parse(await readFile(join(stateRoot, "supervisor", "watches.json"), "utf8"));
	assert.deepEqual(persistedAfterA.watches.map((item) => item.id), [wB.id]);
});

test("P1-4: two-phase pending-delivery persistence retries on onSettled failure across pollOnce and rehydrate", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const watchesFile = join(stateRoot, "supervisor", "watches.json");
	const targetFile = join(root, "done.txt");
	await writeFile(targetFile, "done\n", "utf8");

	let failDelivery = true;
	let sawPendingBeforeCallback = false;
	const delivered = [];

	const first = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async (watch) => {
			const persisted = JSON.parse(await readFile(watchesFile, "utf8"));
			const entry = persisted.watches.find((item) => item.id === watch.id);
			if (entry?.deliveryState === "pending") sawPendingBeforeCallback = true;
			if (failDelivery) throw new Error("transient mailbox failure");
			delivered.push(watch);
		},
	});
	t.after(() => first.dispose());

	const w = await first.start({ kind: "file", path: targetFile, label: "retry-me" });
	const settledNow = await first.pollOnce();
	assert.equal(settledNow.length, 1);
	assert.equal(sawPendingBeforeCallback, true, "watches.json must persist deliveryState='pending' before onSettled");

	const afterFailedDelivery = JSON.parse(await readFile(watchesFile, "utf8"));
	assert.equal(afterFailedDelivery.watches.length, 1);
	assert.equal(afterFailedDelivery.watches[0].id, w.id);
	assert.equal(afterFailedDelivery.watches[0].status, "completed");
	assert.equal(afterFailedDelivery.watches[0].deliveryState, "pending");
	assert.match(afterFailedDelivery.watches[0].lastError, /transient mailbox failure/);
	assert.equal(delivered.length, 0);

	// Still failing on a second pollOnce keeps pending on disk
	await first.pollOnce();
	assert.equal(delivered.length, 0);
	const stillPending = JSON.parse(await readFile(watchesFile, "utf8"));
	assert.equal(stillPending.watches[0].deliveryState, "pending");

	await first.dispose();

	// Restart in a fresh supervisor instance and succeed delivery
	failDelivery = false;
	const second = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async (watch) => {
			delivered.push(watch);
		},
	});
	t.after(() => second.dispose());

	const rehydrated = await second.rehydrate();
	assert.equal(rehydrated.length, 1);
	assert.equal(rehydrated[0].deliveryState, "pending");

	await second.pollOnce();
	assert.equal(delivered.length, 1);
	assert.equal(delivered[0].id, w.id);
	assert.equal(delivered[0].status, "completed");

	const afterSuccess = JSON.parse(await readFile(watchesFile, "utf8"));
	assert.deepEqual(afterSuccess.watches, []);
});

test("P1-5: --no-full-access denies out-of-project and sensitive watches at start and after rehydrate unless granted", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const runtimeRoot = join(stateRoot, "runtime", "projects");
	const capDir = join(stateRoot, "capabilities");
	const cwd = join(root, "workspace");
	const outsideDir = join(root, "outside");
	const outsideFile = join(outsideDir, "external.log");
	const sensitiveFile = join(cwd, ".env");
	await mkdir(cwd, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await writeFile(outsideFile, "secret-run=ok\n", "utf8");
	await writeFile(sensitiveFile, "API_KEY=123\n", "utf8");

	const priorStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	const priorCapDir = process.env.PI_RESEARCH_CAPABILITY_DIR;
	const priorFullAccess = process.env.RESEARCH_PI_FULL_ACCESS;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	process.env.PI_RESEARCH_CAPABILITY_DIR = capDir;
	process.env.RESEARCH_PI_FULL_ACCESS = "0";
	t.after(async () => {
		await disposeAllRunSupervisors();
		if (priorStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = priorStateDir;
		if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
		if (priorCapDir === undefined) delete process.env.PI_RESEARCH_CAPABILITY_DIR;
		else process.env.PI_RESEARCH_CAPABILITY_DIR = priorCapDir;
		if (priorFullAccess === undefined) delete process.env.RESEARCH_PI_FULL_ACCESS;
		else process.env.RESEARCH_PI_FULL_ACCESS = priorFullAccess;
	});

	await initializeResearchRuntime(cwd, { sessionId: "leader-sec" }, { runtimeRoot });
	const leaderCtx = fakeCtx(cwd, "leader-sec");
	const pi = createFakePiApi();
	runSupervisorExtension(pi);
	await pi.emit("session_start", {}, leaderCtx);
	const watchTool = pi.tool("watch_run");

	await assert.rejects(
		() => watchTool.execute("sec-1", { action: "start", kind: "file", path: outsideFile }, undefined, undefined, leaderCtx),
		/Read authorization denied/,
	);
	await assert.rejects(
		() => watchTool.execute("sec-2", { action: "start", kind: "file", path: ".env" }, undefined, undefined, leaderCtx),
		/sensitive project path/,
	);
	await assert.rejects(
		() => watchTool.execute("sec-3", { action: "start", kind: "pid", pid: 999999, exitCodeFile: outsideFile }, undefined, undefined, leaderCtx),
		/Read authorization denied/,
	);

	// Persist watches under full access, then switch back to --no-full-access and rehydrate
	process.env.RESEARCH_PI_FULL_ACCESS = "1";
	const startedOutside = await watchTool.execute("sec-4", { action: "start", kind: "file", path: outsideFile }, undefined, undefined, leaderCtx);
	const startedSensitive = await watchTool.execute("sec-5", { action: "start", kind: "file", path: ".env" }, undefined, undefined, leaderCtx);
	await disposeAllRunSupervisors();

	process.env.RESEARCH_PI_FULL_ACCESS = "0";
	let probeCalls = 0;
	const settledDenied = [];
	const guarded = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		probes: {
			async stat(path) {
				probeCalls += 1;
				return await stat(path);
			},
			async readFile(path) {
				probeCalls += 1;
				return await readFile(path, "utf8");
			},
		},
		onSettled: async (w) => settledDenied.push(w),
	});
	t.after(() => guarded.dispose());

	await guarded.rehydrate();
	const polled = await guarded.pollOnce();
	assert.equal(probeCalls, 0, "probes must not read unauthorized files after rehydrate");
	assert.equal(polled.length, 2);
	assert.ok(polled.every((item) => item.status === "failed"));
	assert.ok(settledDenied.some((item) => item.id === startedOutside.details.watch.id && item.status === "failed"));
	assert.ok(settledDenied.some((item) => item.id === startedSensitive.details.watch.id && item.status === "failed"));

	// Now grant external-read capability for outsideFile and verify start + probe succeed under --no-full-access
	const capCtx = await resolveCapabilityContext(cwd, "leader-sec", { stateRoot: capDir });
	await createCapabilityGrant(capCtx, { kind: "external-read", target: outsideFile, directory: false }, "session");

	await disposeAllRunSupervisors();
	const piGranted = createFakePiApi();
	runSupervisorExtension(piGranted);
	await piGranted.emit("session_start", {}, leaderCtx);
	const grantedWatch = await piGranted.tool("watch_run").execute(
		"sec-6",
		{ action: "start", kind: "file", path: outsideFile },
		undefined,
		undefined,
		leaderCtx,
	);
	assert.equal(grantedWatch.details.watch.status, "watching");
	const grantedDone = await getRunSupervisor({ stateRoot }).pollOnce();
	assert.equal(grantedDone.length, 1);
	assert.equal(grantedDone[0].id, grantedWatch.details.watch.id);
	assert.equal(grantedDone[0].status, "completed");

	// Verify injectable authorizePath works deterministically
	const injected = createRunSupervisor({
		stateRoot: join(root, "state-injected"),
		intervalMs: 60_000,
		authorizePath: async (targetPath) => ({
			allowed: !targetPath.endsWith("blocked.log"),
			reason: "blocked by injectable policy",
		}),
	});
	t.after(() => injected.dispose());
	await assert.rejects(
		() => injected.start({ kind: "file", path: join(root, "blocked.log") }),
		/blocked by injectable policy/,
	);
});

test("P1-6: branch-scoped cancel rejects sibling branches and list(allScopes=true) stays project-scoped", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const runtimeRoot = join(stateRoot, "runtime", "projects");
	const repoA = join(root, "repo-proj1");
	const worktreeB = join(root, "repo-proj1-branchB");
	const repoOther = join(root, "repo-proj2");

	const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	await mkdir(repoA, { recursive: true });
	git(repoA, "init", "-b", "main");
	git(repoA, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "init");
	git(repoA, "worktree", "add", "-b", "branch-b", worktreeB);

	await mkdir(repoOther, { recursive: true });
	git(repoOther, "init", "-b", "main");
	git(repoOther, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "other-init");

	const priorStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	t.after(async () => {
		await disposeAllRunSupervisors();
		if (priorStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = priorStateDir;
		if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
	});

	const rtA = await initializeResearchRuntime(repoA, { sessionId: "leader-a" }, { runtimeRoot });
	const rtB = await initializeResearchRuntime(worktreeB, { sessionId: "leader-b" }, { runtimeRoot });
	const rtOther = await initializeResearchRuntime(repoOther, { sessionId: "leader-other" }, { runtimeRoot });
	assert.equal(rtA.projectKey, rtB.projectKey);
	assert.notEqual(rtA.branchId, rtB.branchId);
	assert.notEqual(rtA.projectKey, rtOther.projectKey);

	const ctxA = fakeCtx(repoA, "leader-a");
	const ctxB = fakeCtx(worktreeB, "leader-b");
	const ctxOther = fakeCtx(repoOther, "leader-other");

	const piA = createFakePiApi();
	runSupervisorExtension(piA);
	await piA.emit("session_start", {}, ctxA);

	const piB = createFakePiApi();
	runSupervisorExtension(piB);
	await piB.emit("session_start", {}, ctxB);

	const piOther = createFakePiApi();
	runSupervisorExtension(piOther);
	await piOther.emit("session_start", {}, ctxOther);

	const wA = await piA.tool("watch_run").execute("b-a", { action: "start", kind: "slurm", jobId: "111" }, undefined, undefined, ctxA);
	const wB = await piB.tool("watch_run").execute("b-b", { action: "start", kind: "slurm", jobId: "222" }, undefined, undefined, ctxB);
	const wOther = await piOther.tool("watch_run").execute("b-o", { action: "start", kind: "slurm", jobId: "333" }, undefined, undefined, ctxOther);

	// Simulate fresh Host on branch A where only branch A's watches are rehydrated in memory
	await disposeAllRunSupervisors();
	const piARestarted = createFakePiApi();
	runSupervisorExtension(piARestarted);
	await piARestarted.emit("session_start", {}, ctxA);

	const listDefault = await piARestarted.tool("watch_run").execute("l-1", { action: "list" }, undefined, undefined, ctxA);
	assert.deepEqual(listDefault.details.watches.map((item) => item.id), [wA.details.watch.id]);

	const listAllScopes = await piARestarted.tool("watch_run").execute("l-2", { action: "list", allScopes: true }, undefined, undefined, ctxA);
	const allIds = new Set(listAllScopes.details.watches.map((item) => item.id));
	assert.ok(allIds.has(wA.details.watch.id));
	assert.ok(allIds.has(wB.details.watch.id));
	assert.ok(!allIds.has(wOther.details.watch.id), "list(allScopes=true) must never leak another project's watches");

	await assert.rejects(
		() => piARestarted.tool("watch_run").execute("c-1", { action: "cancel", id: wB.details.watch.id }, undefined, undefined, ctxA),
		/sibling branch/,
	);
	await assert.rejects(
		() => piARestarted.tool("watch_run").execute("c-2", { action: "cancel", id: wOther.details.watch.id }, undefined, undefined, ctxA),
		/another project/,
	);
});

test("P2-2: cancel() while evaluateWatch is in flight keeps watch cancelled and never calls onSettled", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	let probeStartedResolve;
	const probeStarted = new Promise((resolve) => { probeStartedResolve = resolve; });
	let releaseProbeResolve;
	const releaseProbe = new Promise((resolve) => { releaseProbeResolve = resolve; });
	const settled = [];

	const supervisor = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		probes: {
			async file() {
				probeStartedResolve();
				await releaseProbe;
				return { settled: true, status: "completed", summary: "completed late" };
			},
		},
		onSettled: async (watch) => settled.push(watch),
	});
	t.after(() => supervisor.dispose());

	const watch = await supervisor.start({ kind: "file", path: join(root, "race.txt"), label: "race-watch" });
	const pollPromise = supervisor.pollOnce();
	await probeStarted;

	const cancelled = await supervisor.cancel(watch.id);
	assert.equal(cancelled.status, "cancelled");

	releaseProbeResolve();
	const pollResult = await pollPromise;
	assert.deepEqual(pollResult, []);
	assert.equal(settled.length, 0, "cancelled watch must never emit onSettled");
	assert.equal(supervisor.list({ status: "all" })[0].status, "cancelled");
});

test("P1-2: cross-Host cancel vs complete conflict prevents settled transition and onSettled after cancel", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const targetFile = join(root, "cross-host.done");
	await writeFile(targetFile, "done\n", "utf8");

	const starter = createRunSupervisor({ stateRoot, intervalMs: 60_000 });
	const watch = await starter.start({ kind: "file", path: targetFile, label: "cross-host-watch" });
	await starter.dispose();

	const settledA = [];
	const settledB = [];
	let probeCallsA = 0;
	const hostA = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		probes: {
			async file() {
				probeCallsA += 1;
				return { settled: true, status: "completed", summary: "completed on Host A" };
			},
		},
		onSettled: async (item) => settledA.push(item),
	});
	const hostB = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async (item) => settledB.push(item),
	});
	t.after(async () => {
		await hostA.dispose();
		await hostB.dispose();
	});

	const rehydratedA = await hostA.rehydrate();
	const rehydratedB = await hostB.rehydrate();
	assert.equal(rehydratedA.length, 1);
	assert.equal(rehydratedB.length, 1);

	// Host B cancels the shared watch first
	const cancelled = await hostB.cancel(watch.id);
	assert.equal(cancelled.status, "cancelled");

	// Host A runs pollOnce whose probe reports completed -> must see watch is gone under lock
	const pollResult = await hostA.pollOnce();
	assert.equal(probeCallsA, 1);
	assert.deepEqual(pollResult, []);
	assert.equal(settledA.length, 0, "Host A must not call onSettled after Host B cancelled");
	assert.equal(settledB.length, 0);
	assert.equal(hostA.list({ status: "completed" }).length, 0);
	assert.equal(hostA.list({ activeOnly: true }).length, 0);
	assert.deepEqual(await hostA.listAll({ activeOnly: true }), []);
	assert.deepEqual(await hostB.listAll({ activeOnly: true }), []);
	const persistedAfterCancel = JSON.parse(await readFile(join(stateRoot, "supervisor", "watches.json"), "utf8"));
	assert.deepEqual(persistedAfterCancel.watches, []);

	// Reverse direction: Host A settles watch (pending delivery) -> Host B cancel refuses to cancel settled watch
	const secondFile = join(root, "cross-host-2.done");
	await writeFile(secondFile, "done\n", "utf8");
	const starter2 = createRunSupervisor({ stateRoot, intervalMs: 60_000 });
	const watch2 = await starter2.start({ kind: "file", path: secondFile, label: "cross-host-settled" });
	await starter2.dispose();

	const hostA2 = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		onSettled: async () => {
			throw new Error("hold delivery pending on disk");
		},
	});
	const hostB2 = createRunSupervisor({ stateRoot, intervalMs: 60_000 });
	t.after(async () => {
		await hostA2.dispose();
		await hostB2.dispose();
	});
	await hostA2.rehydrate();
	await hostB2.rehydrate();

	const settledByA2 = await hostA2.pollOnce();
	assert.equal(settledByA2.length, 1);
	assert.equal(settledByA2[0].status, "completed");

	const cancelAttemptByB2 = await hostB2.cancel(watch2.id);
	assert.equal(cancelAttemptByB2.status, "completed", "cancel must refuse when watch is already settled on disk");
	const persistedAfter = JSON.parse(await readFile(join(stateRoot, "supervisor", "watches.json"), "utf8"));
	assert.equal(persistedAfter.watches.length, 1);
	assert.equal(persistedAfter.watches[0].id, watch2.id);
	assert.equal(persistedAfter.watches[0].status, "completed");
	assert.equal(persistedAfter.watches[0].deliveryState, "pending");
});

test("P1-4: file watches reject scope='once' external-read grants at start and probe while allowing session/project grants", async (t) => {
	const root = await fixture(t);
	const stateRoot = join(root, "state");
	const runtimeRoot = join(stateRoot, "runtime", "projects");
	const capDir = join(stateRoot, "capabilities");
	const cwd = join(root, "workspace");
	const outsideDir = join(root, "outside");
	const outsideOnceFile = join(outsideDir, "once.log");
	const outsideSessionFile = join(outsideDir, "session.log");
	const outsideProjectFile = join(outsideDir, "project.log");
	await mkdir(cwd, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	await writeFile(outsideOnceFile, "once\n", "utf8");
	await writeFile(outsideSessionFile, "session\n", "utf8");
	await writeFile(outsideProjectFile, "project\n", "utf8");

	const priorStateDir = process.env.RESEARCH_PI_STATE_DIR;
	const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
	const priorCapDir = process.env.PI_RESEARCH_CAPABILITY_DIR;
	const priorFullAccess = process.env.RESEARCH_PI_FULL_ACCESS;
	process.env.RESEARCH_PI_STATE_DIR = stateRoot;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	process.env.PI_RESEARCH_CAPABILITY_DIR = capDir;
	process.env.RESEARCH_PI_FULL_ACCESS = "0";
	t.after(async () => {
		await disposeAllRunSupervisors();
		if (priorStateDir === undefined) delete process.env.RESEARCH_PI_STATE_DIR;
		else process.env.RESEARCH_PI_STATE_DIR = priorStateDir;
		if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
		if (priorCapDir === undefined) delete process.env.PI_RESEARCH_CAPABILITY_DIR;
		else process.env.PI_RESEARCH_CAPABILITY_DIR = priorCapDir;
		if (priorFullAccess === undefined) delete process.env.RESEARCH_PI_FULL_ACCESS;
		else process.env.RESEARCH_PI_FULL_ACCESS = priorFullAccess;
	});

	await initializeResearchRuntime(cwd, { sessionId: "leader-once" }, { runtimeRoot });
	const leaderCtx = fakeCtx(cwd, "leader-once");
	const capCtx = await resolveCapabilityContext(cwd, "leader-once", { stateRoot: capDir });

	// Create scope="once" grant for outsideOnceFile
	await createCapabilityGrant(capCtx, { kind: "external-read", target: outsideOnceFile, directory: false }, "once");

	const directAuth = await authorizeWatchReadPath(
		outsideOnceFile,
		{ cwd, projectRoot: cwd, capabilitySessionId: "leader-once" },
		{ env: process.env, capabilityStateRoot: capDir, sessionId: "leader-once" },
	);
	assert.equal(directAuth.allowed, false);
	assert.match(directAuth.reason, /session.*project.*once|once/i);

	const pi = createFakePiApi();
	runSupervisorExtension(pi);
	await pi.emit("session_start", {}, leaderCtx);
	const watchTool = pi.tool("watch_run");

	// Rejected at start via watch_run
	await assert.rejects(
		() => watchTool.execute("once-start", { action: "start", kind: "file", path: outsideOnceFile }, undefined, undefined, leaderCtx),
		/session.*project.*once/i,
	);

	// Persist a watch under full access, then switch back to --no-full-access and rehydrate with only scope="once"
	process.env.RESEARCH_PI_FULL_ACCESS = "1";
	const persistedOnceWatch = await watchTool.execute(
		"once-persisted",
		{ action: "start", kind: "file", path: outsideOnceFile },
		undefined,
		undefined,
		leaderCtx,
	);
	await disposeAllRunSupervisors();

	process.env.RESEARCH_PI_FULL_ACCESS = "0";
	let probeCalls = 0;
	const settledOnce = [];
	const guarded = createRunSupervisor({
		stateRoot,
		intervalMs: 60_000,
		probes: {
			async stat(path) {
				probeCalls += 1;
				return await stat(path);
			},
			async readFile(path) {
				probeCalls += 1;
				return await readFile(path, "utf8");
			},
		},
		onSettled: async (watch) => settledOnce.push(watch),
	});
	t.after(() => guarded.dispose());

	await guarded.rehydrate();
	const polledOnce = await guarded.pollOnce();
	assert.equal(probeCalls, 0, "probe must not read external file with only a scope='once' grant");
	assert.equal(polledOnce.length, 1);
	assert.equal(polledOnce[0].id, persistedOnceWatch.details.watch.id);
	assert.equal(polledOnce[0].status, "failed");
	assert.match(polledOnce[0].summary, /session.*project.*once/i);
	assert.equal(settledOnce.length, 1);
	assert.equal(settledOnce[0].status, "failed");

	// Now create scope="session" and scope="project" grants (including one where a "once" grant already exists)
	await createCapabilityGrant(capCtx, { kind: "external-read", target: outsideSessionFile, directory: false }, "once");
	await createCapabilityGrant(capCtx, { kind: "external-read", target: outsideSessionFile, directory: false }, "session");
	await createCapabilityGrant(capCtx, { kind: "external-read", target: outsideProjectFile, directory: false }, "project");

	await disposeAllRunSupervisors();
	const piAllowed = createFakePiApi();
	runSupervisorExtension(piAllowed);
	await piAllowed.emit("session_start", {}, leaderCtx);
	const allowedTool = piAllowed.tool("watch_run");

	const sessionWatch = await allowedTool.execute(
		"sess-start",
		{ action: "start", kind: "file", path: outsideSessionFile },
		undefined,
		undefined,
		leaderCtx,
	);
	const projectWatch = await allowedTool.execute(
		"proj-start",
		{ action: "start", kind: "file", path: outsideProjectFile },
		undefined,
		undefined,
		leaderCtx,
	);
	assert.equal(sessionWatch.details.watch.status, "watching");
	assert.equal(projectWatch.details.watch.status, "watching");

	const doneAllowed = await getRunSupervisor({ stateRoot }).pollOnce();
	const byId = new Map(doneAllowed.map((item) => [item.id, item]));
	assert.equal(byId.get(sessionWatch.details.watch.id)?.status, "completed");
	assert.equal(byId.get(projectWatch.details.watch.id)?.status, "completed");
});
