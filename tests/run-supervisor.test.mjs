import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import runSupervisorExtension, { RUN_SUPERVISOR_ACTOR_ID } from "../.pi/extensions/run-supervisor.ts";
import { researchPiExtensions } from "../.pi/lib/research-extensions.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RUNTIME_SESSION_POLICY_ENTRY_KIND,
	initializeResearchRuntime,
	readRuntimeSnapshot,
	unconsumedRuntimeMessages,
} from "../.pi/lib/research-runtime.mjs";
import { createRunSupervisor, disposeAllRunSupervisors, getRunSupervisor } from "../.pi/lib/run-supervisor.mjs";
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
