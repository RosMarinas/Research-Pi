import { frontierChange } from "./research-frontier.mjs";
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
import { researchPiStateRoot } from "./runtime-paths.mjs";
import { createResearchBranchBinding, readResearchBranchBinding, researchBranchContext } from "./research-branches.mjs";
export { listResearchBranches } from "./research-branches.mjs";
import { normalizeWorkstreamId } from "./research-workstreams.mjs";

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
export const TERMINAL_MESSAGE_STATES = new Set(["consumed", "superseded"]);
const FINAL_ACTION_STATES = new Set(["completed", "failed", "cancelled"]);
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
	"frontier.changed",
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

export function now() {
	return new Date().toISOString();
}

export function shortHash(value, length = 24) {
	return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function validateActorId(actorId) {
	if (!ACTOR_ID_PATTERN.test(String(actorId ?? ""))) throw new Error(`Invalid Runtime actor id: ${actorId}`);
	return actorId;
}

export function validateMessageId(messageId) {
	if (!MESSAGE_ID_PATTERN.test(String(messageId ?? ""))) throw new Error(`Invalid Runtime message id: ${messageId}`);
	return messageId;
}

export function createEventId(prefix) {
	return `${prefix}-${Date.now().toString(36)}-${randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

export function createMessageId() {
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

export async function withRuntimeLedgerLock(runtime, operation, options = {}) {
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

export async function repairRuntimeLedgerTail(runtime) {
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

export function prepareRuntimeEvent(runtime, eventType, data = {}, options = {}) {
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

export async function writeRuntimeEvent(runtime, event) {
	await appendFile(runtime.ledgerPath, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
	await updateBranchLifecycleAfterWrite(runtime, [event]);
}

export async function writeRuntimeEvents(runtime, events) {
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
export const cachedRuntimeSnapshots = createRuntimeLedgerCache(loadRuntimeSnapshot);
const runtimeSnapshots = new WeakMap();
export const snapshotSeenIds = new WeakMap();
const snapshotCursors = new Map();
let retainedCursorBytes = 0;

export function findCollectionItem(array, keyField, key) {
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

export async function findRuntimeEventById(runtime, eventId) {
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
	let frontierEvents = baseState?.frontierEvents ?? [];
	let frontierCopied = false;
	function frontier(event, entry) {
		if (!frontierCopied) { frontierEvents = frontierEvents.slice(); frontierCopied = true; }
		frontierEvents.push({ ...entry, at:event.at, eventId:event.id });
	}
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
				frontierEvents = research.frontierEvents ?? [];
				frontierCopied = false;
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
			case "frontier.changed": frontier(event, data); break;
			case "action.upsert": {
				const current = actions.get(data.id) ?? {};
				if (!current.id && data.probe?.probeRef && (data.metadata?.generation ?? 0) === generation) {
					frontier(event,{kind:"probe",probe:data.probe,trackRef:data.trackRef,workspaceKey:data.metadata.workspaceKey,label:data.probe.question});
				}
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
				if (event.type==="evidence.recorded" && data.frontierRef && !current.frontierRef) {
					frontier(event,{kind:"evidence",ref:data.frontierRef,evidenceId:data.id,label:data.question,
						workspaceKey:data.source?.workspaceKey,trackRef:data.trackRef});
				}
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
		frontierEvents,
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

export function runtimeTrackLabel(snapshot, trackRef) {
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

export function boundedRuntimeText(value, max) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	if (text.length > max) {
		throw new Error(`Runtime field is ${text.length} characters. Rewrite the complete field in at most ${max} characters; Research Pi will not cut it.`);
	}
	return text;
}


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
		...(!existing && action.probe ? {probe:action.probe} : {}),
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

export * from "./research-runtime-mailbox.mjs";
export * from "./research-runtime-records.mjs";

export async function changeResearchFrontier(runtime, input, source, entries = []) {
	return withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, source, async ({snapshot}) => {
		const track = resolveRuntimeResearchTrack(snapshot, input.trackRef);
		if (track.status === "retired") throw Error("This research route is retired");
		const change = frontierChange(snapshot, runtime, input, source, track.trackRef, entries);
		await writeRuntimeEvent(runtime, prepareRuntimeEvent(runtime,"frontier.changed",change));
		return change;
	});
}
