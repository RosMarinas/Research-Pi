import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

const WATCH_KINDS = new Set(["file", "pid", "slurm"]);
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

function defaultLabel(spec) {
	if (spec.kind === "file") return `file:${basename(spec.path)}`;
	if (spec.kind === "pid") return `pid:${spec.pid}`;
	return `slurm:${spec.jobId}`;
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
		kind: watch.kind,
		status: watch.status,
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
		...(watch.lastError ? { lastError: watch.lastError } : {}),
	};
}

function buildWatchRecord(spec, nowMs) {
	const kind = String(spec?.kind ?? "").trim();
	if (!WATCH_KINDS.has(kind)) {
		throw new Error(`Unsupported watch kind: ${spec?.kind}. Expected file, pid, or slurm.`);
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

	const base = {
		id,
		kind,
		status: spec.status === "watching" || !spec.status ? "watching" : String(spec.status),
		label: String(spec.label ?? "").trim() || defaultLabel({ ...spec, kind }),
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
		projectKey: spec.projectKey ?? null,
		branchId: spec.branchId ?? null,
		workspaceKey: spec.workspaceKey ?? null,
		runtimeRoot: spec.runtimeRoot ?? null,
		researchTrackRef: spec.researchTrackRef ?? null,
		lastError: spec.lastError ?? null,
	};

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
			label: String(spec.label ?? "").trim() || `file:${basename(path)}`,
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
			label: String(spec.label ?? "").trim() || `pid:${pid}`,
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
		label: String(spec.label ?? "").trim() || `slurm:${jobId}`,
	};
}

export function createRunSupervisor(options = {}) {
	const stateRoot = resolve(options.stateRoot ?? process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0 ? options.intervalMs : 5000;
	const watchesPath = join(stateRoot, "supervisor", "watches.json");
	const clock = options.now ?? (() => Date.now());
	let onSettled = typeof options.onSettled === "function" ? options.onSettled : null;

	const probeOverrides = options.probes ?? {};
	const probeStat = probeOverrides.stat ?? stat;
	const probeReadFile = probeOverrides.readFile ?? ((path) => readFile(path, "utf8"));
	const probeKill = probeOverrides.kill ?? defaultKill;
	const probeExec = probeOverrides.exec ?? defaultExec;

	const watches = new Map();
	let timer = null;
	let disposed = false;
	let persistChain = Promise.resolve();
	let pollQueue = Promise.resolve();
	let inFlightPoll = null;

	const persistActiveWatches = () => {
		const active = [...watches.values()]
			.filter((watch) => watch.status === "watching")
			.map((watch) => publicWatch(watch));
		const payload = JSON.stringify({ version: 1, watches: active }, null, 2);
		const write = async () => {
			await mkdir(dirname(watchesPath), { recursive: true, mode: 0o700 });
			const temporary = `${watchesPath}.${randomUUID()}.tmp`;
			await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
			await rename(temporary, watchesPath);
		};
		persistChain = persistChain.then(write, write);
		return persistChain;
	};

	const stopTimer = () => {
		if (!timer) return;
		clearInterval(timer);
		timer = null;
	};

	const hasActiveWatches = () => {
		for (const watch of watches.values()) {
			if (watch.status === "watching") return true;
		}
		return false;
	};

	const ensureTimer = () => {
		if (disposed || timer || !hasActiveWatches()) return;
		timer = setInterval(() => {
			if (disposed || inFlightPoll) return;
			void pollOnce().catch(() => undefined);
		}, intervalMs);
		timer.unref?.();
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
		let rawOutcome;
		if (watch.kind === "file") rawOutcome = await probeFileWatch(watch);
		else if (watch.kind === "pid") rawOutcome = await probePidWatch(watch);
		else rawOutcome = await probeSlurmWatch(watch);
		return normalizeProbeOutcome(watch, rawOutcome);
	};

	const runPollPass = async () => {
		if (disposed) return [];
		const currentMs = clock();
		const active = [...watches.values()].filter((watch) => watch.status === "watching");
		const newlySettled = [];

		for (const watch of active) {
			if (disposed || watch.status !== "watching") continue;
			let outcome = { settled: false };
			try {
				outcome = await evaluateWatch(watch);
				watch.lastError = null;
			} catch (error) {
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
				watch.status = outcome.status;
				watch.settledAt = new Date(checkMs).toISOString();
				watch.summary = outcome.summary;
				newlySettled.push(watch);
			}
		}

		if (newlySettled.length) {
			await persistActiveWatches();
			for (const watch of newlySettled) {
				if (disposed) break;
				const snapshot = publicWatch(watch);
				if (onSettled) {
					try {
						await onSettled(snapshot);
					} catch {
						// Do not let notification failure interrupt other settled watches.
					}
				}
			}
		}

		if (!hasActiveWatches()) stopTimer();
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
		watches.set(watch.id, watch);
		await persistActiveWatches();
		ensureTimer();
		return publicWatch(watch);
	};

	const list = (filter = {}) => {
		const results = [];
		for (const watch of watches.values()) {
			if (filter.status && filter.status !== "all" && watch.status !== filter.status) continue;
			if (filter.activeOnly && watch.status !== "watching") continue;
			if (filter.kind && watch.kind !== filter.kind) continue;
			if (filter.workstreamId !== undefined && watch.workstreamId !== filter.workstreamId) continue;
			if (filter.projectKey !== undefined && watch.projectKey && watch.projectKey !== filter.projectKey) continue;
			if (filter.branchId !== undefined && (watch.branchId ?? null) !== (filter.branchId ?? null)) continue;
			if (filter.workspaceKey !== undefined && watch.workspaceKey && watch.workspaceKey !== filter.workspaceKey) continue;
			results.push(publicWatch(watch));
		}
		return results;
	};

	const cancel = async (id) => {
		const normalized = normalizeWatchId(id);
		const watch = watches.get(normalized);
		if (!watch) return null;
		if (watch.status !== "watching") return publicWatch(watch);
		const nowIso = new Date(clock()).toISOString();
		watch.status = "cancelled";
		watch.updatedAt = nowIso;
		watch.settledAt = nowIso;
		watch.summary = `${watch.label} cancelled.`;
		await persistActiveWatches();
		if (!hasActiveWatches()) stopTimer();
		return publicWatch(watch);
	};

	const rehydrate = async () => {
		if (disposed) return [];
		let parsed;
		try {
			parsed = JSON.parse(await readFile(watchesPath, "utf8"));
		} catch (error) {
			if (error?.code === "ENOENT") return [];
			return [];
		}
		const records = Array.isArray(parsed?.watches) ? parsed.watches : [];
		const loaded = [];
		const nowMs = clock();
		for (const item of records) {
			if (!item || typeof item !== "object" || item.status !== "watching") continue;
			if (!item.id || watches.has(item.id)) continue;
			try {
				const watch = buildWatchRecord({
					...item,
					createdAtMs: item.createdAt ? Date.parse(item.createdAt) : nowMs,
					deadlineMs: item.deadlineAt ? Date.parse(item.deadlineAt) : undefined,
				}, nowMs);
				watches.set(watch.id, watch);
				loaded.push(publicWatch(watch));
			} catch {
				// Skip malformed persisted watch records.
			}
		}
		if (hasActiveWatches()) ensureTimer();
		return loaded;
	};

	const dispose = async () => {
		if (disposed) return;
		disposed = true;
		stopTimer();
		if (supervisors.get(stateRoot) === api) supervisors.delete(stateRoot);
		await pollQueue.catch(() => undefined);
		await persistChain.catch(() => undefined);
		watches.clear();
	};

	const api = {
		stateRoot,
		watchesPath,
		start,
		list,
		cancel,
		rehydrate,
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
