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
	removeResearchSnapshotFile,
	SNAPSHOT_STORAGE_VERSION,
	writeResearchSnapshotFile,
} from "./research-ledger-storage.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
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
const ROTATION_STATES = new Set(["completed", "cancelled"]);
const SESSION_INHERITANCE_POLICIES = new Set(["project", "clean", "analysis"]);
const SESSION_INHERITANCE_STATES = new Set(["applied", "cancelled"]);
const MAX_MESSAGE_LENGTH = 16_000;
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

async function withRuntimeLedgerLock(runtime, operation, options = {}) {
	return await withOwnerFileLock(`${runtime.ledgerPath}.lock`, async () => {
		if (runtime.legacySealed) throw new Error("This legacy Runtime was migrated and is read-only; reopen the workspace on its research branch");
		if (runtime.branchId && !options.allowArchived && (await readRuntimeSnapshot(runtime)).lifecycle === "archived") {
			throw new Error("This research branch is archived and read-only. Use pi branch restore before writing.");
		}
		return await operation();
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
}

export async function appendRuntimeEvent(runtime, eventType, data = {}, options = {}) {
	const event = prepareRuntimeEvent(runtime, eventType, data, options);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		if (options.id) {
			const current = (await readRuntimeEvents(runtime)).find((candidate) => candidate.id === event.id);
			if (current) return current;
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
		const events = await readRuntimeEvents(runtime);
		const existing = events.find((candidate) => candidate.id === event.id);
		if (existing) return { status: "existing", event: existing, revision: runtimeRevisionFromEvents(events) };
		const revision = runtimeRevisionFromEvents(events);
		if (options.expectedAttachment) {
			const expected = options.expectedAttachment;
			const attachment = runtimeActorAttachmentFromEvents(events, expected.actorId);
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

const SNAPSHOT_DELTA_EVENT_THRESHOLD = 100;
const SNAPSHOT_DELTA_BYTE_THRESHOLD = 131_072; // 128 KiB
const cachedRuntimeEvents = createRuntimeLedgerCache(loadRuntimeEvents);
const cachedRuntimeSnapshots = createRuntimeLedgerCache(loadRuntimeSnapshot);
const runtimeSnapshots = new WeakMap();

export async function readRuntimeEvents(runtime) {
	return await cachedRuntimeEvents(runtime);
}

function parseRuntimeEventBuffer(buffer, runtime, seen) {
	const events = [];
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
		) {
			seen.add(event.id);
			events.push(event);
		}
		pos = hasNewline ? nl + 1 : buffer.length;
		consumedBytes = pos;
	}
	return { events, consumedBytes };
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

async function loadRuntimeSnapshot(runtime) {
	let fileStat;
	try {
		fileStat = await stat(runtime.ledgerPath);
	} catch (error) {
		if (error?.code === "ENOENT") {
			await removeResearchSnapshotFile(runtime);
			return projectRuntimeEvents(runtime, []);
		}
		throw error;
	}

	const snapResult = await readResearchSnapshotFile(runtime);
	const snap = snapResult.snapshot;
	const snapshotMatchesEnvelope = Boolean(
		snap
		&& snap.state.projectKey === runtime.projectKey
		&& (snap.state.branchId ?? null) === (runtime.branchId ?? null),
	);

	if (snapResult.status === "ok" && snapshotMatchesEnvelope && snap.ino === fileStat.ino && snap.byteOffset <= fileStat.size) {
		let range;
		try {
			range = await readResearchLedgerRange(runtime.ledgerPath, snap.byteOffset, snap.ino);
		} catch (error) {
			if (error?.code === "ENOENT") {
				await removeResearchSnapshotFile(runtime);
				return projectRuntimeEvents(runtime, []);
			}
			throw error;
		}
		if (range.status === "ok") {
			const seen = new Set(Array.isArray(snap.seenEventIds) ? snap.seenEventIds : []);
			const { events: deltaEvents, consumedBytes } = parseRuntimeEventBuffer(range.buffer, runtime, seen);
			const nextState = projectRuntimeEvents(runtime, deltaEvents, snap.state);
			if (deltaEvents.length >= SNAPSHOT_DELTA_EVENT_THRESHOLD || consumedBytes >= SNAPSHOT_DELTA_BYTE_THRESHOLD) {
				await writeResearchSnapshotFile(runtime, {
					version: SNAPSHOT_STORAGE_VERSION,
					ino: range.ino,
					byteOffset: snap.byteOffset + consumedBytes,
					revision: nextState.revision,
					seenEventIds: [...seen],
					state: nextState,
				});
			}
			return nextState;
		}
	}

	const storage = await readResearchLedgerText(runtime, { metadata: true });
	const seen = new Set();
	const { events, consumedBytes } = parseRuntimeEventBuffer(Buffer.from(storage.text, "utf8"), runtime, seen);
	const state = projectRuntimeEvents(runtime, events);
	if (storage.archivePath) {
		Object.defineProperty(state, "archivePath", { value: storage.archivePath });
	} else if (events.length >= SNAPSHOT_DELTA_EVENT_THRESHOLD || consumedBytes >= SNAPSHOT_DELTA_BYTE_THRESHOLD) {
		const currentStat = await stat(runtime.ledgerPath).catch(() => null);
		if (currentStat && currentStat.ino === fileStat.ino && consumedBytes <= currentStat.size) {
			await writeResearchSnapshotFile(runtime, {
				version: SNAPSHOT_STORAGE_VERSION,
				ino: currentStat.ino,
				byteOffset: consumedBytes,
				revision: state.revision,
				seenEventIds: [...seen],
				state,
			});
		}
	} else if (snapResult.status === "corrupt" || snapshotMatchesEnvelope) {
		// Rewound or replaced ledger fell below snapshot threshold; clear stale sidecar.
		await removeResearchSnapshotFile(runtime);
	}
	return state;
}

// Snapshots and events are read-only, shared for an unchanged ledger version.
export async function readRuntimeSnapshot(runtime) {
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

export function projectRuntimeEvents(runtime, events, baseState = null) {
	const actors = new Map((baseState?.actors ?? []).map((item) => [item.id, item]));
	const attachments = new Map((baseState?.attachments ?? []).map((item) => [item.actorId, item]));
	const messages = new Map((baseState?.messages ?? []).map((item) => [item.id, item]));
	const actions = new Map((baseState?.actions ?? []).map((item) => [item.id, item]));
	const evidence = new Map((baseState?.evidence ?? []).map((item) => [item.id, item]));
	const transitions = [...(baseState?.transitions ?? [])];
	const handoffs = new Map((baseState?.handoffs ?? []).map((item) => [item.id, item]));
	const rotations = new Map((baseState?.rotations ?? []).map((item) => [item.id, item]));
	const inheritanceRequests = new Map((baseState?.inheritanceRequests ?? []).map((item) => [item.id, item]));
	const activations = new Map((baseState?.activations ?? []).map((item) => [item.id, item]));
	const workstreams = new Map((baseState?.workstreams ?? []).map((item) => [item.id, item]));
	const rejectedStates = [...(baseState?.rejectedStates ?? [])];
	let projectState = baseState?.projectState ?? null;
	let projectBrief = baseState?.projectBrief ?? null;
	let revision = baseState?.revision ?? 0;
	let generation = baseState?.generation ?? 0;
	let lifecycle = baseState?.lifecycle ?? "active";
	let headCheckpoint = baseState?.headCheckpoint ?? null;
	let forkedFrom = baseState?.forkedFrom ?? null;
	let legacyMigration = baseState?.legacyMigration ?? null;
	const checkpoints = [...(baseState?.checkpoints ?? [])];
	const baseEventCount = baseState?.ledgerEventCount ?? 0;
	for (const event of events) {
		const data = event.data ?? {};
		revision = nextRuntimeRevision(revision, event);
		switch (event.type) {
			case "branch.legacy.migrated": legacyMigration = data; break;
			case "branch.archived": lifecycle = "archived"; break;
			case "branch.restored": lifecycle = "active"; break;
			case "branch.checkpoint":
				checkpoints.push({ ...data, eventId: event.id, at: event.at });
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
				transitions.splice(0, transitions.length, ...research.transitions);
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
				attachments.delete(data.actorId);
				break;
			}
			case "actor.attached":
				attachments.set(data.actorId, { ...data, attachedAt: event.at });
				break;
			case "actor.detached": {
				const current = attachments.get(data.actorId);
				if (
					current?.sessionId === data.sessionId
					&& (!data.attachmentEpoch || !current.epoch || current.epoch === data.attachmentEpoch)
				) attachments.delete(data.actorId);
				break;
			}
			case "message.queued":
				messages.set(data.id, { ...data, status: "queued", queuedAt: event.at });
				break;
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
			case "actor.activation.started":
				activations.set(data.id, { ...data, status: "active", startedAt: event.at });
				break;
			case "actor.activation.settled": {
				const current = activations.get(data.activationId);
				if (current) activations.set(data.activationId, { ...current, ...data, id: data.activationId, status: "settled", settledAt: event.at });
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
				rejectedStates.push({ ...data, rejectedAt: event.at });
				break;
			case "research.transition.recorded":
				transitions.push({ ...data, recordedAt: event.at, revision });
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
	const rotationList = [...rotations.values()];
	const inheritanceRequestList = [...inheritanceRequests.values()];
	const activationList = [...activations.values()];
	return {
		projectKey: runtime.projectKey,
		branchId: runtime.branchId ?? null,
		branchName: runtime.branchName ?? null,
		lifecycle, generation, checkpoints, headCheckpoint, forkedFrom, legacyMigration,
		workspaceKey: runtime.workspaceKey,
		workspaceRoot: runtime.workspaceRoot,
		actors: [...actors.values()],
		attachments: [...attachments.values()],
		messages: [...messages.values()],
		actions: [...actions.values()],
		evidence: [...evidence.values()],
		transitions,
		handoffs: [...handoffs.values()],
		activeTransition: transitions.at(-1) ?? null,
		rejectedStates,
		rotations: rotationList,
		pendingRotations: rotationList.filter((rotation) => rotation.status === "pending"),
		inheritanceRequests: inheritanceRequestList,
		pendingInheritanceRequests: inheritanceRequestList.filter((request) => request.status === "pending"),
		activations: activationList,
		activeActivations: activationList.filter((activation) => activation.status === "active"),
		workstreams: [...workstreams.values()],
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
	const current = snapshot.actors.find((candidate) => candidate.id === actor.id);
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
		const existing = snapshot.activations.find((activation) => activation.id === id);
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

function conciseRuntimeField(value, max) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text && text.length <= max ? text : null;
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
			const event = prepareRuntimeEvent(runtime, "evidence.recorded", {
				...record, projectKey: runtime.projectKey, branchId: runtime.branchId,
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

export async function recordRuntimeHandoff(runtime, input) {
	const snapshot = await readRuntimeSnapshot(runtime);
	const resolvedTrack = resolveRuntimeResearchTrack(snapshot, input.trackRef);
	const id = validateMessageId(input.id ?? createEventId("handoff"));
	const workstreamId = input.workstreamId ? normalizeWorkstreamId(input.workstreamId, null) : null;
	const data = {
		id,
		kind: boundedRuntimeText(input.kind, 80) || "leader-task",
		task: boundedRuntimeText(input.task, 1600),
		summary: boundedRuntimeBlock(input.summary, 6000),
		sessionId: boundedRuntimeText(input.sessionId, 200) || null,
		actorId: boundedRuntimeText(input.actorId, 200) || RESEARCH_LEADER_ACTOR_ID,
		toolNames: Array.isArray(input.toolNames)
			? input.toolNames.map((item) => boundedRuntimeText(item, 120)).filter(Boolean).slice(0, 24)
			: [],
		git: input.git ? {
			branch: boundedRuntimeText(input.git.branch, 300) || null,
			commit: boundedRuntimeText(input.git.commit, 160) || null,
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
		const existing = (await readRuntimeEvents(runtime)).find((candidate) => candidate.id === eventId);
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
		const existing = (await readRuntimeEvents(runtime)).find((candidate) => candidate.id === eventId);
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
	if (body.length > MAX_MESSAGE_LENGTH) throw new Error(`Runtime message body must be at most ${MAX_MESSAGE_LENGTH} characters`);
	const snapshot = await readRuntimeSnapshot(runtime);
	if (runtimeActorRetired(snapshot.actors.find((actor) => actor.id === to))) throw new Error("Actor is retired; start a new Actor");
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
	const existing = snapshot.messages.find((candidate) => candidate.id === id);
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

// Clear the Leader inbox, not history or worker requests. Reuse existing
// superseded events so older readers also honor dismissal; append once.
export async function clearRuntimeMailbox(runtime, details) {
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, details.sessionId);
		if (!details.sessionId || !attachment || (details.attachmentEpoch && attachment.epoch !== details.attachmentEpoch)) {
			throw new RuntimeAttachmentChangedError(RESEARCH_LEADER_ACTOR_ID);
		}
		const open = unconsumedRuntimeMessages(snapshot, { to: RESEARCH_LEADER_ACTOR_ID });
		const messages = open.filter((message) => message.type !== "ask");
		const events = messages.map((message) => prepareRuntimeEvent(runtime, "message.superseded", {
			messageId: message.id, actorId: RESEARCH_LEADER_ACTOR_ID, sessionId: details.sessionId,
			attachmentEpoch: attachment.epoch, reason: "mailbox_clear",
		}, { id: `message:${message.id}:superseded:${attachment.epoch}` }));
		if (events.length) await appendFile(runtime.ledgerPath, events.map((event) => JSON.stringify(event)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
		return { cleared: messages.length, retainedRequests: open.length - messages.length };
	});
}

export async function consumeRuntimeMessagesForAttachment(runtime, messageIds, details) {
	const ids = [...new Set(messageIds.map((messageId) => validateMessageId(messageId)))];
	validateActorId(details.actorId);
	const sessionId = String(details.sessionId);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		const attachment = runtimeActorAttachment(snapshot, details.actorId, sessionId);
		if (!attachment || (details.attachmentEpoch && attachment.epoch !== details.attachmentEpoch)) {
			return ids.map((messageId) => ({ messageId, status: "stale_attachment", sessionId, attachmentEpoch: details.attachmentEpoch ?? null }));
		}
		const messages = new Map(snapshot.messages.map((message) => [message.id, message]));
		const results = [];
		for (const messageId of ids) {
			const message = messages.get(messageId);
			if (!message || TERMINAL_MESSAGE_STATES.has(message.status)) {
				results.push({ messageId, status: message?.status ?? "missing", sessionId, attachmentEpoch: attachment.epoch ?? null });
				continue;
			}
			const data = { messageId, sessionId, actorId: details.actorId, attachmentEpoch: attachment.epoch ?? null };
			await writeRuntimeEvent(runtime, prepareRuntimeEvent(runtime, "message.consumed", data, {
				id: `message:${messageId}:consumed:${attachment.epoch ?? sessionId}`,
			}));
			results.push({ ...data, status: "consumed" });
		}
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

export async function reconcileCodexRuntimeAsks(runtime, job) {
	const jobId = String(job?.id ?? "");
	if (!jobId) return [];
	const activeRequestId = job.status === "input_required" ? String(job.pendingRequest?.id ?? "") : "";
	const snapshot = await readRuntimeSnapshot(runtime);
	const superseded = [];
	for (const message of snapshot.messages) {
		if (
			message.type !== "ask"
			|| message.metadata?.jobId !== jobId
			|| (message.status !== "queued" && message.status !== "delivered")
		) continue;
		const requestId = String(message.metadata?.requestId ?? message.relatesTo ?? "");
		if (activeRequestId && requestId === activeRequestId) continue;
		await settleRuntimeMessage(runtime, message.id, "superseded", {
			jobId,
			requestId: requestId || null,
			reason: activeRequestId ? "codex_request_replaced" : `codex_job_${String(job.status ?? "not_waiting")}`,
		});
		superseded.push(message.id);
	}
	return superseded;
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

export async function upsertRuntimeAction(runtime, action) {
	if (!action?.id) throw new Error("Runtime Action id is required");
	const snapshot = await readRuntimeSnapshot(runtime);
	const track = runtimeResearchTrack(snapshot);
	const rawWorkstreamId = action.workstreamId ?? action.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	const data = {
		id: String(action.id),
		kind: action.kind ?? "delegation",
		actorId: action.actorId ?? null,
		status: action.status ?? "queued",
		label: action.label ? boundedRuntimeText(action.label, 240) : null,
		externalId: action.externalId ?? null,
		metadata: {
			...action.metadata,
			...(workstreamId ? { workstreamId } : {}),
			generation: snapshot.actions.find(item => item.id === action.id)?.metadata?.generation ?? snapshot.generation,
		},
		projectRevision: Number.isInteger(action.projectRevision) ? action.projectRevision : snapshot.revision,
		trackRef: action.trackRef ?? track.ref,
		trackLabel: action.trackLabel ?? track.label,
		...(workstreamId ? { workstreamId } : {}),
	};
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

export async function recordSubagentRuntimeEvent(runtime, job) {
	const actorId = await registerSubagentRuntimeJob(runtime, job);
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
	return await createRuntimeMessage(runtime, {
		id: messageId,
		type: job.status === "input_required" ? "ask" : isStall ? "notify" : "result",
		from: actorId,
		to: RESEARCH_LEADER_ACTOR_ID,
		body: modelCard,
		relatesTo: job.pendingRequest?.id ?? job.actionId ?? `action:${job.id}`,
		metadata: {
			backend,
			jobId: job.id,
			status: job.status,
			stalled: isStall,
			requestId: job.pendingRequest?.id ?? null,
			requestKind: job.pendingRequest?.kind ?? null,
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

export async function recordCodexRuntimeEvent(runtime, job) {
	return await recordSubagentRuntimeEvent(runtime, {
		...job,
		backend: "codex",
		role: job.role ?? job.mode,
		thinking: job.thinking ?? job.reasoningEffort,
	});
}

// A synchronous tool result is already a model delivery. Mark that exact turn
// consumed for the current attachment so the mailbox does not repeat it later.
export async function acknowledgeDirectSubagentTerminalResult({ runtime, job, sessionId, attachmentEpoch }) {
	if (!["completed", "failed", "cancelled", "outcome_unknown"].includes(job.status)) return null;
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
