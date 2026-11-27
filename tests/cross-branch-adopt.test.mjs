import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendRuntimeEvent,
	detachRuntimeActor,
	initializeResearchRuntime,
	readRuntimeSnapshot,
	recordRuntimeEvidence,
	recordRuntimeHandoff,
} from "../.pi/lib/research-runtime.mjs";
import { readSiblingBranchSummaries } from "../.pi/lib/project-siblings.mjs";
import {
	archiveResearchBranch,
	checkpointResearchBranch,
	forkResearchBranch,
	importResearchEvidence,
} from "../.pi/lib/research-branch-history.mjs";
import {
	buildProjectView,
	projectViewFingerprint,
	projectViewRefreshFingerprint,
	renderProjectViewDelta,
} from "../.pi/lib/project-view.mjs";

const git = (cwd, ...args) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function createTwoBranchFixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-cross-branch-adopt-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const mainDir = join(root, "main");
	const ctDir = join(root, "continuous_training");
	const runtimeRoot = join(root, "state", "runtime", "projects");

	await mkdir(mainDir);
	git(mainDir, "init", "-b", "main");
	git(mainDir, "config", "user.name", "Test");
	git(mainDir, "config", "user.email", "test@example.invalid");
	await writeFile(join(mainDir, "train.py"), "print('baseline')\n");
	git(mainDir, "add", "train.py");
	git(mainDir, "commit", "-m", "initial");
	git(mainDir, "worktree", "add", "-b", "continuous_training", ctDir);

	const main = await initializeResearchRuntime(mainDir, { sessionId: "leader-main" }, { runtimeRoot, name: "main" });
	const ct = await initializeResearchRuntime(ctDir, { sessionId: "leader-ct" }, { runtimeRoot, name: "continuous_training" });
	return { root, mainDir, ctDir, runtimeRoot, main, ct };
}

test("readSiblingBranchSummaries from main sees continuous_training question, handoff, checkpoint and artifacts read-only", async (t) => {
	const { root, ctDir, main, ct, runtimeRoot } = await createTwoBranchFixture(t);

	await appendRuntimeEvent(main, "project.state.committed", {
		state: { researchQuestion: "Does baseline SFT converge on main?" },
		source: { trackRef: "project:initial" },
	});
	await appendRuntimeEvent(ct, "project.state.committed", {
		state: { researchQuestion: "Does continuous pretraining + annealing reduce val loss?" },
		source: { trackRef: "project:initial" },
	});
	const cp = await checkpointResearchBranch(ct, {
		sessionId: "leader-ct",
		label: "step1320-eval",
		rationale: "Save continuous_training checkpoint at step 1320",
	});
	await recordRuntimeEvidence(ct, {
		id: "ev-ct-step1320",
		question: "Does step1320 improve held-out perplexity?",
		intervention: "Continuous training through step 1320",
		observation: "Held-out perplexity dropped from 12.4 to 10.8",
		validityJudgment: "valid",
		conclusion: "Step 1320 checkpoint improves held-out perplexity",
		contentFingerprint: "ct-step1320-v1",
		artifacts: [
			"checkpoints/step1320/eval.json",
			"checkpoints/step1320/loss_curve.png",
		],
		source: { sessionId: "leader-ct" },
	});
	await recordRuntimeHandoff(ct, {
		task: "Evaluate step1320 continuous training checkpoint",
		summary: "Completed step1320 eval: val loss 2.38, ready for comparison against main",
		sessionId: "leader-ct",
	});

	// Add an archived branch and a corrupt branch directory to verify best-effort filtering.
	const archivedFork = await forkResearchBranch(ct, {
		name: "archived_probe",
		checkpointId: cp.id,
		to: join(root, "archived_probe"),
	});
	const archivedRuntime = await initializeResearchRuntime(archivedFork.workspaceRoot, { sessionId: "leader-arch" }, { runtimeRoot });
	await detachRuntimeActor(archivedRuntime, "research-leader", "leader-arch");
	await archiveResearchBranch(archivedRuntime, { authority: "user", reason: "done" });

	const brokenFork = await forkResearchBranch(ct, {
		name: "broken_probe",
		checkpointId: cp.id,
		to: join(root, "broken_probe"),
	});
	const brokenBranchDir = join(main.projectDir, "branches", brokenFork.branchId);
	await writeFile(join(brokenBranchDir, "events.jsonl"), "{not-valid-json\n");

	const mainBefore = await readFile(main.ledgerPath, "utf8");
	const ctBefore = await readFile(ct.ledgerPath, "utf8");

	const summaries = await readSiblingBranchSummaries(main);
	assert.equal(summaries.length, 1);
	const sibling = summaries[0];
	assert.equal(sibling.branchId, ct.branchId);
	assert.equal(sibling.branchName, "continuous_training");
	assert.equal(sibling.lifecycle, "active");
	assert.equal(sibling.workspaceRoot, ctDir);
	assert.equal(sibling.currentQuestion, "Does continuous pretraining + annealing reduce val loss?");
	assert.equal(sibling.latestCheckpointId, cp.id);
	assert.match(sibling.latestHandoffSummary, /Completed step1320 eval/);
	assert.deepEqual(
		sibling.artifacts.map((a) => a.path),
		["checkpoints/step1320/eval.json", "checkpoints/step1320/loss_curve.png"],
	);

	// Neither branch ledger was mutated by reading sibling summaries.
	assert.equal(await readFile(main.ledgerPath, "utf8"), mainBefore);
	assert.equal(await readFile(ct.ledgerPath, "utf8"), ctBefore);
});

test("importResearchEvidence adopts evidence and step1320 artifact pointer idempotently with provenance and renders in ProjectViewDelta", async (t) => {
	const { main, ct } = await createTwoBranchFixture(t);

	await appendRuntimeEvent(main, "project.state.committed", {
		state: {
			researchQuestion: "Which training schedule gives best held-out loss?",
			currentClaim: "Baseline SFT plateaus at 2.61",
		},
		source: { trackRef: "project:initial" },
	});
	await appendRuntimeEvent(ct, "project.state.committed", {
		state: { researchQuestion: "Does continuous training break the 2.61 plateau?" },
		source: { trackRef: "project:initial" },
	});
	await recordRuntimeEvidence(ct, {
		id: "ct-step1320",
		question: "Does continuous training at step 1320 beat baseline SFT?",
		intervention: "Continuous training through step 1320 on curated mix",
		observation: "Val loss reached 2.38 vs 2.61 baseline",
		validityJudgment: "valid",
		conclusion: "Continuous training beats baseline by 0.23 nats",
		contentFingerprint: "ct-step1320-fp",
		artifacts: ["outputs/continuous_training/step1320/eval.json"],
		source: { sessionId: "leader-ct" },
	});
	const ctCheckpoint = await checkpointResearchBranch(ct, {
		sessionId: "leader-ct",
		label: "step1320-checkpoint",
		rationale: "Freeze continuous training checkpoint at step 1320",
	});
	await recordRuntimeHandoff(ct, {
		task: "Run step1320 evaluation",
		summary: "Step1320 beats baseline at 2.38 val loss",
		sessionId: "leader-ct",
	});

	const siblings = await readSiblingBranchSummaries(main);
	assert.equal(siblings.length, 1);

	const adoptedInput = {
		sessionId: "leader-main",
		evidenceId: "ct-step1320",
		checkpointId: ctCheckpoint.id,
		reason: "Adopt step1320 continuous training result for main synthesis",
		interpretation: "Strongest candidate checkpoint; verify against main eval harness",
		artifacts: [
			{
				name: "step1320",
				path: "outputs/continuous_training/step1320/model.safetensors",
				kind: "checkpoint",
				summary: "Step 1320 weights achieving 2.38 val loss",
			},
		],
	};

	const ctBefore = await readFile(ct.ledgerPath, "utf8");
	const first = await importResearchEvidence(main, ct, adoptedInput);
	assert.equal(first.duplicate, false);
	assert.equal(first.origin.branchId, ct.branchId);
	assert.equal(first.origin.branchName, "continuous_training");
	assert.equal(first.origin.evidenceId, "ct-step1320");
	assert.equal(first.origin.checkpointId, ctCheckpoint.id);
	assert.equal(first.artifacts.length, 2);
	assert.deepEqual(
		first.artifacts.map((a) => a.path),
		[
			"outputs/continuous_training/step1320/eval.json",
			"outputs/continuous_training/step1320/model.safetensors",
		],
	);
	for (const artifact of first.artifacts) {
		assert.equal(artifact.origin.branchId, ct.branchId);
		assert.equal(artifact.origin.branchName, "continuous_training");
		assert.equal(artifact.origin.evidenceId, "ct-step1320");
	}

	const snapAfterFirst = await readRuntimeSnapshot(main);
	const fpAfterAdopt = projectViewRefreshFingerprint(snapAfterFirst);

	// Idempotent repeat adoption: no duplicate event, no revision bump, no fingerprint churn.
	const second = await importResearchEvidence(main, ct, adoptedInput);
	assert.equal(second.duplicate, true);
	assert.equal(second.id, first.id);
	const snapAfterSecond = await readRuntimeSnapshot(main);
	assert.equal(snapAfterSecond.revision, snapAfterFirst.revision);
	assert.equal(projectViewRefreshFingerprint(snapAfterSecond), fpAfterAdopt);
	assert.equal(await readFile(ct.ledgerPath, "utf8"), ctBefore);

	// Render ProjectViewDelta with both sibling summary and adopted artifact.
	const viewWithSiblings = buildProjectView({
		runtime: main,
		snapshot: snapAfterSecond,
		siblingBranches: siblings,
	});
	const deltaWithSiblings = renderProjectViewDelta(viewWithSiblings);
	assert.match(deltaWithSiblings, /=== SIBLING BRANCHES \(READ-ONLY PROJECT OVERVIEW\) ===/);
	assert.match(deltaWithSiblings, /continuous_training/);
	assert.match(deltaWithSiblings, /Step1320 beats baseline at 2\.38 val loss/);
	assert.match(deltaWithSiblings, /outputs\/continuous_training\/step1320\/eval\.json/);
	assert.match(deltaWithSiblings, /step1320 \(outputs\/continuous_training\/step1320\/model\.safetensors\) \[checkpoint\]/);
	assert.match(deltaWithSiblings, /origin: continuous_training\/ct-step1320/);

	// Empty siblingBranches omits the sibling block and keeps Brief fingerprint invariant.
	const viewWithoutSiblings = buildProjectView({
		runtime: main,
		snapshot: snapAfterSecond,
	});
	const deltaWithoutSiblings = renderProjectViewDelta(viewWithoutSiblings);
	assert.doesNotMatch(deltaWithoutSiblings, /SIBLING BRANCHES/);
	assert.equal(projectViewFingerprint(viewWithSiblings), projectViewFingerprint(viewWithoutSiblings));

	// Validation of bad artifacts input.
	await assert.rejects(
		importResearchEvidence(main, ct, { ...adoptedInput, artifacts: "not-an-array" }),
		/array/,
	);
	await assert.rejects(
		importResearchEvidence(main, ct, {
			...adoptedInput,
			artifacts: Array.from({ length: 13 }, (_, i) => ({ name: `a${i}`, path: `p/${i}` })),
		}),
		/at most 12/,
	);
	await assert.rejects(
		importResearchEvidence(main, ct, {
			...adoptedInput,
			artifacts: [{ name: "missing-path" }],
		}),
		/path/,
	);
});

test("research_branch_history branch='*' and import_research_evidence extension tools work end-to-end", async (t) => {
	const { mainDir, main, ct, runtimeRoot } = await createTwoBranchFixture(t);
	const prior = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	t.after(() => {
		if (prior === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = prior;
	});

	await appendRuntimeEvent(ct, "project.state.committed", {
		state: { researchQuestion: "Can continuous_training stabilize gradient norms?" },
	});
	await recordRuntimeEvidence(ct, {
		id: "ev-grad-norm",
		question: "Do gradient norms stabilize after step 1320?",
		observation: "Grad norm variance halved",
		validityJudgment: "valid",
		conclusion: "Gradient norm stabilizes",
		contentFingerprint: "grad-norm-1320",
		artifacts: ["artifacts/step1320/grad_norm.csv"],
		source: { sessionId: "leader-ct" },
	});

	const tools = new Map();
	const { default: branchExtension } = await import("../.pi/extensions/research-branches.ts");
	branchExtension({ registerTool: (tool) => tools.set(tool.name, tool) });

	const mainCtx = { cwd: mainDir, sessionManager: { getSessionId: () => "leader-main" } };
	const ctBefore = await readFile(ct.ledgerPath, "utf8");

	const overview = await tools.get("research_branch_history").execute(
		"hist-all",
		{ branch: "*" },
		undefined,
		undefined,
		mainCtx,
	);
	assert.equal(overview.details.branchId, main.branchId);
	assert.equal(overview.details.siblings.length, 1);
	assert.equal(overview.details.siblings[0].branchName, "continuous_training");
	assert.equal(overview.details.siblings[0].artifacts[0].path, "artifacts/step1320/grad_norm.csv");
	assert.equal(await readFile(ct.ledgerPath, "utf8"), ctBefore);

	await assert.rejects(
		tools.get("research_branch_history").execute(
			"hist-invalid",
			{ branch: "*", checkpointId: "cp-1" },
			undefined,
			undefined,
			mainCtx,
		),
		/checkpointId/,
	);

	const adopted = await tools.get("import_research_evidence").execute(
		"adopt-1",
		{
			branch: "continuous_training",
			evidenceId: "ev-grad-norm",
			reason: "Adopt gradient stability evidence with step1320 artifact",
			artifacts: [{ name: "step1320", path: "artifacts/step1320/weights.pt", kind: "checkpoint" }],
		},
		undefined,
		undefined,
		mainCtx,
	);
	assert.equal(adopted.details.duplicate, false);
	assert.equal(adopted.details.artifacts.length, 2);
	assert.match(adopted.content[0].text, /2 artifact pointer/);
});

test("importResearchEvidence adopts 9-12 source artifacts without dropping pointers and throws explicit overflow error above 12", async (t) => {
	const { main, ct } = await createTwoBranchFixture(t);
	const nineArtifacts = Array.from({ length: 9 }, (_, i) => `outputs/nine/artifact-${i}.json`);
	await recordRuntimeEvidence(ct, {
		id: "ev-nine",
		question: "Nine source artifacts",
		observation: "Recorded 9 artifacts",
		validityJudgment: "valid",
		conclusion: "All 9 artifacts present",
		contentFingerprint: "ev-nine-fp",
		artifacts: nineArtifacts,
		source: { sessionId: "leader-ct" },
	});
	const adoptedNine = await importResearchEvidence(main, ct, {
		sessionId: "leader-main",
		evidenceId: "ev-nine",
		reason: "Adopt all 9 legal source artifacts",
	});
	assert.equal(adoptedNine.artifacts.length, 9);
	assert.deepEqual(
		adoptedNine.artifacts.map((a) => a.path),
		nineArtifacts,
	);

	const twelveArtifacts = Array.from({ length: 12 }, (_, i) => `outputs/source/artifact-${i}.json`);
	await recordRuntimeEvidence(ct, {
		id: "ev-twelve",
		question: "Twelve source artifacts",
		observation: "Recorded 12 artifacts",
		validityJudgment: "valid",
		conclusion: "All 12 artifacts present",
		contentFingerprint: "ev-twelve-fp",
		artifacts: twelveArtifacts,
		source: { sessionId: "leader-ct" },
	});

	const adoptedTwelve = await importResearchEvidence(main, ct, {
		sessionId: "leader-main",
		evidenceId: "ev-twelve",
		reason: "Adopt all 12 legal source artifacts",
	});
	assert.equal(adoptedTwelve.artifacts.length, 12);
	assert.deepEqual(
		adoptedTwelve.artifacts.map((a) => a.path),
		twelveArtifacts,
	);

	await assert.rejects(
		importResearchEvidence(main, ct, {
			sessionId: "leader-main",
			evidenceId: "ev-twelve",
			reason: "Adding a 13th artifact should fail instead of silently dropping",
			artifacts: [{ name: "new-extra", path: "outputs/extra/artifact-12.json" }],
		}),
		/13 artifact pointers, exceeding the limit of 12/,
	);
	assert.equal((await readRuntimeSnapshot(main)).evidence.length, 2);

	// Updating metadata on one of the 12 existing paths keeps count at 12 and succeeds.
	const updated = await importResearchEvidence(main, ct, {
		sessionId: "leader-main",
		evidenceId: "ev-twelve",
		reason: "Enrich existing artifact pointer without exceeding limit",
		artifacts: [{ name: "primary", path: "outputs/source/artifact-0.json", kind: "metrics" }],
	});
	assert.equal(updated.artifacts.length, 12);
	assert.equal(updated.artifacts[0].name, "primary");
	assert.equal(updated.artifacts[0].kind, "metrics");
});

test("research_branch_history branch='*' returns all 7 active siblings while default readSiblingBranchSummaries caps at 6", async (t) => {
	const { root, mainDir, main, runtimeRoot } = await createTwoBranchFixture(t);
	const prior = process.env.RESEARCH_PI_RUNTIME_DIR;
	process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
	t.after(() => {
		if (prior === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
		else process.env.RESEARCH_PI_RUNTIME_DIR = prior;
	});

	const expectedNames = ["continuous_training"];
	for (let i = 2; i <= 7; i += 1) {
		const name = `sibling_${i}`;
		const dir = join(root, name);
		git(mainDir, "worktree", "add", "-b", name, dir);
		await initializeResearchRuntime(dir, { sessionId: `leader-${name}` }, { runtimeRoot, name });
		expectedNames.push(name);
	}

	const preview = await readSiblingBranchSummaries(main);
	assert.equal(preview.length, 6);

	const unlimitedNull = await readSiblingBranchSummaries(main, { maxBranches: null });
	assert.equal(unlimitedNull.length, 7);

	const unlimitedInf = await readSiblingBranchSummaries(main, { maxBranches: Infinity });
	assert.equal(unlimitedInf.length, 7);

	const tools = new Map();
	const { default: branchExtension } = await import("../.pi/extensions/research-branches.ts");
	branchExtension({ registerTool: (tool) => tools.set(tool.name, tool) });

	const mainCtx = { cwd: mainDir, sessionManager: { getSessionId: () => "leader-main" } };
	const overview = await tools.get("research_branch_history").execute(
		"hist-all-7",
		{ branch: "*" },
		undefined,
		undefined,
		mainCtx,
	);
	assert.equal(overview.details.siblings.length, 7);
	assert.deepEqual(
		overview.details.siblings.map((s) => s.branchName).sort(),
		[...expectedNames].sort(),
	);
});
