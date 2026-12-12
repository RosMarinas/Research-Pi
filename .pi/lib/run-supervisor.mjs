import { watch as watchDirectory } from "node:fs";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
	isForbiddenCredentialRead,
	listCapabilityGrants,
	prepareCapabilityRequest,
	resolveCapabilityContext,
} from "./host-capabilities.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
import {
	isSensitiveProjectPath,
	isWithinRoot,
	researchPiFullAccessEnabled,
	resolveBoundaryPath,
	resolveProjectRoot,
} from "./project-boundary.mjs";

const execFile = promisify(execFileCallback);

const WATCH_KINDS = new Set(["file", "pid", "slurm", "timer"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "timed_out", "cancelled"]);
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

function normalizeWatchId(id) {
	const value = String(id ?? "").trim();
	if (!value || /[\s/\\]/.test(value)) throw new Error(`Invalid watch id: ${id}`);
	return value;
}

function createWatchId() {
	return `watch-${Date.now().toString(36)}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

function parseSlurmState(raw) {
	const lines = String(raw ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (!lines.length) return null;
	const token = lines[0].split(/\s+/)[0].replace(/\+$/, "").toUpperCase();
	return token || null;
}

function classifySlurmState(state) {
	if (!state) return null;
	if (state === "COMPLETED") return "completed";
	if (SLURM_FAILED_STATES.has(state)) return "failed";
	if (SLURM_ACTIVE_STATES.has(state)) return "active";
	return null;
}

async function defaultExec(command, args) {
	try {
		const { stdout, stderr } = await execFile(command, args, {
			encoding: "utf8",
			timeout: 5000,
			maxBuffer: 1024 * 1024,
		});
		return { code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
	} catch (error) {
		if (error?.code === "ENOENT") throw error;
		return {
			code: typeof error?.code === "number" ? error.code : 1,
			stdout: String(error?.stdout ?? ""),
			stderr: String(error?.stderr ?? error?.message ?? ""),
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
		summary: watch.summary ?? null,
		createdAt: watch.createdAt,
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
				slurmState: watch.slurmState ?? null,
			}
			: {}),
		...(watch.kind === "timer" ? { at: watch.at, everyMs: watch.everyMs } : {}),
		...(watch.lastError ? { lastError: watch.lastError } : {}),
	};
}

function serializePersistedWatch(watch) {
	const record = publicWatch(watch);
	if (watch.capabilitySessionId) record.capabilitySessionId = watch.capabilitySessionId;
	if (watch.projectRoot) record.projectRoot = watch.projectRoot;
	if (watch.ownerActorId) record.ownerFullAccess = watch.ownerFullAccess === true;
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

/**
 * Authorize reading a target watch path against the project boundary,
 * sensitive-file rules, and external-read capability grants.
 */
export async function authorizeWatchReadPath(targetPath, watch = {}, options = {}) {
	const env = options.env ?? process.env;
	if (watch.ownerFullAccess !== false && researchPiFullAccessEnabled(env)) return { allowed: true };
	const rawRoot = watch.projectRoot ?? watch.cwd ?? options.projectRoot ?? options.cwd;
	if (!rawRoot) return { allowed: true };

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
		const matchesTarget = (grant) =>
			grant?.kind === "external-read" &&
			(grant.directory ? isWithinRoot(grant.target, info.resolvedPath) : grant.target === info.resolvedPath);
		const persistentGrant = grants.find(
			(grant) => matchesTarget(grant) && (grant.scope === "session" || grant.scope === "project"),
		);
		if (!persistentGrant) {
			if (grants.some((grant) => matchesTarget(grant) && grant.scope === "once")) {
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
		throw new Error(`Unsupported watch kind: ${spec?.kind}. Expected file, pid, slurm, or timer.`);
	}
	const id = spec.id !== undefined ? normalizeWatchId(spec.id) : createWatchId();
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
	};

	if (kind === "timer") {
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
	if (!jobId || /\s/.test(jobId)) {
		throw new Error(`slurm watch requires a valid non-empty jobId, got: ${spec.jobId}`);
	}
	return {
		...base,
		jobId,
		slurmState: spec.slurmState ?? null,
		label: base.label || `slurm:${jobId}`,
	};
}

export function createRunSupervisor(options = {}) {
	const stateRoot = resolve(options.stateRoot ?? process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 5000;
	const watchesPath = join(stateRoot, "supervisor", "watches.json");
	const lockPath = join(stateRoot, "supervisor", "watches.lock");
	const clock = options.now ?? (() => Date.now());
	let onSettled = typeof options.onSettled === "function" ? options.onSettled : null;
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
		registeredScopes.set(scopeKey(normalized), normalized);
		return normalized;
	};

	const matchesRegisteredScopes = (watch) => {
		if (registeredScopes.size === 0) return true;
		for (const scope of registeredScopes.values()) {
			if (watchMatchesScope(watch, scope)) return true;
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
			let content;
			try {
				content = await probeReadFile(watch.path);
			} catch (error) {
				if (error?.code === "ENOENT") return { settled: false };
				throw error;
			}
			const text = String(content ?? "");
			if (watch.nonEmpty && text.length === 0) return { settled: false };
			watch.compiledRegex.lastIndex = 0;
			if (!watch.compiledRegex.test(text)) return { settled: false };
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

	const probeSlurmWatch = async (watch) => {
		if (typeof probeOverrides.slurm === "function") {
			return await probeOverrides.slurm(publicWatch(watch));
		}
		let squeueState = null;
		let squeueError = null;
		try {
			const squeueRes = await probeExec("squeue", ["-h", "-j", watch.jobId, "-o", "%T"]);
			squeueState = parseSlurmState(squeueRes?.stdout);
		} catch (error) {
			squeueError = error;
		}
		if (squeueState) {
			watch.slurmState = squeueState;
			const kind = classifySlurmState(squeueState);
			if (kind === "completed") {
				return { settled: true, status: "completed", summary: `Slurm job ${watch.jobId} reached state ${squeueState}.` };
			}
			if (kind === "failed") {
				return { settled: true, status: "failed", summary: `Slurm job ${watch.jobId} ended with state ${squeueState}.` };
			}
			if (kind === "active") return { settled: false };
		}

		let sacctRes;
		try {
			sacctRes = await probeExec("sacct", ["-n", "-X", "-j", watch.jobId, "-o", "State"]);
		} catch (error) {
			if (squeueError) throw squeueError;
			throw error;
		}
		const sacctState = parseSlurmState(sacctRes?.stdout);
		if (sacctState) {
			watch.slurmState = sacctState;
			const kind = classifySlurmState(sacctState);
			if (kind === "completed") {
				return { settled: true, status: "completed", summary: `Slurm job ${watch.jobId} reached state ${sacctState}.` };
			}
			if (kind === "failed") {
				return { settled: true, status: "failed", summary: `Slurm job ${watch.jobId} ended with state ${sacctState}.` };
			}
			if (kind === "active") return { settled: false };
		}
		if (squeueError) throw squeueError;
		return { settled: false };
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
			};
		}
		return { settled: false };
	};

	const evaluateWatch = async (watch) => {
		if (watch.kind === "file" || watch.kind === "pid") {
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
		else rawOutcome = await probeSlurmWatch(watch);
		return normalizeProbeOutcome(watch, rawOutcome);
	};

	const fireDueTimer = async (watch) => {
		if (clock() < Date.parse(watch.at)) return;
		// Serialize delivery with cancellation and any other Host serving this timer.
		return withPersistedWatchesLock(async (merged) => {
			const record = merged.get(watch.id);
			if (!record) {
				watches.delete(watch.id);
				return;
			}
			watch.at = record.at;
			const dueMs = Date.parse(record.at);
			if (disposed || clock() < dueMs) return;
			const firedAt = new Date(clock()).toISOString();
			const fired = { ...watch, status: "completed", settledAt: firedAt, updatedAt: firedAt, summary: watch.label, lastError: null };
			const delivery = await onSettled?.(publicWatch(fired));
			let next = { ...fired, deliveryState: "delivered" };
			if (watch.everyMs && !delivery?.retired) {
				// Keep the original cadence and coalesce missed occurrences into this delivery.
				const steps = Math.max(1, Math.floor((clock() - dueMs) / watch.everyMs) + 1);
				next = { ...watch, at: new Date(dueMs + steps * watch.everyMs).toISOString(), updatedAt: firedAt, lastError: null };
				merged.set(watch.id, serializePersistedWatch(next));
			} else {
				merged.delete(watch.id);
			}
			await writePersistedMap(merged);
			watches.set(watch.id, next);
			return fired;
		});
	};

	const runPollPass = async () => {
		if (disposed) return [];
		const active = [...watches.values()].filter(
			(watch) => watch.status === "watching" && matchesRegisteredScopes(watch),
		);
		const newlySettled = [];
		// Actor cancellation may come from a different process. Stop probing
		// even when a cancelled file or PID would otherwise never settle.
		const persisted = active.some(watch => watch.ownerActorId) ? await readMergedPersistedMap() : null;

		for (const watch of active) {
			if (disposed || watch.status !== "watching") continue;
			if (watch.ownerActorId && persisted && !persisted.has(watch.id)) {
				watches.delete(watch.id);
				continue;
			}
			let outcome = { settled: false };
			try {
				if (watch.kind === "timer") {
					const fired = await fireDueTimer(watch);
					if (fired) newlySettled.push(fired);
					continue;
				}
				outcome = await evaluateWatch(watch);
				if (disposed || watch.status !== "watching") continue;
				watch.lastError = outcome.authError ?? null;
			} catch (error) {
				if (disposed || watch.status !== "watching") continue;
				watch.lastError = error instanceof Error ? error.message : String(error);
			}
			const checkMs = clock();
			watch.updatedAt = new Date(checkMs).toISOString();

			if (!outcome.settled && watch.deadlineMs !== null && checkMs >= watch.deadlineMs) {
				outcome = {
					settled: true,
					status: "timed_out",
					summary: `${watch.label} timed out after ${watch.timeoutMs}ms.`,
				};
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

		const pendingDelivery = [...watches.values()].filter(
			(watch) =>
				watch.deliveryState === "pending" &&
				TERMINAL_STATUSES.has(watch.status) &&
				watch.status !== "cancelled" &&
				matchesRegisteredScopes(watch),
		);

		for (const watch of pendingDelivery) {
			if (disposed || watch.status === "cancelled" || watch.deliveryState !== "pending") continue;
			const persistedNow = await readPersistedRecords();
			const diskEntry = persistedNow.find((item) => item?.id === watch.id);
			if (!diskEntry || diskEntry.status === "cancelled" || diskEntry.deliveryState !== "pending") {
				watch.deliveryState = null;
				watches.delete(watch.id);
				continue;
			}
			const snapshot = publicWatch(watch);
			if (onSettled) {
				try {
					await onSettled(snapshot);
					watch.deliveryState = "delivered";
					watch.lastError = null;
					watch.updatedAt = new Date(clock()).toISOString();
					await withPersistedWatchesLock(async (merged) => {
						if (merged.delete(watch.id)) {
							await writePersistedMap(merged);
						}
					});
				} catch (error) {
					watch.deliveryState = "pending";
					watch.lastError = error instanceof Error ? error.message : String(error);
					watch.updatedAt = new Date(clock()).toISOString();
					await withPersistedWatchesLock(async (merged) => {
						if (merged.has(watch.id)) {
							merged.set(watch.id, serializePersistedWatch(watch));
							await writePersistedMap(merged);
						}
					});
				}
			} else {
				watch.deliveryState = "delivered";
				watch.updatedAt = new Date(clock()).toISOString();
				await withPersistedWatchesLock(async (merged) => {
					if (merged.delete(watch.id)) {
						await writePersistedMap(merged);
					}
				});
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
		const watch = buildWatchRecord(spec, clock());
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
				localWatch.status = "cancelled";
				localWatch.deliveryState = null;
				localWatch.updatedAt = nowIso;
				localWatch.settledAt = nowIso;
				localWatch.summary = `${localWatch.label} cancelled.`;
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
		pollOnce,
		dispose,
		setOnSettled(handler) {
			onSettled = typeof handler === "function" ? handler : null;
		},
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
	}
	return supervisor;
}

export async function disposeAllRunSupervisors() {
	const active = [...supervisors.values()];
	supervisors.clear();
	await Promise.all(active.map((supervisor) => supervisor.dispose()));
}
