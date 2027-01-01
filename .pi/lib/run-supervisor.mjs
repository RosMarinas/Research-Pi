import { watch as watchDirectory } from "node:fs";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	isForbiddenCredentialRead,
	inspectCapabilityAuthorization,
	listCapabilityGrants,
	normalizeSshTarget,
	prepareCapabilityRequest,
	resolveCapabilityContext,
} from "./host-capabilities.mjs";
import { authorizeCommand, commandWatchFields, probeCommand } from "./command-watch.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
import {
	isSensitiveProjectPath,
	isWithinRoot,
	researchPiFullAccessEnabled,
	resolveBoundaryPath,
	resolveProjectRoot,
} from "./project-boundary.mjs";

const execFile = promisify(execFileCallback);

const WATCH_KINDS = new Set(["timer", "command", "file", "pid", "slurm"]);
const TERMINAL_STATUSES = new Set(["completed", "changed", "failed", "timed_out", "cancelled"]);
const SLURM_FAILED_STATES = new Set([
	"FAILED",
	"TIMEOUT",
	"CANCELLED",
	"OUT_OF_MEMORY",
	"BOOT_FAIL",
	"DEADLINE",
	"NODE_FAIL",
	"PREEMPTED",
	"REVOKED",
]);
const SLURM_ACTIVE_STATES = new Set([
	"PENDING",
	"RUNNING",
	"CONFIGURING",
	"COMPLETING",
	"REQUEUED",
	"RESIZING",
	"SUSPENDED",
	"STAGE_OUT",
	"SIGNALING",
	"SPECIAL_EXIT",
]);

const supervisors = new Map();
const watchReadAuthCache = new Map();
const MAX_WATCH_READ_AUTH_CACHE = 256;
const MAX_FILE_WATCH_REGEX_BYTES = 2 * 1024 * 1024;
const DEFAULT_SLURM_MISSING_LIMIT = 6;
const DEFAULT_SLURM_MISSING_GRACE_MS = 60_000;
const MAX_SLURM_BACKOFF_MS = 300_000;
const DELIVERY_CLAIM_LEASE_MS = 30_000;

function normalizeWatchId(id) {
	const value = String(id ?? "").trim();
	if (!value || /[\s/\\]/.test(value)) throw new Error(`Invalid watch id: ${id}`);
	return value;
}

function createWatchId() {
	return `watch-${Date.now().toString(36)}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

function parseSlurmStateToken(raw) {
	const token = String(raw ?? "").trim().split(/\s+/)[0]?.replace(/\+$/, "").toUpperCase();
	return token || null;
}

function classifySlurmState(state) {
	if (!state) return null;
	if (state === "COMPLETED") return "completed";
	if (SLURM_FAILED_STATES.has(state)) return "failed";
	if (SLURM_ACTIVE_STATES.has(state)) return "active";
	return null;
}

function matchWatchedSlurmJobId(rawId, watchedSet) {
	const cleaned = String(rawId ?? "").trim();
	if (!cleaned) return null;
	if (watchedSet.has(cleaned)) return cleaned;
	const noStep = cleaned.split(".")[0];
	if (watchedSet.has(noStep)) return noStep;
	const base = noStep.split("_")[0];
	if (watchedSet.has(base)) return base;
	return null;
}

function aggregateSlurmStates(states) {
	if (!Array.isArray(states) || !states.length) return null;
	let activeState = null;
	let failedState = null;
	let completedState = null;
	for (const state of states) {
		const kind = classifySlurmState(state);
		if (kind === "active" && !activeState) activeState = state;
		else if (kind === "failed" && !failedState) failedState = state;
		else if (kind === "completed" && !completedState) completedState = state;
	}
	if (activeState) return { kind: "active", state: activeState };
	if (failedState) return { kind: "failed", state: failedState };
	if (completedState) return { kind: "completed", state: completedState };
	return null;
}

function parseBatchedSqueueOutput(stdout, watchedIds) {
	const watchedSet = new Set(watchedIds);
	const byId = new Map();
	const push = (id, state) => {
		let list = byId.get(id);
		if (!list) {
			list = [];
			byId.set(id, list);
		}
		list.push(state);
	};
	for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const parts = line.split(/\s+/);
		if (parts.length >= 2) {
			const jobKey = matchWatchedSlurmJobId(parts[0], watchedSet);
			const state = parseSlurmStateToken(parts.slice(1).join(" "));
			if (jobKey && state) push(jobKey, state);
		} else if (parts.length === 1 && watchedIds.length === 1) {
			const state = parseSlurmStateToken(parts[0]);
			if (state && classifySlurmState(state)) push(watchedIds[0], state);
		}
	}
	return byId;
}

function parseBatchedSacctOutput(stdout, watchedIds) {
	const watchedSet = new Set(watchedIds);
	const byId = new Map();
	const push = (id, state) => {
		let list = byId.get(id);
		if (!list) {
			list = [];
			byId.set(id, list);
		}
		list.push(state);
	};
	for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (line.includes("|")) {
			const [rawId, rawState] = line.split("|");
			const jobKey = matchWatchedSlurmJobId(rawId, watchedSet);
			const state = parseSlurmStateToken(rawState);
			if (jobKey && state) push(jobKey, state);
			continue;
		}
		const parts = line.split(/\s+/);
		if (parts.length >= 2) {
			const jobKey = matchWatchedSlurmJobId(parts[0], watchedSet);
			const state = parseSlurmStateToken(parts.slice(1).join(" "));
			if (jobKey && state) push(jobKey, state);
		} else if (parts.length === 1 && watchedIds.length === 1) {
			const state = parseSlurmStateToken(parts[0]);
			if (state && classifySlurmState(state)) push(watchedIds[0], state);
		}
	}
	return byId;
}

async function defaultExec(command, args, timeout = 5000) {
	try {
		const { stdout, stderr } = await execFile(command, args, {
			encoding: "utf8",
			timeout,
			maxBuffer: 1024 * 1024,
		});
		return { code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
	} catch (error) {
		if (error?.code === "ENOENT") throw error;
		return {
			code: typeof error?.code === "number" ? error.code : 1,
			stdout: String(error?.stdout ?? ""),
			stderr: String(error?.stderr || (error?.killed ? "Slurm probe timed out" : error?.message) || ""),
		};
	}
}

function defaultKill(pid, signal = 0) {
	return process.kill(pid, signal);
}

function publicWatch(watch) {
	return {
		id: watch.id,
		...(watch.ownerActorId ? {ownerActorId: watch.ownerActorId, ownerJobId: watch.ownerJobId, ownerThreadId: watch.ownerThreadId} : {}),
		kind: watch.kind,
		status: watch.status,
		deliveryState: watch.deliveryState ?? null,
		label: watch.label,
		workstreamId: watch.workstreamId ?? null,
		...(watch.frontierRef ? { frontierRef: watch.frontierRef } : {}),
		summary: watch.summary ?? null,
		createdAt: watch.createdAt,
		...(watch.lastCheckedAt ? { lastCheckedAt: watch.lastCheckedAt } : {}),
		updatedAt: watch.updatedAt,
		settledAt: watch.settledAt ?? null,
		timeoutMs: watch.timeoutMs ?? null,
		deadlineAt: watch.deadlineAt ?? null,
		cwd: watch.cwd ?? null,
		projectKey: watch.projectKey ?? null,
		branchId: watch.branchId ?? null,
		workspaceKey: watch.workspaceKey ?? null,
		runtimeRoot: watch.runtimeRoot ?? null,
		researchTrackRef: watch.researchTrackRef ?? null,
		...(watch.kind === "file"
			? {
				path: watch.path,
				nonEmpty: Boolean(watch.nonEmpty),
				matchPattern: watch.matchPattern ?? null,
				matchFlags: watch.matchFlags ?? null,
			}
			: {}),
		...(watch.kind === "pid"
			? {
				pid: watch.pid,
				exitCodeFile: watch.exitCodeFile ?? null,
				successFile: watch.successFile ?? null,
				exitCode: watch.exitCode ?? null,
			}
			: {}),
		...(watch.kind === "slurm"
			? {
				jobId: watch.jobId,
				...(watch.sshTarget ? { sshTarget: watch.sshTarget } : {}),
				slurmState: watch.slurmState ?? null,
			}
			: {}),
		...(watch.intervalMs ? { intervalMs: watch.intervalMs, nextCheckAt: watch.nextCheckAt } : {}),
		...(watch.kind === "command" ? { runs: watch.runs, maxRuns: watch.maxRuns, sshTarget: watch.sshTarget } : {}),
		...(watch.kind === "timer" ? { at: watch.at, everyMs: watch.everyMs } : {}),
		...(watch.lastError ? { lastError: watch.lastError } : {}),
	};
}

// Once queued, a settled watch leaves watches.json. Its receipt in the
// branch ledger is the authority until the recipient accepts delivery.
export function pendingWatchDeliveries(snapshot, scope) {
	const pending = [];
	for (const message of snapshot?.messages ?? []) {
		const meta = message.metadata;
		if (message.status !== "queued" || message.from !== "run-supervisor" || !meta?.watchId) continue;
		if (meta.workspaceKey ? meta.workspaceKey !== scope.workspaceKey : meta.cwd !== scope.workspaceRoot) continue;
		pending.push({
			id: message.id, kind: meta.kind, label: meta.label || meta.watchId, createdAt: message.queuedAt,
			ownerActorId: message.to === "research-leader" ? undefined : message.to,
			deliveryState: "queued", status: meta.status, sshTarget: meta.sshTarget,
		});
	}
	return pending;
}

function serializePersistedWatch(watch) {
	const record = publicWatch(watch);
	if (watch.capabilitySessionId) record.capabilitySessionId = watch.capabilitySessionId;
	if (watch.projectRoot) record.projectRoot = watch.projectRoot;
	if (watch.ownerActorId) record.ownerFullAccess = watch.ownerFullAccess === true;
	if (watch.kind === "command") {
		record.command = watch.command;
		record.commandFullAccess = watch.commandFullAccess;
		if (watch.grantId) record.grantId = watch.grantId;
	} else if (watch.sshTarget) {
		record.sshFullAccess = watch.sshFullAccess === true;
		if (watch.grantId) record.grantId = watch.grantId;
	}
	return record;
}

function shouldPersistWatch(watch) {
	return watch.status === "watching" || watch.deliveryState === "pending";
}

function watchReadPaths(watch) {
	if (watch.kind === "file") return watch.path ? [watch.path] : [];
	if (watch.kind === "pid") return [watch.exitCodeFile, watch.successFile].filter(Boolean);
	return [];
}

function normalizeScope(scope) {
	if (!scope || typeof scope !== "object") return null;
	const projectKey = scope.projectKey ? String(scope.projectKey) : null;
	const branchId = scope.branchId !== undefined ? (scope.branchId ? String(scope.branchId) : null) : undefined;
	const workspaceKey = scope.workspaceKey ? String(scope.workspaceKey) : null;
	if (!projectKey && !workspaceKey) return null;
	return { projectKey, branchId, workspaceKey };
}

function scopeKey(scope) {
	if (scope.projectKey) {
		const branchPart = scope.branchId === undefined ? "*" : (scope.branchId ?? "");
		const wsPart = scope.branchId == null && scope.workspaceKey ? scope.workspaceKey : "";
		return `project:${scope.projectKey}:${branchPart}:${wsPart}`;
	}
	return `workspace:${scope.workspaceKey}`;
}

function watchMatchesScope(watch, scope) {
	if (!scope) return true;
	if (scope.projectKey) {
		if (watch.projectKey !== scope.projectKey) return false;
		if (scope.branchId !== undefined && (watch.branchId ?? null) !== (scope.branchId ?? null)) return false;
		if (scope.branchId == null && scope.workspaceKey && watch.workspaceKey && watch.workspaceKey !== scope.workspaceKey) {
			return false;
		}
		return true;
	}
	if (scope.workspaceKey) {
		return watch.workspaceKey === scope.workspaceKey;
	}
	return false;
}

function matchesWatchFilter(watch, filter = {}) {
	if (filter.status && filter.status !== "all" && watch.status !== filter.status) return false;
	if (filter.activeOnly && watch.status !== "watching") return false;
	if (filter.kind && watch.kind !== filter.kind) return false;
	if (filter.workstreamId !== undefined && watch.workstreamId !== filter.workstreamId) return false;
	if (filter.projectKey !== undefined && (watch.projectKey ?? null) !== (filter.projectKey ?? null)) return false;
	if (filter.branchId !== undefined && (watch.branchId ?? null) !== (filter.branchId ?? null)) return false;
	if (filter.workspaceKey !== undefined && (watch.workspaceKey ?? null) !== (filter.workspaceKey ?? null)) return false;
	return true;
}

async function pathStatSig(path, useLstat = false) {
	try {
		const info = await (useLstat ? lstat(path, { bigint: true }) : stat(path, { bigint: true }));
		return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.isSymbolicLink() ? "l" : "f"}`;
	} catch (error) {
		if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "missing";
		return null;
	}
}

function setAuthCacheEntry(key, value) {
	watchReadAuthCache.delete(key);
	watchReadAuthCache.set(key, value);
	while (watchReadAuthCache.size > MAX_WATCH_READ_AUTH_CACHE) {
		watchReadAuthCache.delete(watchReadAuthCache.keys().next().value);
	}
}

/**
 * Authorize reading a target watch path against the project boundary,
 * sensitive-file rules, and external-read capability grants.
 */
export async function authorizeWatchReadPath(targetPath, watch = {}, options = {}) {
	const env = options.env ?? process.env;
	if (watch.ownerFullAccess !== false && researchPiFullAccessEnabled(env)) return { allowed: true };
	const rawRoot = watch.projectRoot ?? watch.cwd ?? options.projectRoot ?? options.cwd;
	if (!rawRoot) return { allowed: true };

	const cacheKey = [
		rawRoot,
		watch.cwd ?? "",
		targetPath,
		watch.capabilitySessionId ?? "",
		options.sessionId ?? "",
		env.RESEARCH_PI_CAPABILITY_SESSION_ID ?? "",
		options.capabilityStateRoot ?? env.PI_RESEARCH_CAPABILITY_DIR ?? "",
	].join("\0");

	const cached = watchReadAuthCache.get(cacheKey);
	if (cached) {
		const currentTargetSig = await pathStatSig(cached.candidate, true);
		if (currentTargetSig !== null && currentTargetSig === cached.targetSig) {
			if (cached.kind === "inside") return { allowed: true };
			if (cached.kind === "grant" && Date.now() < cached.expiresAtMs) {
				const [sessionSig, projectSig] = await Promise.all([
					pathStatSig(cached.ledgerPath),
					pathStatSig(cached.projectLedgerPath),
				]);
				if (sessionSig !== null && projectSig !== null && `${sessionSig}|${projectSig}` === cached.ledgerSig) {
					return { allowed: true, grant: cached.grant };
				}
			}
		}
		watchReadAuthCache.delete(cacheKey);
	}

	const projectRoot = await resolveProjectRoot(rawRoot);
	const candidate = watch.cwd ? resolve(watch.cwd, targetPath) : resolve(projectRoot, targetPath);
	const info = await resolveBoundaryPath(projectRoot, candidate);

	if (info.inside) {
		if (info.sensitive || isSensitiveProjectPath(info.root, info.resolvedPath)) {
			return {
				allowed: false,
				reason: `Read authorization denied for sensitive project path: ${info.resolvedPath}`,
			};
		}
		const targetSig = await pathStatSig(candidate, true);
		if (targetSig !== null) {
			setAuthCacheEntry(cacheKey, { kind: "inside", candidate, targetSig });
		}
		return { allowed: true };
	}

	if (isForbiddenCredentialRead(info.lexicalPath) || isForbiddenCredentialRead(info.resolvedPath)) {
		return {
			allowed: false,
			reason: `Read authorization denied for credential path: ${info.resolvedPath}`,
		};
	}

	const sessionIds = [
		...new Set(
			[
				watch.capabilitySessionId,
				options.sessionId,
				env.RESEARCH_PI_CAPABILITY_SESSION_ID,
				"run-supervisor",
			].filter(Boolean),
		),
	];

	let sawOnceOnlyGrant = false;
	for (const capSessionId of sessionIds) {
		let capabilityContext;
		try {
			capabilityContext = await resolveCapabilityContext(
				info.root,
				capSessionId,
				options.capabilityStateRoot ? { stateRoot: options.capabilityStateRoot } : {},
			);
		} catch {
			continue;
		}
		const grants = await listCapabilityGrants(capabilityContext).catch(() => []);
		const externalReadGrants = [];
		for (const grant of grants) {
			if (grant?.kind !== "external-read" || !grant.target) continue;
			const canonicalTarget = await realpath(grant.target).catch(() => resolve(grant.target));
			const matched = grant.directory
				? isWithinRoot(canonicalTarget, info.resolvedPath)
				: canonicalTarget === info.resolvedPath;
			if (matched) externalReadGrants.push(grant);
		}
		const persistentGrant = externalReadGrants.find(
			(grant) => grant.scope === "session" || grant.scope === "project",
		);
		if (!persistentGrant) {
			if (externalReadGrants.some((grant) => grant.scope === "once")) {
				sawOnceOnlyGrant = true;
			}
			continue;
		}
		try {
			await prepareCapabilityRequest(capabilityContext, { kind: "external-read", path: candidate });
		} catch (error) {
			if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
				return {
					allowed: false,
					reason: error instanceof Error ? error.message : String(error),
				};
			}
		}
		const [targetSig, sessionSig, projectSig] = await Promise.all([
			pathStatSig(candidate, true),
			pathStatSig(capabilityContext.ledgerPath),
			pathStatSig(capabilityContext.projectLedgerPath),
		]);
		const expiresAtMs = persistentGrant.expiresAt ? Date.parse(persistentGrant.expiresAt) : Number.POSITIVE_INFINITY;
		if (targetSig !== null && sessionSig !== null && projectSig !== null) {
			setAuthCacheEntry(cacheKey, {
				kind: "grant",
				grant: persistentGrant,
				candidate,
				targetSig,
				ledgerPath: capabilityContext.ledgerPath,
				projectLedgerPath: capabilityContext.projectLedgerPath,
				ledgerSig: `${sessionSig}|${projectSig}`,
				expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Number.POSITIVE_INFINITY,
			});
		}
		return { allowed: true, grant: persistentGrant };
	}

	if (sawOnceOnlyGrant) {
		return {
			allowed: false,
			reason: `Read authorization denied for ${info.resolvedPath}: continuous file watches require a "session" or "project" external-read grant, not scope="once".`,
		};
	}

	return {
		allowed: false,
		reason: `Read authorization denied for out-of-project path without external-read grant: ${info.resolvedPath}. Ask the user to run /boundary grant-read ${JSON.stringify(info.resolvedPath)}`,
	};
}

function buildWatchRecord(spec, nowMs) {
	const kind = String(spec?.kind ?? "").trim();
	if (!WATCH_KINDS.has(kind)) {
		throw new Error(`Unsupported watch kind: ${spec?.kind}. Expected timer, command, file, pid, or slurm.`);
	}
	const id = spec.id !== undefined ? normalizeWatchId(spec.id) : createWatchId();
	if (spec.sshTarget != null && kind !== "slurm" && kind !== "command") throw new Error("sshTarget requires slurm or command");
	if (spec.grantId && !spec.sshTarget && kind !== "command") throw new Error("An SSH grant requires sshTarget");
	if (kind !== "command" && (spec.command != null || spec.maxRuns != null)) throw new Error("Use kind=command for command or maxRuns");
	if (kind !== "timer" && (spec.at != null || spec.afterMs != null || spec.everyMs != null))
		throw new Error("Only timers use at, afterMs or everyMs. Use intervalMs for probes.");
	if (spec.intervalMs != null && (kind === "timer" || !Number.isSafeInteger(spec.intervalMs) || spec.intervalMs <= 0 || !Number.isFinite(new Date(nowMs + spec.intervalMs).getTime())))
		throw new Error("Use positive intervalMs for probes or everyMs for timers");
	const cwd = spec.cwd ? resolve(String(spec.cwd)) : null;
	const resolvePath = (value) => {
		const raw = String(value ?? "").trim();
		if (!raw) return "";
		return cwd ? resolve(cwd, raw) : raw;
	};
	let timeoutMs = null;
	if (spec.timeoutMs !== undefined && spec.timeoutMs !== null) {
		const parsed = Number(spec.timeoutMs);
		if (!Number.isFinite(parsed) || parsed <= 0) {
			throw new Error(`timeoutMs must be a positive finite number, got: ${spec.timeoutMs}`);
		}
		timeoutMs = parsed;
	}
	const createdAtMs = Number.isFinite(spec.createdAtMs) ? spec.createdAtMs : nowMs;
	const createdAt = spec.createdAt ?? new Date(createdAtMs).toISOString();
	const deadlineMs = Number.isFinite(spec.deadlineMs)
		? spec.deadlineMs
		: (timeoutMs !== null ? createdAtMs + timeoutMs : null);
	const status = spec.status === "watching" || !spec.status ? "watching" : String(spec.status);
	const deliveryState = spec.deliveryState === "pending" || spec.deliveryState === "delivered"
		? spec.deliveryState
		: null;

	const base = {
		id,
		ownerActorId: spec.ownerActorId ?? null,
		ownerJobId: spec.ownerJobId ?? null,
		ownerThreadId: spec.ownerThreadId ?? null,
		ownerFullAccess: spec.ownerActorId ? spec.ownerFullAccess === true : undefined,
		kind,
		status,
		deliveryState,
		label: String(spec.label ?? "").trim(),
		workstreamId: spec.workstreamId ? String(spec.workstreamId).trim() : null,
		frontierRef: spec.frontierRef ? String(spec.frontierRef).trim() : null,
		summary: spec.summary ?? null,
		createdAt,
		createdAtMs,
		updatedAt: spec.updatedAt ?? createdAt,
		settledAt: spec.settledAt ?? null,
		timeoutMs,
		deadlineMs,
		deadlineAt: deadlineMs !== null ? new Date(deadlineMs).toISOString() : null,
		cwd,
		projectRoot: spec.projectRoot ? resolve(String(spec.projectRoot)) : null,
		projectKey: spec.projectKey ?? null,
		branchId: spec.branchId ?? null,
		workspaceKey: spec.workspaceKey ?? null,
		runtimeRoot: spec.runtimeRoot ?? null,
		researchTrackRef: spec.researchTrackRef ?? null,
		capabilitySessionId: spec.capabilitySessionId ? String(spec.capabilitySessionId) : null,
		lastError: spec.lastError ?? null,
		lastCheckedAt: spec.lastCheckedAt ?? null,
		intervalMs: spec.intervalMs, nextCheckAt: spec.nextCheckAt,
	};

	if (kind === "timer") {
		if (spec.path != null || spec.pid != null || spec.jobId != null)
			throw new Error("Specify kind=file, pid or slurm for a condition watch");
		const { at, afterMs, everyMs } = spec;
		if (!base.label) throw new Error("timer requires a label describing the scheduled task");
		if (timeoutMs !== null) throw new Error("Use at, afterMs, or everyMs to schedule a timer");
		if (at != null && afterMs != null) throw new Error("Specify either at or afterMs for the first firing");
		for (const duration of [afterMs, everyMs]) {
			if (duration != null && (!Number.isSafeInteger(duration) || duration <= 0)) throw new Error("Timer durations must be positive integer milliseconds");
		}
		if (at == null && afterMs == null && everyMs == null) throw new Error("timer requires at, afterMs, or everyMs");
		if (at != null && !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/i.test(at)) throw new Error("at requires an ISO timestamp with a time zone");
		const due = new Date(at == null ? createdAtMs + (afterMs ?? everyMs) : at);
		if (!Number.isFinite(due.getTime())) throw new Error("Invalid timer date");
		return { ...base, at: due.toISOString(), everyMs: everyMs ?? null };
	}

	if (kind === "command") {
		return { ...base, ...commandWatchFields(spec), label: base.label || "Command watch" };
	}

	if (kind === "file") {
		const path = resolvePath(spec.path);
		if (!path) throw new Error("file watch requires a non-empty path");
		let matchPattern = null;
		let matchFlags = null;
		let compiledRegex = null;
		if (spec.matchPattern instanceof RegExp) {
			matchPattern = spec.matchPattern.source;
			matchFlags = spec.matchPattern.flags;
			compiledRegex = new RegExp(matchPattern, matchFlags);
		} else if (spec.matchPattern !== undefined && spec.matchPattern !== null && String(spec.matchPattern) !== "") {
			matchPattern = String(spec.matchPattern);
			matchFlags = spec.matchFlags ? String(spec.matchFlags) : "";
			compiledRegex = new RegExp(matchPattern, matchFlags);
		}
		return {
			...base,
			path,
			nonEmpty: Boolean(spec.nonEmpty),
			matchPattern,
			matchFlags,
			compiledRegex,
			label: base.label || `file:${basename(path)}`,
		};
	}

	if (kind === "pid") {
		const pid = Number(spec.pid);
		if (!Number.isInteger(pid) || pid <= 0) {
			throw new Error(`pid watch requires a positive integer pid, got: ${spec.pid}`);
		}
		const exitCodeFile = spec.exitCodeFile ? resolvePath(spec.exitCodeFile) : null;
		const successFile = spec.successFile ? resolvePath(spec.successFile) : null;
		return {
			...base,
			pid,
			exitCodeFile,
			successFile,
			exitCode: spec.exitCode ?? null,
			label: base.label || `pid:${pid}`,
		};
	}

	const jobId = String(spec.jobId ?? "").trim();
	if (spec.sshTarget != null) {
		normalizeSshTarget(spec.sshTarget);
		if (!/^\d+(?:_\d+)?(?:\+\d+)?$/.test(jobId)) throw new Error("Remote Slurm requires a numeric job ID or array task ID");
	}
	if (!jobId || /\s/.test(jobId)) {
		throw new Error(`slurm watch requires a valid non-empty jobId, got: ${spec.jobId}`);
	}
	return {
		...base,
		jobId,
		sshTarget: spec.sshTarget?.trim(),
		grantId: spec.grantId,
		sshFullAccess: spec.sshFullAccess === true,
		slurmState: spec.slurmState ?? null,
		label: base.label || `slurm:${jobId}`,
	};
}

export function createRunSupervisor(options = {}) {
	const stateRoot = resolve(options.stateRoot ?? process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 5000;
	const slurmMissingLimit = Number.isInteger(options.slurmMissingLimit) && options.slurmMissingLimit > 0
		? options.slurmMissingLimit
		: DEFAULT_SLURM_MISSING_LIMIT;
	const slurmMissingGraceMs = Number.isFinite(options.slurmMissingGraceMs) && options.slurmMissingGraceMs >= 0
		? options.slurmMissingGraceMs
		: DEFAULT_SLURM_MISSING_GRACE_MS;
	const supervisorInstanceId = `${process.pid}:${randomUUID().slice(0, 8)}`;
	const watchesPath = join(stateRoot, "supervisor", "watches.json");
	const lockPath = join(stateRoot, "supervisor", "watches.lock");
	const clock = options.now ?? (() => Date.now());
	let onSettled = typeof options.onSettled === "function" ? options.onSettled : null;
	let onWarning = options.onWarning;
	const authorizePath = typeof options.authorizePath === "function"
		? options.authorizePath
		: (targetPath, watch) => authorizeWatchReadPath(targetPath, watch, {
			env: options.env,
			capabilityStateRoot: options.capabilityStateRoot,
			sessionId: options.sessionId,
		});

	const probeOverrides = options.probes ?? {};
	const probeStat = probeOverrides.stat ?? stat;
	const probeReadFile = probeOverrides.readFile ?? ((path) => readFile(path, "utf8"));
	const probeKill = probeOverrides.kill ?? defaultKill;
	const probeExec = probeOverrides.exec ?? defaultExec;
	const env = options.env ?? process.env;
	const capabilityStateRoot = options.capabilityStateRoot ?? env.PI_RESEARCH_CAPABILITY_DIR ?? join(stateRoot, "capabilities");
	const commandOptions = { env, stateRoot: capabilityStateRoot };
	const authorizeSlurmTarget = async (watch) => {
		if (watch.sshFullAccess && !watch.grantId && researchPiFullAccessEnabled(env)) return;
		const ctx = await resolveCapabilityContext(watch.cwd, watch.capabilitySessionId, {
			stateRoot: capabilityStateRoot,
		});
		const { grant } = await inspectCapabilityAuthorization(ctx, {
			kind: "ssh-target", target: watch.sshTarget, grantId: watch.grantId,
		});
		if (!grant || !["project", "session"].includes(grant.scope))
			throw new Error(`A recurring Slurm probe needs an approved session or project SSH target: ${watch.sshTarget}`);
	};
	const slurmExec = async (watch, command, args) => {
		if (!watch.sshTarget) return probeExec(command, args);
		await authorizeSlurmTarget(watch);
		const { destination, port } = normalizeSshTarget(watch.sshTarget);
		// The remote shell sees only fixed probe arguments and validated numeric IDs.
		const remote = [command, ...args].map(value => "'" + value + "'").join(" ");
		return probeExec(env.PI_RESEARCH_SSH_BIN || "ssh", [
			"-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=10",
			...(port ? ["-p", String(port)] : []), destination, remote,
		], 15000);
	};

	const watches = new Map();
	const registeredScopes = new Map();
	let timer = null;
	let disposed = false;
	let persistChain = Promise.resolve();
	let pollQueue = Promise.resolve();
	let inFlightPoll = null;

	const registerScope = (scope) => {
		const normalized = normalizeScope(scope);
		if (!normalized) return null;
		const key = scopeKey(normalized);
		const existing = registeredScopes.get(key);
		if (existing) {
			existing.count += 1;
		} else {
			registeredScopes.set(key, { scope: normalized, count: 1 });
		}
		return normalized;
	};

	const unregisterScope = (scope) => {
		const normalized = normalizeScope(scope);
		if (!normalized) return false;
		const key = scopeKey(normalized);
		const existing = registeredScopes.get(key);
		if (!existing) return false;
		existing.count -= 1;
		if (existing.count <= 0) registeredScopes.delete(key);
		if (!hasPendingWork()) stopTimer();
		return true;
	};

	const matchesRegisteredScopes = (watch) => {
		if (registeredScopes.size === 0) return true;
		for (const entry of registeredScopes.values()) {
			if (watchMatchesScope(watch, entry.scope)) return true;
		}
		return false;
	};

	const readPersistedRecords = async () => {
		try {
			const parsed = JSON.parse(await readFile(watchesPath, "utf8"));
			return Array.isArray(parsed?.watches) ? parsed.watches : [];
		} catch (error) {
			if (error?.code === "ENOENT") return [];
			return [];
		}
	};

	const readMergedPersistedMap = async () => {
		const existing = await readPersistedRecords();
		const merged = new Map();
		for (const item of existing) {
			if (item && typeof item === "object" && item.id) {
				merged.set(item.id, item);
			}
		}
		return merged;
	};

	const writePersistedMap = async (merged) => {
		const payload = JSON.stringify({ version: 1, watches: [...merged.values()] }, null, 2);
		const temporary = `${watchesPath}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, watchesPath);
	};

	const withPersistedWatchesLock = (operation) => {
		const run = async () => {
			await mkdir(dirname(watchesPath), { recursive: true, mode: 0o700 });
			return await withOwnerFileLock(lockPath, async () => {
				const merged = await readMergedPersistedMap();
				return await operation(merged);
			}, {
				attempts: 250,
				waitMs: 15,
				staleMs: 30_000,
				timeoutMessage: `Timed out acquiring run-supervisor watches lock: ${lockPath}`,
			});
		};
		const next = persistChain.then(run, run);
		persistChain = next.then(() => undefined, () => undefined);
		return next;
	};

	const stopTimer = () => {
		if (!timer) return;
		clearInterval(timer);
		timer = null;
	};

	const hasPendingWork = () => {
		for (const watch of watches.values()) {
			if (!matchesRegisteredScopes(watch)) continue;
			if (watch.status === "watching" || watch.deliveryState === "pending") return true;
		}
		return false;
	};

	const ensureTimer = () => {
		if (options.registrationOnly || disposed || timer || !hasPendingWork()) return;
		timer = setInterval(() => {
			if (disposed || inFlightPoll) return;
			void pollOnce().catch(() => undefined);
		}, intervalMs);
		timer.unref?.();
	};

	const checkWatchAuthorization = async (watch) => {
		const paths = watchReadPaths(watch);
		if (!paths.length) return { allowed: true };
		const snapshot = serializePersistedWatch(watch);
		for (const targetPath of paths) {
			let result;
			try {
				result = await authorizePath(targetPath, snapshot);
			} catch (error) {
				return {
					allowed: false,
					reason: error instanceof Error ? error.message : String(error),
				};
			}
			if (result === false || (result && typeof result === "object" && result.allowed === false)) {
				return {
					allowed: false,
					reason: result && typeof result === "object" && result.reason
						? String(result.reason)
						: `Read authorization denied for path: ${targetPath}`,
				};
			}
		}
		return { allowed: true };
	};

	const readFileTailUtf8 = async (path, size, maxBytes = MAX_FILE_WATCH_REGEX_BYTES) => {
		const handle = await open(path, "r");
		try {
			const start = Math.max(0, size - maxBytes);
			const length = Math.max(0, size - start);
			const buffer = Buffer.allocUnsafe(length);
			let offset = 0;
			while (offset < length) {
				const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			return buffer.subarray(0, offset).toString("utf8");
		} finally {
			await handle.close();
		}
	};

	const probeFileWatch = async (watch) => {
		if (typeof probeOverrides.file === "function") {
			return await probeOverrides.file(publicWatch(watch));
		}
		let info;
		try {
			info = await probeStat(watch.path);
		} catch (error) {
			if (error?.code === "ENOENT") return { settled: false };
			throw error;
		}
		if (info?.isFile && !info.isFile()) return { settled: false };
		if (watch.nonEmpty && !(info?.size > 0)) return { settled: false };
		if (watch.compiledRegex) {
			const sig = info && Number.isFinite(info.mtimeMs) && Number.isFinite(info.size)
				? `${info.ino ?? ""}:${info.size}:${info.mtimeMs}`
				: null;
			if (sig && watch._lastRegexSig === sig) return { settled: false };
			let content;
			try {
				if (!probeOverrides.readFile && Number.isFinite(info?.size) && info.size > MAX_FILE_WATCH_REGEX_BYTES) {
					content = await readFileTailUtf8(watch.path, info.size, MAX_FILE_WATCH_REGEX_BYTES);
				} else {
					content = await probeReadFile(watch.path);
				}
			} catch (error) {
				if (error?.code === "ENOENT") return { settled: false };
				throw error;
			}
			const text = String(content ?? "");
			if (watch.nonEmpty && text.length === 0) {
				watch._lastRegexSig = sig;
				return { settled: false };
			}
			watch.compiledRegex.lastIndex = 0;
			if (!watch.compiledRegex.test(text)) {
				watch._lastRegexSig = sig;
				return { settled: false };
			}
			return {
				settled: true,
				status: "completed",
				summary: `File ${watch.path} exists and matches pattern ${watch.matchPattern}.`,
			};
		}
		return {
			settled: true,
			status: "completed",
			summary: watch.nonEmpty
				? `File ${watch.path} exists and is non-empty (${info?.size ?? "unknown"} bytes).`
				: `File ${watch.path} appeared.`,
		};
	};

	const probePidWatch = async (watch) => {
		if (typeof probeOverrides.pid === "function") {
			return await probeOverrides.pid(publicWatch(watch));
		}
		let alive = false;
		try {
			probeKill(watch.pid, 0);
			alive = true;
		} catch (error) {
			if (error?.code === "EPERM") {
				alive = true;
			} else if (error?.code === "ESRCH") {
				alive = false;
			} else {
				throw error;
			}
		}
		if (alive) return { settled: false };

		if (watch.exitCodeFile || watch.successFile) {
			const auth = await checkWatchAuthorization(watch);
			if (!auth.allowed) {
				return {
					settled: true,
					status: "failed",
					summary: auth.reason,
					authError: auth.reason,
				};
			}
		}

		let exitCode = null;
		let exitFailed = false;
		const reasons = [];

		if (watch.exitCodeFile) {
			try {
				const raw = String(await probeReadFile(watch.exitCodeFile)).trim();
				const parsed = Number.parseInt(raw, 10);
				if (!Number.isFinite(parsed) || String(parsed) !== raw) {
					exitFailed = true;
					reasons.push(`exitCodeFile ${watch.exitCodeFile} has non-integer content`);
				} else {
					exitCode = parsed;
					if (parsed !== 0) {
						exitFailed = true;
						reasons.push(`exitCode=${parsed}`);
					}
				}
			} catch (error) {
				exitFailed = true;
				reasons.push(error?.code === "ENOENT"
					? `exitCodeFile ${watch.exitCodeFile} missing`
					: `exitCodeFile unreadable (${error?.message ?? error})`);
			}
		}

		if (watch.successFile) {
			try {
				await probeStat(watch.successFile);
			} catch (error) {
				exitFailed = true;
				reasons.push(error?.code === "ENOENT"
					? `successFile ${watch.successFile} missing`
					: `successFile check failed (${error?.message ?? error})`);
			}
		}

		watch.exitCode = exitCode;
		if (exitFailed) {
			return {
				settled: true,
				status: "failed",
				summary: `PID ${watch.pid} exited with failure (${reasons.join("; ")}).`,
			};
		}
		return {
			settled: true,
			status: "completed",
			summary: exitCode !== null
				? `PID ${watch.pid} exited with code ${exitCode}.`
				: `PID ${watch.pid} exited.`,
		};
	};

	const slurmOutcomeFromAggregate = (watch, agg) => {
		watch.errorStreak = 0;
		watch.nextProbeAt = 0;
		watch.missingCount = 0;
		watch.firstMissingAt = null;
		watch.slurmState = agg.state;
		if (agg.kind === "completed") {
			return { settled: true, status: "completed", summary: `Slurm job ${watch.jobId} reached state ${agg.state}.` };
		}
		if (agg.kind === "failed") {
			return { settled: true, status: "failed", summary: `Slurm job ${watch.jobId} ended with state ${agg.state}.` };
		}
		return { settled: false };
	};

	const probeSlurmBatch = async (slurmWatches) => {
		const results = new Map();
		if (!slurmWatches.length) return results;
		const uniqueJobIds = [...new Set(slurmWatches.map((watch) => watch.jobId))];
		let squeueStates = new Map();
		let squeueError = null;
		let squeueUnavailable = false;
		try {
			const squeueRes = await slurmExec(slurmWatches[0], "squeue", ["-h", "-j", uniqueJobIds.join(","), "-o", slurmWatches[0].sshTarget ? "%i %T" : "%A %T"]);
			squeueStates = parseBatchedSqueueOutput(squeueRes?.stdout, uniqueJobIds);
			if (squeueRes?.code !== 0) {
				const stderrText = String(squeueRes?.stderr ?? "").trim();
				if (!/invalid job id/i.test(stderrText)) {
					squeueError = new Error(stderrText || `squeue exited with code ${squeueRes?.code ?? 1}`);
					if (slurmWatches[0].sshTarget && squeueRes?.code === 255) squeueUnavailable = true;
				}
			}
		} catch (error) {
			squeueError = error;
			squeueUnavailable = true;
		}

		const missingJobIds = [];
		const squeueAggById = new Map();
		for (const jobId of uniqueJobIds) {
			const agg = aggregateSlurmStates(squeueStates.get(jobId));
			if (agg) squeueAggById.set(jobId, agg);
			else missingJobIds.push(jobId);
		}

		let sacctStates = new Map();
		let sacctError = null;
		let sacctClean = false;
		if (!squeueUnavailable && missingJobIds.length > 0) {
			try {
				const sacctRes = await slurmExec(slurmWatches[0], "sacct", ["-n", "-P", "-X", "-j", missingJobIds.join(","), "-o", "JobIDRaw,State"]);
				sacctStates = parseBatchedSacctOutput(sacctRes?.stdout, missingJobIds);
				if (sacctRes?.code === 0) {
					sacctClean = true;
				} else {
					sacctError = new Error(String(sacctRes?.stderr ?? "").trim() || `sacct exited with code ${sacctRes?.code ?? 1}`);
				}
			} catch (error) {
				sacctError = error;
			}
		}

		const nowMs = clock();
		const applyErrorBackoff = (watch, error) => {
			watch.errorStreak = (watch.errorStreak ?? 0) + 1;
			const backoffMs = Math.min(MAX_SLURM_BACKOFF_MS, intervalMs * (2 ** Math.min(watch.errorStreak, 6)));
			watch.nextProbeAt = nowMs + backoffMs;
			results.set(watch.id, { error });
		};

		for (const watch of slurmWatches) {
			const squeueAgg = squeueAggById.get(watch.jobId);
			if (squeueAgg) {
				results.set(watch.id, { outcome: slurmOutcomeFromAggregate(watch, squeueAgg) });
				continue;
			}
			if (squeueUnavailable) {
				applyErrorBackoff(watch, squeueError);
				continue;
			}
			const sacctAgg = aggregateSlurmStates(sacctStates.get(watch.jobId));
			if (sacctAgg) {
				results.set(watch.id, { outcome: slurmOutcomeFromAggregate(watch, sacctAgg) });
				continue;
			}
			if (sacctError || squeueError) {
				applyErrorBackoff(watch, sacctError ?? squeueError);
				continue;
			}
			if (sacctClean) {
				watch.errorStreak = 0;
				watch.nextProbeAt = 0;
				watch.missingCount = (watch.missingCount ?? 0) + 1;
				watch.firstMissingAt ??= nowMs;
				const ageMs = nowMs - watch.createdAtMs;
				if (watch.missingCount >= slurmMissingLimit && ageMs >= slurmMissingGraceMs) {
					results.set(watch.id, {
						outcome: {
							settled: true,
							status: "failed",
							summary: `Slurm job ${watch.jobId} was not found in squeue or sacct after ${watch.missingCount} consecutive probes; it may have been purged or submitted to another cluster.`,
						},
					});
					continue;
				}
			}
			results.set(watch.id, { outcome: { settled: false } });
		}
		return results;
	};

	const normalizeProbeOutcome = (watch, outcome) => {
		if (!outcome) return { settled: false };
		if (outcome === true) {
			return { settled: true, status: "completed", summary: `${watch.label} completed.` };
		}
		if (outcome.settled === false) return { settled: false };
		if (outcome.settled === true || (outcome.status && TERMINAL_STATUSES.has(outcome.status))) {
			const status = TERMINAL_STATUSES.has(outcome.status) ? outcome.status : "completed";
			return {
				settled: true,
				status,
				summary: outcome.summary ?? `${watch.label} settled with status ${status}.`,
				...(outcome.authError ? { authError: outcome.authError } : {}),
			};
		}
		return { settled: false };
	};

	const evaluateWatch = async (watch) => {
		if (watch.kind === "file") {
			const auth = await checkWatchAuthorization(watch);
			if (!auth.allowed) {
				return {
					settled: true,
					status: "failed",
					summary: auth.reason,
					authError: auth.reason,
				};
			}
		}
		let rawOutcome;
		if (watch.kind === "file") rawOutcome = await probeFileWatch(watch);
		else if (watch.kind === "pid") rawOutcome = await probePidWatch(watch);
		else if (typeof probeOverrides.slurm === "function") rawOutcome = await probeOverrides.slurm(publicWatch(watch));
		else rawOutcome = { settled: false };
		return normalizeProbeOutcome(watch, rawOutcome);
	};

	const fireDueTimer = async (watch) => {
		if (clock() < Date.parse(watch.at)) return;
		// Claim timer firing under watches.lock, then invoke onSettled outside the lock.
		const claimed = await withPersistedWatchesLock(async (merged) => {
			const record = merged.get(watch.id);
			if (!record) {
				watches.delete(watch.id);
				return null;
			}
			watch.at = record.at;
			const dueMs = Date.parse(record.at);
			if (disposed || clock() < dueMs) return null;
			const claimAtMs = Date.parse(record.firingClaimedAt ?? "");
			if (
				record.firingAt === record.at
				&& record.firingOwner !== supervisorInstanceId
				&& Number.isFinite(claimAtMs)
				&& clock() - claimAtMs < DELIVERY_CLAIM_LEASE_MS
			) {
				return null;
			}
			const firedAt = new Date(clock()).toISOString();
			const fired = { ...watch, status: "completed", settledAt: firedAt, updatedAt: firedAt, summary: watch.label, lastError: null };
			const persistedRecord = watch.everyMs
				? { ...record, firingAt: record.at, firingClaimedAt: firedAt, firingOwner: supervisorInstanceId }
				: {
					...serializePersistedWatch({ ...fired, deliveryState: "pending" }),
					firingAt: record.at,
					firingClaimedAt: firedAt,
					firingOwner: supervisorInstanceId,
				};
			merged.set(watch.id, persistedRecord);
			await writePersistedMap(merged);
			return { fired, dueMs, firedAt, scheduledAt: record.at };
		});
		if (!claimed) return;

		let delivery;
		try {
			delivery = await onSettled?.(publicWatch(claimed.fired));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			watch.lastError = message;
			await withPersistedWatchesLock(async (merged) => {
				const current = merged.get(watch.id);
				if (!current) return;
				const updated = { ...current, lastError: message };
				delete updated.firingAt;
				delete updated.firingClaimedAt;
				delete updated.firingOwner;
				merged.set(watch.id, updated);
				await writePersistedMap(merged);
			});
			throw error;
		}

		await withPersistedWatchesLock(async (merged) => {
			const current = merged.get(watch.id);
			if (!current) {
				watches.delete(watch.id);
				return;
			}
			if (watch.everyMs && !delivery?.retired) {
				// Keep the original cadence and coalesce missed occurrences into this delivery.
				const steps = Math.max(1, Math.floor((clock() - claimed.dueMs) / watch.everyMs) + 1);
				const next = {
					...watch,
					at: new Date(claimed.dueMs + steps * watch.everyMs).toISOString(),
					updatedAt: claimed.firedAt,
					lastError: null,
				};
				merged.set(watch.id, serializePersistedWatch(next));
				watches.set(watch.id, next);
			} else {
				merged.delete(watch.id);
				watches.delete(watch.id);
			}
			await writePersistedMap(merged);
		});
		return claimed.fired;
	};

	// Reserve one attempt across resident Hosts. A crash consumes the attempt,
	// and a later Host can resume after the lease without replaying missed ticks.
	const checkCommand = async (watch) => {
		const expired = () => watch.deadlineMs != null && clock() >= watch.deadlineMs;
		const exhausted = () => watch.maxRuns != null && watch.runs >= watch.maxRuns;
		const claim = await withPersistedWatchesLock(async merged => {
			const disk = merged.get(watch.id);
			if (disposed || disk?.status !== "watching" || clock() - Date.parse(disk.probeClaimedAt) < DELIVERY_CLAIM_LEASE_MS) return;
			watch.runs = disk.runs;
			const run = !expired() && !exhausted();
			if (run && Date.parse(disk.nextCheckAt) > clock()) return;
			if (run) {
				disk.runs = ++watch.runs;
				disk.nextCheckAt = watch.nextCheckAt = new Date(clock() + watch.intervalMs).toISOString();
			}
			disk.probeClaimedAt = new Date(clock()).toISOString();
			disk.probeOwner = supervisorInstanceId;
			await writePersistedMap(merged);
			return { run };
		});
		if (!claim) return;
		let result;
		if (claim.run && !expired() && !disposed && watch.status === "watching") {
			watch.probeController = new AbortController();
			try {
				const remaining = watch.deadlineMs == null ? Infinity : watch.deadlineMs - clock();
				const signal = remaining < 15_000
					? AbortSignal.any([watch.probeController.signal, AbortSignal.timeout(Math.max(0, Math.ceil(remaining)))])
					: watch.probeController.signal;
				result = await probeCommand(watch, { ...commandOptions, signal });
				watch.lastError = null;
			} catch (error) {
				watch.lastError = String(error?.message ?? error).slice(0, 400);
			} finally {
				delete watch.probeController;
			}
			watch.lastCheckedAt = new Date(clock()).toISOString();
		}
		const warning = await withPersistedWatchesLock(async merged => {
			const current = merged.get(watch.id);
			if (current?.status !== "watching" || current.probeOwner !== supervisorInstanceId) return;
			watch.updatedAt = new Date(clock()).toISOString();
			if (result) watch.summary = result.summary;
			if (result && result.status !== "running") {
				watch.status = result.status;
			} else if (expired() || exhausted()) {
				watch.status = "timed_out";
				watch.summary = (expired() ? "Watch deadline reached." : "Watch reached maxRuns.") +
					(watch.lastError ? " Last probe failed: " + watch.lastError : " Last check: " + (watch.summary || "unknown"));
			}
			if (watch.status !== "watching") {
				watch.settledAt = watch.updatedAt;
				watch.deliveryState = "pending";
				watch.lastError = null;
				watch.nextCheckAt = undefined;
			}
			merged.set(watch.id, serializePersistedWatch(watch));
			await writePersistedMap(merged);
			return !current.lastError && watch.lastError;
		});
		if (warning) onWarning?.(publicWatch(watch), warning);
		if (watch.deliveryState === "pending") return watch;
	};

	const runPollPass = async () => {
		if (disposed) return [];
		const active = [...watches.values()].filter(
			(watch) => watch.status === "watching" && matchesRegisteredScopes(watch),
		);
		const newlySettled = [];
		// Cancellation or timer updates may come from a different process for both
		// Leader and Actor watches. Check disk state once per poll pass.
		const persisted = active.length > 0 ? await readMergedPersistedMap() : null;

		const liveActive = [];
		for (const watch of active) {
			if (disposed || watch.status !== "watching") continue;
			if (persisted) {
				const diskRecord = persisted.get(watch.id);
				if (!diskRecord) {
					watches.delete(watch.id);
					continue;
				}
				if (diskRecord.status !== "watching") {
					if (diskRecord.status === "cancelled" || diskRecord.deliveryState !== "pending") {
						watches.delete(watch.id);
					} else {
						watch.status = diskRecord.status;
						watch.deliveryState = diskRecord.deliveryState ?? null;
						watch.settledAt = diskRecord.settledAt ?? watch.settledAt;
						watch.summary = diskRecord.summary ?? watch.summary;
					}
					continue;
				}
				if (watch.intervalMs) {
					watch.nextCheckAt = diskRecord.nextCheckAt;
					watch.lastCheckedAt = diskRecord.lastCheckedAt;
					watch.lastError = diskRecord.lastError;
					if (watch.kind === "command") {
						watch.runs = diskRecord.runs;
						watch.summary = diskRecord.summary;
					}
					const ended = (watch.deadlineMs != null && clock() >= watch.deadlineMs) ||
						(watch.maxRuns != null && watch.runs >= watch.maxRuns);
					if (!ended && Date.parse(watch.nextCheckAt) > clock()) continue;
				}
				if (watch.kind === "timer" && diskRecord.at && diskRecord.at !== watch.at) {
					watch.at = diskRecord.at;
				}
			}
			liveActive.push(watch);
		}

		const nowForSlurm = clock();
		const batchedSlurmWatches = typeof probeOverrides.slurm === "function"
			? []
			: liveActive.filter((watch) => watch.kind === "slurm" && nowForSlurm >= (watch.nextProbeAt ?? 0));
		// The same job number can exist on different clusters. Never share an
		// SSH request across capability contexts, even for the same destination.
		const groups = new Map();
		for (const w of batchedSlurmWatches) {
			const key = w.sshTarget ? JSON.stringify([w.sshTarget, w.cwd, w.capabilitySessionId, w.grantId, w.sshFullAccess]) : "local";
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(w);
		}
		const commands = liveActive.filter(w => w.kind === "command");
		const slurmProbes = Promise.all([...groups.values()].map(probeSlurmBatch));
		for (const watch of liveActive) {
			if (watch.kind !== "timer" || disposed || watch.status !== "watching") continue;
			const previousError = watch.lastError;
			try {
				const fired = await fireDueTimer(watch);
				if (fired) newlySettled.push(fired);
			} catch (error) {
				if (!previousError) onWarning?.(publicWatch(watch), error.message);
			}
		}
		const [batches, commandResults] = await Promise.all([slurmProbes, Promise.all(commands.map(checkCommand))]);
		newlySettled.push(...commandResults.filter(Boolean));
		const slurmBatchResults = new Map(batches.flatMap(batch => [...batch]));
		const changes = [];

		for (const watch of liveActive) {
			if (watch.kind === "timer" || watch.kind === "command" || disposed || watch.status !== "watching") continue;
			let outcome = { settled: false };
			const probed = watch.kind !== "slurm" || slurmBatchResults.has(watch.id) || typeof probeOverrides.slurm === "function";
			try {
				if (watch.kind === "slurm" && typeof probeOverrides.slurm !== "function") {
					const batchEntry = slurmBatchResults.get(watch.id);
					if (batchEntry?.error) throw batchEntry.error;
					outcome = batchEntry?.outcome ?? { settled: false };
				} else {
					outcome = await evaluateWatch(watch);
				}
				if (disposed || watch.status !== "watching") continue;
				if (probed) watch.lastError = outcome.authError ?? null;
			} catch (error) {
				if (disposed || watch.status !== "watching") continue;
				watch.lastError = error?.code === "ENOENT" && watch.kind === "slurm" && !watch.sshTarget
					? "Local squeue not found. Set sshTarget for a remote Slurm cluster."
					: String(error?.message ?? error).slice(0, 400);
			}
			const checkMs = clock();
			watch.updatedAt = new Date(checkMs).toISOString();
			if (probed) watch.lastCheckedAt = watch.updatedAt;

			if (!outcome.settled && watch.deadlineMs !== null && checkMs >= watch.deadlineMs) {
				outcome = {
					settled: true,
					status: "timed_out",
					summary: `${watch.label} timed out after ${watch.timeoutMs}ms.` + (watch.lastError ? " Last probe failed: " + watch.lastError : ""),
				};
			}

			if (!outcome.settled && probed) {
				const disk = persisted.get(watch.id);
				if (watch.intervalMs) watch.nextCheckAt = new Date(checkMs + watch.intervalMs).toISOString();
				if (watch.intervalMs || !disk.lastCheckedAt || (disk.lastError ?? null) !== watch.lastError ||
					disk.slurmState !== watch.slurmState || checkMs - Date.parse(disk.lastCheckedAt) >= 60_000)
					changes.push(watch);
			}
			if (outcome.settled) {
				if (disposed || watch.status !== "watching") continue;
				const settledIso = new Date(checkMs).toISOString();
				const claimed = await withPersistedWatchesLock(async (merged) => {
					if (disposed || watch.status !== "watching") return false;
					const diskRecord = merged.get(watch.id);
					if (!diskRecord || diskRecord.status !== "watching") {
						watch.deliveryState = null;
						if (!diskRecord) watch.status = "cancelled";
						watches.delete(watch.id);
						return false;
					}
					watch.status = outcome.status;
					watch.settledAt = settledIso;
					watch.summary = outcome.summary;
					watch.lastError = null;
					watch.deliveryState = "pending";
					merged.set(watch.id, serializePersistedWatch(watch));
					await writePersistedMap(merged);
					return true;
				});
				if (claimed) {
					newlySettled.push(watch);
				}
			}
		}

		// Publish probe transitions and a bounded heartbeat for other readers.
		// Patch only live disk records so a concurrent cancel cannot be undone.
		const warnings = [];
		if (changes.length) await withPersistedWatchesLock(async merged => {
			let changed = false;
			for (const watch of changes) {
				const disk = merged.get(watch.id);
				if (disk?.status !== "watching" || disk.lastCheckedAt >= watch.lastCheckedAt) continue;
				if (watch.lastError && !disk.lastError) warnings.push(publicWatch(watch));
				Object.assign(disk, { lastCheckedAt: watch.lastCheckedAt, updatedAt: watch.updatedAt, lastError: watch.lastError });
				if (watch.intervalMs) disk.nextCheckAt = watch.nextCheckAt;
				if (watch.kind === "slurm") disk.slurmState = watch.slurmState;
				changed = true;
			}
			if (changed) await writePersistedMap(merged);
		});
		for (const watch of warnings) onWarning?.(watch, watch.lastError);

		const pendingDelivery = [...watches.values()].filter(
			(watch) =>
				watch.deliveryState === "pending" &&
				TERMINAL_STATUSES.has(watch.status) &&
				watch.status !== "cancelled" &&
				matchesRegisteredScopes(watch),
		);

		for (const watch of pendingDelivery) {
			if (disposed || watch.status === "cancelled" || watch.deliveryState !== "pending") continue;
			const claim = await withPersistedWatchesLock(async (merged) => {
				const diskEntry = merged.get(watch.id);
				if (!diskEntry || diskEntry.status === "cancelled" || diskEntry.deliveryState !== "pending") {
					watch.deliveryState = null;
					watches.delete(watch.id);
					return { status: "gone" };
				}
				const claimedAtMs = Date.parse(diskEntry.deliveryClaimedAt ?? "");
				if (
					diskEntry.deliveryClaimOwner
					&& diskEntry.deliveryClaimOwner !== supervisorInstanceId
					&& Number.isFinite(claimedAtMs)
					&& clock() - claimedAtMs < DELIVERY_CLAIM_LEASE_MS
				) {
					return { status: "leased" };
				}
				if (!onSettled) {
					merged.delete(watch.id);
					await writePersistedMap(merged);
					watch.deliveryState = "delivered";
					watch.updatedAt = new Date(clock()).toISOString();
					watches.delete(watch.id);
					return { status: "no_handler" };
				}
				merged.set(watch.id, {
					...diskEntry,
					deliveryClaimedAt: new Date(clock()).toISOString(),
					deliveryClaimOwner: supervisorInstanceId,
				});
				await writePersistedMap(merged);
				return { status: "claimed" };
			});
			if (claim.status !== "claimed") continue;
			const snapshot = publicWatch(watch);
			try {
				await onSettled(snapshot);
				watch.deliveryState = "delivered";
				watch.lastError = null;
				watch.updatedAt = new Date(clock()).toISOString();
				await withPersistedWatchesLock(async (merged) => {
					if (merged.delete(watch.id)) {
						await writePersistedMap(merged);
					}
					watches.delete(watch.id);
				});
			} catch (error) {
				watch.deliveryState = "pending";
				const previouslyFailed = Boolean(watch.lastError);
				watch.lastError = error instanceof Error ? error.message : String(error);
				watch.updatedAt = new Date(clock()).toISOString();
				await withPersistedWatchesLock(async (merged) => {
					if (merged.has(watch.id)) {
						merged.set(watch.id, serializePersistedWatch(watch));
						await writePersistedMap(merged);
					}
				});
				if (!previouslyFailed) onWarning?.(publicWatch(watch), "Delivery failed: " + watch.lastError);
			}
		}

		if (!hasPendingWork()) stopTimer();
		else ensureTimer();

		return newlySettled.map((watch) => publicWatch(watch));
	};

	const pollOnce = () => {
		if (disposed) return Promise.resolve([]);
		const run = async () => {
			inFlightPoll = runPollPass();
			try {
				return await inFlightPoll;
			} finally {
				inFlightPoll = null;
			}
		};
		const next = pollQueue.then(run, run);
		pollQueue = next.catch(() => []);
		return next;
	};

	const start = async (spec) => {
		if (disposed) throw new Error("Run supervisor has been disposed");
		const watch = buildWatchRecord({ ...spec, kind: spec.kind ?? "timer" }, clock());
		if (watch.kind === "command") {
			watch.commandFullAccess = watch.ownerFullAccess !== false && researchPiFullAccessEnabled(env);
			watch.grantId = await authorizeCommand(watch, commandOptions);
		} else if (watch.sshTarget) {
			watch.sshFullAccess = watch.ownerFullAccess !== false && researchPiFullAccessEnabled(env);
			await authorizeSlurmTarget(watch);
		}
		if (watches.has(watch.id)) {
			throw new Error(`Watch ${watch.id} already exists`);
		}
		const auth = await checkWatchAuthorization(watch);
		if (!auth.allowed) {
			throw new Error(auth.reason);
		}
		await withPersistedWatchesLock(async (merged) => {
			if (disposed) throw new Error("Run supervisor has been disposed");
			if (watches.has(watch.id) || merged.has(watch.id)) {
				throw new Error(`Watch ${watch.id} already exists`);
			}
			if (shouldPersistWatch(watch)) {
				merged.set(watch.id, serializePersistedWatch(watch));
				await writePersistedMap(merged);
			}
			watches.set(watch.id, watch);
		});
		ensureTimer();
		return publicWatch(watch);
	};

	const list = (filter = {}) => {
		const results = [];
		for (const watch of watches.values()) {
			if (!matchesWatchFilter(watch, filter)) continue;
			results.push(publicWatch(watch));
		}
		return results;
	};

	const listAll = async (filter = {}) => {
		const persisted = await readPersistedRecords();
		const nowMs = clock();
		const persistedById = new Map();
		for (const item of persisted) {
			if (!item || typeof item !== "object" || !item.id) continue;
			try {
				const watch = buildWatchRecord({
					...item,
					createdAtMs: item.createdAt ? Date.parse(item.createdAt) : nowMs,
					deadlineMs: item.deadlineAt ? Date.parse(item.deadlineAt) : undefined,
				}, nowMs);
				persistedById.set(watch.id, watch);
			} catch {
				// Skip malformed persisted watch records.
			}
		}

		const byId = new Map();
		for (const watch of watches.values()) {
			const diskWatch = persistedById.get(watch.id);
			if (diskWatch) {
				if (matchesWatchFilter(diskWatch, filter)) {
					byId.set(diskWatch.id, publicWatch(diskWatch));
				}
				continue;
			}
			if (watch.status === "watching" || watch.deliveryState === "pending") continue;
			if (matchesWatchFilter(watch, filter)) {
				byId.set(watch.id, publicWatch(watch));
			}
		}
		for (const watch of persistedById.values()) {
			if (byId.has(watch.id)) continue;
			if (matchesWatchFilter(watch, filter)) {
				byId.set(watch.id, publicWatch(watch));
			}
		}
		return [...byId.values()];
	};

	const cancel = async (id) => {
		const normalized = normalizeWatchId(id);
		const result = await withPersistedWatchesLock(async (merged) => {
			const localWatch = watches.get(normalized);
			const diskRecord = merged.get(normalized);
			if (!diskRecord) {
				if (localWatch && localWatch.status !== "watching") {
					return publicWatch(localWatch);
				}
				if (localWatch) {
					localWatch.status = "cancelled";
					localWatch.deliveryState = null;
					watches.delete(normalized);
				}
				return null;
			}
			if (diskRecord.status !== "watching") {
				if (localWatch && localWatch.status === "watching") {
					localWatch.deliveryState = null;
					watches.delete(normalized);
				}
				try {
					const settledWatch = buildWatchRecord({
						...diskRecord,
						createdAtMs: diskRecord.createdAt ? Date.parse(diskRecord.createdAt) : clock(),
						deadlineMs: diskRecord.deadlineAt ? Date.parse(diskRecord.deadlineAt) : undefined,
					}, clock());
					return publicWatch(settledWatch);
				} catch {
					return { ...diskRecord };
				}
			}

			const nowIso = new Date(clock()).toISOString();
			merged.delete(normalized);
			await writePersistedMap(merged);

			if (localWatch) {
				localWatch.probeController?.abort();
				localWatch.status = "cancelled";
				localWatch.deliveryState = null;
				localWatch.updatedAt = nowIso;
				localWatch.settledAt = nowIso;
				localWatch.summary = `${localWatch.label} cancelled.`;
				watches.delete(normalized);
				return publicWatch(localWatch);
			}

			const cancelledWatch = buildWatchRecord({
				...diskRecord,
				createdAtMs: diskRecord.createdAt ? Date.parse(diskRecord.createdAt) : clock(),
				deadlineMs: diskRecord.deadlineAt ? Date.parse(diskRecord.deadlineAt) : undefined,
			}, clock());
			cancelledWatch.status = "cancelled";
			cancelledWatch.deliveryState = null;
			cancelledWatch.updatedAt = nowIso;
			cancelledWatch.settledAt = nowIso;
			cancelledWatch.summary = `${cancelledWatch.label} cancelled.`;
			return publicWatch(cancelledWatch);
		});
		if (!hasPendingWork()) stopTimer();
		return result;
	};

	const rehydrate = async (scope) => {
		if (disposed) return [];
		if (scope !== undefined) registerScope(scope);
		const records = await readPersistedRecords();
		const diskById = new Map();
		for (const item of records) {
			if (item && typeof item === "object" && item.id) diskById.set(item.id, item);
		}
		// Sync deletions and in-place timer/status updates for watches already loaded in memory.
		for (const [id, local] of [...watches.entries()]) {
			const diskRecord = diskById.get(id);
			if (!diskRecord) {
				if (local.status === "watching" || local.deliveryState === "pending") {
					watches.delete(id);
				}
				continue;
			}
			if (local.kind === "timer" && diskRecord.kind === "timer" && diskRecord.at && diskRecord.at !== local.at) {
				local.at = diskRecord.at;
				local.updatedAt = diskRecord.updatedAt ?? local.updatedAt;
			}
			if (diskRecord.status === "cancelled") {
				watches.delete(id);
			} else if (diskRecord.status !== local.status && TERMINAL_STATUSES.has(diskRecord.status)) {
				if (diskRecord.deliveryState === "pending") {
					local.status = diskRecord.status;
					local.deliveryState = "pending";
					local.settledAt = diskRecord.settledAt ?? local.settledAt;
					local.summary = diskRecord.summary ?? local.summary;
				} else {
					watches.delete(id);
				}
			}
		}
		const loaded = [];
		const nowMs = clock();
		for (const item of records) {
			if (!item || typeof item !== "object") continue;
			const isActive = item.status === "watching";
			const isPendingDelivery = item.deliveryState === "pending" && TERMINAL_STATUSES.has(item.status) && item.status !== "cancelled";
			if (!isActive && !isPendingDelivery) continue;
			if (!item.id || watches.has(item.id)) continue;
			try {
				const watch = buildWatchRecord({
					...item,
					createdAtMs: item.createdAt ? Date.parse(item.createdAt) : nowMs,
					deadlineMs: item.deadlineAt ? Date.parse(item.deadlineAt) : undefined,
				}, nowMs);
				if (!matchesRegisteredScopes(watch)) continue;
				watches.set(watch.id, watch);
				loaded.push(publicWatch(watch));
			} catch {
				// Skip malformed persisted watch records.
			}
		}
		if (hasPendingWork()) ensureTimer();
		else stopTimer();
		return loaded;
	};

	let registrations;
	const observeRegistrations = async scope => {
		registerScope(scope);
		await mkdir(dirname(watchesPath), { recursive: true, mode: 0o700 });
		if (!registrations && !disposed) {
			registrations = watchDirectory(dirname(watchesPath), { persistent: false }, (_event, name) => {
				if (!disposed && (!name || name === "watches.json")) void rehydrate().catch(error => console.error("Watch registration:", error.message));
			});
		}
		return rehydrate();
	};

	const dispose = async () => {
		if (disposed) return;
		disposed = true;
		registrations?.close();
		for (const watch of watches.values()) watch.probeController?.abort();
		stopTimer();
		if (supervisors.get(stateRoot) === api) supervisors.delete(stateRoot);
		await pollQueue.catch(() => undefined);
		await persistChain.catch(() => undefined);
		watches.clear();
		registeredScopes.clear();
	};

	const api = {
		stateRoot,
		watchesPath,
		start,
		list,
		listAll,
		cancel,
		observeRegistrations,
		rehydrate,
		registerScope,
		unregisterScope,
		pollOnce,
		dispose,
		setOnSettled(handler) {
			onSettled = typeof handler === "function" ? handler : null;
		},
		setOnWarning(handler) { onWarning = handler; },
	};

	return api;
}

export function getRunSupervisor(options = {}) {
	const stateRoot = resolve(options.stateRoot ?? process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	let supervisor = supervisors.get(stateRoot);
	if (!supervisor) {
		supervisor = createRunSupervisor({ ...options, stateRoot });
		supervisors.set(stateRoot, supervisor);
	} else if (typeof options.onSettled === "function") {
		supervisor.setOnSettled(options.onSettled);
		supervisor.setOnWarning(options.onWarning);
	}
	return supervisor;
}

export async function disposeAllRunSupervisors() {
	const active = [...supervisors.values()];
	supervisors.clear();
	await Promise.all(active.map((supervisor) => supervisor.dispose()));
}
