import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, chmod, mkdtemp, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ensureRuntimeActor,
	initializeResearchRuntime,
	projectRuntimeEvents,
	readRuntimeEvents,
	readRuntimeSnapshot,
	registerSubagentRuntimeJob,
} from "../.pi/lib/research-runtime.mjs";
import { researchSnapshotPath } from "../.pi/lib/research-ledger-storage.mjs";

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-ledger-snapshot-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return {
		root,
		ledgerPath: join(root, "events.jsonl"),
		projectKey: "project-snapshot-test",
		workspaceKey: "workspace-snapshot-test",
		workspaceRoot: root,
	};
}

function makeEvent(index, overrides = {}) {
	return {
		version: 1,
		id: `evt-${index}`,
		type: "message.queued",
		at: new Date(1_700_000_000_000 + index * 1000).toISOString(),
		projectKey: "project-snapshot-test",
		data: {
			id: `msg-${index}`,
			type: "notify",
			from: "user",
			to: "research-leader",
			body: `message ${index}`,
			...overrides.data,
		},
		...overrides,
	};
}

async function fullReplaySnapshot(runtime) {
	const events = await readRuntimeEvents(runtime);
	return projectRuntimeEvents(runtime, events);
}

test("materialized snapshot.json writes at >= 100 events and folds deltas identically to full replay", async (t) => {
	const runtime = await fixture(t);
	const snapshotPath = researchSnapshotPath(runtime);

	// Below threshold (< 100 events, < 128 KiB): snapshot.json is not written.
	const initialLines = Array.from({ length: 20 }, (_, i) => JSON.stringify(makeEvent(i))).join("\n") + "\n";
	await writeFile(runtime.ledgerPath, initialLines);
	const smallSnap = await readRuntimeSnapshot(runtime);
	assert.deepEqual(smallSnap, await fullReplaySnapshot(runtime));
	await assert.rejects(readFile(snapshotPath, "utf8"), { code: "ENOENT" });

	// Cross >= 100 events threshold: snapshot.json is materialized.
	const moreLines = Array.from({ length: 85 }, (_, i) => JSON.stringify(makeEvent(20 + i))).join("\n") + "\n";
	await appendFile(runtime.ledgerPath, moreLines);
	const materialized = await readRuntimeSnapshot(runtime);
	assert.equal(materialized.ledgerEventCount, 105);
	assert.deepEqual(materialized, await fullReplaySnapshot(runtime));

	const ledgerStat = await stat(runtime.ledgerPath);
	const sidecar = JSON.parse(await readFile(snapshotPath, "utf8"));
	assert.equal(sidecar.version, 1);
	assert.equal(sidecar.ino, ledgerStat.ino);
	assert.equal(sidecar.byteOffset, ledgerStat.size);
	assert.equal(sidecar.revision, materialized.revision);
	assert.deepEqual(sidecar.state, materialized);

	// Append small delta (< 100 events) including actor.registered, actor.updated, and an incomplete tail.
	const actorReg = makeEvent(200, {
		type: "actor.registered",
		data: {
			id: "pi:worker-1",
			kind: "subagent",
			label: "pi · worker",
			provider: "pi",
			backend: "pi",
			role: "executor",
			model: "gpt-5",
			thinking: "medium",
			metadata: { residency: "warm", cwd: runtime.root },
		},
	});
	const actorUpd = makeEvent(201, {
		type: "actor.updated",
		data: {
			id: "pi:worker-1",
			changes: { model: "gpt-5.1", thinking: "high" },
			metadataChanges: { residency: "cold" },
		},
	});
	const transition = makeEvent(202, {
		type: "research.transition.recorded",
		data: { id: "tr-1", to: "Track B", reason: "better evidence", trackRef: "transition:tr-1" },
	});
	const tailEvent = JSON.stringify(makeEvent(203));
	await appendFile(
		runtime.ledgerPath,
		[actorReg, actorUpd, transition].map((e) => JSON.stringify(e)).join("\n") + "\n" + tailEvent.slice(0, 25),
	);

	const deltaSnap = await readRuntimeSnapshot(runtime);
	assert.deepEqual(deltaSnap, await fullReplaySnapshot(runtime));
	const actor = deltaSnap.actors.find((a) => a.id === "pi:worker-1");
	assert.equal(actor.model, "gpt-5.1");
	assert.equal(actor.thinking, "high");
	assert.equal(actor.metadata.residency, "cold");
	assert.equal(actor.metadata.cwd, runtime.root);
	assert.equal(deltaSnap.revision, 1);

	// Sidecar was not rewritten for a small delta (< 100 events and < 128 KiB).
	const sidecarBefore = JSON.parse(await readFile(snapshotPath, "utf8"));
	assert.equal(sidecarBefore.byteOffset, ledgerStat.size);

	// Finish the partial tail line + append 100 more events to trigger sidecar advancement.
	const batch = Array.from({ length: 100 }, (_, i) => JSON.stringify(makeEvent(300 + i))).join("\n") + "\n";
	await appendFile(runtime.ledgerPath, tailEvent.slice(25) + "\n" + batch);
	const advanced = await readRuntimeSnapshot(runtime);
	assert.deepEqual(advanced, await fullReplaySnapshot(runtime));

	const ledgerStatAfter = await stat(runtime.ledgerPath);
	const sidecarAfter = JSON.parse(await readFile(snapshotPath, "utf8"));
	assert.equal(sidecarAfter.byteOffset, ledgerStatAfter.size);
	assert.equal(sidecarAfter.state.ledgerEventCount, advanced.ledgerEventCount);
});

test("materialized snapshot.json triggers on >= 128 KiB byte delta even with < 100 events", async (t) => {
	const runtime = await fixture(t);
	const bigBody = "x".repeat(16_384);
	const lines = Array.from({ length: 10 }, (_, i) => JSON.stringify(makeEvent(i, { data: { body: `${i}:${bigBody}` } }))).join("\n") + "\n";
	await writeFile(runtime.ledgerPath, lines);

	const snap = await readRuntimeSnapshot(runtime);
	assert.equal(snap.ledgerEventCount, 10);
	assert.deepEqual(snap, await fullReplaySnapshot(runtime));

	const sidecar = JSON.parse(await readFile(researchSnapshotPath(runtime), "utf8"));
	assert.ok(sidecar.byteOffset >= 131_072);
	assert.equal(sidecar.state.ledgerEventCount, 10);
});

test("snapshot.json handles truncation/rewind, inode replacement, duplicate IDs, and corrupt sidecar", async (t) => {
	const runtime = await fixture(t);
	const snapshotPath = researchSnapshotPath(runtime);

	const events = Array.from({ length: 110 }, (_, i) => makeEvent(i));
	events[0] = makeEvent(0, {
		type: "research.transition.recorded",
		data: { id: "tr-0", to: "Track 0", reason: "init", trackRef: "transition:tr-0" },
	});
	await writeFile(runtime.ledgerPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
	const initial = await readRuntimeSnapshot(runtime);
	assert.equal(initial.revision, 1);

	// Duplicate event ID appended after snapshot boundary must still be deduplicated.
	await appendFile(runtime.ledgerPath, JSON.stringify(events[0]) + "\n");
	const afterDup = await readRuntimeSnapshot(runtime);
	assert.equal(afterDup.revision, 1);
	assert.equal(afterDup.transitions.length, 1);
	assert.deepEqual(afterDup, await fullReplaySnapshot(runtime));

	// Corrupt snapshot.json falls back cleanly to full replay.
	await writeFile(snapshotPath, "{corrupt json");
	const recoveredCorrupt = await readRuntimeSnapshot(runtime);
	assert.deepEqual(recoveredCorrupt, await fullReplaySnapshot(runtime));

	// Truncate / rewind in-place (preserves inode, shrinks size below byteOffset).
	const kept = events.slice(0, 5).map((e) => JSON.stringify(e)).join("\n") + "\n";
	await truncate(runtime.ledgerPath, Buffer.byteLength(kept));
	const rewound = await readRuntimeSnapshot(runtime);
	assert.equal(rewound.ledgerEventCount, 5);
	assert.deepEqual(rewound, await fullReplaySnapshot(runtime));

	// Growing past the previous pre-truncation byteOffset must not reuse stale sidecar state.
	const newEvents = Array.from({ length: 120 }, (_, i) => JSON.stringify(makeEvent(500 + i))).join("\n") + "\n";
	await appendFile(runtime.ledgerPath, newEvents);
	const regrown = await readRuntimeSnapshot(runtime);
	assert.equal(regrown.ledgerEventCount, 125);
	assert.deepEqual(regrown, await fullReplaySnapshot(runtime));

	// Inode replacement with larger file detects ino mismatch and falls back to full replay.
	const replacementLines = Array.from({ length: 130 }, (_, i) => JSON.stringify(makeEvent(900 + i))).join("\n") + "\n";
	await writeFile(`${runtime.ledgerPath}.tmp`, replacementLines);
	await rename(`${runtime.ledgerPath}.tmp`, runtime.ledgerPath);
	const replaced = await readRuntimeSnapshot(runtime);
	assert.equal(replaced.ledgerEventCount, 130);
	assert.deepEqual(replaced, await fullReplaySnapshot(runtime));
});

test("readRuntimeSnapshot never fails on read-only directory when writing snapshot.json", async (t) => {
	const runtime = await fixture(t);
	const lines = Array.from({ length: 110 }, (_, i) => JSON.stringify(makeEvent(i))).join("\n") + "\n";
	await writeFile(runtime.ledgerPath, lines);

	await chmod(runtime.root, 0o555);
	try {
		const snapshot = await readRuntimeSnapshot(runtime);
		assert.equal(snapshot.ledgerEventCount, 110);
		assert.deepEqual(snapshot, await fullReplaySnapshot(runtime));
	} finally {
		await chmod(runtime.root, 0o755);
	}
});

test("ensureRuntimeActor emits actor.updated for volatile changes and skips identical state", async (t) => {
	const { root } = await fixture(t);
	const runtime = await initializeResearchRuntime(root, { sessionId: "leader-1" }, { runtimeRoot: join(root, "runtime") });

	const first = await ensureRuntimeActor(runtime, {
		id: "pi:mission-1",
		kind: "subagent",
		label: "pi · initial",
		provider: "pi",
		backend: "pi",
		role: "advisor",
		model: "gpt-5",
		thinking: "low",
		metadata: { residency: "warm", nested: { a: 1, b: 2 } },
	});
	assert.equal(first.label, "pi · initial");
	const countAfterRegister = (await readRuntimeEvents(runtime)).length;

	// Identical with reordered nested keys + undefined property appends 0 events.
	await ensureRuntimeActor(runtime, {
		id: "pi:mission-1",
		kind: "subagent",
		label: "pi · initial",
		provider: "pi",
		backend: "pi",
		role: "advisor",
		model: "gpt-5",
		thinking: "low",
		metadata: { nested: { b: 2, a: 1 }, residency: "warm", optional: undefined },
	});
	assert.equal((await readRuntimeEvents(runtime)).length, countAfterRegister);

	// Volatile + metadata update emits compact actor.updated.
	await ensureRuntimeActor(runtime, {
		id: "pi:mission-1",
		kind: "subagent",
		label: "pi · updated",
		provider: "pi",
		backend: "pi",
		role: "advisor",
		model: "gpt-5.1",
		thinking: "high",
		metadata: { residency: "cold", nested: { a: 1, b: 2 } },
	});
	const events = await readRuntimeEvents(runtime);
	assert.equal(events.length, countAfterRegister + 1);
	const updatedEvent = events.at(-1);
	assert.equal(updatedEvent.type, "actor.updated");
	assert.deepEqual(updatedEvent.data, {
		id: "pi:mission-1",
		changes: { label: "pi · updated", model: "gpt-5.1", thinking: "high" },
		metadataChanges: { residency: "cold" },
	});

	const snap = await readRuntimeSnapshot(runtime);
	const projected = snap.actors.find((a) => a.id === "pi:mission-1");
	assert.equal(projected.label, "pi · updated");
	assert.equal(projected.model, "gpt-5.1");
	assert.equal(projected.thinking, "high");
	assert.equal(projected.metadata.residency, "cold");
	assert.deepEqual(projected.metadata.nested, { a: 1, b: 2 });
	assert.equal(projected.updatedAt, updatedEvent.at);
});
