import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { existsSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
	isMemorySourceFresh,
	MEMORY_EXTRACTOR_VERSION,
	openMemoryIndex,
	readMemory,
	searchMemory,
	syncMemoryIndex,
} from "./research-memory.mjs";
import { readRuntimeSnapshot, resolveResearchRuntime } from "./research-runtime.mjs";
import { researchPiStateRoot } from "./runtime-paths.mjs";

const harnessRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const stateRoot = researchPiStateRoot(harnessRoot);
const memoryDir = join(stateRoot, "memory");
const databasePath = join(memoryDir, "memory-v5.sqlite");
export const sessionDir = join(stateRoot, "sessions");

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function ledgerWatermarkKey(runtime) {
	return `ledger_watermark:${runtime.ledgerPath}:${runtime.projectKey}:${runtime.branchId ?? "legacy"}`;
}

function ledgerWatermarkPayload(runtime, snapshot, experimentLedgerPaths = []) {
	if (!Number.isInteger(snapshot?.ledgerEventCount)) return null;
	return {
		extractorVersion: MEMORY_EXTRACTOR_VERSION,
		ledgerPath: runtime.ledgerPath,
		ledgerEventCount: snapshot.ledgerEventCount,
		generation: snapshot.generation ?? 0,
		revision: snapshot.revision ?? 0,
		experimentLedgerPaths,
	};
}

function readMatchingLedgerWatermark(db, runtime, snapshot) {
	const currentLedgerEventCount = Number.isInteger(snapshot?.ledgerEventCount) ? snapshot.ledgerEventCount : null;
	if (currentLedgerEventCount === null) return null;
	const row = db.prepare("SELECT value FROM memory_meta WHERE key = ?").get(ledgerWatermarkKey(runtime));
	if (!row?.value) return null;
	try {
		const stored = JSON.parse(row.value);
		if (
			stored
			&& stored.extractorVersion === MEMORY_EXTRACTOR_VERSION
			&& stored.ledgerPath === runtime.ledgerPath
			&& stored.ledgerEventCount === currentLedgerEventCount
			&& stored.generation === (snapshot.generation ?? 0)
			&& stored.revision === (snapshot.revision ?? 0)
		) {
			return stored;
		}
	} catch {
		// Ignore malformed watermark and re-sync cleanly.
	}
	return null;
}

async function projectMemorySources(cwd, runtime, snapshot) {
	const candidates = new Map();
	if (!runtime.branchId) {
		const resolvedCwd = resolve(cwd);
		candidates.set(resolvedCwd, join(resolvedCwd, ".pi", "research", "experiments.jsonl"));
		const seenWorkspaces = new Set([resolvedCwd]);
		for (const evidence of snapshot.evidence ?? []) {
			const workspaceRoot = evidence.source?.workspaceRoot;
			const ledgerPath = evidence.source?.ledgerPath;
			if (!workspaceRoot || !ledgerPath) continue;
			const workspace = resolve(workspaceRoot);
			const expected = join(workspace, ".pi", "research", "experiments.jsonl");
			if (resolve(ledgerPath) !== expected) continue;
			if (seenWorkspaces.has(workspace)) continue;
			seenWorkspaces.add(workspace);
			const candidateRuntime = await resolveResearchRuntime(workspace).catch(() => null);
			if (candidateRuntime?.projectKey === runtime.projectKey && candidateRuntime?.branchId === runtime.branchId) {
				candidates.set(workspace, expected);
			}
		}
	}
	const actorCwds = new Map(snapshot.actors.map((actor) => [actor.id, actor.metadata?.cwd]));
	const recordSources = snapshot.messages.map((message) => ({
		path: `${runtime.ledgerPath}#${message.id}`, kind: "discussion", id: message.id, generation: message.generation ?? 0,
		sessionId: `runtime:${runtime.projectKey}:${runtime.branchId ?? "legacy"}`, cwd: message.metadata?.cwd ?? actorCwds.get(message.from) ?? actorCwds.get(message.to) ?? cwd,
		timestamp: message.queuedAt, label: `${message.from} -> ${message.to}`,
		text: `Source: ${runtime.ledgerPath}#${message.id}\nFrom: ${message.from} To: ${message.to}\nTrack: ${message.trackRef}\n${message.body}`,
	}));
	for (const action of snapshot.actions) {
		if (action.kind !== "subagent" || !["completed", "failed", "cancelled", "outcome_unknown"].includes(action.status)) continue;
		const path = action.metadata?.resultPath ?? (action.metadata?.backend === "codex"
			? join(stateRoot, "codex", "jobs", action.externalId, "result.json") : action.metadata?.activityPath);
		if (!path) continue;
		recordSources.push({ path, kind: "job-result", id: action.externalId,
			sessionId: `job:${action.externalId}`, cwd: action.metadata?.cwd ?? cwd,
			timestamp: action.updatedAt, label: action.label, generation: action.metadata?.generation ?? 0, format: path.endsWith(".jsonl") ? "activity" : "json" });
	}
	if (runtime.branchId) {
		for (const evidence of snapshot.evidence) recordSources.push({
			path: `${runtime.ledgerPath}#evidence:${evidence.id}`, kind: "experiment", id: evidence.id,
			sessionId: evidence.source?.sessionId ?? `runtime:${runtime.branchId}`, cwd: runtime.workspaceRoot,
			timestamp: evidence.timestamp, label: evidence.question, text: JSON.stringify(evidence),
		});
	}
	return { sessionScopes: Object.fromEntries((snapshot.legacyMigration?.sessions ?? []).map(session => [session.path, { projectKey: runtime.projectKey, branchId: runtime.branchId, generation: 0, sessionId: session.id }])), experimentLedgerPaths: [...candidates.values()], recordSources: recordSources.map(source => ({ ...source, projectKey: runtime.projectKey, branchId: runtime.branchId, generation: source.generation ?? snapshot.generation })) };
}

async function withIndex(cwd, operation, { runtime: existingRuntime, snapshot: existingSnapshot } = {}) {
	mkdirSync(memoryDir, { recursive: true });
	const runtime = existingRuntime ?? await resolveResearchRuntime(cwd);
	const snapshot = existingSnapshot ?? await readRuntimeSnapshot(runtime);
	const db = openMemoryIndex(databasePath);
	try {
		const watermark = readMatchingLedgerWatermark(db, runtime, snapshot);
		let sync;
		if (watermark) {
			const cachedPaths = Array.isArray(watermark.experimentLedgerPaths) ? watermark.experimentLedgerPaths : [];
			const legacyDefault = !runtime.branchId ? join(resolve(cwd), ".pi", "research", "experiments.jsonl") : null;
			const experimentLedgerPaths = legacyDefault && !cachedPaths.includes(legacyDefault)
				? [legacyDefault, ...cachedPaths]
				: cachedPaths;
			sync = {
				...syncMemoryIndex(db, {
					sessionDir,
					experimentLedgerPaths,
					recordSources: [],
					sessionScopes: {},
					skipRecordPrune: true,
				}),
				ledgerWatermarkHit: true,
			};
		} else {
			const sources = await projectMemorySources(cwd, runtime, snapshot);
			sync = syncMemoryIndex(db, { sessionDir, ...sources });
			const payload = ledgerWatermarkPayload(runtime, snapshot, sources.experimentLedgerPaths);
			if (payload) {
				db.prepare("INSERT OR REPLACE INTO memory_meta(key, value) VALUES (?, ?)").run(
					ledgerWatermarkKey(runtime),
					JSON.stringify(payload),
				);
			}
		}
		return operation(db, sync, { ...runtime, generation: snapshot.generation });
	} finally {
		db.close();
	}
}

export function formatSearchResults(results, sync) {
	if (!results.length) {
		return `No matching research memory was found. Index sync: ${JSON.stringify(sync)}`;
	}
	const lines = results.map(
			(result, index) =>
				`[${index + 1}] ${result.ref} | ${result.kind}/${result.reliability} | generation ${result.generation} | ${result.timestamp || "unknown time"}\n${result.snippet}`,
	);
	return `${lines.join("\n\n")}\n\nUse research_memory_read with projectKey, branchId, generation, sessionId, and entryId to inspect exact surrounding entries before relying on a hit.`;
}

export const searchParameters = Type.Object({
	query: Type.String({ maxLength: 500, description: "Literal words, phrase, run ID, method, observation, or decision to retrieve" }),
	scope: Type.Optional(
		Type.Union([Type.Literal("current_branch"), Type.Literal("current_project"), Type.Literal("all_projects")], {
			description: "Default current_branch; current_project and all_projects explicitly include other branches",
		}),
	),
	kinds: Type.Optional(
		Type.Array(
			Type.Union([
				Type.Literal("experiment"),
				Type.Literal("discussion"),
				Type.Literal("job-result"),
				Type.Literal("checkpoint"),
				Type.Literal("transition"),
				Type.Literal("side"),
				Type.Literal("user"),
				Type.Literal("assistant"),
				Type.Literal("compaction"),
				Type.Literal("branch_summary"),
			]),
			{ description: "Optional source-kind filter" },
		),
	),
	after: Type.Optional(Type.String({ description: "Inclusive ISO timestamp lower bound" })),
	before: Type.Optional(Type.String({ description: "Inclusive ISO timestamp upper bound" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Default 6" })),
	includeCurrentSession: Type.Optional(
		Type.Boolean({ description: "Default false because current context is already visible" }),
	),
	includeAbandonedBranches: Type.Optional(
		Type.Boolean({ description: "Default false; enable when investigating discarded research routes" }),
	),
});

export const readParameters = Type.Object({
	projectKey: Type.Optional(Type.String({ description: "Project key from a search result" })),
	branchId: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "Explicit research branch from a search hit; null selects legacy records; defaults to the current branch" })),
	generation: Type.Optional(Type.Integer({ minimum: 0, description: "Research generation from a search hit; current branch defaults to its current generation" })),
	sessionId: Type.String({ description: "Session identifier from a search result" }),
	entryId: Type.String({ description: "Entry identifier from a search result" }),
	radius: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: "Indexed entries before/after; default 1" })),
	maxChars: Type.Optional(
		Type.Integer({ minimum: 500, maximum: 40000, description: "Whole-entry context budget; default 12000. An entry that does not fit is reported but not cut." }),
	),
});

export async function searchResearchMemory(cwd, params, { currentSessionId, currentProjectRoot } = {}) {
	currentProjectRoot ??= await resolveProjectRoot(cwd);
	return await withIndex(cwd, (db, sync, runtime) => {
		const results = searchMemory(db, {
			query: params.query,
			scope: params.scope === "all_projects" ? "all" : params.scope === "current_project" ? "project" : "current",
			currentProjectKey: runtime.projectKey, currentBranchId: runtime.branchId, currentGeneration: runtime.generation,
			currentCwd: cwd,
			currentProjectRoot,
			currentSessionId,
			kinds: params.kinds,
			after: params.after,
			before: params.before,
			limit: params.limit,
			includeCurrentSession: params.includeCurrentSession ?? false,
			includeAbandonedBranches: params.includeAbandonedBranches ?? false,
		});
		return { sync, results };
	});
}

function isReadOnlyResultFresh(db, result, runtime, snapshot, entryId) {
	if (!result) return false;
	const sourceRow = db
		.prepare("SELECT extractor_version FROM memory_sources WHERE path = ?")
		.get(result.sourcePath);
	if (!sourceRow || sourceRow.extractor_version !== MEMORY_EXTRACTOR_VERSION) return false;

	if (result.sourcePath.includes("#evidence:")) {
		const evidencePrefix = `${runtime.ledgerPath}#evidence:`;
		if (!result.sourcePath.startsWith(evidencePrefix)) {
			// Evidence belongs to another branch/ledger; verify backing file still exists.
			return existsSync(result.sourcePath.split("#", 1)[0]);
		}
		if (!snapshot) return false;
		const evidenceId = result.sourcePath.slice(evidencePrefix.length) || entryId;
		const currentEvidence = (snapshot.evidence ?? []).find((item) => item.id === evidenceId);
		if (!currentEvidence) return false;
		const centerEntry = result.entries.find((entry) => entry.entryId === entryId);
		if (!centerEntry) return false;
		const expectedHash = sha256(JSON.stringify(currentEvidence));
		return centerEntry.contentHash === expectedHash && result.generation === (snapshot.generation ?? 0);
	}

	if (result.sourcePath.includes("#")) {
		// Synthetic non-evidence record (e.g. immutable runtime discussion message).
		return true;
	}

	return isMemorySourceFresh(db, result.sourcePath);
}

export async function readResearchMemory(cwd, params) {
	let runtime = null;
	let snapshot = null;
	const getSnapshot = async () => {
		if (!snapshot) snapshot = await readRuntimeSnapshot(runtime);
		return snapshot;
	};
	if (existsSync(databasePath)) {
		try {
			runtime = await resolveResearchRuntime(cwd);
			const generation = params.generation ?? (params.branchId === undefined ? (await getSnapshot()).generation : undefined);
			const db = new DatabaseSync(databasePath, { readOnly: true });
			try {
				db.exec("PRAGMA busy_timeout=5000;");
				const extractorVersion = db
					.prepare("SELECT value FROM memory_meta WHERE key = 'extractor_version'")
					.get()?.value;
				if (extractorVersion === MEMORY_EXTRACTOR_VERSION) {
					const result = readMemory(db, {
						projectKey: params.projectKey ?? (runtime.branchId ? runtime.projectKey : undefined),
						branchId: params.branchId === undefined ? runtime.branchId : params.branchId,
						generation,
						sessionId: params.sessionId,
						entryId: params.entryId,
						radius: params.radius,
						maxChars: params.maxChars,
					});
					if (result) {
						const needsSnapshot = result.sourcePath.startsWith(`${runtime.ledgerPath}#evidence:`);
						const freshSnapshot = needsSnapshot ? await getSnapshot() : snapshot;
						if (isReadOnlyResultFresh(db, result, runtime, freshSnapshot, params.entryId)) {
							return {
								sync: { scannedSources: 0, rebuiltSources: 0, indexedUnits: 0, invalidLines: 0, prunedSources: 0, skipped: true },
								result,
							};
						}
					}
				}
			} finally {
				db.close();
			}
		} catch {
			// Fall back to full sync + read on read-only errors or ambiguity.
		}
	}
	return await withIndex(
		cwd,
		(db, sync, activeRuntime) => ({
			sync,
			result: readMemory(db, {
				projectKey: params.projectKey ?? (activeRuntime.branchId ? activeRuntime.projectKey : undefined),
				branchId: params.branchId === undefined ? activeRuntime.branchId : params.branchId,
				generation: params.generation ?? (params.branchId === undefined ? activeRuntime.generation : undefined),
				sessionId: params.sessionId,
				entryId: params.entryId,
				radius: params.radius,
				maxChars: params.maxChars,
			}),
		}),
		{ runtime, snapshot },
	);
}

const execute = promisify(execFile);
export async function resolveProjectRoot(cwd, pi, signal) {
	const args = ["rev-parse", "--show-toplevel"];
	const options = { cwd, signal, timeout: 5000 };
	if (pi) {
		const result = await pi.exec("git", args, options);
		return resolve(result.code === 0 && result.stdout.trim() || cwd);
	}
	try { return resolve((await execute("git", args, options)).stdout.trim() || cwd); }
	catch { return resolve(cwd); }
}
