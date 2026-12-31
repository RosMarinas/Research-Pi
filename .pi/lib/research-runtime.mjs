import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCodexWorkspaceBoundary, resolveCodexWorkspaceIdentity } from "./codex-jobs.mjs";
import { createRuntimeLedgerCache, freezeRuntimeValue } from "./runtime-ledger-cache.mjs";
import {
	readResearchLedgerRange,
	readResearchLedgerText,
	readResearchSnapshotFile,
	readResearchSnapshotHeader,
	removeResearchSnapshotFile,
	SNAPSHOT_STORAGE_VERSION,
	writeResearchSnapshotFile,
} from "./research-ledger-storage.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
import { runtimeMemoryPolicy } from "./runtime-memory-policy.mjs";
import { applyResearchStatePatch, RESEARCH_COMPACTION_KIND, RESEARCH_COMPACTION_VERSION } from "./research-compact.mjs";
import { researchPiStateRoot } from "./runtime-paths.mjs";
import { createResearchBranchBinding, readResearchBranchBinding, researchBranchContext } from "./research-branches.mjs";
export { listResearchBranches } from "./research-branches.mjs";
import { runtimeDirectedMessageCard, subagentModelCard } from "./subagent-message.mjs";
import { extractWorkstreamMemoryFromCompaction, normalizeWorkstreamId } from "./research-workstreams.mjs";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = resolve(LIB_DIR, "../..");

export const RESEARCH_RUNTIME_VERSION = 1;
export const USER_ACTOR_ID = "user";
export const RESEARCH_LEADER_ACTOR_ID = "research-leader";
export const RUNTIME_MESSAGE_KIND = "research-runtime-message";
export const RUNTIME_EVENT_ENTRY_KIND = "research-runtime-event";
export const RUNTIME_SESSION_POLICY_ENTRY_KIND = "research-runtime-session-policy";
export const DEFAULT_RESEARCH_RUNTIME_ROOT = join(researchPiStateRoot(HARNESS_ROOT), "runtime", "projects");

export class RuntimeAttachmentChangedError extends Error {
	constructor(actorId) {
		super(`${actorId} attachment changed before the operation could be committed`);
		this.name = "RuntimeAttachmentChangedError";
		this.actorId = actorId;
	}
}

const ACTOR_ID_PATTERN = /^[a-z][a-z0-9._:-]{0,191}$/;
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
const MESSAGE_TYPES = new Set(["ask", "reply", "notify", "result", "steer"]);
const MESSAGE_STATES = new Set(["delivered", "consumed", "superseded"]);
const TERMINAL_MESSAGE_STATES = new Set(["consumed", "superseded"]);
const FINAL_ACTION_STATES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_ASK_ACTION_STATES = new Set(["completed", "failed", "cancelled", "outcome_unknown"]);
const ROTATION_STATES = new Set(["completed", "cancelled"]);
const SESSION_INHERITANCE_POLICIES = new Set(["project", "clean", "analysis"]);
const SESSION_INHERITANCE_STATES = new Set(["applied", "cancelled"]);
export const RUNTIME_MESSAGE_MAX_CHARS = 16_000;
const LEDGER_LOCK_STALE_MS = 30_000;
const LEDGER_LOCK_WAIT_MS = 10;
const LEDGER_LOCK_ATTEMPTS = 500;
const PROJECT_REVISION_EVENT_TYPES = new Set([
	"project.state.committed",
	"project.state.amended",
	"research.transition.recorded",
	"evidence.recorded",
	"evidence.imported",
	"branch.forked",
	"branch.rewound",
]);
export const SUPPORTED_RUNTIME_EVENT_TYPES = Object.freeze(new Set([
	"branch.legacy.migrated",
	"branch.archived",
	"branch.restored",
	"branch.checkpoint",
	"branch.forked",
	"branch.rewound",
	"actor.registered",
	"actor.updated",
	"actor.retired",
	"actor.attached",
	"actor.detached",
	"message.queued",
	"message.revised",
	"message.delivered",
	"message.consumed",
	"message.superseded",
	"action.upsert",
	"actor.activation.started",
	"actor.activation.settled",
	"project.state.committed",
	"project.state.amended",
	"project.state.rejected",
	"research.transition.recorded",
	"evidence.imported",
	"evidence.recorded",
	"work.handoff.recorded",
	"workstream.upserted",
	"workstream.compacted",
	"session.rotation.requested",
	"session.rotation.completed",
	"session.rotation.cancelled",
	"session.inheritance.requested",
	"session.inheritance.applied",
	"session.inheritance.cancelled",
]));

function now() {
	return new Date().toISOString();
}

function shortHash(value, length = 24) {
	return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function validateActorId(actorId) {
	if (!ACTOR_ID_PATTERN.test(String(actorId ?? ""))) throw new Error(`Invalid Runtime actor id: ${actorId}`);
	return actorId;
}

function validateMessageId(messageId) {
	if (!MESSAGE_ID_PATTERN.test(String(messageId ?? ""))) throw new Error(`Invalid Runtime message id: ${messageId}`);
	return messageId;
}

function createEventId(prefix) {
	return `${prefix}-${Date.now().toString(36)}-${randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

function createMessageId() {
	return createEventId("msg");
}

export function analysisSessionActorId(sessionId) {
	return `analysis:${shortHash(String(sessionId ?? "unknown"), 24)}`;
}

const BRANCH_LIFECYCLE_CACHE_LIMIT = 64;
const branchLifecycleCache = new Map();

function branchLifecycleCacheKey(runtime) {
	return resolve(runtime.ledgerPath);
}

function recordBranchLifecycle(runtime, statInfo, lifecycle) {
	if (!runtime?.branchId || !statInfo || !lifecycle) return;
	const key = branchLifecycleCacheKey(runtime);
	const ino = Number(statInfo.ino);
	const size = Number(statInfo.size);
	const mtimeNs = typeof statInfo.mtimeNs === "bigint" ? statInfo.mtimeNs : null;
	const mtimeMs = mtimeNs !== null ? Number(mtimeNs / 1_000_000n) : Number(statInfo.mtimeMs);
	branchLifecycleCache.delete(key);
	branchLifecycleCache.set(key, { ino, size, mtimeMs, mtimeNs, lifecycle });
	while (branchLifecycleCache.size > BRANCH_LIFECYCLE_CACHE_LIMIT) {
		const oldestKey = branchLifecycleCache.keys().next().value;
		if (oldestKey === undefined) break;
		branchLifecycleCache.delete(oldestKey);
	}
}

function matchesBranchLifecycleStat(cached, statInfo) {
	if (!cached || !statInfo) return false;
	if (cached.ino !== Number(statInfo.ino) || cached.size !== Number(statInfo.size)) return false;
	if (cached.mtimeNs !== null && typeof statInfo.mtimeNs === "bigint") {
		return cached.mtimeNs === statInfo.mtimeNs;
	}
	const mtimeMs = typeof statInfo.mtimeNs === "bigint"
		? Number(statInfo.mtimeNs / 1_000_000n)
		: Number(statInfo.mtimeMs);
	return cached.mtimeMs === mtimeMs;
}

async function updateBranchLifecycleAfterWrite(runtime, events) {
	if (!runtime?.branchId || !events.length) return;
	const key = branchLifecycleCacheKey(runtime);
	let explicitLifecycle = null;
	for (const event of events) {
		if (event?.type === "branch.archived") explicitLifecycle = "archived";
		else if (event?.type === "branch.restored") explicitLifecycle = "active";
	}
	const priorLifecycle = branchLifecycleCache.get(key)?.lifecycle ?? null;
	const nextLifecycle = explicitLifecycle ?? priorLifecycle;
	if (!nextLifecycle) {
		branchLifecycleCache.delete(key);
		return;
	}
	const fileStat = await stat(runtime.ledgerPath, { bigint: true }).catch(() => null);
	if (fileStat) recordBranchLifecycle(runtime, fileStat, nextLifecycle);
	else branchLifecycleCache.delete(key);
}

async function withRuntimeLedgerLock(runtime, operation, options = {}) {
	return await withOwnerFileLock(`${runtime.ledgerPath}.lock`, async () => {
		if (runtime.legacySealed) throw new Error("This legacy Runtime was migrated and is read-only; reopen the workspace on its research branch");
		let seededMissingKey = null;
		if (runtime.branchId && !options.allowArchived) {
			const key = branchLifecycleCacheKey(runtime);
			let fileStat = null;
			try {
				fileStat = await stat(runtime.ledgerPath, { bigint: true });
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
			if (!fileStat) {
				branchLifecycleCache.delete(key);
				branchLifecycleCache.set(key, { ino: null, size: -1, mtimeMs: -1, mtimeNs: null, lifecycle: "active" });
				while (branchLifecycleCache.size > BRANCH_LIFECYCLE_CACHE_LIMIT) {
					const oldestKey = branchLifecycleCache.keys().next().value;
					if (oldestKey === undefined) break;
					branchLifecycleCache.delete(oldestKey);
				}
				seededMissingKey = key;
			} else {
				const cached = branchLifecycleCache.get(key);
				let lifecycle;
				if (matchesBranchLifecycleStat(cached, fileStat)) {
					branchLifecycleCache.delete(key);
					branchLifecycleCache.set(key, cached);
					lifecycle = cached.lifecycle;
				} else {
					lifecycle = (await readRuntimeSnapshot(runtime)).lifecycle;
					recordBranchLifecycle(runtime, fileStat, lifecycle);
				}
				if (lifecycle === "archived") {
					throw new Error("This research branch is archived and read-only. Use pi branch restore before writing.");
				}
			}
		}
		try {
			return await operation();
		} finally {
			if (seededMissingKey && branchLifecycleCache.get(seededMissingKey)?.ino === null) {
				branchLifecycleCache.delete(seededMissingKey);
			}
		}
	}, {
		attempts: LEDGER_LOCK_ATTEMPTS,
		waitMs: LEDGER_LOCK_WAIT_MS,
		staleMs: LEDGER_LOCK_STALE_MS,
		timeoutMessage: `Timed out acquiring Research Runtime ledger lock: ${runtime.ledgerPath}.lock`,
	});
}

async function repairRuntimeLedgerTail(runtime) {
	let handle;
	try {
		handle = await open(runtime.ledgerPath, "r+");
	} catch (error) {
		if (error?.code === "ENOENT") return;
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.size) return;
		const lastByte = Buffer.allocUnsafe(1);
		await handle.read(lastByte, 0, 1, info.size - 1);
		if (lastByte[0] === 0x0a) return;

		const chunks = [];
		let cursor = info.size;
		let prefixBytes = 0;
		while (cursor > 0) {
			const length = Math.min(cursor, 64 * 1024);
			cursor -= length;
			const chunk = Buffer.allocUnsafe(length);
			await handle.read(chunk, 0, length, cursor);
			const newline = chunk.lastIndexOf(0x0a);
			if (newline >= 0) {
				prefixBytes = cursor + newline + 1;
				chunks.unshift(chunk.subarray(newline + 1));
				break;
			}
			chunks.unshift(chunk);
		}
		let validTail = true;
		try {
			JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			validTail = false;
		}
		if (validTail) await handle.write("\n", info.size, "utf8");
		else await handle.truncate(prefixBytes);
	} finally {
		await handle.close();
	}
}

export function subagentActorId({ backend, missionKey, mission, jobId, role, mode } = {}) {
	const normalizedBackend = String(backend ?? "").trim().toLowerCase();
	if (!normalizedBackend) throw new Error("A subagent backend is required to derive an Actor id");
	const roleSuffix = role ?? mode ? `:${String(role ?? mode).toLowerCase()}` : "";
	if (missionKey) return validateActorId(`${normalizedBackend}:${String(missionKey).toLowerCase()}${roleSuffix}`);
	const normalizedMission = String(mission ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
	if (normalizedMission) return `${normalizedBackend}:mission-${shortHash(normalizedMission)}${roleSuffix}`;
	if (jobId) return validateActorId(`${normalizedBackend}:${String(jobId).toLowerCase()}`);
	throw new Error("A subagent mission, mission key, or job id is required to derive an Actor id");
}

export function codexActorId(input = {}) {
	return subagentActorId({ ...input, backend: "codex", role: input.role ?? input.mode });
}

export function runtimeActorBackend(actor) {
	if (actor?.backend) return String(actor.backend).toLowerCase();
	if (actor?.metadata?.backend) return String(actor.metadata.backend).toLowerCase();
	if (actor?.provider && actor.kind === "subagent") return String(actor.provider).toLowerCase();
	if (actor?.kind === "codex") return "codex";
	return null;
}

export function runtimeActorTarget(actor) {
	const backend = runtimeActorBackend(actor);
	if (backend) return `${backend}:${shortHash(actor.id, 8)}`;
	return String(actor?.id ?? "");
}

export async function resolveResearchRuntime(cwd, options = {}) {
	const boundary = await resolveCodexWorkspaceBoundary(cwd);
	const runtimeRoot = resolve(options.runtimeRoot ?? process.env.RESEARCH_PI_RUNTIME_DIR ?? DEFAULT_RESEARCH_RUNTIME_ROOT);
	if (options.scope && !options.scope.branchId) {
		const projectKey = options.scope.projectKey ?? (await resolveCodexWorkspaceIdentity(cwd, { runtimeRoot })).projectKey;
		const context = researchBranchContext({ ...boundary, projectKey }, runtimeRoot);
		return { ...context, legacySealed: Boolean(await readLegacyMigration(context)) };
	}
	const binding = await readResearchBranchBinding(boundary, runtimeRoot);
	if (options.scope && (binding?.branchId !== options.scope.branchId || binding?.projectKey !== options.scope.projectKey)) {
		throw new Error("Stored job belongs to a different research branch binding");
	}
	const identity = binding ? { ...boundary, projectKey: binding.projectKey } : await resolveCodexWorkspaceIdentity(cwd, { runtimeRoot });
	const context = researchBranchContext(identity, runtimeRoot, binding);
	return { ...context, legacySealed: !binding && Boolean(await readLegacyMigration(context)) };
}

async function readLegacyMigration(runtime) {
	try { return JSON.parse(await readFile(join(runtime.projectDir, "legacy-migration.json"), "utf8")); }
	catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// Persisted jobs must never rediscover their owner from current Git metadata.
export function runtimeScopeOptions(job) {
	return { runtimeRoot: job.runtimeRoot ?? undefined,
		scope: { projectKey: job.projectKey, branchId: job.branchId ?? null } };
}

function legacyWorkspaceHasHistory(events, runtime) {
	const roots = event => [event.data?.workspaceKey, event.data?.metadata?.workspaceKey,
		event.data?.workspaceRoot, event.data?.source?.workspaceRoot];
	return events.some(event => roots(event).some(value => value === runtime.workspaceKey || value === runtime.workspaceRoot))
		|| (events.length > 0 && !events.some(event => roots(event).some(Boolean)));
}

export async function createRuntimeResearchBranch(cwd, options = {}) {
	const runtime = await resolveResearchRuntime(cwd, options);
	if (runtime.branchId) {
		if (options.name && options.name !== runtime.branchName) throw new Error(`Workspace is already bound to ${runtime.branchName}`);
		return runtime;
	}
	const events = await readRuntimeEvents(runtime);
	// Never reassign an existing workspace's historical jobs or Sessions. Legacy
	// migration is a separate, explicit operation after work has settled.
	if (legacyWorkspaceHasHistory(events, runtime)) {
		throw new Error("This workspace has legacy Runtime history; leave its sessions and jobs attached until an explicit offline migration. Initialize a fresh worktree to start an independent branch.");
	}
	const binding = await createResearchBranchBinding(runtime, runtime.runtimeRoot, { name: options.name ?? basename(runtime.workspaceRoot) });
	return researchBranchContext(runtime, runtime.runtimeRoot, binding);
}

function prepareRuntimeEvent(runtime, eventType, data = {}, options = {}) {
	if (!runtime?.projectKey || !runtime?.ledgerPath) throw new Error("A resolved Research Runtime context is required");
	const event = {
		version: RESEARCH_RUNTIME_VERSION,
		id: options.id ?? createEventId("evt"),
		type: eventType,
		at: options.at ?? now(),
		projectKey: runtime.projectKey,
		...(runtime.branchId ? { branchId: runtime.branchId } : {}),
		data,
	};
	validateMessageId(event.id);
	return event;
}

async function writeRuntimeEvent(runtime, event) {
	await appendFile(runtime.ledgerPath, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
	await updateBranchLifecycleAfterWrite(runtime, [event]);
}

async function writeRuntimeEvents(runtime, events) {
	if (!events.length) return;
	await appendFile(runtime.ledgerPath, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
	await updateBranchLifecycleAfterWrite(runtime, events);
}

export async function appendRuntimeEvent(runtime, eventType, data = {}, options = {}) {
	const event = prepareRuntimeEvent(runtime, eventType, data, options);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		if (options.id) {
			if (options.returnExisting === true) {
				const current = await findRuntimeEventById(runtime, event.id);
				if (current) return current;
			} else {
				const base = await cachedRuntimeSnapshots(runtime);
				const seen = snapshotSeenIds.get(base);
				if (seen) {
					if (seen.has(event.id)) return event;
				} else {
					const current = await findRuntimeEventById(runtime, event.id);
					if (current) return current;
				}
			}
		}
		await writeRuntimeEvent(runtime, event);
		return event;
	});
}

function nextRuntimeRevision(revision, event) {
	if (!PROJECT_REVISION_EVENT_TYPES.has(event.type)) return revision;
	return event.type === "branch.forked" ? Math.max(revision, event.data?.research?.revision ?? 0) + 1 : revision + 1;
}

export function runtimeRevisionFromEvents(events) {
	return events.reduce(nextRuntimeRevision, 0);
}

function runtimeActorAttachmentFromEvents(events, actorId) {
	let attachment = null;
	for (const event of events) {
		const data = event.data ?? {};
		if (event.type === "actor.attached" && data.actorId === actorId) attachment = { ...data, attachedAt: event.at };
		if (
			event.type === "actor.detached"
			&& data.actorId === actorId
			&& attachment?.sessionId === data.sessionId
			&& (!data.attachmentEpoch || !attachment.epoch || attachment.epoch === data.attachmentEpoch)
		) attachment = null;
	}
	return attachment;
}

export async function appendRuntimeEventAtRevision(runtime, eventType, data, expectedRevision, options = {}) {
	if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error("A non-negative expected Project revision is required");
	const event = prepareRuntimeEvent(runtime, eventType, data, options);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const base = await cachedRuntimeSnapshots(runtime);
		const seen = snapshotSeenIds.get(base);
		if (!seen || seen.has(event.id)) {
			const events = await readRuntimeEvents(runtime);
			const existing = events.find((candidate) => candidate.id === event.id);
			if (existing) return { status: "existing", event: existing, revision: runtimeRevisionFromEvents(events) };
		}
		const revision = base.revision;
		if (options.expectedAttachment) {
			const expected = options.expectedAttachment;
			const attachment = runtimeActorAttachment(base, expected.actorId);
			if (
				!attachment
				|| attachment.sessionId !== String(expected.sessionId)
				|| (expected.attachmentEpoch && attachment.epoch !== expected.attachmentEpoch)
			) return { status: "stale_attachment", event: null, revision, attachment };
		}
		if (revision !== expectedRevision) return { status: "conflict", event: null, revision };
		await writeRuntimeEvent(runtime, event);
		return {
			status: "appended",
			event,
			revision: nextRuntimeRevision(revision, event),
		};
	});
}

export const SNAPSHOT_INITIAL_EVENT_THRESHOLD = 250;
export const SNAPSHOT_INITIAL_BYTE_THRESHOLD = 262_144; // 256 KiB
export const SNAPSHOT_MIN_DELTA_BYTES = 262_144; // 256 KiB
export const SNAPSHOT_MAX_DELTA_BYTES = 8 * 1024 * 1024; // 8 MiB
export const SNAPSHOT_REWRITE_RATIO = 0.25; // <= 4x write amp up to 32 MiB snapshots

export function shouldWriteRuntimeSnapshot({ isInitial, baseSnapshotBytes = 0, deltaBytes = 0, deltaEvents = 0 }) {
	if (isInitial) {
		return deltaEvents >= SNAPSHOT_INITIAL_EVENT_THRESHOLD || deltaBytes >= SNAPSHOT_INITIAL_BYTE_THRESHOLD;
	}
	const byteThreshold = Math.min(
		SNAPSHOT_MAX_DELTA_BYTES,
		Math.max(SNAPSHOT_MIN_DELTA_BYTES, Math.floor(baseSnapshotBytes * SNAPSHOT_REWRITE_RATIO)),
	);
	return deltaBytes >= byteThreshold;
}

const SNAPSHOT_CURSOR_LIMIT = 8;
const INDEX_OVERLAY_COMPACT_LIMIT = 256;
const ARRAY_INDEX_CACHE = new WeakMap();
const cachedRuntimeEvents = createRuntimeLedgerCache(loadRuntimeEvents);
const cachedRuntimeSnapshots = createRuntimeLedgerCache(loadRuntimeSnapshot);
const runtimeSnapshots = new WeakMap();
const snapshotSeenIds = new WeakMap();
const snapshotCursors = new Map();
let retainedCursorBytes = 0;

function findCollectionItem(array, keyField, key) {
	if (!Array.isArray(array) || !array.length) return undefined;
	if (!Object.isFrozen(array)) return array.find((item) => item?.[keyField] === key);
	let cached = ARRAY_INDEX_CACHE.get(array);
	if (!cached) {
		const base = new Map();
		for (let i = 0; i < array.length; i += 1) base.set(array[i][keyField], i);
		cached = { base, added: null };
		ARRAY_INDEX_CACHE.set(array, cached);
	}
	const idx = cached.added?.has(key) ? cached.added.get(key) : cached.base.get(key);
	return idx === undefined ? undefined : array[idx];
}

function computeCursorStateBytes({ snapshotDiskBytes, snapshotDiskOffset, byteOffset }) {
	const baseBytes = snapshotDiskBytes || byteOffset;
	const deltaBytes = snapshotDiskBytes ? Math.max(0, byteOffset - snapshotDiskOffset) : 0;
	return Math.max(1024, (baseBytes + deltaBytes) * 2);
}

function snapshotCursorKey(runtime) {
	return JSON.stringify([resolve(runtime.ledgerPath), runtime.projectKey, runtime.branchId ?? null]);
}

function dropSnapshotCursor(key) {
	const existing = snapshotCursors.get(key);
	if (!existing) return;
	retainedCursorBytes = Math.max(0, retainedCursorBytes - (existing.stateBytes ?? 0));
	snapshotCursors.delete(key);
}

function retainSnapshotCursor(key, cursor) {
	const maxBytes = runtimeMemoryPolicy().ledgerBytes;
	if (cursor.stateBytes > maxBytes) {
		dropSnapshotCursor(key);
		return;
	}
	const existing = snapshotCursors.get(key);
	if (existing) {
		retainedCursorBytes = Math.max(0, retainedCursorBytes - (existing.stateBytes ?? 0));
		snapshotCursors.delete(key);
	}
	snapshotCursors.set(key, cursor);
	retainedCursorBytes += cursor.stateBytes ?? 0;
	while (snapshotCursors.size > SNAPSHOT_CURSOR_LIMIT || retainedCursorBytes > maxBytes) {
		const oldestKey = snapshotCursors.keys().next().value;
		if (oldestKey === key) break;
		dropSnapshotCursor(oldestKey);
	}
}

export function runtimeSnapshotCacheStats() {
	return {
		cursorEntries: snapshotCursors.size,
		retainedCursorBytes,
		snapshotCache: cachedRuntimeSnapshots.stats(),
	};
}

function finalizeRuntimeState(state, { cacheBytes, archivePath = null, seen = null }) {
	if (archivePath) Object.defineProperty(state, "archivePath", { value: archivePath });
	Object.defineProperty(state, "cacheBytes", { value: cacheBytes });
	const frozen = freezeRuntimeValue(state);
	if (seen) snapshotSeenIds.set(frozen, seen);
	return frozen;
}

async function findRuntimeEventById(runtime, eventId) {
	const base = await cachedRuntimeSnapshots(runtime);
	const seen = snapshotSeenIds.get(base);
	if (seen && !seen.has(eventId)) return null;
	return (await readRuntimeEvents(runtime)).find((candidate) => candidate.id === eventId) ?? null;
}

export async function readRuntimeEvents(runtime) {
	return await cachedRuntimeEvents(runtime);
}

function parseRuntimeEventBuffer(buffer, runtime, seen, { mutateSeen = true } = {}) {
	const events = [];
	const batchSeen = mutateSeen ? null : new Set();
	let pos = 0;
	let consumedBytes = 0;
	let lineIndex = 0;
	while (pos < buffer.length) {
		const nl = buffer.indexOf(0x0a, pos);
		const hasNewline = nl !== -1;
		const end = hasNewline ? nl : buffer.length;
		lineIndex += 1;
		const line = buffer.subarray(pos, end).toString("utf8");
		if (!line.trim()) {
			pos = hasNewline ? nl + 1 : buffer.length;
			consumedBytes = pos;
			continue;
		}
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			if (!hasNewline) break;
			throw new Error(`Research Runtime ledger contains invalid JSON at line ${lineIndex}`);
		}
		if (
			event.projectKey === runtime.projectKey
			&& (event.branchId ?? null) === (runtime.branchId ?? null)
			&& !seen.has(event.id)
			&& !(batchSeen?.has(event.id))
		) {
			(batchSeen ?? seen).add(event.id);
			events.push(event);
		}
		pos = hasNewline ? nl + 1 : buffer.length;
		consumedBytes = pos;
	}
	return { events, consumedBytes, newIds: batchSeen ?? seen };
}

async function loadRuntimeEvents(runtime) {
	const storage = await readResearchLedgerText(runtime, { metadata: true });
	const text = storage.text;
	const events = [];
	const seen = new Set();
	const lines = text.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			if (index === lines.length - 1 && !text.endsWith("\n")) break;
			throw new Error(`Research Runtime ledger contains invalid JSON at line ${index + 1}`);
		}
		if (event.projectKey !== runtime.projectKey || (event.branchId ?? null) !== (runtime.branchId ?? null) || seen.has(event.id)) continue;
		seen.add(event.id);
		events.push(event);
	}
	if (storage.archivePath) Object.defineProperty(events, "archivePath", { value: storage.archivePath });
	Object.defineProperty(events, "cacheBytes", { value: Buffer.byteLength(text) * 2 });
	return events;
}

async function maybeAdvanceSnapshotFile(runtime, nextCursor, ino, state) {
	const header = await readResearchSnapshotHeader(runtime);
	if (header && header.version === SNAPSHOT_STORAGE_VERSION && header.ino === ino && header.byteOffset > nextCursor.snapshotDiskOffset) {
		nextCursor.snapshotDiskOffset = header.byteOffset;
		nextCursor.snapshotDiskBytes = header.fileBytes;
		nextCursor.stateBytes = computeCursorStateBytes(nextCursor);
		const stillNeedsWrite = shouldWriteRuntimeSnapshot({
			isInitial: false,
			baseSnapshotBytes: header.fileBytes,
			deltaBytes: Math.max(0, nextCursor.byteOffset - header.byteOffset),
			deltaEvents: Math.max(0, state.ledgerEventCount - nextCursor.snapshotDiskEventCount),
		});
		if (!stillNeedsWrite) return;
	}
	let writeInfo = null;
	await writeResearchSnapshotFile(runtime, {
		version: SNAPSHOT_STORAGE_VERSION,
		ino,
		byteOffset: nextCursor.byteOffset,
		revision: state.revision,
		seenEventIds: [...nextCursor.seen],
		state,
	}, {
		onResult: (info) => { writeInfo = info; },
	});
	if (writeInfo?.written) {
		nextCursor.snapshotDiskOffset = writeInfo.byteOffset;
		nextCursor.snapshotDiskBytes = writeInfo.fileBytes;
		nextCursor.snapshotDiskEventCount = state.ledgerEventCount;
		nextCursor.stateBytes = computeCursorStateBytes(nextCursor);
	} else if (writeInfo?.skipped === "already_advanced") {
		nextCursor.snapshotDiskOffset = writeInfo.byteOffset;
		nextCursor.snapshotDiskBytes = writeInfo.fileBytes;
		nextCursor.stateBytes = computeCursorStateBytes(nextCursor);
	}
}

async function loadRuntimeSnapshot(runtime, { retainCache = true } = {}) {
	const key = snapshotCursorKey(runtime);
	let fileStat;
	try {
		fileStat = await stat(runtime.ledgerPath, { bigint: true });
	} catch (error) {
		if (error?.code === "ENOENT") {
			if (runtime.branchId) branchLifecycleCache.delete(branchLifecycleCacheKey(runtime));
			if (retainCache) {
				dropSnapshotCursor(key);
				await removeResearchSnapshotFile(runtime);
			}
			return finalizeRuntimeState(projectRuntimeEvents(runtime, []), { cacheBytes: 1024, seen: new Set() });
		}
		throw error;
	}
	const fileIno = Number(fileStat.ino);
	const fileSize = Number(fileStat.size);

	const cursor = snapshotCursors.get(key);
	if (
		cursor
		&& !cursor.archivePath
		&& cursor.ino === fileIno
		&& (fileSize > cursor.byteOffset || (fileSize === cursor.byteOffset && fileStat.mtimeNs === cursor.mtimeNs))
	) {
		let range;
		try {
			range = await readResearchLedgerRange(runtime.ledgerPath, cursor.byteOffset, cursor.ino);
		} catch (error) {
			if (error?.code === "ENOENT") {
				if (retainCache) {
					dropSnapshotCursor(key);
					await removeResearchSnapshotFile(runtime);
				}
				return finalizeRuntimeState(projectRuntimeEvents(runtime, []), { cacheBytes: 1024, seen: new Set() });
			}
			throw error;
		}
		if (range.status === "ok") {
			let parsed = null;
			try {
				parsed = parseRuntimeEventBuffer(
					range.buffer,
					runtime,
					cursor.seen,
					{ mutateSeen: false },
				);
			} catch {
				// Invalid JSON in the delta range may be either genuine tail corruption
				// or an in-place same-inode rewrite to a larger size; fall through to
				// full replay which validates from byte 0 with accurate line numbers.
				parsed = null;
			}
			if (parsed) {
				const { events: deltaEvents, consumedBytes, newIds } = parsed;
				const nextState = deltaEvents.length > 0 ? projectRuntimeEvents(runtime, deltaEvents, cursor.state) : cursor.state;
				const nextByteOffset = cursor.byteOffset + consumedBytes;
				if (nextByteOffset === range.size) recordBranchLifecycle(runtime, range, nextState.lifecycle);
				if (!retainCache) {
					if (deltaEvents.length === 0) return cursor.state;
					const nextStateBytes = computeCursorStateBytes({
						snapshotDiskBytes: cursor.snapshotDiskBytes,
						snapshotDiskOffset: cursor.snapshotDiskOffset,
						byteOffset: nextByteOffset,
					});
					return finalizeRuntimeState(nextState, { cacheBytes: nextStateBytes });
				}
				for (const id of newIds) cursor.seen.add(id);
				const nextCursor = {
					ino: range.ino,
					mtimeNs: range.mtimeNs,
					byteOffset: nextByteOffset,
					snapshotDiskOffset: cursor.snapshotDiskOffset,
					snapshotDiskBytes: cursor.snapshotDiskBytes,
					snapshotDiskEventCount: cursor.snapshotDiskEventCount,
					seen: cursor.seen,
					state: null,
					stateBytes: computeCursorStateBytes({
						snapshotDiskBytes: cursor.snapshotDiskBytes,
						snapshotDiskOffset: cursor.snapshotDiskOffset,
						byteOffset: nextByteOffset,
					}),
					archivePath: null,
				};
				if (shouldWriteRuntimeSnapshot({
					isInitial: nextCursor.snapshotDiskBytes === 0,
					baseSnapshotBytes: nextCursor.snapshotDiskBytes,
					deltaBytes: Math.max(0, nextCursor.byteOffset - nextCursor.snapshotDiskOffset),
					deltaEvents: Math.max(0, nextState.ledgerEventCount - nextCursor.snapshotDiskEventCount),
				})) {
					await maybeAdvanceSnapshotFile(runtime, nextCursor, range.ino, nextState);
				}
				const frozen = deltaEvents.length > 0
					? finalizeRuntimeState(nextState, { cacheBytes: nextCursor.stateBytes, seen: nextCursor.seen })
					: (cursor.state.cacheBytes === nextCursor.stateBytes
						? cursor.state
						: finalizeRuntimeState({ ...cursor.state }, { cacheBytes: nextCursor.stateBytes, seen: nextCursor.seen }));
				nextCursor.state = frozen;
				retainSnapshotCursor(key, nextCursor);
				return frozen;
			}
		}
	}

	if (retainCache) dropSnapshotCursor(key);
	const snapResult = await readResearchSnapshotFile(runtime);
	const snap = snapResult.snapshot;
	const snapshotMatchesEnvelope = Boolean(
		snap
		&& snap.state.projectKey === runtime.projectKey
		&& (snap.state.branchId ?? null) === (runtime.branchId ?? null),
	);

	if (snapResult.status === "ok" && snapshotMatchesEnvelope && snap.ino === fileIno && snap.byteOffset <= fileSize) {
		let range;
		try {
			range = await readResearchLedgerRange(runtime.ledgerPath, snap.byteOffset, snap.ino);
		} catch (error) {
			if (error?.code === "ENOENT") {
				if (retainCache) await removeResearchSnapshotFile(runtime);
				return finalizeRuntimeState(projectRuntimeEvents(runtime, []), { cacheBytes: 1024, seen: new Set() });
			}
			throw error;
		}
		if (range.status === "ok") {
			const seen = new Set(Array.isArray(snap.seenEventIds) ? snap.seenEventIds : []);
			let parsed = null;
			try {
				parsed = parseRuntimeEventBuffer(range.buffer, runtime, seen);
			} catch {
				parsed = null;
			}
			if (parsed) {
				const { events: deltaEvents, consumedBytes } = parsed;
				const nextState = projectRuntimeEvents(runtime, deltaEvents, snap.state);
				const nextByteOffset = snap.byteOffset + consumedBytes;
				if (nextByteOffset === range.size) recordBranchLifecycle(runtime, range, nextState.lifecycle);
				const nextCursor = {
					ino: range.ino,
					mtimeNs: range.mtimeNs,
					byteOffset: nextByteOffset,
					snapshotDiskOffset: snap.byteOffset,
					snapshotDiskBytes: snapResult.fileBytes,
					snapshotDiskEventCount: snap.state.ledgerEventCount ?? 0,
					seen,
					state: null,
					stateBytes: computeCursorStateBytes({
						snapshotDiskBytes: snapResult.fileBytes,
						snapshotDiskOffset: snap.byteOffset,
						byteOffset: nextByteOffset,
					}),
					archivePath: null,
				};
				if (retainCache && shouldWriteRuntimeSnapshot({
					isInitial: false,
					baseSnapshotBytes: snapResult.fileBytes,
					deltaBytes: consumedBytes,
					deltaEvents: deltaEvents.length,
				})) {
					await maybeAdvanceSnapshotFile(runtime, nextCursor, range.ino, nextState);
				}
				const frozen = finalizeRuntimeState(nextState, { cacheBytes: nextCursor.stateBytes, seen });
				if (retainCache) {
					nextCursor.state = frozen;
					retainSnapshotCursor(key, nextCursor);
				}
				return frozen;
			}
		}
	}

	const storage = await readResearchLedgerText(runtime, { metadata: true });
	const seen = new Set();
	const rawBuffer = Buffer.from(storage.text, "utf8");
	const { events, consumedBytes } = parseRuntimeEventBuffer(rawBuffer, runtime, seen);
	const state = projectRuntimeEvents(runtime, events);
	if (!storage.archivePath && retainCache) {
		const needsInitialWrite = shouldWriteRuntimeSnapshot({
			isInitial: true,
			baseSnapshotBytes: 0,
			deltaBytes: consumedBytes,
			deltaEvents: events.length,
		});
		const currentStat = (needsInitialWrite || consumedBytes !== fileSize)
			? await stat(runtime.ledgerPath, { bigint: true }).catch(() => null)
			: null;
		const effectiveMtimeNs = (currentStat && Number(currentStat.ino) === fileIno)
			? currentStat.mtimeNs
			: fileStat.mtimeNs;
		const nextCursor = {
			ino: fileIno,
			mtimeNs: effectiveMtimeNs,
			byteOffset: consumedBytes,
			snapshotDiskOffset: 0,
			snapshotDiskBytes: 0,
			snapshotDiskEventCount: 0,
			seen,
			state: null,
			stateBytes: computeCursorStateBytes({
				snapshotDiskBytes: 0,
				snapshotDiskOffset: 0,
				byteOffset: consumedBytes,
			}),
			archivePath: null,
		};
		if (needsInitialWrite) {
			if (currentStat && Number(currentStat.ino) === fileIno && consumedBytes <= Number(currentStat.size)) {
				await maybeAdvanceSnapshotFile(runtime, nextCursor, fileIno, state);
			}
		} else if (snapResult.status === "corrupt" || snapshotMatchesEnvelope) {
			// Rewound or replaced ledger fell below snapshot threshold; clear stale sidecar.
			await removeResearchSnapshotFile(runtime);
		}
		const frozen = finalizeRuntimeState(state, { cacheBytes: nextCursor.stateBytes, archivePath: null, seen });
		if (
			consumedBytes === fileSize
			&& (!currentStat || (Number(currentStat.ino) === fileIno && Number(currentStat.size) === fileSize && currentStat.mtimeNs === fileStat.mtimeNs))
		) {
			recordBranchLifecycle(runtime, fileStat, frozen.lifecycle);
		}
		nextCursor.state = frozen;
		retainSnapshotCursor(key, nextCursor);
		return frozen;
	}
	if (runtime.branchId) {
		if (!storage.archivePath && consumedBytes === fileSize) {
			recordBranchLifecycle(runtime, fileStat, state.lifecycle);
		} else if (storage.archivePath) {
			const afterStat = await stat(runtime.ledgerPath, { bigint: true }).catch(() => null);
			if (afterStat && Number(afterStat.ino) === fileIno && Number(afterStat.size) === fileSize && afterStat.mtimeNs === fileStat.mtimeNs) {
				recordBranchLifecycle(runtime, afterStat, state.lifecycle);
			}
		}
	}
	const stateBytes = Math.max(1024, rawBuffer.length * 2);
	return finalizeRuntimeState(state, { cacheBytes: stateBytes, archivePath: storage.archivePath, seen });
}

// Snapshots and events are read-only, shared for an unchanged ledger version.
export async function readRuntimeSnapshot(runtime, options = {}) {
	if (options.cache === false) {
		const base = await loadRuntimeSnapshot(runtime, { retainCache: false });
		return (
			base.workspaceKey === runtime.workspaceKey
			&& base.workspaceRoot === runtime.workspaceRoot
			&& (base.branchName ?? null) === (runtime.branchName ?? null)
		) ? base : freezeRuntimeValue({
			...base,
			workspaceKey: runtime.workspaceKey,
			workspaceRoot: runtime.workspaceRoot,
			branchName: runtime.branchName ?? null,
		});
	}
	const base = await cachedRuntimeSnapshots(runtime);
	let views = runtimeSnapshots.get(base);
	if (!views) { views = new Map(); runtimeSnapshots.set(base, views); }
	const key = JSON.stringify([runtime.workspaceKey, runtime.workspaceRoot, runtime.branchId ?? null]);
	if (!views.has(key)) {
		const view = (
			base.workspaceKey === runtime.workspaceKey
			&& base.workspaceRoot === runtime.workspaceRoot
			&& (base.branchName ?? null) === (runtime.branchName ?? null)
		) ? base : freezeRuntimeValue({
			...base,
			workspaceKey: runtime.workspaceKey,
			workspaceRoot: runtime.workspaceRoot,
			branchName: runtime.branchName ?? null,
		});
		views.set(key, view);
	}
	return views.get(key);
}

function createCowCollection(baseArray, keyField) {
	let list = baseArray ?? null;
	let index = null;
	let added = null;
	let dirty = false;
	let ownsBase = false;
	let ownsAdded = false;

	const ensureIndex = () => {
		if (!index) {
			if (baseArray) {
				const cached = Object.isFrozen(baseArray) ? ARRAY_INDEX_CACHE.get(baseArray) : null;
				if (cached) {
					index = cached;
					added = cached.added;
				} else {
					const base = new Map();
					for (let i = 0; i < baseArray.length; i += 1) base.set(baseArray[i][keyField], i);
					index = { base, added: null };
					if (Object.isFrozen(baseArray)) ARRAY_INDEX_CACHE.set(baseArray, index);
					added = null;
				}
			} else {
				ownsBase = true;
				index = { base: new Map(), added: null };
				added = null;
			}
		}
	};

	const ensureMutable = () => {
		ensureIndex();
		if (!dirty) {
			dirty = true;
			list = baseArray ? baseArray.slice() : [];
		}
	};

	const findIndex = (key) => {
		if (added && added.has(key)) return added.get(key);
		return index.base.get(key);
	};

	return {
		get dirty() { return dirty; },
		get(key) {
			if (!list || !list.length) return undefined;
			ensureIndex();
			const idx = findIndex(key);
			return idx === undefined ? undefined : list[idx];
		},
		has(key) {
			if (!list || !list.length) return false;
			ensureIndex();
			return findIndex(key) !== undefined;
		},
		set(key, value) {
			ensureMutable();
			const idx = findIndex(key);
			if (idx !== undefined) {
				list[idx] = value;
			} else {
				const nextIdx = list.length;
				list.push(value);
				if (ownsBase) {
					index.base.set(key, nextIdx);
				} else {
					if (!ownsAdded) {
						added = index.added ? new Map(index.added) : new Map();
						ownsAdded = true;
					}
					added.set(key, nextIdx);
				}
			}
		},
		clear() {
			dirty = true;
			ownsBase = true;
			ownsAdded = false;
			list = [];
			index = { base: new Map(), added: null };
			added = null;
		},
		finalize() {
			if (!dirty) return baseArray ?? [];
			let nextIndex;
			if (ownsBase || !ownsAdded) {
				nextIndex = index;
			} else if (added.size >= INDEX_OVERLAY_COMPACT_LIMIT) {
				const merged = new Map(index.base);
				for (const [k, v] of added) merged.set(k, v);
				nextIndex = { base: merged, added: null };
			} else {
				nextIndex = { base: index.base, added };
			}
			ARRAY_INDEX_CACHE.set(list, nextIndex);
			return list;
		},
	};
}

export function projectRuntimeEvents(runtime, events, baseState = null) {
	const actors = createCowCollection(baseState?.actors, "id");
	let attachmentsMap = null;
	const ensureAttachments = () => {
		if (!attachmentsMap) {
			attachmentsMap = new Map((baseState?.attachments ?? []).map((item) => [item.actorId, item]));
		}
		return attachmentsMap;
	};
	const messages = createCowCollection(baseState?.messages, "id");
	const actions = createCowCollection(baseState?.actions, "id");
	const evidence = createCowCollection(baseState?.evidence, "id");
	let transitions = baseState?.transitions ?? null;
	let transitionsDirty = false;
	const mutableTransitions = () => {
		if (!transitionsDirty) {
			transitionsDirty = true;
			transitions = transitions ? transitions.slice() : [];
		}
		return transitions;
	};
	const handoffs = createCowCollection(baseState?.handoffs, "id");
	const rotations = createCowCollection(baseState?.rotations, "id");
	const inheritanceRequests = createCowCollection(baseState?.inheritanceRequests, "id");
	const activations = createCowCollection(baseState?.activations, "id");
	let activeActivations = null;
	let activeActivationsExact = Array.isArray(baseState?.activeActivations);
	const workstreams = createCowCollection(baseState?.workstreams, "id");
	let rejectedStates = baseState?.rejectedStates ?? null;
	let rejectedStatesDirty = false;
	const mutableRejectedStates = () => {
		if (!rejectedStatesDirty) {
			rejectedStatesDirty = true;
			rejectedStates = rejectedStates ? rejectedStates.slice() : [];
		}
		return rejectedStates;
	};
	let projectState = baseState?.projectState ?? null;
	let projectBrief = baseState?.projectBrief ?? null;
	let revision = baseState?.revision ?? 0;
	let generation = baseState?.generation ?? 0;
	let lifecycle = baseState?.lifecycle ?? "active";
	let headCheckpoint = baseState?.headCheckpoint ?? null;
	let forkedFrom = baseState?.forkedFrom ?? null;
	let legacyMigration = baseState?.legacyMigration ?? null;
	let checkpoints = baseState?.checkpoints ?? null;
	let checkpointsDirty = false;
	const mutableCheckpoints = () => {
		if (!checkpointsDirty) {
			checkpointsDirty = true;
			checkpoints = checkpoints ? checkpoints.slice() : [];
		}
		return checkpoints;
	};
	const baseEventCount = baseState?.ledgerEventCount ?? 0;
	for (const event of events) {
		const data = event.data ?? {};
		revision = nextRuntimeRevision(revision, event);
		switch (event.type) {
			case "branch.legacy.migrated": legacyMigration = data; break;
			case "branch.archived": lifecycle = "archived"; break;
			case "branch.restored": lifecycle = "active"; break;
			case "branch.checkpoint":
				mutableCheckpoints().push({ ...data, eventId: event.id, at: event.at });
				headCheckpoint = { branchId: runtime.branchId, checkpointId: data.id };
				break;
			case "branch.forked":
			case "branch.rewound": {
				const research = data.research;
				projectState = research.projectState;
				projectBrief = research.projectBrief;
				evidence.clear();
				for (const item of research.evidence) evidence.set(item.id, event.type === "branch.forked" ? {
					...item, inheritedFrom: { ...data.checkpoint, evidenceId: item.id, eventId: item.eventId ?? null }, eventId: event.id,
				} : item);
				mutableTransitions().splice(0, transitions.length, ...research.transitions);
				headCheckpoint = data.checkpoint;
				if (event.type === "branch.forked") forkedFrom = data.checkpoint;
				else generation += 1;
				break;
			}
			case "actor.registered": {
				const current = actors.get(data.id) ?? {};
				actors.set(data.id, { ...current, ...data, createdAt: current.createdAt ?? data.createdAt ?? event.at, updatedAt: event.at });
				break;
			}
			case "actor.updated": {
				const actor = actors.get(data.id);
				if (actor) {
					const changes = data.changes && typeof data.changes === "object" ? data.changes : {};
					const metadataChanges = data.metadataChanges && typeof data.metadataChanges === "object" ? data.metadataChanges : {};
					actors.set(data.id, {
						...actor,
						...changes,
						id: actor.id,
						metadata: { ...(actor.metadata ?? {}), ...metadataChanges },
						updatedAt: event.at,
					});
				}
				break;
			}
			case "actor.retired": {
				const actor = actors.get(data.actorId);
				if (actor) actors.set(data.actorId, { ...actor, retiredAt: event.at });
				ensureAttachments().delete(data.actorId);
				break;
			}
			case "actor.attached":
				ensureAttachments().set(data.actorId, { ...data, attachedAt: event.at });
				break;
			case "actor.detached": {
				const map = ensureAttachments();
				const current = map.get(data.actorId);
				if (
					current?.sessionId === data.sessionId
					&& (!data.attachmentEpoch || !current.epoch || current.epoch === data.attachmentEpoch)
				) map.delete(data.actorId);
				break;
			}
			case "message.queued":
				messages.set(data.id, { ...data, status: "queued", queuedAt: event.at });
				break;
			case "message.revised": {
				const current = messages.get(data.messageId);
				if (current?.status === "queued") messages.set(current.id, {
					...current, queueVersion: event.id,
					...(data.steer ? { type: "steer", metadata: { ...current.metadata, afterTurn: false } } : { body: data.body }),
				});
				break;
			}
			case "message.delivered":
			case "message.consumed":
			case "message.superseded": {
				const id = data.messageId;
				const current = messages.get(id);
				if (current) {
					const status = event.type.slice("message.".length);
					if (!TERMINAL_MESSAGE_STATES.has(current.status)) {
						messages.set(id, { ...current, ...data, id, status, [`${status}At`]: event.at });
					}
				}
				break;
			}
			case "action.upsert": {
				const current = actions.get(data.id) ?? {};
				const mayReconcileUnknown = current.status === "outcome_unknown" && FINAL_ACTION_STATES.has(data.status);
				if (!FINAL_ACTION_STATES.has(current.status) && (current.status !== "outcome_unknown" || mayReconcileUnknown)) {
					actions.set(data.id, { ...current, ...data, createdAt: current.createdAt ?? data.createdAt ?? event.at, updatedAt: event.at });
				} else if (current.status === data.status && current.metadata?.externalRuns?.length && data.metadata?.externalRuns?.length) {
					// A worker can finish before its scheduler jobs. Accept terminal receipts
					// for known runs without reopening the action or replacing its result.
					const settled = new Map(data.metadata.externalRuns.filter(run => FINAL_ACTION_STATES.has(run.status)).map(run => [run.id, run]));
					const externalRuns = current.metadata.externalRuns.map(run =>
						FINAL_ACTION_STATES.has(run.status) ? run : settled.get(run.id) ?? run);
					actions.set(data.id, { ...current, metadata: { ...current.metadata, externalRuns } });
				}
				break;
			}
			case "actor.activation.started": {
				const existed = activations.has(data.id);
				const entry = { ...data, status: "active", startedAt: event.at };
				activations.set(data.id, entry);
				if (activeActivationsExact) {
					if (existed) activeActivationsExact = false;
					else {
						if (!activeActivations) activeActivations = baseState.activeActivations.slice();
						activeActivations.push(entry);
					}
				}
				break;
			}
			case "actor.activation.settled": {
				const current = activations.get(data.activationId);
				if (current) {
					activations.set(data.activationId, { ...current, ...data, id: data.activationId, status: "settled", settledAt: event.at });
					if (activeActivationsExact) {
						if (!activeActivations) activeActivations = baseState.activeActivations.slice();
						const idx = activeActivations.findIndex((item) => item.id === data.activationId);
						if (idx >= 0) activeActivations.splice(idx, 1);
					}
				}
				break;
			}
			case "project.state.committed":
				projectState = { ...data, committedAt: event.at, updatedAt: event.at, revision };
				// ProjectBrief is a compact-boundary snapshot. Later amendments,
				// evidence, transitions, handoffs, and Actions must not rewrite the
				// stable cross-Session orientation or churn the prompt prefix.
				projectBrief = {
					state: data.state ?? null,
					source: data.source ?? null,
					committedAt: event.at,
					revision,
				};
				break;
			case "project.state.amended":
				projectState = {
					...data,
					committedAt: projectState?.committedAt ?? event.at,
					amendedAt: event.at,
					updatedAt: event.at,
					revision,
				};
				break;
			case "project.state.rejected":
				mutableRejectedStates().push({ ...data, rejectedAt: event.at });
				break;
			case "research.transition.recorded":
				mutableTransitions().push({ ...data, recordedAt: event.at, revision });
				break;
			case "evidence.imported":
			case "evidence.recorded": {
				const current = evidence.get(data.id) ?? {};
				evidence.set(data.id, { ...current, ...data, recordedAt: event.at, revision, eventId: event.id });
				break;
			}
			case "work.handoff.recorded":
				handoffs.set(data.id, { ...handoffs.get(data.id), ...data, recordedAt: event.at });
				break;
			case "workstream.upserted": {
				const id = normalizeWorkstreamId(data.id ?? data.workstreamId);
				const current = workstreams.get(id) ?? {};
				workstreams.set(id, {
					...current,
					id,
					label: data.label ?? current.label ?? id,
					goal: data.goal ?? current.goal ?? "",
					nextStep: data.nextStep ?? current.nextStep ?? "",
					summary: data.summary ?? current.summary ?? "",
					updatedAt: event.at,
					sessionId: data.sessionId ?? current.sessionId ?? null,
				});
				break;
			}
			case "workstream.compacted": {
				const id = normalizeWorkstreamId(data.workstreamId ?? data.id);
				const current = workstreams.get(id) ?? {};
				const mem = data.memory && typeof data.memory === "object" ? data.memory : data;
				workstreams.set(id, {
					...current,
					id,
					label: data.label ?? current.label ?? id,
					goal: mem.goal ?? data.goal ?? current.goal ?? "",
					nextStep: mem.nextStep ?? data.nextStep ?? current.nextStep ?? "",
					summary: mem.summary ?? data.summary ?? current.summary ?? "",
					openQuestions: Array.isArray(mem.openQuestions) ? mem.openQuestions : (current.openQuestions ?? []),
					nextExperiment: mem.nextExperiment !== undefined ? mem.nextExperiment : (current.nextExperiment ?? null),
					source: data.source ?? current.source ?? null,
					updatedAt: event.at,
					sessionId: data.sessionId ?? data.source?.sessionId ?? current.sessionId ?? null,
				});
				break;
			}
			case "session.rotation.requested":
				rotations.set(data.id, { ...data, status: "pending", requestedAt: event.at });
				break;
			case "session.rotation.completed":
			case "session.rotation.cancelled": {
				const id = data.rotationId;
				const current = rotations.get(id);
				if (current) {
					const status = event.type.slice("session.rotation.".length);
					rotations.set(id, { ...current, ...data, id, status, [`${status}At`]: event.at });
				}
				break;
			}
			case "session.inheritance.requested":
				inheritanceRequests.set(data.id, { ...data, status: "pending", requestedAt: event.at });
				break;
			case "session.inheritance.applied":
			case "session.inheritance.cancelled": {
				const current = inheritanceRequests.get(data.requestId);
				if (current?.status === "pending") {
					const status = event.type.slice("session.inheritance.".length);
					inheritanceRequests.set(data.requestId, {
						...current,
						...data,
						id: data.requestId,
						status,
						[`${status}At`]: event.at,
					});
				}
				break;
			}
		}
	}
	const transitionList = transitions ?? [];
	const rotationList = rotations.finalize();
	const inheritanceRequestList = inheritanceRequests.finalize();
	const activationList = activations.finalize();
	const pendingRotationList = rotations.dirty || !Array.isArray(baseState?.pendingRotations)
		? rotationList.filter((rotation) => rotation.status === "pending")
		: baseState.pendingRotations;
	const pendingInheritanceList = inheritanceRequests.dirty || !Array.isArray(baseState?.pendingInheritanceRequests)
		? inheritanceRequestList.filter((request) => request.status === "pending")
		: baseState.pendingInheritanceRequests;
	const activeActivationList = !activations.dirty && Array.isArray(baseState?.activeActivations)
		? baseState.activeActivations
		: activeActivationsExact
			? (activeActivations ?? baseState.activeActivations)
			: activationList.filter((activation) => activation.status === "active");
	return {
		projectKey: runtime.projectKey,
		branchId: runtime.branchId ?? null,
		branchName: runtime.branchName ?? null,
		lifecycle, generation, checkpoints: checkpoints ?? [], headCheckpoint, forkedFrom, legacyMigration,
		workspaceKey: runtime.workspaceKey,
		workspaceRoot: runtime.workspaceRoot,
		actors: actors.finalize(),
		attachments: attachmentsMap ? [...attachmentsMap.values()] : (baseState?.attachments ?? []),
		messages: messages.finalize(),
		actions: actions.finalize(),
		evidence: evidence.finalize(),
		transitions: transitionList,
		handoffs: handoffs.finalize(),
		activeTransition: transitionList.at(-1) ?? null,
		rejectedStates: rejectedStates ?? [],
		rotations: rotationList,
		pendingRotations: pendingRotationList,
		inheritanceRequests: inheritanceRequestList,
		pendingInheritanceRequests: pendingInheritanceList,
		activations: activationList,
		activeActivations: activeActivationList,
		workstreams: workstreams.finalize(),
		projectState,
		projectBrief,
		revision,
		ledgerEventCount: baseEventCount + events.length,
	};
}

export function runtimeSessionInheritancePolicy(entries = [], snapshot = null, sessionId = null, fallbackPolicy = "project") {
	for (const entry of [...entries].reverse()) {
		if (entry?.type !== "custom" || entry.customType !== RUNTIME_SESSION_POLICY_ENTRY_KIND) continue;
		const policy = String(entry.data?.policy ?? "");
		if (SESSION_INHERITANCE_POLICIES.has(policy)) return policy;
	}
	if (snapshot && sessionId) {
		const applied = [...(snapshot.inheritanceRequests ?? [])].reverse().find((request) =>
			request.status === "applied" && request.toSessionId === String(sessionId),
		);
		if (SESSION_INHERITANCE_POLICIES.has(applied?.policy)) return applied.policy;
	}
	return SESSION_INHERITANCE_POLICIES.has(fallbackPolicy) ? fallbackPolicy : "project";
}

export function runtimeSessionProjectContext(entries = [], inheritancePolicy = "project") {
	for (const entry of [...entries].reverse()) {
		if (entry?.type !== "custom" || entry.customType !== RUNTIME_SESSION_POLICY_ENTRY_KIND) continue;
		const context = String(entry.data?.projectContext ?? "");
		if (context === "project" || context === "none") return context;
	}
	return inheritancePolicy === "clean" ? "none" : "project";
}

export function runtimeResearchTrack(snapshot) {
	const transition = snapshot?.activeTransition;
	if (transition?.id) {
		return {
			ref: transition.trackRef ?? `transition:${transition.id}`,
			label: transition.to ?? "unnamed research track",
			transitionId: transition.id,
			fromTrackRef: transition.fromTrackRef ?? null,
			oldDisposition: transition.oldDisposition ?? null,
		};
	}
	return {
		ref: "project:initial",
		label: snapshot?.projectState?.state?.researchQuestion ?? "initial project track",
		transitionId: null,
		fromTrackRef: null,
		oldDisposition: null,
	};
}

export function runtimeTrackStatus(snapshot, trackRef) {
	const current = runtimeResearchTrack(snapshot);
	const ref = trackRef ?? "project:initial";
	if (ref === current.ref) return "current";
	const liveTracks = new Set(["project:initial"]);
	let primaryTrack = "project:initial";
	for (const transition of snapshot?.transitions ?? []) {
		const fromTrackRef = transition.fromTrackRef ?? primaryTrack;
		if (transition.oldDisposition !== "parallel") liveTracks.delete(fromTrackRef);
		const nextTrackRef = transition.trackRef ?? `transition:${transition.id}`;
		liveTracks.add(nextTrackRef);
		primaryTrack = nextTrackRef;
	}
	if (liveTracks.has(ref)) return "parallel";
	return "retired";
}

function runtimeTrackLabel(snapshot, trackRef) {
	if (trackRef === "project:initial") return "initial project track";
	const transition = (snapshot?.transitions ?? []).find((item) =>
		(item.trackRef ?? `transition:${item.id}`) === trackRef,
	);
	return transition?.to ?? null;
}

export function resolveRuntimeResearchTrack(snapshot, requestedTrackRef) {
	const current = runtimeResearchTrack(snapshot);
	const trackRef = String(requestedTrackRef ?? "").trim() || current.ref;
	const trackLabel = trackRef === current.ref ? current.label : runtimeTrackLabel(snapshot, trackRef);
	if (!trackLabel) throw new Error(`Unknown research track provenance: ${trackRef}`);
	return {
		trackRef,
		trackLabel,
		status: runtimeTrackStatus(snapshot, trackRef),
	};
}

function isPlainObject(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function stripUndefinedProperties(value) {
	if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : stripUndefinedProperties(item)));
	if (!isPlainObject(value)) return value;
	const cleaned = {};
	for (const [key, item] of Object.entries(value)) {
		if (item !== undefined) cleaned[key] = stripUndefinedProperties(item);
	}
	return cleaned;
}

function deepEqualRuntimeValue(left, right) {
	if (Object.is(left, right)) return true;
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	if (Array.isArray(left)) {
		if (left.length !== right.length) return false;
		for (let i = 0; i < left.length; i += 1) {
			if (!deepEqualRuntimeValue(left[i], right[i])) return false;
		}
		return true;
	}
	const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
	const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (!Object.hasOwn(right, key) || right[key] === undefined) return false;
		if (!deepEqualRuntimeValue(left[key], right[key])) return false;
	}
	return true;
}

const ACTOR_STRUCTURAL_FIELDS = ["kind", "provider", "backend", "role"];
const ACTOR_VOLATILE_FIELDS = ["label", "model", "thinking"];

export async function ensureRuntimeActor(runtime, actor) {
	validateActorId(actor.id);
	const snapshot = await readRuntimeSnapshot(runtime);
	const current = findCollectionItem(snapshot.actors, "id", actor.id);
	const next = {
		id: actor.id,
		kind: actor.kind ?? "agent",
		label: boundedRuntimeText(actor.label ?? actor.id, 240),
		provider: actor.provider ?? null,
		backend: actor.backend ?? null,
		role: actor.role ?? null,
		model: actor.model ?? null,
		thinking: actor.thinking ?? null,
		metadata: stripUndefinedProperties(actor.metadata ?? {}),
	};
	if (!current) {
		await appendRuntimeEvent(runtime, "actor.registered", next, { id: `actor:${actor.id}:${shortHash(JSON.stringify(next), 16)}` });
		return { ...next };
	}

	const structuralChanged = ACTOR_STRUCTURAL_FIELDS.some((field) => !deepEqualRuntimeValue(current[field] ?? null, next[field]));
	const changes = {};
	for (const field of ACTOR_VOLATILE_FIELDS) {
		if (!deepEqualRuntimeValue(current[field] ?? null, next[field])) {
			changes[field] = next[field];
		}
	}
	const currentMeta = current.metadata ?? {};
	const metadataKeyRemoved = Object.keys(currentMeta).some(
		(key) => currentMeta[key] !== undefined && !Object.hasOwn(next.metadata, key),
	);
	const metadataChanges = {};
	for (const [key, value] of Object.entries(next.metadata)) {
		if (!Object.hasOwn(currentMeta, key) || !deepEqualRuntimeValue(currentMeta[key], value)) {
			metadataChanges[key] = value;
		}
	}

	if (!structuralChanged && !metadataKeyRemoved && !Object.keys(changes).length && !Object.keys(metadataChanges).length) {
		return current;
	}
	if (structuralChanged || metadataKeyRemoved) {
		await appendRuntimeEvent(runtime, "actor.registered", next, {
			id: `actor:${actor.id}:${snapshot.ledgerEventCount}:${shortHash(JSON.stringify(next), 16)}`,
		});
		return { ...current, ...next };
	}

	const payload = { id: actor.id, changes, metadataChanges };
	await appendRuntimeEvent(runtime, "actor.updated", payload, {
		id: `actor-update:${actor.id}:${snapshot.ledgerEventCount}:${shortHash(JSON.stringify(payload), 16)}`,
	});
	return {
		...current,
		...changes,
		metadata: { ...currentMeta, ...metadataChanges },
	};
}

export async function attachRuntimeActor(runtime, actorId, session) {
	const result = await claimRuntimeActorAttachment(runtime, actorId, session, { force: true });
	return result.attachment;
}

export async function withRuntimeActorAttachment(runtime, actorId, expected, operation) {
	validateActorId(actorId);
	const sessionId = String(expected.sessionId);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		const attachment = runtimeActorAttachment(snapshot, actorId, sessionId);
		if (!attachment || (expected.attachmentEpoch && attachment.epoch !== expected.attachmentEpoch)) {
			throw new RuntimeAttachmentChangedError(actorId);
		}
		return await operation({ snapshot, attachment });
	});
}

export async function assertRuntimeActorAttachment(runtime, actorId, expected) {
	return await withRuntimeActorAttachment(runtime, actorId, expected, async (current) => current);
}

export async function claimRuntimeActorAttachment(runtime, actorId, session, options = {}) {
	validateActorId(actorId);
	const data = {
		actorId,
		sessionId: String(session.sessionId),
		branchAnchorId: session.branchAnchorId ?? null,
		workspaceKey: runtime.workspaceKey,
		epoch: validateMessageId(session.epoch ?? createEventId("attachment")),
		reason: boundedRuntimeText(session.reason, 400) || null,
	};
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		const current = runtimeActorAttachment(snapshot, actorId);
		if (
			current?.sessionId === data.sessionId
			&& current?.branchAnchorId === data.branchAnchorId
			&& current?.workspaceKey === data.workspaceKey
		) return { status: "current", attachment: current, activation: null };
		if (current && options.onlyIfUnattached) {
			return { status: "occupied", attachment: current, activation: null };
		}
		const activation = snapshot.activeActivations.find((item) =>
			item.actorId === actorId
			&& item.sessionId === current?.sessionId
			&& (!current?.epoch || item.attachmentEpoch === current.epoch),
		) ?? null;
		if (activation && !options.force) return { status: "busy", attachment: current ?? null, activation };
		if (current && !options.force) return { status: "occupied", attachment: current, activation: null };
		const event = prepareRuntimeEvent(runtime, "actor.attached", data, { id: `actor-attachment:${data.epoch}` });
		await writeRuntimeEvent(runtime, event);
		return { status: "attached", attachment: data, activation: null, event };
	});
}

export async function detachRuntimeActor(runtime, actorId, sessionId, attachmentEpoch = null) {
	validateActorId(actorId);
	const normalizedSessionId = String(sessionId);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const current = runtimeActorAttachment(await readRuntimeSnapshot(runtime), actorId);
		if (
			!current
			|| current.sessionId !== normalizedSessionId
			|| (attachmentEpoch && current.epoch !== attachmentEpoch)
		) return { actorId, sessionId: normalizedSessionId, status: "ignored" };
		const data = {
			actorId,
			sessionId: normalizedSessionId,
			attachmentEpoch: current.epoch ?? null,
		};
		const event = prepareRuntimeEvent(runtime, "actor.detached", data, {
			id: `actor-detachment:${current.epoch ?? createEventId("attachment")}`,
		});
		await writeRuntimeEvent(runtime, event);
		return event;
	});
}

export function runtimeActorAttachment(snapshot, actorId, sessionId) {
	return snapshot.attachments.find((attachment) =>
		attachment.actorId === actorId && (!sessionId || attachment.sessionId === sessionId),
	) ?? null;
}

export async function isRuntimeActorAttached(runtime, actorId, sessionId) {
	const snapshot = await readRuntimeSnapshot(runtime);
	return Boolean(runtimeActorAttachment(snapshot, actorId, sessionId));
}

export async function initializeResearchRuntime(cwd, session, options = {}) {
	let runtime = await resolveResearchRuntime(cwd, options);
	if (!runtime.branchId && !options.scope) {
		const legacyEvents = await readRuntimeEvents(runtime);
		if (!legacyWorkspaceHasHistory(legacyEvents, runtime)) runtime = await createRuntimeResearchBranch(cwd, options);
	}
	await ensureRuntimeActor(runtime, { id: USER_ACTOR_ID, kind: "user", label: "User" });
	await ensureRuntimeActor(runtime, {
		id: RESEARCH_LEADER_ACTOR_ID,
		kind: "leader",
		label: "Leader Session",
		provider: "pi",
	});
	if (options.attach !== false) await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, session, { onlyIfUnattached: true });
	return runtime;
}

export async function startRuntimeActorActivation(runtime, actorId, input) {
	validateActorId(actorId);
	const id = validateMessageId(input.id ?? createEventId("activation"));
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		const existing = findCollectionItem(snapshot.activations, "id", id);
		if (existing) return existing;
		const attachment = runtimeActorAttachment(snapshot, actorId, input.sessionId);
		if (!attachment || (input.attachmentEpoch && attachment.epoch !== input.attachmentEpoch)) {
			throw new RuntimeAttachmentChangedError(actorId);
		}
		const data = {
			id,
			actorId,
			sessionId: String(input.sessionId),
			attachmentEpoch: attachment.epoch ?? null,
		};
		const event = prepareRuntimeEvent(runtime, "actor.activation.started", data, { id: `actor-activation:${id}:started` });
		await writeRuntimeEvent(runtime, event);
		return { ...data, status: "active" };
	});
}

export async function settleRuntimeActorActivation(runtime, activationId, details = {}) {
	validateMessageId(activationId);
	const data = {
		activationId,
		reason: boundedRuntimeText(details.reason, 240) || "settled",
	};
	await appendRuntimeEvent(runtime, "actor.activation.settled", data, { id: `actor-activation:${activationId}:settled` });
	return { ...data, status: "settled" };
}

function boundedRuntimeText(value, max) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	if (text.length > max) {
		throw new Error(`Runtime field is ${text.length} characters. Rewrite the complete field in at most ${max} characters; Research Pi will not cut it.`);
	}
	return text;
}

function boundedRuntimeBlock(value, max) {
	const text = String(value ?? "")
		.replace(/\r\n/g, "\n")
		.replace(/[\t ]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (text.length > max) {
		throw new Error(`Runtime block is ${text.length} characters. Rewrite the complete block in at most ${max} characters; Research Pi will not cut it.`);
	}
	return text;
}

export const HANDOFF_SUMMARY_EXCERPT_CHARS = 2400; // ProjectView consumers compact to <=1400 anyway
export const HANDOFF_TASK_EXCERPT_CHARS = 1600;

export function excerptRuntimeBlock(value, max, { block = true, note = "" } = {}) {
	const raw = String(value ?? "");
	const text = block
		? raw.replace(/\r\n/g, "\n").replace(/[\t ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim()
		: raw.replace(/\s+/g, " ").trim();
	const fullLength = text.length;
	const limit = Math.max(0, Number.isFinite(max) ? Math.floor(max) : 0);
	if (fullLength <= limit) {
		return { text, truncated: false, fullLength };
	}
	const buildMarker = (omitted) => (
		block
			? `\n…[truncated ${omitted} of ${fullLength} chars${note ? `; ${note}` : ""}]…\n`
			: ` …[truncated ${omitted} of ${fullLength} chars${note ? `; ${note}` : ""}]… `
	);
	const worstMarker = buildMarker(fullLength);
	if (limit <= worstMarker.length) {
		return { text: text.slice(0, limit), truncated: true, fullLength };
	}
	const contentBudget = limit - worstMarker.length;
	const headBudget = Math.floor(contentBudget * 0.6);
	const tailBudget = contentBudget - headBudget;

	let headEnd = headBudget;
	if (headBudget > 0) {
		const headFloor = Math.floor(headBudget * 0.8);
		const headWindow = text.slice(headFloor, headBudget);
		let bestOffset = -1;
		if (block) {
			const nlIdx = headWindow.lastIndexOf("\n");
			if (nlIdx !== -1) bestOffset = nlIdx;
		}
		if (bestOffset === -1) {
			for (const punct of ["。", ". ", "！", "？"]) {
				const idx = headWindow.lastIndexOf(punct);
				if (idx !== -1) {
					const candidate = idx + (punct === ". " ? 1 : punct.length);
					if (candidate > bestOffset) bestOffset = candidate;
				}
			}
		}
		if (bestOffset !== -1) headEnd = headFloor + bestOffset;
	}

	let tailStartIdx = fullLength - tailBudget;
	if (block && tailBudget > 0) {
		const tailWindowLen = Math.floor(tailBudget * 0.2);
		const tailWindow = text.slice(tailStartIdx, tailStartIdx + tailWindowLen);
		const nlIdx = tailWindow.indexOf("\n");
		if (nlIdx !== -1) tailStartIdx += nlIdx + 1;
	}

	const head = text.slice(0, headEnd).trimEnd();
	const tail = text.slice(tailStartIdx).trimStart();
	const omitted = Math.max(0, fullLength - head.length - tail.length);
	const marker = buildMarker(omitted);
	return { text: `${head}${marker}${tail}`, truncated: true, fullLength };
}

function conciseRuntimeField(value, max) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text && text.length <= max ? text : null;
}

function sanitizeRuntimeMetrics(metrics) {
	if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) return undefined;
	const out = {};
	let count = 0;
	for (const [rawKey, rawVal] of Object.entries(metrics)) {
		const key = String(rawKey).trim();
		if (!key || key.length > 64 || key === "__proto__" || key === "constructor" || key === "prototype") continue;
		let val;
		if (typeof rawVal === "number") {
			if (!Number.isFinite(rawVal)) continue;
			val = Object.is(rawVal, -0) ? 0 : rawVal;
		} else if (typeof rawVal === "string") {
			const trimmed = rawVal.trim();
			if (!trimmed || trimmed.length > 64) continue;
			val = trimmed;
		} else {
			continue;
		}
		if (!Object.hasOwn(out, key)) {
			if (count >= 32) break;
			count += 1;
		}
		out[key] = val;
	}
	return count > 0 ? out : undefined;
}

export async function recordRuntimeEvidence(runtime, record, options = {}) {
	if (runtime.branchId) {
		if (!record?.id || !record.contentFingerprint) throw new Error("Branch evidence requires an id and content fingerprint");
		return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
			sessionId: options.sessionId ?? record.source?.sessionId ?? record.sessionId,
		}, async ({ snapshot }) => {
			const existing = snapshot.evidence.find(item => item.id === record.id);
			if (existing) {
				if (existing.contentFingerprint && existing.contentFingerprint !== record.contentFingerprint) throw new Error(`Experiment idempotency conflict: ${record.id}`);
				return { duplicate: true, data: existing };
			}
			const track = resolveRuntimeResearchTrack(snapshot, record.trackRef);
			const { metrics: rawMetrics, ...restRecord } = record;
			const metrics = sanitizeRuntimeMetrics(rawMetrics);
			const event = prepareRuntimeEvent(runtime, "evidence.recorded", {
				...restRecord, ...(metrics ? { metrics } : {}), projectKey: runtime.projectKey, branchId: runtime.branchId,
				projectRevision: snapshot.revision, trackRef: track.trackRef, trackLabel: record.trackLabel ?? track.trackLabel,
			}, { id: `evidence:${record.id}` });
			await writeRuntimeEvent(runtime, event);
			return event;
		});
	}
	if (!record?.id) throw new Error("Project evidence id is required");
	const snapshot = await readRuntimeSnapshot(runtime);
	const resolvedTrack = resolveRuntimeResearchTrack(snapshot, record.trackRef);
	const trackRef = resolvedTrack.trackRef;
	const trackLabel = record.trackLabel ?? resolvedTrack.trackLabel;
	const metrics = sanitizeRuntimeMetrics(record.metrics);
	const data = {
		id: String(record.id),
		timestamp: record.timestamp ?? now(),
		question: boundedRuntimeText(record.question, 1200),
		hypothesis: boundedRuntimeText(record.hypothesis, 1200),
		intervention: boundedRuntimeText(record.intervention, 1200),
		prediction: boundedRuntimeText(record.prediction, 1200),
		predictionStatus: ["preregistered", "recorded_before_observation", "not_recorded", "not_applicable", "unspecified"].includes(record.predictionStatus)
			? record.predictionStatus
			: record.prediction ? "unspecified" : "not_recorded",
		evidenceMode: ["confirmatory", "exploratory", "diagnostic", "validity_failure"].includes(record.evidenceMode)
			? record.evidenceMode
			: "exploratory",
		registrationRef: boundedRuntimeText(record.registrationRef, 1000) || null,
		validityChecks: Array.isArray(record.validityChecks)
			? record.validityChecks.map((item) => boundedRuntimeText(item, 700)).filter(Boolean).slice(0, 20)
			: [],
		validityJudgment: ["valid", "invalid", "inconclusive"].includes(record.validityJudgment)
			? record.validityJudgment
			: "inconclusive",
		observation: boundedRuntimeText(record.observation, 2400),
		conclusion: boundedRuntimeText(record.conclusion, 2000),
		nextStep: boundedRuntimeText(record.nextStep, 1200),
		runId: boundedRuntimeText(record.runId, 300) || null,
		runGitCommit: boundedRuntimeText(record.runGitCommit, 160) || null,
		recordedAtGit: record.recordedAtGit ? {
			root: boundedRuntimeText(record.recordedAtGit.root, 4000) || null,
			commit: boundedRuntimeText(record.recordedAtGit.commit, 160) || null,
			dirty: record.recordedAtGit.dirty ?? null,
		} : null,
		artifacts: Array.isArray(record.artifacts) ? record.artifacts.map((item) => boundedRuntimeText(item, 1000)).filter(Boolean).slice(0, 12) : [],
		...(metrics ? { metrics } : {}),
		source: {
			workspaceRoot: boundedRuntimeText(record.source?.workspaceRoot, 4000) || null,
			ledgerPath: boundedRuntimeText(record.source?.ledgerPath, 4000) || null,
			sessionId: boundedRuntimeText(record.source?.sessionId, 200) || null,
		},
		projectRevision: snapshot.revision,
		trackRef,
		trackLabel,
	};
	return await appendRuntimeEvent(runtime, "evidence.recorded", data, { id: `evidence:${data.id}` });
}

export async function recordRuntimeHandoff(runtime, input, options = {}) {
	const snapshot = await readRuntimeSnapshot(runtime);
	const resolvedTrack = resolveRuntimeResearchTrack(snapshot, input.trackRef);
	const id = validateMessageId(input.id ?? createEventId("handoff"));
	const workstreamId = input.workstreamId ? normalizeWorkstreamId(input.workstreamId, null) : null;
	const excerpt = Boolean(options?.excerpt);
	const fitText = (value, max) => (
		excerpt ? excerptRuntimeBlock(value, max, { block: false }).text : boundedRuntimeText(value, max)
	);
	const sessionId = fitText(input.sessionId, 200) || null;
	const taskResult = excerpt
		? excerptRuntimeBlock(input.task, HANDOFF_TASK_EXCERPT_CHARS, { block: false })
		: { text: boundedRuntimeText(input.task, 1600), truncated: false, fullLength: 0 };
	const summaryNote = sessionId ? `full reply in session ${sessionId}` : "";
	const summaryResult = excerpt
		? excerptRuntimeBlock(input.summary, HANDOFF_SUMMARY_EXCERPT_CHARS, { block: true, note: summaryNote })
		: { text: boundedRuntimeBlock(input.summary, 6000), truncated: false, fullLength: 0 };
	let sourceRef = null;
	if (input.sourceRef && typeof input.sourceRef === "object") {
		const cleaned = {};
		for (const [key, rawVal] of Object.entries(input.sourceRef)) {
			if (rawVal === null || rawVal === undefined) continue;
			const val = fitText(rawVal, 200);
			if (val) cleaned[key] = val;
		}
		if (Object.keys(cleaned).length > 0) sourceRef = cleaned;
	}
	const data = {
		id,
		kind: fitText(input.kind, 80) || "leader-task",
		task: taskResult.text,
		summary: summaryResult.text,
		...(taskResult.truncated ? { taskTruncated: true, taskFullLength: taskResult.fullLength } : {}),
		...(summaryResult.truncated ? { summaryTruncated: true, summaryFullLength: summaryResult.fullLength } : {}),
		...(sourceRef ? { sourceRef } : {}),
		sessionId,
		actorId: fitText(input.actorId, 200) || RESEARCH_LEADER_ACTOR_ID,
		toolNames: Array.isArray(input.toolNames)
			? input.toolNames.map((item) => fitText(item, 120)).filter(Boolean).slice(0, 24)
			: [],
		git: input.git ? {
			branch: fitText(input.git.branch, 300) || null,
			commit: fitText(input.git.commit, 160) || null,
			dirty: input.git.dirty ?? null,
		} : null,
		trackRef: resolvedTrack.trackRef,
		trackLabel: input.trackLabel ?? resolvedTrack.trackLabel,
		...(workstreamId ? { workstreamId } : {}),
	};
	if (!data.task && !data.summary) throw new Error("Runtime work handoff requires a task or summary");
	return await appendRuntimeEvent(runtime, "work.handoff.recorded", data, { id: `work-handoff:${id}` });
}

export async function recordResearchTransition(runtime, transition) {
	const id = validateMessageId(transition.id ?? createEventId("transition"));
	const to = boundedRuntimeText(transition.to, 240);
	const reason = boundedRuntimeText(transition.reason, 3000);
	if (!to || !reason) throw new Error("Research transition requires the new active track and a reason");
	const authorityRefs = Array.isArray(transition.authorityRefs)
		? transition.authorityRefs.map((item) => boundedRuntimeText(item, 1000)).filter(Boolean).slice(0, 16)
		: [];
	if (!authorityRefs.length) throw new Error("Research transition requires at least one authority reference");
	const sessionId = boundedRuntimeText(transition.sessionId, 200);
	const attachmentEpoch = boundedRuntimeText(transition.attachmentEpoch, 200);
	if (!sessionId || !attachmentEpoch) throw new Error("Research transition requires the current Leader attachment");
	const snapshot = await readRuntimeSnapshot(runtime);
	const basedOnRevision = Number.isInteger(transition.basedOnRevision) ? transition.basedOnRevision : snapshot.revision;
	const previousTrack = runtimeResearchTrack(snapshot);
	const fromTrackRef = boundedRuntimeText(transition.fromTrackRef, 300) || previousTrack.ref;
	if (runtimeTrackStatus(snapshot, fromTrackRef) === "retired") {
		throw new Error(`Research transition source ${fromTrackRef} is not a current or parallel track`);
	}
	const data = {
		id,
		from: boundedRuntimeText(transition.from, 240) || null,
		to,
		reason,
		oldDisposition: ["archived", "superseded", "parallel"].includes(transition.oldDisposition)
			? transition.oldDisposition
			: "superseded",
		nextDecision: boundedRuntimeText(transition.nextDecision, 2000) || null,
		authorityRefs,
		trackRef: `transition:${id}`,
		fromTrackRef,
		basedOnRevision,
		sessionId,
		attachmentEpoch,
		workspaceRoot: transition.workspaceRoot ?? runtime.workspaceRoot,
		git: transition.git ? {
			root: boundedRuntimeText(transition.git.root, 4000) || null,
			branch: boundedRuntimeText(transition.git.branch, 500) || null,
			commit: boundedRuntimeText(transition.git.commit, 160) || null,
			dirty: transition.git.dirty ?? null,
		} : null,
	};
	const result = await appendRuntimeEventAtRevision(runtime, "research.transition.recorded", data, basedOnRevision, {
		id: `research-transition:${id}`,
		expectedAttachment: {
			actorId: RESEARCH_LEADER_ACTOR_ID,
			sessionId,
			attachmentEpoch,
		},
	});
	if (result.status === "stale_attachment") {
		throw new RuntimeAttachmentChangedError(RESEARCH_LEADER_ACTOR_ID);
	}
	if (result.status === "conflict") {
		throw new Error(`Research transition was based on Project revision ${basedOnRevision}, but revision ${result.revision} is current; refresh ProjectView and record the intended route change again.`);
	}
	return { ...data, revision: result.revision };
}

export async function upsertRuntimeWorkstream(runtime, input = {}) {
	const sessionId = boundedRuntimeText(input.leaderSessionId ?? input.sessionId, 200);
	if (!sessionId) throw new Error("Workstream update requires the current Leader Session id");
	const id = normalizeWorkstreamId(input.id ?? input.workstreamId, null);
	if (!id) throw new Error("A valid workstream id is required");
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
		sessionId,
		attachmentEpoch: input.attachmentEpoch,
	}, async ({ snapshot, attachment }) => {
		if (Number.isInteger(input.basedOnRevision) && snapshot.revision !== input.basedOnRevision) {
			return { status: "conflict", revision: snapshot.revision, workstream: null };
		}
		const current = (snapshot.workstreams ?? []).find((item) => item.id === id) ?? null;
		const data = {
			id,
			label: boundedRuntimeText(input.label ?? current?.label ?? id, 240) || id,
			goal: input.goal !== undefined ? boundedRuntimeText(input.goal, 2_000) : (current?.goal ?? ""),
			nextStep: input.nextStep !== undefined ? boundedRuntimeText(input.nextStep, 2_000) : (current?.nextStep ?? ""),
			summary: input.summary !== undefined ? boundedRuntimeBlock(input.summary, 4_000) : (current?.summary ?? ""),
			sessionId,
			attachmentEpoch: attachment.epoch ?? null,
		};
		const eventId = input.eventId ?? `workstream-upsert:${id}:${snapshot.ledgerEventCount}:${shortHash(JSON.stringify(data), 12)}`;
		const existing = await findRuntimeEventById(runtime, eventId);
		if (existing) {
			return {
				status: "existing",
				...existing.data,
				updatedAt: existing.at,
				revision: snapshot.revision,
				eventId: existing.id,
			};
		}
		const event = prepareRuntimeEvent(runtime, "workstream.upserted", data, { id: eventId });
		await writeRuntimeEvent(runtime, event);
		return {
			status: "appended",
			...data,
			updatedAt: event.at,
			revision: snapshot.revision,
			eventId: event.id,
		};
	});
}

export async function commitWorkstreamMemory(runtime, input = {}) {
	const entry = input.compactionEntry;
	if (entry) {
		if (
			entry.type !== "compaction"
			|| (entry.details?.kind !== undefined && entry.details.kind !== RESEARCH_COMPACTION_KIND)
			|| (entry.details?.version !== undefined && entry.details.version !== RESEARCH_COMPACTION_VERSION)
		) return null;
	}
	const researchState = input.researchState ?? entry?.details?.researchState ?? null;
	if (!researchState && !input.memory) return null;

	const sessionId = boundedRuntimeText(input.leaderSessionId ?? input.sessionId, 200);
	if (!sessionId) throw new Error("Workstream memory commit requires the current Leader Session id");
	const workstreamId = normalizeWorkstreamId(input.workstreamId ?? input.id, null);
	if (!workstreamId) throw new Error("A valid workstream id is required");

	const memory = input.memory
		? extractWorkstreamMemoryFromCompaction(input.memory, workstreamId)
		: extractWorkstreamMemoryFromCompaction(researchState, workstreamId);

	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
		sessionId,
		attachmentEpoch: input.attachmentEpoch,
	}, async ({ snapshot, attachment }) => {
		if (Number.isInteger(input.basedOnRevision) && snapshot.revision !== input.basedOnRevision) {
			return { status: "conflict", revision: snapshot.revision, workstream: null };
		}
		const current = (snapshot.workstreams ?? []).find((item) => item.id === workstreamId) ?? null;
		const track = runtimeResearchTrack(snapshot);
		const entryId = entry?.id ? String(entry.id) : (input.entryId ? String(input.entryId) : null);
		const source = {
			sessionId,
			entryId,
			contentHash: shortHash(JSON.stringify(memory), 20),
			generatedAt: entry?.details?.generatedAt ?? null,
			basedOnRevision: Number.isInteger(input.basedOnRevision)
				? input.basedOnRevision
				: (Number.isInteger(entry?.details?.projectRevision) ? entry.details.projectRevision : snapshot.revision),
			git: input.git ? {
				root: input.git.root ?? null,
				branch: input.git.branch ?? null,
				commit: input.git.commit ?? null,
				dirty: input.git.dirty ?? null,
			} : null,
			trackRef: track.ref,
			trackLabel: track.label,
		};
		const data = {
			workstreamId,
			id: workstreamId,
			label: boundedRuntimeText(input.label ?? current?.label ?? workstreamId, 240) || workstreamId,
			memory,
			goal: boundedRuntimeText(memory.goal, 2_000),
			nextStep: boundedRuntimeText(memory.nextStep, 2_000),
			summary: boundedRuntimeBlock(memory.summary, 4_000),
			sessionId,
			attachmentEpoch: attachment.epoch ?? null,
			source,
		};
		const eventId = input.eventId
			?? (entryId
				? `workstream-compacted:${workstreamId}:${sessionId}:${entryId}`
				: `workstream-compacted:${workstreamId}:${snapshot.ledgerEventCount}:${shortHash(JSON.stringify(data), 12)}`);
		const existing = await findRuntimeEventById(runtime, eventId);
		if (existing) {
			return {
				status: "existing",
				workstreamId,
				id: workstreamId,
				memory: existing.data?.memory ?? memory,
				source: existing.data?.source ?? source,
				updatedAt: existing.at,
				revision: snapshot.revision,
				eventId: existing.id,
			};
		}
		const event = prepareRuntimeEvent(runtime, "workstream.compacted", data, { id: eventId });
		await writeRuntimeEvent(runtime, event);
		return {
			status: "appended",
			workstreamId,
			id: workstreamId,
			memory,
			source,
			updatedAt: event.at,
			revision: snapshot.revision,
			eventId: event.id,
		};
	});
}

export async function amendRuntimeProjectState(runtime, input) {
	const sessionId = boundedRuntimeText(input.sessionId, 200);
	if (!sessionId) throw new Error("Project State amendment requires the current Session id");
	if (!Number.isInteger(input.basedOnRevision) || input.basedOnRevision < 0) {
		throw new Error("Project State amendment requires a non-negative basedOnRevision copied from ProjectView");
	}
	const reason = boundedRuntimeText(input.reason, 3_000);
	if (!reason) throw new Error("Project State amendment requires a reason");
	const authorityRefs = Array.isArray(input.authorityRefs)
		? input.authorityRefs.map((item) => boundedRuntimeText(item, 1_000)).filter(Boolean).slice(0, 16)
		: [];
	if (!authorityRefs.length) throw new Error("Project State amendment requires at least one authority reference");
	const id = validateMessageId(input.id ?? createEventId("state-amendment"));

	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
		sessionId,
		attachmentEpoch: input.attachmentEpoch,
	}, async ({ snapshot, attachment }) => {
		if (snapshot.revision !== input.basedOnRevision) {
			throw new Error(`Project State amendment was based on Project revision ${input.basedOnRevision}, but revision ${snapshot.revision} is current; refresh ProjectView and apply the intended correction again.`);
		}
		if (!snapshot.projectState?.state) {
			throw new Error("No structured Project State exists yet; use /compact to establish one before applying a narrow amendment");
		}
		const previousSource = snapshot.projectState.source ?? {};
		const trackRef = previousSource.trackRef ?? "project:initial";
		const trackStatus = runtimeTrackStatus(snapshot, trackRef);
		if (trackStatus !== "current") {
			throw new Error(`The stored Project State belongs to a ${trackStatus} research track; use /compact on the active track instead of amending non-current state`);
		}
		const state = applyResearchStatePatch(snapshot.projectState.state, input.patch);
		const track = runtimeResearchTrack(snapshot);
		const source = {
			kind: "amendment",
			sessionId,
			entryId: id,
			contentHash: shortHash(JSON.stringify(state), 20),
			patchHash: shortHash(JSON.stringify(input.patch), 20),
			basedOnRevision: input.basedOnRevision,
			previousStateRevision: snapshot.projectState.revision ?? 0,
			reason,
			authorityRefs,
			trackRef,
			trackLabel: previousSource.trackLabel ?? (track.ref === trackRef ? track.label : runtimeTrackLabel(snapshot, trackRef)),
			git: input.git ? {
				root: boundedRuntimeText(input.git.root, 4_000) || null,
				branch: boundedRuntimeText(input.git.branch, 500) || null,
				commit: boundedRuntimeText(input.git.commit, 160) || null,
				dirty: input.git.dirty ?? null,
			} : previousSource.git ?? null,
		};
		const data = {
			state,
			source,
			amendment: {
				id,
				reason,
				authorityRefs,
				patchKeys: Object.keys(input.patch),
				previousStateRef: {
					revision: snapshot.projectState.revision ?? 0,
					sessionId: previousSource.sessionId ?? null,
					entryId: previousSource.entryId ?? null,
					contentHash: previousSource.contentHash ?? null,
				},
			},
		};
		const event = prepareRuntimeEvent(runtime, "project.state.amended", data, {
			id: `project-state-amendment:${id}`,
		});
		await writeRuntimeEvent(runtime, event);
		return {
			...data,
			attachmentEpoch: attachment.epoch ?? null,
			revision: snapshot.revision + 1,
			eventId: event.id,
		};
	});
}

export async function createRuntimeMessage(runtime, input) {
	const id = validateMessageId(input.id ?? createMessageId());
	const type = String(input.type ?? "");
	if (!MESSAGE_TYPES.has(type)) throw new Error(`Unsupported Runtime message type: ${type}`);
	const from = validateActorId(input.from);
	const to = validateActorId(input.to);
	const body = String(input.body ?? "").trim();
	if (!body) throw new Error("Runtime message body is required");
	if (body.length > RUNTIME_MESSAGE_MAX_CHARS) throw new Error(`Runtime message body must be at most ${RUNTIME_MESSAGE_MAX_CHARS} characters`);
	const snapshot = await readRuntimeSnapshot(runtime);
	if (runtimeActorRetired(findCollectionItem(snapshot.actors, "id", to))) throw new Error("Actor is retired; start a new Actor");
	const rawWorkstreamId = input.workstreamId ?? input.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	const message = {
		generation: snapshot.generation,
		id,
		type,
		from,
		to,
		body,
		relatesTo: input.relatesTo ?? null,
		payloadRef: input.payloadRef ?? null,
		metadata: {
			cwd: runtime.cwd ?? runtime.workspaceRoot,
			...input.metadata,
			...(workstreamId ? { workstreamId } : {}),
		},
		projectRevision: Number.isInteger(input.projectRevision) ? input.projectRevision : snapshot.revision,
		trackRef: input.trackRef ?? runtimeResearchTrack(snapshot).ref,
		...(workstreamId ? { workstreamId } : {}),
	};
	const existing = findCollectionItem(snapshot.messages, "id", id);
	if (existing) return existing;
	await appendRuntimeEvent(runtime, "message.queued", message, { id: `message:${id}:queued` });
	return { ...message, status: "queued" };
}

export async function settleRuntimeMessage(runtime, messageId, status, details = {}) {
	validateMessageId(messageId);
	if (!MESSAGE_STATES.has(status)) throw new Error(`Unsupported Runtime message state: ${status}`);
	await appendRuntimeEvent(runtime, `message.${status}`, { messageId, ...details }, {
		id: `message:${messageId}:${status}:${details.attachmentEpoch ?? details.sessionId ?? details.actorId ?? "runtime"}`,
	});
	return { messageId, status, ...details };
}

export async function settleRuntimeMessages(runtime, items = []) {
	if (!Array.isArray(items) || !items.length) return [];
	const prepared = items.map((item) => {
		const messageId = validateMessageId(item?.messageId);
		const status = String(item?.status ?? "");
		if (!MESSAGE_STATES.has(status)) throw new Error(`Unsupported Runtime message state: ${status}`);
		const details = item?.details && typeof item.details === "object" ? item.details : {};
		const event = prepareRuntimeEvent(runtime, `message.${status}`, { messageId, ...details }, {
			id: `message:${messageId}:${status}:${details.attachmentEpoch ?? details.sessionId ?? details.actorId ?? "runtime"}`,
		});
		return { messageId, status, details, event };
	});
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const base = await cachedRuntimeSnapshots(runtime);
		const seen = snapshotSeenIds.get(base);
		const batchSeen = new Set();
		const toWrite = [];
		for (const entry of prepared) {
			const id = entry.event.id;
			if (batchSeen.has(id)) continue;
			if (seen) {
				if (seen.has(id)) continue;
			} else if (await findRuntimeEventById(runtime, id)) {
				continue;
			}
			batchSeen.add(id);
			toWrite.push(entry.event);
		}
		await writeRuntimeEvents(runtime, toWrite);
		return prepared.map(({ messageId, status, details }) => ({ messageId, status, ...details }));
	});
}

function inferRuntimeMessageBackend(message) {
	const metaBackend = String(message?.metadata?.backend ?? "").trim().toLowerCase();
	if (metaBackend) return metaBackend;
	const jobId = String(message?.metadata?.jobId ?? "").trim().toLowerCase();
	if (jobId.startsWith("codex-")) return "codex";
	if (jobId.startsWith("pi-")) return "pi";
	if (jobId.startsWith("antigravity-")) return "antigravity";
	const from = String(message?.from ?? "").trim().toLowerCase();
	if (from.startsWith("codex:")) return "codex";
	if (from.startsWith("pi:")) return "pi";
	if (from.startsWith("antigravity:")) return "antigravity";
	return null;
}

export function isRespondableRuntimeAsk(message) {
	if (message?.type !== "ask") return false;
	const requestId = String(message?.metadata?.requestId ?? "").trim();
	if (!requestId) return false;
	if (message?.metadata?.respondable === false) return false;
	if (message?.metadata?.respondable === true) return true;
	return inferRuntimeMessageBackend(message) === "codex";
}

function askDedupeKey(message) {
	if (message?.type !== "ask") return null;
	const from = String(message.from ?? "").trim();
	if (!from) return null;
	const jobId = String(message.metadata?.jobId ?? "").trim();
	if (jobId) return `job:${from}\0${jobId}`;
	const requestId = String(message.metadata?.requestId ?? "").trim();
	if (requestId) {
		const family = String(message.metadata?.requestKind ?? message.metadata?.kind ?? "request").trim();
		return `req:${from}\0${family}`;
	}
	return null;
}

function buildActionLookup(actions) {
	const actionById = new Map();
	const latestActionByJobId = new Map();
	for (const action of actions ?? []) {
		if (!action?.id) continue;
		actionById.set(action.id, action);
		const externalId = String(action.externalId ?? "").trim();
		if (externalId) latestActionByJobId.set(externalId, action);
	}
	return { actionById, latestActionByJobId };
}

function findMatchedAskAction(message, actionById, latestActionByJobId) {
	const actionId = String(message?.metadata?.actionId ?? "").trim();
	if (actionId && actionById.has(actionId)) return actionById.get(actionId);
	const relatesTo = String(message?.relatesTo ?? "").trim();
	if (relatesTo && actionById.has(relatesTo)) return actionById.get(relatesTo);
	const jobId = String(message?.metadata?.jobId ?? "").trim();
	if (jobId) {
		return latestActionByJobId.get(jobId) ?? actionById.get(`action:${jobId}`) ?? null;
	}
	return null;
}

export async function reconcileStaleRuntimeMailbox(runtime, snapshot, options = {}) {
	const currentSnapshot = snapshot ?? await readRuntimeSnapshot(runtime);
	const targetTo = options.to === undefined ? RESEARCH_LEADER_ACTOR_ID : options.to;
	const allMessages = currentSnapshot.messages ?? [];
	const openEntries = [];
	for (let index = 0; index < allMessages.length; index += 1) {
		const message = allMessages[index];
		if (message.status !== "queued" && message.status !== "delivered") continue;
		if (targetTo && message.to !== targetTo) continue;
		openEntries.push({ index, message });
	}
	if (!openEntries.length) {
		return { snapshot: currentSnapshot, supersededIds: [], changed: false };
	}

	const actorById = new Map((currentSnapshot.actors ?? []).map((actor) => [actor.id, actor]));
	const { actionById, latestActionByJobId } = buildActionLookup(currentSnapshot.actions);
	const latestTerminalResultIdxByJobId = new Map();
	const latestTerminalResultIdxByActor = new Map();
	const latestTerminalResultIdxByActorJob = new Map();
	for (let index = 0; index < allMessages.length; index += 1) {
		const message = allMessages[index];
		if (message?.type !== "result") continue;
		const status = message.metadata?.status;
		if (status && !TERMINAL_ASK_ACTION_STATES.has(status)) continue;
		if (message.from) latestTerminalResultIdxByActor.set(message.from, index);
		const jobId = String(message.metadata?.jobId ?? "").trim();
		if (jobId) {
			latestTerminalResultIdxByJobId.set(jobId, index);
			if (message.from) latestTerminalResultIdxByActorJob.set(`${message.from}\0${jobId}`, index);
		}
	}

	const supersededReasonById = new Map();
	const supersededOrder = [];
	const markSuperseded = (message, reason) => {
		if (!message?.id || supersededReasonById.has(message.id)) return;
		supersededReasonById.set(message.id, reason);
		supersededOrder.push(message);
	};

	const hasSessionScope = Boolean(options.forSessionId || options.forAttachmentEpoch);
	for (const { index, message } of openEntries) {
		// 1. Rewound branch generation
		if (
			Number.isFinite(message.generation)
			&& Number.isFinite(currentSnapshot.generation)
			&& message.generation < currentSnapshot.generation
		) {
			markSuperseded(message, "generation_rewound");
			continue;
		}
		const isPassiveNotify = message.type === "notify" && message.metadata?.kind !== "analysis_handoff";
		// 2. Retired sender actor
		const senderActor = actorById.get(message.from);
		if (senderActor?.retiredAt && (message.type === "ask" || isPassiveNotify)) {
			markSuperseded(message, "actor_retired");
			continue;
		}
		// 2b. Passive notify strictly superseded by a later terminal result (even if already consumed)
		if (isPassiveNotify) {
			const jobId = String(message.metadata?.jobId ?? "").trim();
			const latestActorResultIdx = message.from ? latestTerminalResultIdxByActor.get(message.from) : undefined;
			const latestJobResultIdx = jobId ? latestTerminalResultIdxByJobId.get(jobId) : undefined;
			if (
				(latestActorResultIdx !== undefined && index < latestActorResultIdx)
				|| (latestJobResultIdx !== undefined && index < latestJobResultIdx)
			) {
				markSuperseded(message, "superseded_by_terminal_result");
				continue;
			}
		}
		// 3. Open ask whose matched action is terminal or followed by a terminal result
		if (message.type === "ask") {
			const matchedAction = findMatchedAskAction(message, actionById, latestActionByJobId);
			if (matchedAction && TERMINAL_ASK_ACTION_STATES.has(matchedAction.status)) {
				markSuperseded(message, "action_terminal");
				continue;
			}
			const jobId = String(message.metadata?.jobId ?? "").trim();
			if (jobId) {
				const latestJobResultIdx = latestTerminalResultIdxByJobId.get(jobId);
				const latestActorJobResultIdx = message.from
					? latestTerminalResultIdxByActorJob.get(`${message.from}\0${jobId}`)
					: undefined;
				if (
					(latestJobResultIdx !== undefined && index < latestJobResultIdx)
					|| (latestActorJobResultIdx !== undefined && index < latestActorJobResultIdx)
				) {
					markSuperseded(message, "job_terminal");
					continue;
				}
			}
			// 5. Cross-epoch delivered non-respondable ask
			if (
				!isRespondableRuntimeAsk(message)
				&& message.status === "delivered"
				&& hasSessionScope
				&& (
					(options.forSessionId && message.sessionId !== options.forSessionId)
					|| (options.forAttachmentEpoch && message.attachmentEpoch !== options.forAttachmentEpoch)
				)
			) {
				markSuperseded(message, "session_closed");
				continue;
			}
		}
	}

	// 4. Multiple surviving open asks for the same (from, jobId) or same (from, request family)
	const latestAskIndexByKey = new Map();
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		const key = askDedupeKey(message);
		if (key) latestAskIndexByKey.set(key, index);
	}
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		const key = askDedupeKey(message);
		if (key && index < latestAskIndexByKey.get(key)) {
			markSuperseded(message, "request_replaced");
		}
	}

	// 5b. Coalesce multiple surviving open passive notify messages from the same actor
	const latestPassiveNotifyIndexByActor = new Map();
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		if (message.type === "notify" && message.metadata?.kind !== "analysis_handoff" && message.from) {
			latestPassiveNotifyIndexByActor.set(message.from, index);
		}
	}
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		if (message.type === "notify" && message.metadata?.kind !== "analysis_handoff" && message.from) {
			const latestIdx = latestPassiveNotifyIndexByActor.get(message.from);
			if (latestIdx !== undefined && index < latestIdx) {
				markSuperseded(message, "coalesced_newer_notify");
			}
		}
	}

	// Live adapter check for surviving open asks with jobId + requestId
	if (typeof options.resolveLiveJob === "function") {
		const liveCache = new Map();
		for (const { message } of openEntries) {
			if (supersededReasonById.has(message.id)) continue;
			if (message.type !== "ask") continue;
			const jobId = String(message.metadata?.jobId ?? "").trim();
			const requestId = String(message.metadata?.requestId ?? "").trim();
			if (!jobId || !requestId) continue;
			const backend = inferRuntimeMessageBackend(message);
			const cacheKey = `${backend ?? ""}\0${jobId}`;
			let check;
			if (liveCache.has(cacheKey)) {
				check = liveCache.get(cacheKey);
			} else {
				try {
					check = await options.resolveLiveJob({ backend, jobId, message });
				} catch {
					check = { checked: false };
				}
				liveCache.set(cacheKey, check);
			}
			if (!check || check.checked !== true) continue;
			if (check.live === false) {
				markSuperseded(message, check.reason ?? "request_gone");
				continue;
			}
			if (Object.hasOwn(check, "job")) {
				const liveJob = check.job;
				const liveRequestId = liveJob?.status === "input_required"
					? String(liveJob.pendingRequest?.id ?? "").trim()
					: "";
				if (!liveJob || liveJob.status !== "input_required" || liveRequestId !== requestId) {
					markSuperseded(message, check.reason ?? "request_gone");
				}
			}
		}
	}

	if (!supersededOrder.length) {
		return { snapshot: currentSnapshot, supersededIds: [], changed: false };
	}

	const settlements = supersededOrder.map((message) => ({
		messageId: message.id,
		status: "superseded",
		details: {
			...(options.actorId ? { actorId: options.actorId } : {}),
			...(options.sessionId ? { sessionId: options.sessionId } : {}),
			...(options.attachmentEpoch ? { attachmentEpoch: options.attachmentEpoch } : {}),
			...(message.metadata?.jobId ? { jobId: message.metadata.jobId } : {}),
			...(message.metadata?.requestId ? { requestId: message.metadata.requestId } : {}),
			reason: supersededReasonById.get(message.id),
		},
	}));
	await settleRuntimeMessages(runtime, settlements);
	const freshSnapshot = await readRuntimeSnapshot(runtime);
	return {
		snapshot: freshSnapshot,
		supersededIds: supersededOrder.map((message) => message.id),
		changed: true,
	};
}

export async function dismissRuntimeMailboxMessages(runtime, messageIds, options = {}) {
	const currentSnapshot = options.snapshot ?? await readRuntimeSnapshot(runtime);
	const ids = Array.isArray(messageIds)
		? [...new Set(messageIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
		: [];
	if (!ids.length) return { snapshot: currentSnapshot, dismissedIds: [] };
	const targetTo = options.to;
	const reason = options.reason ?? "dismissed_by_user";
	const items = [];
	const dismissedIds = [];
	for (const id of ids) {
		const message = findCollectionItem(currentSnapshot.messages, "id", id);
		if (!message || (message.status !== "queued" && message.status !== "delivered")) continue;
		if (targetTo && message.to !== targetTo) continue;
		items.push({
			messageId: message.id,
			status: "superseded",
			details: {
				...(options.actorId ? { actorId: options.actorId } : {}),
				...(options.sessionId ? { sessionId: options.sessionId } : {}),
				...(options.attachmentEpoch ? { attachmentEpoch: options.attachmentEpoch } : {}),
				reason,
			},
		});
		dismissedIds.push(message.id);
	}
	if (!items.length) return { snapshot: currentSnapshot, dismissedIds: [] };
	await settleRuntimeMessages(runtime, items);
	const freshSnapshot = await readRuntimeSnapshot(runtime);
	return { snapshot: freshSnapshot, dismissedIds };
}

// Clear the Leader inbox, not history or live worker requests (unless includeAllAsks).
// Reuse existing superseded events so older readers also honor dismissal; append once.
export async function clearRuntimeMailbox(runtime, options = {}) {
	const details = options && typeof options === "object" ? options : {};
	const reconcileResult = await reconcileStaleRuntimeMailbox(runtime, await readRuntimeSnapshot(runtime), {
		to: RESEARCH_LEADER_ACTOR_ID,
		forSessionId: details.sessionId,
		forAttachmentEpoch: details.attachmentEpoch,
		resolveLiveJob: details.resolveLiveJob,
	});
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		let attachment = null;
		if (details.sessionId || details.requireAttachment) {
			attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, details.sessionId);
			if (!details.sessionId || !attachment || (details.attachmentEpoch && attachment.epoch !== details.attachmentEpoch)) {
				throw new RuntimeAttachmentChangedError(RESEARCH_LEADER_ACTOR_ID);
			}
		}
		const open = unconsumedRuntimeMessages(snapshot, { to: RESEARCH_LEADER_ACTOR_ID });
		const actorById = new Map((snapshot.actors ?? []).map((actor) => [actor.id, actor]));
		const { actionById, latestActionByJobId } = buildActionLookup(snapshot.actions);
		const includeAllAsks = details.includeAllAsks === true;
		const messages = includeAllAsks
			? open
			: open.filter((message) => {
				if (message.type !== "ask") return true;
				if (!isRespondableRuntimeAsk(message)) return true;
				if (actorById.get(message.from)?.retiredAt) return true;
				const matchedAction = findMatchedAskAction(message, actionById, latestActionByJobId);
				if (matchedAction && TERMINAL_ASK_ACTION_STATES.has(matchedAction.status)) return true;
				return false;
			});
		const eventScope = attachment?.epoch ?? details.sessionId ?? "mailbox-clear";
		const events = messages.map((message) => prepareRuntimeEvent(runtime, "message.superseded", {
			messageId: message.id,
			actorId: RESEARCH_LEADER_ACTOR_ID,
			...(details.sessionId ? { sessionId: details.sessionId } : {}),
			...(attachment?.epoch ? { attachmentEpoch: attachment.epoch } : {}),
			reason: details.reason ?? "mailbox_clear",
		}, { id: `message:${message.id}:superseded:${eventScope}` }));
		await writeRuntimeEvents(runtime, events);
		return {
			cleared: messages.length,
			reconciled: reconcileResult.supersededIds.length,
			retainedRequests: open.length - messages.length,
			dismissedIds: [...reconcileResult.supersededIds, ...messages.map((message) => message.id)],
		};
	});
}

export async function consumeRuntimeMessagesForAttachment(runtime, messageIds, details) {
	const ids = [...new Set(messageIds.map((messageId) => validateMessageId(messageId)))];
	validateActorId(details.actorId);
	if (!ids.length) return [];
	const sessionId = String(details.sessionId);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		const attachment = runtimeActorAttachment(snapshot, details.actorId, sessionId);
		if (!attachment || (details.attachmentEpoch && attachment.epoch !== details.attachmentEpoch)) {
			return ids.map((messageId) => ({ messageId, status: "stale_attachment", sessionId, attachmentEpoch: details.attachmentEpoch ?? null }));
		}
		const results = [];
		const events = [];
		for (const messageId of ids) {
			const message = findCollectionItem(snapshot.messages, "id", messageId);
			if (!message || TERMINAL_MESSAGE_STATES.has(message.status)) {
				results.push({ messageId, status: message?.status ?? "missing", sessionId, attachmentEpoch: attachment.epoch ?? null });
				continue;
			}
			const data = { messageId, sessionId, actorId: details.actorId, attachmentEpoch: attachment.epoch ?? null };
			events.push(prepareRuntimeEvent(runtime, "message.consumed", data, {
				id: `message:${messageId}:consumed:${attachment.epoch ?? sessionId}`,
			}));
			results.push({ ...data, status: "consumed" });
		}
		await writeRuntimeEvents(runtime, events);
		return results;
	});
}

export function pendingRuntimeMessages(snapshot, options = {}) {
	return snapshot.messages.filter((message) => {
		if (message.status !== "queued") return false;
		if (options.to && message.to !== options.to) return false;
		if (options.from && message.from !== options.from) return false;
		return true;
	});
}

export function unconsumedRuntimeMessages(snapshot, options = {}) {
	return snapshot.messages.filter((message) => {
		if (message.status !== "queued" && message.status !== "delivered") return false;
		if (options.to && message.to !== options.to) return false;
		if (options.from && message.from !== options.from) return false;
		if (options.forSessionId && message.status === "delivered" && message.sessionId === options.forSessionId) {
			if (!options.forAttachmentEpoch || message.attachmentEpoch === options.forAttachmentEpoch) return false;
		}
		return true;
	});
}

export async function reconcileSubagentRuntimeAsks(runtime, job, options = {}) {
	const jobId = String(job?.id ?? "").trim();
	const actorId = String(job?.actorId ?? "").trim();
	if (!jobId && !(options.matchActorId && actorId)) return [];
	const targetTo = options.to === undefined ? RESEARCH_LEADER_ACTOR_ID : options.to;
	const isNonRespondableInput = job?.status === "input_required"
		&& (job?.pendingRequest?.deliveryMode === "notify" || job?.pendingRequest?.respondable === false);
	const activeRequestId = job?.status === "input_required" && !isNonRespondableInput
		? String(job?.pendingRequest?.id ?? "").trim()
		: "";
	const snapshot = options.snapshot ?? await readRuntimeSnapshot(runtime);
	const items = [];
	const superseded = [];
	for (const message of snapshot.messages) {
		if (
			message.type !== "ask"
			|| (message.status !== "queued" && message.status !== "delivered")
		) continue;
		if (targetTo && message.to !== targetTo) continue;
		const matchesJob = Boolean(jobId && message.metadata?.jobId === jobId);
		const matchesActor = Boolean(options.matchActorId && actorId && message.from === actorId);
		if (!matchesJob && !matchesActor) continue;
		const requestId = String(message.metadata?.requestId ?? message.relatesTo ?? "").trim();
		if (activeRequestId && requestId === activeRequestId) continue;
		const backend = String(job?.backend ?? inferRuntimeMessageBackend(message) ?? "subagent").toLowerCase();
		const reason = options.reason ?? (
			activeRequestId
				? (backend === "codex" ? "codex_request_replaced" : "request_replaced")
				: (backend === "codex" ? `codex_job_${String(job?.status ?? "not_waiting")}` : `subagent_job_${String(job?.status ?? "not_waiting")}`)
		);
		items.push({
			messageId: message.id,
			status: "superseded",
			details: {
				...(jobId ? { jobId } : (message.metadata?.jobId ? { jobId: message.metadata.jobId } : {})),
				requestId: requestId || null,
				reason,
			},
		});
		superseded.push(message.id);
	}
	if (items.length) await settleRuntimeMessages(runtime, items);
	return superseded;
}

export const reconcileCodexRuntimeAsks = reconcileSubagentRuntimeAsks;

export async function requestRuntimeSessionRotation(runtime, input) {
	const fromSessionId = boundedRuntimeText(input.fromSessionId, 200);
	if (!fromSessionId) throw new Error("Runtime Session rotation requires a source Session id");
	const existing = (await readRuntimeSnapshot(runtime)).pendingRotations
		.find((rotation) => rotation.fromSessionId === fromSessionId);
	if (existing) return existing;
	const id = validateMessageId(input.id ?? createEventId("rotation"));
	const data = {
		id,
		fromSessionId,
		fromSessionFile: boundedRuntimeText(input.fromSessionFile, 4000) || null,
		projectRevision: Number.isInteger(input.projectRevision) ? input.projectRevision : 0,
		stateRevision: Number.isInteger(input.stateRevision) ? input.stateRevision : 0,
		projectViewFingerprint: boundedRuntimeText(input.projectViewFingerprint, 160) || null,
		projectViewFreshness: boundedRuntimeText(input.projectViewFreshness, 80) || null,
		reason: boundedRuntimeText(input.reason, 1200) || "manual Runtime rotation",
		activeActionIds: Array.isArray(input.activeActionIds) ? input.activeActionIds.map(String).slice(0, 32) : [],
		openMessageIds: Array.isArray(input.openMessageIds) ? input.openMessageIds.map(String).slice(0, 32) : [],
	};
	await appendRuntimeEvent(runtime, "session.rotation.requested", data, { id: `session-rotation:${id}:requested` });
	return { ...data, status: "pending" };
}

export async function settleRuntimeSessionRotation(runtime, rotationId, status, details = {}) {
	validateMessageId(rotationId);
	if (!ROTATION_STATES.has(status)) throw new Error(`Unsupported Runtime Session rotation state: ${status}`);
	const data = {
		rotationId,
		toSessionId: details.toSessionId ? String(details.toSessionId) : null,
		toSessionFile: boundedRuntimeText(details.toSessionFile, 4000) || null,
		projectRevision: Number.isInteger(details.projectRevision) ? details.projectRevision : null,
		projectViewFingerprint: boundedRuntimeText(details.projectViewFingerprint, 160) || null,
		projectViewFreshness: boundedRuntimeText(details.projectViewFreshness, 80) || null,
		reason: boundedRuntimeText(details.reason, 1200) || null,
	};
	await appendRuntimeEvent(runtime, `session.rotation.${status}`, data, {
		id: `session-rotation:${rotationId}:${status}`,
	});
	return { rotationId, status, ...data };
}

export async function requestRuntimeSessionInheritance(runtime, input) {
	const policy = String(input.policy ?? "");
	if (!SESSION_INHERITANCE_POLICIES.has(policy)) throw new Error(`Unsupported Runtime Session inheritance policy: ${policy}`);
	const fromSessionId = boundedRuntimeText(input.fromSessionId, 200);
	if (!fromSessionId) throw new Error("Runtime Session inheritance request requires a source Session id");
	const snapshot = await readRuntimeSnapshot(runtime);
	const existing = snapshot.pendingInheritanceRequests.find((request) =>
		request.fromSessionId === fromSessionId && request.policy === policy,
	);
	if (existing) return existing;
	const id = validateMessageId(input.id ?? createEventId("inheritance"));
	const data = {
		id,
		policy,
		fromSessionId,
		fromSessionFile: boundedRuntimeText(input.fromSessionFile, 4000) || null,
		reason: boundedRuntimeText(input.reason, 1200) || `${policy} Session replacement`,
		projectRevision: snapshot.revision,
	};
	await appendRuntimeEvent(runtime, "session.inheritance.requested", data, {
		id: `session-inheritance:${id}:requested`,
	});
	return { ...data, status: "pending" };
}

export async function settleRuntimeSessionInheritance(runtime, requestId, status, details = {}) {
	validateMessageId(requestId);
	if (!SESSION_INHERITANCE_STATES.has(status)) throw new Error(`Unsupported Runtime Session inheritance state: ${status}`);
	const data = {
		requestId,
		toSessionId: details.toSessionId ? String(details.toSessionId) : null,
		toSessionFile: boundedRuntimeText(details.toSessionFile, 4000) || null,
		reason: boundedRuntimeText(details.reason, 1200) || null,
	};
	await appendRuntimeEvent(runtime, `session.inheritance.${status}`, data, {
		id: `session-inheritance:${requestId}:${status}`,
	});
	return { requestId, status, ...data };
}

function actionMatchesUpsert(existing, data) {
	if (!existing) return false;
	if (FINAL_ACTION_STATES.has(existing.status)) {
		if (existing.status === data.status && existing.metadata?.externalRuns?.length && data.metadata?.externalRuns?.length) {
			const settled = new Map(data.metadata.externalRuns.filter((run) => FINAL_ACTION_STATES.has(run.status)).map((run) => [run.id, run]));
			const wouldUpdateRun = existing.metadata.externalRuns.some((run) => !FINAL_ACTION_STATES.has(run.status) && settled.has(run.id));
			if (wouldUpdateRun) return false;
		}
		return true;
	}
	if (existing.status === "outcome_unknown" && !FINAL_ACTION_STATES.has(data.status)) {
		return true;
	}
	return (
		existing.kind === data.kind
		&& (existing.actorId ?? null) === data.actorId
		&& existing.status === data.status
		&& (existing.label ?? null) === data.label
		&& (existing.externalId ?? null) === data.externalId
		&& existing.projectRevision === data.projectRevision
		&& existing.trackRef === data.trackRef
		&& existing.trackLabel === data.trackLabel
		&& (existing.workstreamId ?? undefined) === (data.workstreamId ?? undefined)
		&& deepEqualRuntimeValue(existing.metadata ?? {}, stripUndefinedProperties(data.metadata))
	);
}

export async function upsertRuntimeAction(runtime, action) {
	if (!action?.id) throw new Error("Runtime Action id is required");
	const snapshot = await readRuntimeSnapshot(runtime);
	const track = runtimeResearchTrack(snapshot);
	const rawWorkstreamId = action.workstreamId ?? action.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	const id = String(action.id);
	const existing = findCollectionItem(snapshot.actions, "id", id);
	const data = {
		id,
		kind: action.kind ?? "delegation",
		actorId: action.actorId ?? null,
		status: action.status ?? "queued",
		label: action.label ? boundedRuntimeText(action.label, 240) : null,
		externalId: action.externalId ?? null,
		metadata: {
			...action.metadata,
			...(workstreamId ? { workstreamId } : {}),
			generation: existing?.metadata?.generation ?? snapshot.generation,
		},
		projectRevision: Number.isInteger(action.projectRevision) ? action.projectRevision : snapshot.revision,
		trackRef: action.trackRef ?? track.ref,
		trackLabel: action.trackLabel ?? track.label,
		...(workstreamId ? { workstreamId } : {}),
	};
	if (!runtime.legacySealed && snapshot.lifecycle !== "archived" && actionMatchesUpsert(existing, data)) {
		return data;
	}
	await appendRuntimeEvent(runtime, "action.upsert", data, {
		id: `action:${data.id}:${data.status}:${shortHash(JSON.stringify(data), 12)}`,
	});
	return data;
}

export function runtimeActorRetired(actor) { return Boolean(actor?.retiredAt); }

export function resolveRuntimeActor(snapshot, rawTarget) {
	const target = String(rawTarget ?? "").trim().replace(/^@/, "").toLowerCase();
	if (!target) throw new Error("An Actor target is required");
	if (target === "leader" || target === "pi") return snapshot.actors.find((actor) => actor.id === RESEARCH_LEADER_ACTOR_ID);
	if (target === "me") return snapshot.actors.find((actor) => actor.id === USER_ACTOR_ID);
	const matches = snapshot.actors.filter((actor) => {
		if (actor.id.toLowerCase() === target) return true;
		if (runtimeActorRetired(actor)) return false;
		if (runtimeActorTarget(actor).toLowerCase() === target) return true;
		if (String(actor.label ?? "").toLowerCase() === target) return true;
		const jobId = String(actor.metadata?.latestJobId ?? "").toLowerCase();
		const backend = runtimeActorBackend(actor);
		return backend && target.startsWith(`${backend}:`) && jobId.endsWith(target.slice(backend.length + 1));
	});
	if (matches.length === 1) return matches[0];
	if (matches.length > 1) throw new Error(`Actor target @${target} is ambiguous; use the full Actor id from /actors`);
	throw new Error(`Unknown Actor @${target}; use /actors to inspect available targets`);
}

export function runtimeMessageText(message, actors = []) {
	return runtimeDirectedMessageCard(message, actors);
}

export async function registerSubagentRuntimeJob(runtime, job) {
	if ((job.branchId ?? null) !== (runtime.branchId ?? null)
		|| (job.projectKey && job.projectKey !== runtime.projectKey)) {
		throw new Error("Subagent job belongs to another research branch");
	}
	const snapshot = await readRuntimeSnapshot(runtime);
	const currentTrack = runtimeResearchTrack(snapshot);
	const trackRef = job.researchTrackRef ?? currentTrack.ref;
	const trackLabel = job.researchTrackLabel ?? currentTrack.label;
	const backend = String(job.backend ?? "codex").toLowerCase();
	const role = String(job.role ?? job.mode ?? "general").toLowerCase();
	const thinking = job.thinking ?? job.reasoningEffort ?? null;
	const actorId = job.actorId ?? subagentActorId({ ...job, jobId: job.id, backend, role });
	await ensureRuntimeActor(runtime, {
		id: actorId,
		kind: "subagent",
		label: job.mission ? `${backend} · ${job.mission}` : `${backend} · ${String(job.id).slice(-8)}`,
		provider: backend,
		backend,
		role,
		model: job.model ?? null,
		thinking,
		metadata: {
			backend,
			cwd: job.cwd ?? null,
			workspaceKey: job.workspaceKey ?? null,
			branchId: job.branchId ?? null,
			activityPath: job.activityPath ?? null,
			residency: job.residency ?? null,
			nativeTerminal: job.nativeTerminal ?? null,
			mission: job.mission ?? null,
			missionKey: job.missionKey ?? null,
			role,
			mode: job.mode ?? role,
			model: job.model,
			thinking,
			writeScope: Array.isArray(job.writeScope) ? job.writeScope : null,
			backendSessionId: job.backendSessionId ?? job.threadId ?? job.conversationId ?? job.sessionId ?? null,
			threadId: job.threadId ?? null,
			latestJobId: job.id,
			researchTrackRef: trackRef,
			researchTrackLabel: trackLabel,
		},
	});
	const rawWorkstreamId = job.workstreamId ?? job.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	await upsertRuntimeAction(runtime, {
		id: job.actionId ?? `action:${job.id}`,
		kind: "subagent",
		actorId,
		status: job.status,
		label: boundedRuntimeText(job.mission ?? `${role} ${String(job.id).slice(-8)}`, 240),
		externalId: job.id,
		metadata: {
			backend,
			cwd: job.cwd ?? null,
			workspaceKey: job.workspaceKey ?? null,
			branchId: job.branchId ?? null,
			activityPath: job.activityPath ?? null,
			residency: job.residency ?? null,
			nativeTerminal: job.nativeTerminal ?? null,
			turn: job.turn ?? null,
			role,
			writeScope: Array.isArray(job.writeScope) ? job.writeScope : null,
			stalled: Boolean(job.stalled),
			stallReason: job.stallReason ? conciseRuntimeField(job.stallReason, 400) : null,
			threadId: job.threadId ?? null,
			backendSessionId: job.backendSessionId ?? job.threadId ?? job.conversationId ?? job.sessionId ?? null,
			...(job.contextUsage ? {contextUsage:job.contextUsage} : {}),
			...(job.result?.usage ? {usage:job.result.usage} : {}),
			mode: job.mode ?? role,
			model: job.model,
			thinking,
			progress: conciseRuntimeField(job.progress, 1_000),
			outcome: job.result?.outcome ?? null,
			goalSatisfied: job.result?.goal_satisfied ?? null,
			externalRuns: (job.externalRuns ?? []).map((run) => ({ id: run.id, status: run.status, target: run.target, externalId: run.externalId, resources: run.resources })),
			summary: conciseRuntimeField(job.result?.summary ?? job.result?.working_synthesis ?? job.result?.shared_understanding, 1_200),
			resultRef: `subagent:${job.id}`,
			resultPath: job.resultPath ?? null,
			...(workstreamId ? { workstreamId } : {}),
		},
		projectRevision: Number.isInteger(job.projectRevision) ? job.projectRevision : snapshot.revision,
		trackRef,
		trackLabel,
		...(workstreamId ? { workstreamId } : {}),
	});
	return actorId;
}

export async function registerCodexRuntimeJob(runtime, job) {
	return await registerSubagentRuntimeJob(runtime, {
		...job,
		backend: "codex",
		role: job.role ?? job.mode,
		thinking: job.thinking ?? job.reasoningEffort,
	});
}

export async function recordSubagentRuntimeEvent(runtime, job, options = {}) {
	const actorId = await registerSubagentRuntimeJob(runtime, job);
	// Always reconcile prior open asks when leaving input_required or replacing a pendingRequest.
	if (job.status !== "input_required" || job.pendingRequest) {
		await reconcileSubagentRuntimeAsks(runtime, { ...job, actorId }, {
			reason: options.reason ?? (job.cancelledByShutdown ? "session_closed" : undefined),
		});
	}
	if (options.suppressMailboxResult === true) return null;
	// User-started discussions still update visible status/history, but must not
	// enqueue a Leader result or input request merely because the turn settled.
	if (job.reportToLeader === false) return null;
	const turnSuffix = Number.isInteger(job.turn) ? `:turn-${job.turn}` : "";
	const isStall = job.status === "running" && job.stalled === true;
	const eventKey = job.status === "input_required"
		? `request:${job.pendingRequest?.id ?? `turn-${job.turn ?? "current"}`}`
		: ["completed", "failed", "cancelled", "outcome_unknown"].includes(job.status)
			? `terminal:${job.status}${turnSuffix}`
			: isStall
				? `stall${turnSuffix}`
				: null;
	if (!eventKey) return null;
	const backend = String(job.backend ?? "codex").toLowerCase();
	const messageId = `msg-${backend}-${shortHash(`${job.id}:${eventKey}`, 24)}`;
	const modelCard = subagentModelCard(job, { messageId });
	const rawWorkstreamId = job.workstreamId ?? job.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	const actionId = job.actionId ?? `action:${job.id}`;
	const isNonRespondableInput = job.status === "input_required"
		&& (job.pendingRequest?.deliveryMode === "notify" || job.pendingRequest?.respondable === false);
	if (isNonRespondableInput) {
		return await createRuntimeMessage(runtime, {
			id: messageId,
			type: "notify",
			from: actorId,
			to: RESEARCH_LEADER_ACTOR_ID,
			body: modelCard,
			relatesTo: actionId,
			metadata: {
				backend,
				jobId: job.id,
				actionId,
				status: job.status,
				stalled: false,
				kind: "native_blocked",
				respondable: false,
				requestId: null,
				requestKind: job.pendingRequest?.kind ?? "native_blocked",
				secret: job.pendingRequest?.secret === true,
				modelCardVersion: 1,
				resultRef: `subagent:${job.id}`,
				...(workstreamId ? { workstreamId } : {}),
			},
			projectRevision: job.projectRevision,
			trackRef: job.researchTrackRef,
			...(workstreamId ? { workstreamId } : {}),
		});
	}
	return await createRuntimeMessage(runtime, {
		id: messageId,
		type: job.status === "input_required" ? "ask" : isStall ? "notify" : "result",
		from: actorId,
		to: RESEARCH_LEADER_ACTOR_ID,
		body: modelCard,
		relatesTo: job.pendingRequest?.id ?? actionId,
		metadata: {
			backend,
			jobId: job.id,
			actionId,
			status: job.status,
			stalled: isStall,
			requestId: job.pendingRequest?.id ?? null,
			requestKind: job.pendingRequest?.kind ?? null,
			...(typeof job.pendingRequest?.respondable === "boolean" ? { respondable: job.pendingRequest.respondable } : {}),
			secret: job.pendingRequest?.secret === true,
			modelCardVersion: 1,
			resultRef: `subagent:${job.id}`,
			...(workstreamId ? { workstreamId } : {}),
		},
		projectRevision: job.projectRevision,
		trackRef: job.researchTrackRef,
		...(workstreamId ? { workstreamId } : {}),
	});
}

export async function recordCodexRuntimeEvent(runtime, job, options = {}) {
	return await recordSubagentRuntimeEvent(runtime, {
		...job,
		backend: "codex",
		role: job.role ?? job.mode,
		thinking: job.thinking ?? job.reasoningEffort,
	}, options);
}

// A synchronous tool result is already a model delivery. Mark that exact turn
// consumed for the current attachment so the mailbox does not repeat it later.
export async function acknowledgeDirectSubagentTerminalResult({ runtime, job, sessionId, attachmentEpoch }) {
	if (!["completed", "failed", "cancelled", "outcome_unknown"].includes(job.status)) return null;
	await reconcileSubagentRuntimeAsks(runtime, job);
	const message = await recordSubagentRuntimeEvent(runtime, job);
	if (!message) return null;
	return (await consumeRuntimeMessagesForAttachment(runtime, [message.id], {
		sessionId, actorId: RESEARCH_LEADER_ACTOR_ID, attachmentEpoch,
	}))[0];
}

export async function withResearchBranchMutation(runtime, options, operation) {
	if (!runtime.branchId) throw new Error("This operation requires an independent research branch; legacy Runtime is unchanged");
	await mkdir(runtime.scopeDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		if ((await readRuntimeSnapshot(runtime)).lifecycle !== "archived") await repairRuntimeLedgerTail(runtime);
		const events = await readRuntimeEvents(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		if (options.sessionId) {
			const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, options.sessionId);
			if (!attachment || (options.attachmentEpoch && options.attachmentEpoch !== attachment.epoch)) throw new RuntimeAttachmentChangedError(RESEARCH_LEADER_ACTOR_ID);
		} else if (options.authority !== "user") throw new Error("Explicit user authority or the current Leader attachment is required");
		if (options.expectedRevision !== undefined && options.expectedRevision !== snapshot.revision) throw new Error("Research branch revision changed; refresh before applying the operation");
		if (options.quiescent || !options.sessionId) assertResearchBranchQuiescent(snapshot, { detached: options.detached });
		return await operation({ snapshot, events, append: async (type, data, id) => {
			const event = prepareRuntimeEvent(runtime, type, data, { id });
			await writeRuntimeEvent(runtime, event);
			return event;
		} });
	}, options);
}

export function assertResearchBranchQuiescent(snapshot, { detached = false } = {}) {
	const live = new Set(["queued", "starting", "running", "input_required", "cancelling", "outcome_unknown"]);
	if (snapshot.activeActivations.length || snapshot.actions.some(action => live.has(action.status)
		|| (action.metadata?.externalRuns ?? []).some(run => !["completed", "failed", "cancelled"].includes(run.status)))) {
		throw new Error("Research branch has active or unresolved work; settle it before this operation");
	}
	if (detached && snapshot.attachments.length) throw new Error("Research branch still has attached Sessions; close or detach them first");
}
