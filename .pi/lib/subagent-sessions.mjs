import { isReadOnlySubagent as isReadOnlyJob, resumeReadOnly } from "./subagent-access.mjs";
import { executeActorWatch } from "./subagent-run-watch.mjs";
import { runtimePerformance } from "./runtime-performance.mjs";
import { buildSubagentSystemPrompt } from "./research-prompts.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve, relative, isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { sanitizeBoundaryEnvironment } from "./project-boundary.mjs";
import { redactSensitiveText } from "./sensitive-text.mjs";
import { parseTextSubagentResult, subagentModelCard } from "./subagent-message.mjs";
import { runtimeMemoryPolicy, retainEvent } from "./runtime-memory-policy.mjs";
import { idleSubagentCandidates } from "./subagent-idle.mjs";
import { readSessionIdentity } from "./lazy-session-history.mjs";
import { normalizeWorkstreamId } from "./research-workstreams.mjs";

const FINAL_STATUSES = new Set(["completed", "failed", "cancelled", "input_required"]);
const BACKENDS = new Set(["pi", "antigravity"]);
const DELTA_EVENT_TYPES = new Set(["assistant_delta", "thinking_delta"]);
const MAX_EVENTS = 240;
const REHYDRATE_CONCURRENCY = 16;

function isSafeJobId(id) {
	return typeof id === "string" && id.length > 0 && !id.includes("/") && !id.includes("\\") && id !== "." && id !== ".." && !id.includes("..");
}

async function mapBounded(items, concurrency, mapper) {
	if (!items.length) return [];
	const results = new Array(items.length);
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const index = cursor++;
			results[index] = await mapper(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

function deltaJobView(job) {
	return {
		id: job.id,
		actionId: job.actionId,
		actorId: job.actorId,
		backend: job.backend,
		role: job.role,
		mode: job.role,
		status: job.status,
		stalled: Boolean(job.stalled),
		turn: job.turn,
		residency: job.residency ?? (job.closed ? "closed" : "warm"),
		cwd: job.cwd,
		workspaceKey: job.workspaceKey,
		projectKey: job.projectKey,
		branchId: job.branchId ?? null,
		workstreamId: job.workstreamId ?? null,
		researchTrackRef: job.researchTrackRef,
	};
}

function scheduleKillEscalation(child, { firstSignal = "SIGTERM", delayMs = 3_000 } = {}) {
	if (!child || child.exitCode != null || child.signalCode != null) return;
	try { child.kill(firstSignal); } catch { return; }
	let exited = false;
	const timer = setTimeout(() => {
		if (exited || child.exitCode != null || child.signalCode != null) return;
		try { child.kill("SIGKILL"); } catch { /* already exited */ }
	}, delayMs);
	timer.unref?.();
	const clear = () => {
		if (exited) return;
		exited = true;
		clearTimeout(timer);
	};
	child.once?.("close", clear);
	child.once?.("exit", clear);
}
const DEFAULT_STARTUP_STALL_MS = (() => {
	const raw = process.env.RESEARCH_PI_SUBAGENT_STARTUP_STALL_MS;
	if (raw === undefined || raw === "") return 90_000;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 90_000;
})();

function normalizeWs(value) {
	if (value === null || value === undefined) return null;
	const raw = String(value).trim();
	return raw ? normalizeWorkstreamId(raw, null) : null;
}

function now() {
	return new Date().toISOString();
}

function compact(value, limit = 600) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}

function assistantText(message) {
	if (!message || message.role !== "assistant") return "";
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";
	return message.content.filter((part) => part?.type === "text").map((part) => part.text).join("\n").trim();
}

function createJobId(backend) {
	return `${backend}-${now().replace(/[:.]/g, "-")}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

function publicJob(job) {
	const readOnly = isReadOnlyJob(job);
	return {
		id: job.id,
		actionId: job.actionId,
		actorId: job.actorId,
		backend: job.backend,
		role: job.role,
		mode: job.role,
		readOnly,
		mission: job.mission,
		task: job.task,
		model: job.model,
		thinking: job.thinking,
		contextUsage: job.contextUsage,
		reasoningEffort: job.thinking,
		writeScope: job.writeScope ?? (readOnly ? [] : ["."]),
		waveId: job.waveId ?? null,
		waitForWave: job.waitForWave ?? null,
		waveStartedAt: Number.isFinite(job.waveStartedAt) ? job.waveStartedAt : null,
		resourceClaims: job.resourceClaims ?? [],
		experiment: job.experiment ?? null,
		timeoutMinutes: job.timeoutMinutes ?? null,
		status: job.status,
		stalled: Boolean(job.stalled),
		stallReason: job.stallReason ?? null,
		lastActivityAt: job.lastActivityAt ?? null,
		reusable: !job.retired && (job.residency === "cold" || job.closed !== true),
		residency: job.residency ?? (job.closed ? "closed" : "warm"),
		resultPath: job.resultPath ?? null,
		progress: job.progress,
		pendingRequest: job.pendingRequest,
		performance: job.performance,
		cwd: job.cwd,
		workspaceKey: job.workspaceKey,
		projectKey: job.projectKey,
		branchId: job.branchId ?? null,
		workstreamId: job.workstreamId ?? null,
		researchTrackRef: job.researchTrackRef,
		activityPath: job.activityPath,
		nativeTerminal: job.closed ? null : job.nativeTerminal,
		createdAt: job.createdAt,
		startedAt: job.startedAt,
		finishedAt: job.finishedAt,
		turn: job.turn,
		reportToLeader: job.reportToLeader,
		result: job.result,
		error: job.error,
		...(job.cancelledByShutdown ? { cancelledByShutdown: true } : {}),
		backendSessionId: job.backendSessionId,
		conversationId: job.conversationId,
		sessionId: job.sessionId,
		resumeSessionFile: job.resumeSessionFile ?? null,
		events: job.events.slice(-MAX_EVENTS),
	};
}

function durableJob(job) {
	return {
		version: 1,
		id: job.id,
		actionId: job.actionId,
		actorId: job.actorId,
		backend: job.backend,
		role: job.role,
		readOnly: isReadOnlyJob(job),
		fullAccess: Boolean(job.fullAccess),
		leaderSessionId: job.leaderSessionId ?? null,
		mission: job.mission ?? null,
		model: job.model ?? "inherit",
		thinking: job.thinking ?? "inherit",
		writeScope: job.writeScope ?? (isReadOnlyJob(job) ? [] : ["."]),
		waveId: job.waveId ?? null,
		waitForWave: job.waitForWave ?? null,
		waveStartedAt: Number.isFinite(job.waveStartedAt) ? job.waveStartedAt : null,
		resourceClaims: job.resourceClaims ?? [],
		experiment: job.experiment ?? null,
		timeoutMinutes: job.timeoutMinutes ?? null,
		cwd: job.cwd,
		workspaceKey: job.workspaceKey ?? null,
		projectKey: job.projectKey ?? null,
		branchId: job.branchId ?? null,
		workstreamId: job.workstreamId ?? null,
		researchTrackRef: job.researchTrackRef ?? "project:initial",
		activityPath: job.activityPath ?? null,
		status: job.status,
		stalled: Boolean(job.stalled),
		stallReason: job.stallReason ?? null,
		lastActivityAt: job.lastActivityAt ?? null,
		progress: job.progress ?? null,
		createdAt: job.createdAt,
		startedAt: job.startedAt ?? null,
		finishedAt: job.finishedAt ?? null,
		turn: job.turn ?? 0,
		reportToLeader: job.reportToLeader !== false,
		result: job.result ? {
			...(job.result.summary !== undefined ? { summary: compact(job.result.summary, 1200) } : {}),
			...(job.result.outcome !== undefined ? { outcome: job.result.outcome } : {}),
			...(job.result.recommended_next_step !== undefined ? { recommended_next_step: job.result.recommended_next_step } : {}),
			...(job.result.goal_satisfied !== undefined ? { goal_satisfied: job.result.goal_satisfied } : {}),
		} : null,
		resultPath: job.resultPath ?? null,
		error: job.error ?? null,
		backendSessionId: job.backendSessionId ?? null,
		conversationId: job.conversationId ?? null,
		sessionId: job.sessionId ?? null,
		resumeSessionFile: job.resumeSessionFile ?? null,
		residency: job.residency ?? (job.closed ? "closed" : "warm"),
		closed: Boolean(job.closed),
		retired: Boolean(job.retired),
		idleSince: job.idleSince ?? null,
	};
}

export function formatSubagentSessionJob(job) {
	return subagentModelCard(job);
}

export function buildWorkerPrompt(input) {
	return buildSubagentSystemPrompt({
		role: input.role,
		readOnly: isReadOnlyJob(input),
		systemPrompt: input.systemPrompt,
		writeScope: input.writeScope,
		experiment: input.experiment,
		resourceClaims: input.resourceClaims,
		textOnlyBackend: true,
	});
}

function writeRecord(child, value) {
	if (!child?.stdin?.writable) throw new Error("Subagent input stream is not writable");
	child.stdin.write(`${JSON.stringify(value)}\n`);
}

export function buildPiRunnerArgs(input) {
	// Installed providers are extensions too. Keep them enabled, as on the
	// Leader, so models such as antigravity-acp/* exist in the child catalog.
	const args = [
		"--mode", "rpc",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--approve",
		"--session-dir", input.sessionDir,
		"--session-id", input.sessionId,
		"--name", `Research Pi ${input.role} ${input.id.slice(-8)}`,
		"--append-system-prompt", buildWorkerPrompt(input),
	];
	if (input.resumeSessionFile) {
		const index = args.indexOf("--session-id");
		args.splice(index, 2, "--session", input.resumeSessionFile);
	}
	if (input.boundaryExtension) args.push("--extension", input.boundaryExtension);
	// Workers do not load research-runtime's session-aware codemode.
	args.push("--extension", "builtin:codemode");
	args.push("--extension", fileURLToPath(new URL("../extensions/research-mode.ts", import.meta.url)));
	for (const extension of input.providerExtensions ?? []) args.push("--extension", extension);
	if (input.model && input.model !== "inherit") args.push("--model", input.model);
	if (input.thinking && input.thinking !== "inherit") {
		args.push("--thinking", input.thinking === "none" ? "off" : input.thinking);
	}
	return args;
}

export function buildAntigravityRunnerArgs(input) {
	const readOnly = isReadOnlyJob(input);
	const args = [
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--mode", readOnly ? "plan" : "accept-edits",
	];
	if (readOnly || input.fullAccess !== true) args.push("--sandbox");
	// Headless Antigravity cannot show permission prompts. Write-enabled work is
	// auto-approved inside the CLI sandbox so environment commands are executed
	// instead of being silently soft-denied.
	if (!readOnly) args.push("--dangerously-skip-permissions");
	if (input.model && input.model !== "inherit") args.push("--model", input.model);
	if (input.thinking && input.thinking !== "inherit" && input.thinking !== "off" && input.thinking !== "none") {
		args.push("--effort", input.thinking);
	}
	return args;
}

export function createSubagentSessionManager(options = {}) {
	const spawnProcess = options.spawn ?? spawn;
	const agyBin = options.agyBin ?? process.env.PI_ANTIGRAVITY_BIN ?? "agy";
	const stateRoot = resolve(options.stateRoot ?? process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	const sessionDir = resolve(options.sessionDir ?? join(stateRoot, "subagents", "pi-sessions"));
	const boundaryExtension = options.boundaryExtension
		?? (process.env.RESEARCH_PI_HARNESS_ROOT ? join(process.env.RESEARCH_PI_HARNESS_ROOT, ".pi", "extensions", "project-boundary.ts") : null);
	const onUpdate = options.onUpdate ?? (async () => {});
	const onDelta = typeof options.onDelta === "function" ? options.onDelta : null;
	const cancelGraceMs = Number.isFinite(Number(options.cancelGraceMs)) ? Math.max(50, Number(options.cancelGraceMs)) : 5_000;
	const policy = { ...runtimeMemoryPolicy(), ...options.memoryPolicy };
	const clock = options.clock ?? Date.now;
	const startupStallMs = Number.isFinite(Number(options.startupStallMs))
		? Math.max(0, Number(options.startupStallMs))
		: DEFAULT_STARTUP_STALL_MS;
	const jobs = new Map();
	const actorJobs = new Map();
	let disposed = false, performanceTimer, idleTimer, sweeping = false;
	const saveResult = async job => {
		if (["cold", "closed", "retired"].includes(job.residency) && job.resultPath) return;
		const path = join(stateRoot, "subagents", job.id, "result.json");
		await mkdir(join(stateRoot, "subagents", job.id), { recursive: true, mode: 0o700 });
		const temporary = `${path}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify({ result: job.result, task: job.task, systemPrompt: job.systemPrompt }), { mode: 0o600 });
		await rename(temporary, path);
		job.resultPath = path;
	};
	const persistJob = (job, overrides = null) => {
		const path = join(stateRoot, "subagents", job.id, "job.json");
		const payload = JSON.stringify(durableJob(overrides ? { ...job, ...overrides } : job), null, 2);
		const write = async () => {
			await mkdir(join(stateRoot, "subagents", job.id), { recursive: true, mode: 0o700 });
			const temporary = `${path}.${randomUUID()}.tmp`;
			await writeFile(temporary, payload, { mode: 0o600 });
			await rename(temporary, path);
		};
		job.persistChain = (job.persistChain ?? Promise.resolve()).then(write, write);
		return job.persistChain;
	};
	const trimClosed = job => {
		job.events = []; job.stderr = ""; job.performance = undefined;
		job.lastResponse = ""; job.lastModelError = undefined; job.child = null;
		job.task = null; job.systemPrompt = null;
		if (job.result) job.result = { summary: compact(job.result.summary, 1200), outcome: job.result.outcome, goal_satisfied: job.result.goal_satisfied };
	};
	const finishHibernate = (job, accepted = false) => {
		clearTimeout(job.hibernateTimer); job.hibernateTimer = undefined;
		const request = job.hibernateRequest;
		job.hibernateRequest = null;
		request?.resolve(accepted);
	};
	const armHibernateTimer = (job, request, timeoutMs = 10_000) => {
		clearTimeout(job.hibernateTimer);
		job.hibernateTimer = setTimeout(() => {
			if (job.hibernateRequest !== request) return;
			if (request.committing || request.accepted) {
				scheduleKillEscalation(job.child, { firstSignal: "SIGTERM", delayMs: 2_000 });
				job.hibernateTimer = setTimeout(() => {
					if (job.hibernateRequest === request) finishHibernate(job, false);
				}, 3_000);
				job.hibernateTimer.unref();
				return;
			}
			finishHibernate(job, false);
		}, timeoutMs);
		job.hibernateTimer.unref();
	};
	const sweepIdle = async () => {
		if (disposed || sweeping) return [];
		sweeping = true;
		const requested = [];
		try {
			for (const job of idleSubagentCandidates([...jobs.values()], policy, clock())) {
				if (options.canHibernate && !await options.canHibernate(publicJob(job))) continue;
				// Recheck after an asynchronous Runtime guard; a new turn may have started.
				if (!idleSubagentCandidates([job], { ...policy, warmLimit: 0 }, clock()).length) continue;
				const id = randomUUID();
				let resolveSleep;
				const promise = new Promise(resolve => { resolveSleep = resolve; });
				const request = { id, turn: job.turn, promise, resolve: resolveSleep, committing: false, accepted: false };
				job.hibernateRequest = request;
				armHibernateTimer(job, request, 10_000);
				try {
					writeRecord(job.child, { type: "hibernate", id, sessionId: job.sessionId });
				} catch {
					finishHibernate(job, false);
					continue;
				}
				requested.push(job.id);
			}
			return requested;
		} finally { sweeping = false; }
	};
	if (policy.idleMs) { idleTimer = setInterval(() => void sweepIdle().catch(() => undefined), Math.min(policy.idleMs, 30_000)); idleTimer.unref(); }
	const pollPerformance = () => {
		for (const job of jobs.values()) if (job.backend === "pi" && job.nativeTerminal && !job.closed && job.child?.stdin?.writable) {
			writeRecord(job.child, { type: "performance", enabled: runtimePerformance.enabled });
			if (!runtimePerformance.enabled) job.performance = undefined;
		}
	};
	const configurePerformance = () => {
		clearInterval(performanceTimer); pollPerformance();
		if (runtimePerformance.enabled) { performanceTimer = setInterval(pollPerformance, 2000); performanceTimer.unref(); }
	};
	const unsubscribePerformance = runtimePerformance.onToggle(configurePerformance);
	configurePerformance();

	const emit = async (job, event, { wasStalled = false } = {}) => {
		if (event) {
			retainEvent(job.events, { at: now(), ...event }, policy.eventBytes, MAX_EVENTS);
		}
		const isDelta = Boolean(
			event
			&& !wasStalled
			&& (DELTA_EVENT_TYPES.has(event.type) || event.raw?.step_type === "agent_response"),
		);
		try {
			if (isDelta && onDelta) {
				await onDelta(job, event);
			} else if (isDelta) {
				await onUpdate(deltaJobView(job), event);
			} else {
				await onUpdate(publicJob(job), event ?? null);
			}
		} catch {
			// Isolate non-fatal observer/UI errors from child lifecycle management.
		}
	};

	const clearTurnTimers = (job) => {
		if (job.startupTimer) { clearTimeout(job.startupTimer); job.startupTimer = undefined; }
		if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = undefined; }
		if (job.cancelTimer) { clearTimeout(job.cancelTimer); job.cancelTimer = undefined; }
	};

	const markTurnActivity = (job) => {
		const wasStalled = Boolean(job.stalled);
		job.hasTurnActivity = true;
		job.lastActivityAt = now();
		if (job.startupTimer) { clearTimeout(job.startupTimer); job.startupTimer = undefined; }
		if (job.stalled) {
			job.stalled = false;
			job.stallReason = null;
		}
		return wasStalled;
	};

	const armTurnTimers = (job, turn) => {
		clearTurnTimers(job);
		if (startupStallMs > 0) {
			const seconds = Math.max(1, Math.round(startupStallMs / 1000));
			job.startupTimer = setTimeout(() => {
				if (disposed || job.closed || job.turn !== turn || job.hasTurnActivity || job.cancelling) return;
				if (job.status !== "running" || job.nativeBlocked || job.pendingRequest) return;
				job.stalled = true;
				job.stallReason = `No model or tool activity received within ${seconds}s after starting turn ${turn}`;
				job.progress = `stalled: ${job.stallReason}`;
				void enqueue(job, async () => {
					if (job.turn !== turn || !job.stalled || FINAL_STATUSES.has(job.status)) return;
					await persistJob(job);
					await emit(job, { type: "stall", summary: job.progress });
				});
			}, startupStallMs);
			job.startupTimer.unref();
		}
		if (Number.isFinite(job.timeoutMinutes) && job.timeoutMinutes > 0) {
			const timeoutMs = Math.max(1, Math.round(job.timeoutMinutes * 60_000));
			job.timeoutTimer = setTimeout(() => {
				if (disposed || job.closed || job.turn !== turn || FINAL_STATUSES.has(job.status)) return;
				const reason = `Subagent timed out after ${job.timeoutMinutes} minute(s)`;
				job.cancelling = true;
				try {
					if (job.backend === "pi" && job.child?.stdin?.writable) {
						writeRecord(job.child, { id: `abort-timeout-${turn}`, type: "abort" });
					}
					scheduleKillEscalation(job.child, { firstSignal: "SIGTERM", delayMs: 3_000 });
				} catch {
					// Process may already have exited.
				}
				void enqueue(job, async () => {
					if (job.turn !== turn || FINAL_STATUSES.has(job.status)) return;
					await settle(job, "failed", null, reason);
				});
			}, timeoutMs);
			job.timeoutTimer.unref();
		}
	};

	const settle = async (job, status, result = null, error = null) => {
		clearTurnTimers(job);
		for (const request of job.approvals.values()) request.abort();
		job.approvals.clear(); job.pendingRequest = null; job.nativeBlocked = false;
		job.stalled = false; job.stallReason = null;
		job.status = status;
		job.finishedAt = now();
		job.idleSince = clock();
		job.result = result;
		job.error = error ? compact(error, 4000) : null;
		job.progress = status === "completed" ? "turn completed" : status === "input_required" ? "waiting for input" : job.error ?? status;
		await persistJob(job);
		await emit(job, { type: status === "completed" ? "done" : status === "input_required" ? "input_required" : "error", summary: job.progress });
		for (const waiter of job.waiters.splice(0)) waiter(publicJob(job));
	};

	// Preserve provider event order even when an update writes the Runtime ledger.
	const enqueue = (job, operation) => {
		job.records = job.records.then(operation).catch(async (error) => {
			try {
				if (!FINAL_STATUSES.has(job.status)) {
					await settle(job, "failed", null, error?.message ?? String(error));
				}
			} catch {
				// Never leave job.records permanently rejected.
			}
		});
		return job.records;
	};

	const beginTurn = async (job, body, source = "research-leader", messageId = null, reportToLeader = source !== "user", images) => {
		clearTurnTimers(job);
		for (const request of job.approvals.values()) request.abort();
		job.approvals.clear();
		job.pendingRequest = null;
		job.nativeBlocked = false;
		job.cancelledByShutdown = false;
		job.idleSince = null;
		job.reportToLeader = reportToLeader;
		job.turn += 1;
		job.actionId = `action:${job.id}:turn-${job.turn}`;
		job.status = "running";
		job.startedAt ??= now();
		job.finishedAt = null;
		job.result = null;
		job.resultPath = null;
		job.error = null;
		job.cancelling = false;
		job.hasTurnActivity = false;
		job.stalled = false;
		job.stallReason = null;
		job.lastActivityAt = now();
		job.lastResponse = ""; job.lastStopReason = null;
		job.progress = `turn ${job.turn} running`;
		await persistJob(job);
		await emit(job, { type: "message", text: body, summary: compact(body, 300), source, messageId });
		armTurnTimers(job, job.turn);
		if (job.backend === "pi") {
			writeRecord(job.child, { id: `prompt-${job.turn}`, type: "prompt", message: body, source, images });
		} else {
			writeRecord(job.child, { event: "user", message: { content: body } });
		}
	};

	const startPi = async (job, task, turnOptions = {}) => {
		await mkdir(sessionDir, { recursive: true, mode: 0o700 });
		job.sessionId ??= randomUUID();
		job.closed = false; job.residency = "warm";
		await persistJob(job);
		const args = buildPiRunnerArgs({ ...job, sessionDir, boundaryExtension, resumeSessionFile: job.resumeSessionFile, providerExtensions: options.providerExtensions?.() ?? [] });
		const child = spawnProcess(process.execPath, [options.piRunner ?? fileURLToPath(new URL("./subagent-native-process.mjs", import.meta.url)), ...args], {
			cwd: job.cwd,
			env: { ...(options.environment ?? process.env),
				RESEARCH_PI_SUBAGENT: JSON.stringify({ id: job.id, actorId: job.actorId, mission: job.mission, role: job.role, readOnly: isReadOnlyJob(job), fullAccess: job.fullAccess, stateRoot, projectKey: job.projectKey, branchId: job.branchId, workspaceKey: job.workspaceKey, researchTrackRef: job.researchTrackRef, leaderSessionId: job.leaderSessionId, workstreamId: job.workstreamId ?? null }),
				RESEARCH_PI_FULL_ACCESS: !isReadOnlyJob(job) && job.fullAccess ? "1" : "0",
				RESEARCH_PI_INITIAL_SESSION_MODE: isReadOnlyJob(job) ? "analysis" : "project",
				RESEARCH_PI_CAPABILITY_SESSION_ID: job.leaderSessionId ?? job.sessionId,
			},
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		job.child = child;
		const stdoutDecoder = new StringDecoder("utf8");
		let buffer = "";
		child.stdout.on("data", (chunk) => {
			buffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) void enqueue(job, () => handlePiRecord(job, line));
		});
		child.stderr.on("data", (chunk) => {
			job.stderr = compact(`${job.stderr}\n${chunk}`, 8000);
		});
		child.on("error", (error) => { job.closed = true; void enqueue(job, () => settle(job, "failed", null, error.message)); });
		child.on("close", (code, signal) => {
			if (job.child !== child) return;
			job.closed = true;
			if (disposed) return;
			void enqueue(job, async () => {
				if (disposed) return;
				buffer += stdoutDecoder.end();
				if (buffer.trim()) await handlePiRecord(job, buffer);
				if (disposed) return;
				if (job.hibernateRequest?.accepted && !job.retired) {
					trimClosed(job);
					await persistJob(job, { residency: "cold" });
					job.residency = "cold";
					await emit(job, { type: "residency", summary: "Session saved; process hibernated" });
					finishHibernate(job, true);
					return;
				}
				finishHibernate(job);
				if (!FINAL_STATUSES.has(job.status) || job.status === "input_required") {
					const detail = job.stderr ? `: ${redactSensitiveText(job.stderr)}` : "";
					await settle(job, job.cancelling ? "cancelled" : "failed", null, `Pi runner exited (${code ?? "?"}${signal ? `, ${signal}` : ""})${detail}`);
				}
				if (disposed) return;
				await saveResult(job); trimClosed(job);
				await persistJob(job, { residency: "closed" });
				job.residency = "closed";
				await emit(job, { type: "residency", summary: "Backend process closed" });
			});
		});
		await beginTurn(job, task, turnOptions.source ?? "research-leader", turnOptions.messageId ?? null, turnOptions.reportToLeader ?? true, turnOptions.images);
		writeRecord(child, { id: "initial-state", type: "get_state" });
	};

	const verifiedSessionFile = async (job, file) => {
		const path = file && await realpath(file);
		const inside = path && relative(await realpath(sessionDir), path);
		const header = inside && !inside.startsWith("..") && !isAbsolute(inside) && readSessionIdentity(path);
		if (!header || header.id !== job.sessionId || await realpath(header.cwd) !== await realpath(job.cwd))
			throw Error("Saved Session identity changed before wake");
		return path;
	};

	const handlePiRecord = async (job, line) => {
		let record;
		try { record = JSON.parse(line); } catch { return; }
		if (record.type === "hibernate_response") {
			const request = job.hibernateRequest;
			if (!request || request.id !== record.id || request.turn !== job.turn) return;
			if (!record.accepted) { finishHibernate(job); job.idleSince = clock(); return; }
			try {
				const path = await verifiedSessionFile(job, record.sessionFile);
				await saveResult(job);
				job.resumeSessionFile = path;
				if (options.canHibernate && !await options.canHibernate(publicJob(job))) { finishHibernate(job); job.idleSince = clock(); return; }
				if (job.hibernateRequest === request && request.turn === job.turn) {
					request.committing = true;
					armHibernateTimer(job, request, 10_000);
					writeRecord(job.child, { type: "hibernate_commit", id: request.id, sessionId: job.sessionId });
				}
			} catch (error) {
				finishHibernate(job); job.idleSince = clock();
				await emit(job, { type: "memory_warning", summary: `Hibernation skipped: ${compact(redactSensitiveText(error.message), 300)}` });
			}
			return;
		}
		if (record.type === "hibernate_committed") {
			const request = job.hibernateRequest;
			if (!request || request.id !== record.id) return;
			if (!record.accepted || request.turn !== job.turn) { finishHibernate(job); job.idleSince = clock(); return; }
			request.accepted = true;
			job.residency = "hibernating";
			armHibernateTimer(job, request, 10_000);
			return;
		}
		if (record.type === "performance_sample") { job.performance = record.sample; return; }
		if (record.type === "native_status") {
			if (record.state === "blocked" && job.status === "running" && job.pendingRequest?.route !== "leader") {
				markTurnActivity(job);
				const question = String(record.message || record.title || "Waiting for local terminal input").trim() || "Waiting for local terminal input";
				const summary = String(record.message ?? "").trim();
				job.nativeBlocked = true; job.status = "input_required";
				job.pendingRequest = {
					id: randomUUID(),
					kind: record.kind ?? "native_blocked",
					question,
					summary,
					respondable: false,
					deliveryMode: "notify",
				};
				job.progress = `${record.message || record.title || "Input required"} — open /watch to respond`;
				await emit(job, { type: "input_required", summary: job.progress });
			} else if (record.state !== "blocked" && (job.nativeBlocked || (job.status === "input_required" && job.pendingRequest)) && job.pendingRequest?.route !== "leader") {
				markTurnActivity(job);
				job.nativeBlocked = false; job.pendingRequest = null;
				if (job.status === "input_required") job.status = "running";
				job.progress = "Native input resolved";
				await emit(job, { type: "progress", summary: job.progress });
			}
		} else if (record.type === "subagent_ready") {
			job.nativeTerminal = record.nativeTerminal;
			await emit(job, { type: "progress", summary: "Native conversation ready" });
		} else if (record.type === "agent_start") {
			markTurnActivity(job);
			if (FINAL_STATUSES.has(job.status)) {
				finishHibernate(job);
				for (const request of job.approvals.values()) request.abort();
				job.approvals.clear();
				job.pendingRequest = null; job.nativeBlocked = false; job.cancelledByShutdown = false;
				job.reportToLeader = false;
				job.waveId = job.waveStartedAt = job.waitForWave = null;
				job.turn += 1; job.actionId = `action:${job.id}:turn-${job.turn}`;
				job.status = "running"; job.result = null; job.finishedAt = null; job.error = null; job.lastResponse = ""; job.lastStopReason = null; job.cancelling = false;
				await emit(job, { type: "progress", summary: "User started a turn in the native conversation" });
			}
		} else if (record.type === "message_update") {
			const update = record.assistantMessageEvent;
			if (["text_delta", "thinking_delta"].includes(update?.type)) {
				const wasStalled = markTurnActivity(job);
				await emit(
					job,
					{ type: update.type === "text_delta" ? "assistant_delta" : "thinking_delta", text: update.delta },
					{ wasStalled },
				);
			}
		} else if (record.type === "response" && record.command === "get_state" && record.success) {
			if (!job.resumeSessionFile && record.data?.sessionFile) {
				// A newly created session has a filename before its first persisted turn.
				job.resumeSessionFile = await verifiedSessionFile(job, record.data.sessionFile).catch(() => null);
			}
			const model = record.data?.model;
			const nextModel = model?.id ? (model.provider ? `${model.provider}/${model.id}` : model.id) : job.model;
			const nextThinking = record.data?.thinkingLevel ?? job.thinking;
			const resolvedChanged = nextModel !== job.model || nextThinking !== job.thinking;
			job.contextUsage = record.data?.contextUsage;
			job.model = nextModel;
			job.thinking = nextThinking;
			if (resolvedChanged) await persistJob(job);
			await emit(job, { type: "progress", summary: "runner model settings resolved" });
		} else if (record.type === "extension_ui_cancel") {
			job.approvals.get(record.id)?.abort(); job.approvals.delete(record.id);
			if (job.pendingRequest?.id === record.id) {
				job.pendingRequest = null; job.nativeBlocked = false;
				if (job.status === "input_required") job.status = "running";
				await emit(job, { type: "progress", summary: "Capability review cancelled" });
			}
		} else if (record.type === "extension_ui_request" && record.method === "host_capability" && record.id) {
			markTurnActivity(job);
			const controller = new AbortController();
			job.approvals.set(record.id, controller);
			job.pendingRequest = { ...record.pendingRequest, id: record.id, route: "leader" };
			job.nativeBlocked = true; job.status = "input_required";
			job.progress = "Host capability awaiting review in the Leader session";
			await emit(job, { type: "progress", summary: job.progress });
			const respond = response => enqueue(job, async () => {
				if (job.approvals.get(record.id) !== controller || job.closed) return;
				job.approvals.delete(record.id);
				writeRecord(job.child, { ...response, type: "extension_ui_response", id: record.id });
				job.pendingRequest = null; job.nativeBlocked = false;
				if (job.status === "input_required") job.status = "running";
				job.progress = "Leader capability review completed; continuing the same call";
				await emit(job, { type: "progress", summary: job.progress });
			});
			// Do not block the event queue while a human decides. Cancellation and
			// process exit must still dismiss the owning Leader's dialog.
			void Promise.resolve().then(() => options.onUiRequest?.(publicJob(job), record, { signal: controller.signal }))
				.then(response => respond(response ?? { error: "Leader capability review is unavailable" }), error => respond({ error: error.message }));
		} else if (record.type === "extension_ui_request") {
			if (["select", "confirm", "input", "editor"].includes(record.method) && record.id) {
				markTurnActivity(job);
				const controller = new AbortController();
				job.approvals.set(record.id, controller);
				job.pendingRequest = {
					id: record.id,
					kind: record.pendingRequest?.kind ?? record.method,
					title: record.title ?? null,
					question: record.message || record.title || null,
					summary: record.message ?? "",
					route: "leader",
				};
				job.nativeBlocked = true;
				job.progress = `${record.method} request awaiting the Leader UI`;
				await emit(job, { type: "progress", summary: job.progress });
				const respond = (response) => enqueue(job, async () => {
					if (job.approvals.get(record.id) !== controller || job.closed) return;
					job.approvals.delete(record.id);
					writeRecord(job.child, { ...response, type: "extension_ui_response", id: record.id, ...(!response ? { cancelled: true } : {}) });
					if (job.pendingRequest?.id === record.id) {
						job.pendingRequest = null;
						job.nativeBlocked = false;
						if (job.status === "input_required") job.status = "running";
					}
					job.progress = response && !response.cancelled ? "Leader UI responded; continuing" : "Leader UI unavailable or request cancelled";
					await emit(job, { type: "progress", summary: job.progress });
				});
				// Do not block job.records while waiting for the Leader UI dialog.
				void Promise.resolve().then(() => options.onUiRequest?.(publicJob(job), record, { signal: controller.signal }))
					.then((response) => respond(response), () => respond({ cancelled: true }));
			}
		} else if (record.type === "tool_execution_start") {
			markTurnActivity(job);
			job.progress = `${record.toolName ?? "tool"} running`;
			await emit(job, { type: "tool", summary: job.progress, tool: record.toolName ?? null, toolCallId: record.toolCallId, phase: "running", args: record.args });
		} else if (record.type === "tool_execution_update") {
			markTurnActivity(job);
			await emit(job, { type: "tool", summary: `${record.toolName} running`, tool: record.toolName, toolCallId: record.toolCallId, phase: "running", result: record.partialResult });
		} else if (record.type === "tool_execution_end") {
			markTurnActivity(job);
			job.progress = `${record.toolName ?? "tool"} ${record.isError ? "failed" : "completed"}`;
			await emit(job, { type: record.isError ? "error" : "tool", summary: job.progress, tool: record.toolName ?? null, toolCallId: record.toolCallId, phase: "completed", result: record.result, isError: record.isError });
		} else if (record.type === "message_end") {
			markTurnActivity(job);
			if (record.message?.role === "assistant") {
				job.lastStopReason = record.message.stopReason;
				job.lastModelError = record.message.errorMessage;
			}
			const text = assistantText(record.message);
			if (text) {
				job.lastResponse = text;
				await emit(job, { type: "assistant", text, summary: compact(text, 300) });
			}
			if (record.message?.model && job.model === "inherit") job.model = record.message.model;
		} else if (record.type === "agent_settled") {
			if (job.cancelling || job.lastStopReason === "aborted") await settle(job, "cancelled", null, "cancelled by user");
			else if (job.lastStopReason === "error") await settle(job, "failed", null, job.lastModelError ?? "Model request failed");
			else await settle(job, "completed", parseTextSubagentResult(job.lastResponse || "Pi runner completed without a text response."));
		} else if (record.type === "response" && record.success === false) {
			await settle(job, "failed", null, record.error ?? `${record.command ?? "RPC command"} failed`);
		}
	};

	const startAntigravity = async (job, task, resumeMessage) => {
		job.closed = false; job.residency = "warm";
		await persistJob(job);
		const child = spawnProcess(agyBin, [...buildAntigravityRunnerArgs(job), ...(resumeMessage ? ["--conversation", job.conversationId] : [])], {
			cwd: job.cwd,
			env: sanitizeBoundaryEnvironment(process.env),
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		job.child = child;
		const stdoutDecoder = new StringDecoder("utf8");
		let buffer = "";
		child.stdout.on("data", (chunk) => {
			buffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) void enqueue(job, () => handleAntigravityRecord(job, line));
		});
		child.stderr.on("data", (chunk) => {
			job.stderr = compact(`${job.stderr}\n${chunk}`, 8000);
		});
		child.on("error", (error) => { job.closed = true; void enqueue(job, () => settle(job, "failed", null, error.message)); });
		child.on("close", (code, signal) => {
			if (job.child !== child) return;
			job.closed = true;
			if (disposed) return;
			void enqueue(job, async () => {
				if (disposed) return;
				buffer += stdoutDecoder.end();
				if (buffer.trim()) await handleAntigravityRecord(job, buffer);
				if (disposed) return;
				if (!FINAL_STATUSES.has(job.status)) await settle(job, job.cancelling ? "cancelled" : "failed", null, `Antigravity runner exited (${code ?? "?"}${signal ? `, ${signal}` : ""})`);
				if (disposed) return;
				await saveResult(job); trimClosed(job);
				await persistJob(job, { residency: "closed" });
				job.residency = "closed";
				await emit(job, { type: "residency", summary: "Backend process closed" });
			});
		});
		if (resumeMessage) await beginTurn(job, task, resumeMessage.from, resumeMessage.id, false);
		else await beginTurn(job, `${buildWorkerPrompt(job)}

Call watch_run by replying only with {"watch_run":{...}}. Choose method and cadence. For action=start the default timer needs label and afterMs, at (ISO) or everyMs. Other kinds: command (command string, intervalMs, print running/completed/failed/changed), file (path), pid (pid), slurm (jobId). Set sshTarget for remote command or slurm. Use list or cancel (id) for your watches. End the turn while waiting. Results return here.

Task: ${task}`);
	};

	const handleAntigravityRecord = async (job, line) => {
		let record;
		try { record = JSON.parse(line); } catch { return; }
		if (record.event === "init") {
			markTurnActivity(job);
			job.conversationId = record.conversation_id ?? record.init?.conversation_id ?? null;
			job.backendSessionId = job.conversationId;
			await persistJob(job);
			await emit(job, { type: "progress", summary: `Antigravity conversation ${job.conversationId ?? "started"}` });
			return;
		}
		if (record.event === "step_update") {
			const wasStalled = markTurnActivity(job);
			const step = record.step_update ?? {};
			const info = step.tool_info ?? {};
			const summary = step.step_type === "tool"
				? `${step.tool_name ?? info.name ?? "tool"} ${String(step.state ?? "").toLowerCase()}`
				: step.step_type === "agent_response" ? compact(step.text_delta, 300) : `${step.step_type ?? "step"} ${String(step.state ?? "").toLowerCase()}`;
			if (summary) {
				job.progress = summary;
				await emit(job, { type: step.step_type === "tool" ? "tool" : step.subagent_info ? "child" : "progress", summary, raw: step }, { wasStalled });
			}
			return;
		}
		if (record.event !== "result") return;
		markTurnActivity(job);
		const result = record.result ?? {};
		job.conversationId = result.conversation_id ?? job.conversationId;
		job.backendSessionId = job.conversationId;
		// stream-json has no function-call response channel. Only an explicit,
		// complete response envelope invokes a Host tool; step output is never parsed.
		if (!job.cancelling && ["SUCCESS", "WAITING"].includes(result.status) && typeof result.response === "string") {
			let envelope;
			try { envelope = JSON.parse(result.response); } catch { /* ordinary final answer */ }
			if (envelope && Object.keys(envelope).length === 1 && Object.hasOwn(envelope, "watch_run")) {
				let receipt;
				try { receipt = await executeActorWatch(stateRoot, job, envelope.watch_run); }
				catch (error) { receipt = { error: error.message }; }
				await emit(job, { type:"tool", tool:"watch_run", phase:"completed", args:envelope.watch_run, result:receipt, isError:Boolean(receipt.error) });
				writeRecord(job.child, {event:"user", message:{content:"Research Pi watch_run tool result:\n" + JSON.stringify(receipt)}});
				return;
			}
		}
		if (result.status === "SUCCESS") await settle(job, "completed", parseTextSubagentResult(String(result.response ?? "").trim(), { usage: result.usage ?? null }));
		else if (result.status === "WAITING") await settle(job, "input_required", parseTextSubagentResult(String(result.response ?? "").trim()), result.error ?? null);
		else if (["CANCELED", "INTERRUPTED"].includes(result.status)) await settle(job, "cancelled", null, result.error ?? result.status);
		else await settle(job, "failed", null, result.error ?? `Antigravity ended with ${result.status ?? "ERROR"}`);
	};

	const start = async (input) => {
		if (disposed) throw new Error("Subagent session manager is closed");
		const backend = String(input.backend ?? "").toLowerCase();
		if (!BACKENDS.has(backend)) throw new Error(`Unsupported process subagent backend: ${backend}`);
		const id = input.id ?? createJobId(backend);
		if (actorJobs.has(input.actorId)) throw new Error("This Actor already has a session; continue it instead of starting another process");
		const role = input.role ?? "general";
		const readOnly = isReadOnlyJob({ role, writeScope: input.writeScope, readOnly: input.readOnly });
		const writeScope = readOnly
			? []
			: Array.isArray(input.writeScope) && input.writeScope.length > 0
				? [...input.writeScope]
				: ["."];
		const job = {
			id,
			actionId: input.actionId ?? `action:${id}:turn-1`,
			actorId: input.actorId,
			backend,
			role,
			readOnly,
			fullAccess: !readOnly && (input.fullAccess ?? process.env.RESEARCH_PI_FULL_ACCESS === "1"),
			leaderSessionId: input.leaderSessionId,
			mission: input.mission ?? null,
			task: input.task,
			model: input.model ?? "inherit",
			thinking: input.thinking ?? "inherit",
			writeScope,
			waveId: typeof input.waveId === "string" && input.waveId.trim() ? input.waveId.trim() : null,
			waitForWave: input.waitForWave ?? null,
			waveStartedAt: Number.isFinite(input.waveStartedAt) ? input.waveStartedAt : null,
			resourceClaims: Array.isArray(input.resourceClaims) ? [...input.resourceClaims] : [],
			experiment: input.experiment ?? null,
			timeoutMinutes: Number.isFinite(Number(input.timeoutMinutes)) && Number(input.timeoutMinutes) > 0 ? Number(input.timeoutMinutes) : null,
			cwd: resolve(input.cwd),
			workspaceKey: input.workspaceKey ?? null,
			projectKey: input.projectKey ?? null,
			branchId: input.branchId ?? null,
			workstreamId: normalizeWs(input.workstreamId),
			researchTrackRef: input.researchTrackRef ?? "project:initial",
			activityPath: input.activityPath ?? null,
			systemPrompt: input.systemPrompt,
			status: "starting",
			stalled: false,
			stallReason: null,
			hasTurnActivity: false,
			lastActivityAt: now(),
			progress: "starting runner",
			createdAt: now(),
			startedAt: null,
			finishedAt: null,
			turn: 0,
			result: null,
			error: null,
			events: [],
			records: Promise.resolve(),
			approvals: new Map(),
			waiters: [],
			stderr: "",
			cancelling: false,
			cancelledByShutdown: false,
			pendingRequest: null,
			nativeBlocked: false,
			child: null,
			backendSessionId: null,
			conversationId: null,
			sessionId: null,
			lastResponse: "",
		};
		jobs.set(id, job);
		actorJobs.set(job.actorId, id);
		try {
			await emit(job, { type: "progress", summary: "starting runner" });
			if (backend === "pi") await startPi(job, input.task);
			else await startAntigravity(job, input.task);
			return publicJob(job);
		} catch (error) {
			clearTurnTimers(job);
			finishHibernate(job, false);
			for (const request of job.approvals.values()) request.abort();
			job.approvals.clear();
			if (job.child) {
				const failedChild = job.child;
				job.child = null;
				job.closed = true;
				scheduleKillEscalation(failedChild, { firstSignal: "SIGTERM", delayMs: 2_000 });
			}
			if (jobs.get(id) === job) jobs.delete(id);
			if (actorJobs.get(job.actorId) === id) actorJobs.delete(job.actorId);
			throw error;
		}
	};

	const readRetiredJobFromDisk = (id) => {
		if (!isSafeJobId(id)) return null;
		try {
			const data = JSON.parse(readFileSync(join(stateRoot, "subagents", id, "job.json"), "utf8"));
			if (!data || typeof data !== "object" || data.id !== id || !data.retired) return null;
			return publicJob({
				...data,
				task: null,
				events: [],
				closed: true,
				retired: true,
				residency: "retired",
				nativeTerminal: null,
			});
		} catch {
			return null;
		}
	};

	const get = (id) => {
		const job = jobs.get(id);
		if (job) return publicJob(job);
		const retired = readRetiredJobFromDisk(id);
		if (retired) return retired;
		throw new Error(`Unknown subagent job: ${id}`);
	};

	const getByActor = (actorId) => {
		const id = actorJobs.get(actorId);
		return id ? get(id) : null;
	};

	const send = async (actorId, message, { jobId, onReady, wave } = {}) => {
		const id = jobId ?? actorJobs.get(actorId);
		const job = id ? jobs.get(id) : null;
		if (!job) return { status: "queued", detail: `No live ${actorId} session is attached` };
		if (job.actorId !== actorId) throw new Error("The job does not belong to this Actor");
		const body = String(message?.body ?? message ?? "").trim();
		if (!body) throw new Error("Subagent message body is required");
		while (job.hibernateRequest || job.waking) {
			if (job.hibernateRequest) await job.hibernateRequest.promise;
			if (job.waking) await job.waking;
		}
		if (job.closed && message.metadata?.watchId) await job.records;
		// Bind the caller only after the old process's final callback released
		// its context. This hook is synchronous and precedes any restored prompt.
		onReady?.();
		if (message.metadata?.afterTurn && (["running", "starting", "cancelling"].includes(job.status) || job.nativeBlocked))
			return { status: "queued", detail: "Waiting for the current Actor turn" };
		// An explicit group belongs to one dispatch, never to a resident Actor.
		if (FINAL_STATUSES.has(job.status)) {
			job.waveId = wave?.waveId?.trim() || null;
			job.waitForWave = job.waveId ? wave.waitForWave ?? null : null;
			job.waveStartedAt = job.waitForWave ? wave.waveStartedAt ?? Date.now() : null;
		}
		const restoreForWatch = message.metadata?.watchId && job.closed && !job.retired;
		if (!job.retired && (job.residency === "cold" || (restoreForWatch && job.backend === "pi" && job.resumeSessionFile))) {
			job.waking = (async () => {
				await verifiedSessionFile(job, job.resumeSessionFile);
				const saved = job.resultPath ? JSON.parse(await readFile(job.resultPath, "utf8")) : {};
				job.systemPrompt = saved.systemPrompt;
				job.task = saved.task;
				await startPi(job, body, { source: message.from ?? "user", messageId: message.id,
					images:message.images, reportToLeader: message.from !== "user" && !["notify", "reply"].includes(message.type) });
			})();
			try { await job.waking; } finally { job.waking = null; }
			return { status: "delivered", detail: `restored saved Pi Session ${job.sessionId}` };
		}
		if (restoreForWatch && job.backend === "antigravity" && job.conversationId) {
			job.waking = (async () => {
				await startAntigravity(job, body, message);
			})();
			try { await job.waking; } finally { job.waking = null; }
			return { status: "delivered", detail: `resumed Antigravity conversation ${job.conversationId}` };
		}
		if (job.closed) return { status: "queued", detail: "The backend process has closed; start a new subagent" };
		if (job.status === "cancelling") return { status: "queued", detail: "Waiting for cancellation to settle" };
		// A reply or informational note can be read in the native conversation,
		// but its completion must not generate a new result back to the Leader.
		// Explicit steering/resume still requests a result. An active mission
		// keeps its existing reporting obligation when a passive note arrives.
		const reportToLeader = message.from !== "user" && !["notify", "reply"].includes(message.type);
		if (job.backend === "pi") {
			if (job.status === "running" || job.status === "starting" || job.nativeBlocked) {
				// Send through the active session so its tool execution and reporting stay attached.
				if (message.from && reportToLeader) job.reportToLeader = true;
				writeRecord(job.child, { type: "steer", message: body, images: message.images, source: message.from ?? "user" });
				await emit(job, { type: "message", source: message.from ?? "user", messageId: message.id, text: body, summary: compact(body, 300) });
				return { status: "delivered", detail: `delivered to active Pi Actor ${actorId}` };
			}
			await beginTurn(job, body, message.from ?? "user", message.id, reportToLeader, message.images);
			return { status: "delivered", detail: `resumed Pi Actor ${actorId}` };
		}
		if (job.status === "running" || job.status === "starting") {
			if (message.type === "steer") return { status: "superseded", detail: "Antigravity cannot steer an active task. Use /squeue." };
			return { status: "queued", detail: `waiting in Runtime for Antigravity Actor ${actorId}; the next turn starts after the current result` };
		}
		await beginTurn(job, body, message.from ?? "user", message.id, reportToLeader, message.images);
		return { status: "delivered", detail: `resumed Antigravity Actor ${actorId}` };
	};

	const resume = async (id, input) => {
		const job = jobs.get(id);
		if (!job || (job.closed && job.residency !== "cold") || job.retired) throw new Error("The backend process is no longer available; start a new subagent");
		if ((input.model && input.model !== job.model) || (input.thinking && input.thinking !== job.thinking)) {
			throw new Error("A live Pi/Antigravity session keeps its model settings; use reuse=never to choose another model or thinking level");
		}
		const readOnly = resumeReadOnly(job, input);
		if (!readOnly && input.writeScope?.length) job.writeScope = [...input.writeScope];

		if (input.timeoutMinutes !== undefined) {
			job.timeoutMinutes = Number.isFinite(Number(input.timeoutMinutes)) && Number(input.timeoutMinutes) > 0 ? Number(input.timeoutMinutes) : null;
		}
		if (input.experiment) job.experiment = input.experiment;
		job.researchTrackRef = input.researchTrackRef ?? job.researchTrackRef;
		job.workstreamId = job.workstreamId ?? normalizeWs(input.workstreamId);
		await send(job.actorId, { body: input.followUp, from: "research-leader" }, { jobId: id, onReady: input.onReady, wave: input });
		return publicJob(job);
	};

	const cancel = async (id, expectedAction) => {
		const job = jobs.get(id);
		if (!job) throw new Error(`Unknown subagent job: ${id}`);
		if (expectedAction && expectedAction !== job.actionId) throw Error("This execution has changed; refresh the pane");
		if (job.cancelling || (FINAL_STATUSES.has(job.status) && !job.nativeBlocked)) return publicJob(job);
		const action = job.actionId;
		clearTurnTimers(job);
		for (const request of job.approvals.values()) request.abort();
		job.approvals.clear();
		job.pendingRequest = null;
		job.nativeBlocked = false;
		job.cancelling = true;
		job.stalled = false;
		job.stallReason = null;
		job.status = "cancelling";
		job.progress = "cancelling";
		await emit(job, { type: "progress", summary: "cancelling" });
		if (job.actionId !== action || job.status !== "cancelling") return publicJob(job);
		if (job.backend === "pi" && job.child?.stdin?.writable) writeRecord(job.child, { id: `abort-${job.turn}`, type: "abort" });
		else job.child?.kill("SIGINT");
		if (job.child) {
			job.cancelTimer = setTimeout(() => {
				if (disposed || job.closed || job.actionId !== action || FINAL_STATUSES.has(job.status)) return;
				scheduleKillEscalation(job.child, { firstSignal: "SIGTERM", delayMs: 3_000 });
			}, cancelGraceMs);
			job.cancelTimer.unref?.();
		}
		return publicJob(job);
	};

	const wait = async (id, signal) => {
		const job = jobs.get(id);
		if (!job) throw new Error(`Unknown subagent job: ${id}`);
		if (FINAL_STATUSES.has(job.status)) return publicJob(job);
		return await new Promise((resolveWait, reject) => {
			const done = (value) => {
				signal?.removeEventListener("abort", aborted);
				resolveWait(value);
			};
			const aborted = () => {
				const index = job.waiters.indexOf(done);
				if (index >= 0) job.waiters.splice(index, 1);
				reject(new Error("Subagent wait aborted"));
			};
			job.waiters.push(done);
			if (signal?.aborted) aborted();
			else signal?.addEventListener("abort", aborted, { once: true });
		});
	};

	const dispose = async () => {
		disposed = true; clearInterval(performanceTimer); clearInterval(idleTimer); unsubscribePerformance();
		const pendingPersists = [];
		for (const job of jobs.values()) {
			clearTurnTimers(job);
			for (const request of job.approvals.values()) request.abort();
			job.approvals.clear();
			const child = job.child;
			if (!FINAL_STATUSES.has(job.status) || job.status === "input_required") {
				job.cancelling = true;
				job.cancelledByShutdown = true;
				job.pendingRequest = null;
				job.nativeBlocked = false;
				scheduleKillEscalation(child, { firstSignal: "SIGTERM", delayMs: 2_000 });
				await settle(job, "cancelled", null, "Research Pi session closed");
			} else if (child && !job.closed) {
				child.stdin?.end();
				let exited = false;
				const fallback = setTimeout(() => {
					if (exited || child.exitCode != null || child.signalCode != null) return;
					scheduleKillEscalation(child, { firstSignal: "SIGTERM", delayMs: 1_000 });
				}, 1_000);
				fallback.unref?.();
				const clear = () => { exited = true; clearTimeout(fallback); };
				child.once?.("close", clear);
				child.once?.("exit", clear);
			}
			child?.stdin?.end();
			finishHibernate(job);
			if (job.persistChain) pendingPersists.push(job.persistChain);
		}
		await Promise.allSettled(pendingPersists);
		jobs.clear(); actorJobs.clear();
	};

	const rehydrate = async ({ projectKey, branchId, workspaceKey, cwd, jobId } = {}) => {
		if (disposed) return [];
		const subagentsRoot = join(stateRoot, "subagents");
		const hydrateEntry = async (entryName) => {
			const jobPath = join(subagentsRoot, entryName, "job.json");
			let data;
			try {
				data = JSON.parse(await readFile(jobPath, "utf8"));
			} catch {
				return null;
			}
			if (!data || typeof data !== "object") return null;
			if (data.retired || !data.id || !data.actorId || !data.cwd) return null;
			const watchWake = jobId && FINAL_STATUSES.has(data.status);
			const savedAgy = watchWake && data.backend === "antigravity" && data.conversationId;
			const savedPi = data.backend === "pi" && (data.residency === "cold" || watchWake) && data.sessionId && data.resumeSessionFile;
			if (!savedAgy && !savedPi) return null;
			if (projectKey !== undefined && data.projectKey && data.projectKey !== projectKey) return null;
			if (branchId !== undefined && (data.branchId ?? null) !== (branchId ?? null)) return null;
			if (workspaceKey !== undefined && data.workspaceKey && data.workspaceKey !== workspaceKey) return null;
			if (!data.workspaceKey && cwd && resolve(data.cwd) !== resolve(cwd)) return null;
			if (jobs.has(data.id) || actorJobs.has(data.actorId)) return null;
			if (savedPi) {
				const info = await stat(data.resumeSessionFile).catch(() => null);
				if (!info?.isFile()) return null;
			}
			if (jobs.has(data.id) || actorJobs.has(data.actorId)) return null;
			const role = data.role ?? "general";
			const job = {
				id: data.id,
				actionId: data.actionId ?? `action:${data.id}:turn-${data.turn ?? 1}`,
				actorId: data.actorId,
				backend: data.backend,
				role,
				readOnly: isReadOnlyJob({ role, writeScope: data.writeScope, readOnly: data.readOnly }),
				fullAccess: !isReadOnlyJob(data) && Boolean(data.fullAccess),
				leaderSessionId: data.leaderSessionId ?? null,
				mission: data.mission ?? null,
				task: null,
				model: data.model ?? "inherit",
				thinking: data.thinking ?? "inherit",
				writeScope: Array.isArray(data.writeScope) ? data.writeScope : (role === "advisor" || data.readOnly ? [] : ["."]),
				waveId: data.waveId ?? null,
				waitForWave: data.waitForWave ?? null,
				waveStartedAt: Number.isFinite(data.waveStartedAt) ? data.waveStartedAt : null,
				resourceClaims: Array.isArray(data.resourceClaims) ? data.resourceClaims : [],
				experiment: data.experiment ?? null,
				timeoutMinutes: data.timeoutMinutes ?? null,
				cwd: resolve(data.cwd),
				workspaceKey: data.workspaceKey ?? null,
				projectKey: data.projectKey ?? null,
				branchId: data.branchId ?? null,
				workstreamId: normalizeWs(data.workstreamId),
				researchTrackRef: data.researchTrackRef ?? "project:initial",
				activityPath: data.activityPath ?? null,
				systemPrompt: null,
				status: data.status ?? "completed",
				stalled: false,
				stallReason: null,
				hasTurnActivity: false,
				lastActivityAt: data.lastActivityAt ?? null,
				progress: data.progress ?? "Session saved; process hibernated",
				createdAt: data.createdAt ?? now(),
				startedAt: data.startedAt ?? null,
				finishedAt: data.finishedAt ?? null,
				turn: data.turn ?? 0,
				reportToLeader: data.reportToLeader !== false,
				result: data.result ?? null,
				resultPath: data.resultPath ?? null,
				error: data.error ?? null,
				events: [],
				records: Promise.resolve(),
				approvals: new Map(),
				waiters: [],
				stderr: "",
				cancelling: false,
				child: null,
				backendSessionId: data.backendSessionId ?? null,
				conversationId: data.conversationId ?? null,
				sessionId: data.sessionId,
				resumeSessionFile: data.resumeSessionFile,
				residency: savedAgy ? "closed" : "cold",
				closed: true,
				retired: false,
				idleSince: data.idleSince ?? null,
				lastResponse: "",
				lastStopReason: null,
				pendingRequest: null,
				nativeBlocked: false,
				nativeTerminal: null,
				hibernateRequest: null,
			};
			jobs.set(job.id, job);
			actorJobs.set(job.actorId, job.id);
			return publicJob(job);
		};
		if (jobId) {
			if (!isSafeJobId(jobId)) return [];
			const item = await hydrateEntry(jobId);
			return item ? [item] : [];
		}
		let entries;
		try {
			entries = await readdir(subagentsRoot, { withFileTypes: true });
		} catch (error) {
			if (error.code === "ENOENT") return [];
			throw error;
		}
		const dirNames = entries
			.filter((entry) => entry.isDirectory() && entry.name !== "pi-sessions")
			.map((entry) => entry.name);
		const results = await mapBounded(dirNames, REHYDRATE_CONCURRENCY, hydrateEntry);
		return results.filter(Boolean);
	};

	return {
		start,
		retire: async (id) => {
			const job = jobs.get(id);
			if (!job) return; // A prior host already closed this process.
			const retireableInputRequired = job.status === "input_required"
				&& (job.backend === "antigravity" || job.pendingRequest?.route !== "leader");
			if (!["completed", "failed", "cancelled"].includes(job.status) && !retireableInputRequired) {
				throw new Error("Finish or cancel the subagent before retirement");
			}
			clearTurnTimers(job);
			for (const request of job.approvals.values()) request.abort();
			job.approvals.clear();
			job.pendingRequest = null;
			job.nativeBlocked = false;
			if (retireableInputRequired && job.backend === "pi") job.status = "cancelled";
			await saveResult(job);
			job.retired = true; job.residency = "retired";
			job.closed = true;
			const child = job.child;
			child?.stdin?.end();
			scheduleKillEscalation(child, { firstSignal: "SIGTERM", delayMs: 2_000 });
			trimClosed(job); finishHibernate(job);
			await persistJob(job);
			if (jobs.get(id) === job) jobs.delete(id);
			if (actorJobs.get(job.actorId) === id) actorJobs.delete(job.actorId);
		},
		rehydrate,
		sweepIdle,
		readResult: async id => {
			const job = jobs.get(id);
			if (job) {
				if (!job.resultPath) return publicJob(job);
				const saved = JSON.parse(await readFile(job.resultPath, "utf8"));
				return { ...publicJob(job), result: saved.result, task: saved.task };
			}
			const retired = readRetiredJobFromDisk(id);
			if (!retired) throw new Error(`Unknown subagent job: ${id}`);
			if (!retired.resultPath) return retired;
			const saved = JSON.parse(await readFile(retired.resultPath, "utf8"));
			return { ...retired, result: saved.result, task: saved.task };
		},
		get,
		getByActor,
		resume,
		list: (backend, listOptions = {}) => {
			const activeOnly = listOptions?.activeOnly === true;
			const result = [];
			for (const job of jobs.values()) {
				if (job.retired) continue;
				if (backend && job.backend !== backend) continue;
				if (activeOnly && job.residency !== "warm" && FINAL_STATUSES.has(job.status)) continue;
				result.push(publicJob(job));
			}
			return result;
		},
		send,
		cancel,
		wait,
		dispose,
	};
}
