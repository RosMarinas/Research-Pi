import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { runFastDreamerTurn, runTwinSynthesis } from "./companion-agent.mjs";
import { flushSpokeToHub, syncVaultMirrorFromHub } from "./companion-federation.mjs";
import { computePortfolioFingerprint } from "./companion-portfolio.mjs";
import {
	listTwinRoutines,
	matchesCron,
	readRoutineSkillPrompt,
	recordRoutineRunStats,
	toggleTwinRoutine,
} from "./companion-routines.mjs";
import { isIncognitoActive, isQuietHoursActive, isSpokeRole, readTwinSettings } from "./companion-settings.mjs";
import {
	appendSchedulerLog,
	companionRoot,
	ensureTwinFiles,
	peekPendingSignals,
	readSynthesisState,
	readUntappedEpisodes,
} from "./companion-twin.mjs";
import { tryWithOwnerFileLock } from "./owner-file-lock.mjs";

function writeAtomic(filePath, content) {
	mkdirSync(join(filePath, ".."), { recursive: true, mode: 0o700 });
	writeFileSync(filePath, content, { mode: 0o600 });
}

function readJsonSafe(filePath, fallback) {
	if (!existsSync(filePath)) return fallback;
	try { return JSON.parse(readFileSync(filePath, "utf8")); } catch { return fallback; }
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

function countTodayRuns(root, stage) {
	const state = readSynthesisState(root);
	// Also scan routine stats for stage counts today
	const today = new Date().toISOString().slice(0, 10);
	const routines = listTwinRoutines(root).filter((r) => r.stage === stage);
	let count = 0;
	for (const r of routines) {
		if (r.stats?.runsDate === today) count += Number(r.stats.runsToday ?? 0);
	}
	if (count === 0 && stage === 1 && state.lastStage1At?.startsWith(today)) count = 1;
	if (count === 0 && stage === 2 && state.lastStage2At?.startsWith(today)) count = 1;
	return count;
}

export function createTwinResidentScheduler({
	paths,
	hostKind = "web-hub",
	onJobChange = null,
	runStage1 = runFastDreamerTurn,
	runStage2 = runTwinSynthesis,
} = {}) {
	const root = companionRoot(paths);
	const stateFile = join(root, "scheduler-state.json");
	const lockFile = join(root, "scheduler-leader.lock");
	const fpFile = join(root, "portfolio-fingerprints.json");

	let started = false;
	let stopping = false;
	let tickTimer = null;
	let fsWatcher = null;
	let watchDebounce = null;
	let activeRun = null;
	let activeController = null;
	let ticking = false;
	let isLeader = false;

	const writeState = (patch = {}) => {
		const cur = readJsonSafe(stateFile, {});
		const next = {
			...cur,
			hostKind,
			pid: process.pid,
			heartbeatAt: new Date().toISOString(),
			activeRun: activeRun ? { id: activeRun.id, kind: activeRun.kind, stage: activeRun.stage, routineId: activeRun.routineId, started: activeRun.started, busy: true } : null,
			...patch,
		};
		try { writeAtomic(stateFile, JSON.stringify(next, null, 2) + "\n"); } catch {}
		return next;
	};

	const canAssumeLeadership = () => {
		const cur = readJsonSafe(stateFile, null);
		if (!cur || !cur.pid || cur.pid === process.pid) return true;
		if (!isPidAlive(cur.pid)) return true;
		const hbAge = Date.now() - Date.parse(cur.heartbeatAt ?? "");
		if (!Number.isFinite(hbAge) || hbAge > 180_000) return true;
		// Web Hub takes priority over fallback runtime host if not actively running a job
		if (hostKind === "web-hub" && cur.hostKind !== "web-hub" && !cur.activeRun) return true;
		return false;
	};

	const executeRun = async ({ stage, routineId = null, trigger = "scheduled", force = false, stage1Handoff = null, model, preferredModel, thinking }) => {
		if (activeRun) throw new Error(`A ${activeRun.kind} job is already running.`);
		ensureTwinFiles(root);
		const settings = readTwinSettings(root);

		if (!force) {
			if (!settings.enabled || isIncognitoActive(settings)) {
				return { skipped: "disabled_or_incognito" };
			}
			const cap = stage === 1 ? settings.compute.budgets.dailyStage1Cap : settings.compute.budgets.dailyStage2Cap;
			if (cap > 0 && countTodayRuns(root, stage) >= cap) {
				return { skipped: `daily_stage${stage}_cap` };
			}
		}

		const id = randomUUID();
		const startedAt = new Date().toISOString();
		const kind = stage === 1 ? "dream" : (routineId || "synthesize");
		activeController = new AbortController();
		activeRun = { id, kind, stage, routineId, trigger, started: startedAt, busy: true };
		writeState();
		onJobChange?.({ ...activeRun });

		const t0 = Date.now();
		try {
			let result;
			if (stage === 1) {
				result = await runStage1(paths, {
					trigger,
					forceAllEpisodes: force,
					model,
					preferredModel,
					thinking,
					abortSignal: activeController.signal,
				});
			} else {
				const skillPrompt = routineId ? readRoutineSkillPrompt(root, paths.harnessRoot, routineId) : null;
				result = await runStage2(paths, {
					trigger,
					routineId: routineId || "cross-project-patrol",
					skillPrompt,
					stage1Handoff,
					model,
					preferredModel,
					thinking,
					abortSignal: activeController.signal,
				});
			}

			if (routineId) {
				const st = recordRoutineRunStats(root, routineId, { ok: true });
				void st;
			}
			appendSchedulerLog(root, {
				trigger,
				stage,
				routineId,
				status: result?.skipped ? "skipped" : "ok",
				durationMs: Date.now() - t0,
				model: result?.model ?? null,
				summary: result?.summary?.slice(0, 240) ?? result?.skipped ?? null,
			});

			activeRun = {
				id,
				kind,
				stage,
				routineId,
				started: startedAt,
				finished: new Date().toISOString(),
				busy: false,
				result,
			};
			onJobChange?.({ ...activeRun });

			// Stage 1 -> Stage 2 automatic escalation!
			if (stage === 1 && result?.wakeStage2 && !stopping && !activeController.signal.aborted) {
				const wakeReason = result.wakeReason || "Stage 1 escalation";
				activeRun = null;
				activeController = null;
				return await executeRun({
					stage: 2,
					routineId: "cross-project-patrol",
					trigger: `stage1_escalation:${wakeReason.slice(0, 60)}`,
					force,
					stage1Handoff: result,
				});
			}
			return result;
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const cancelled = Boolean(activeController?.signal.aborted && /cancel/i.test(String(activeController.signal.reason || msg)));
			if (routineId && !cancelled) {
				const stats = recordRoutineRunStats(root, routineId, { ok: false, error: msg });
				if (stats.consecutiveErrors >= (settings.compute.budgets.autoPauseAfterErrors ?? 3)) {
					try { toggleTwinRoutine(root, routineId, false); } catch {}
				}
			}
			appendSchedulerLog(root, {
				trigger,
				stage,
				routineId,
				status: cancelled ? "cancelled" : "error",
				durationMs: Date.now() - t0,
				error: msg.slice(0, 400),
			});
			activeRun = {
				id,
				kind,
				stage,
				routineId,
				started: startedAt,
				finished: new Date().toISOString(),
				busy: false,
				cancelled,
				error: msg,
			};
			onJobChange?.({ ...activeRun });
			throw error;
		} finally {
			if (activeRun && !activeRun.busy) {
				const snapshot = activeRun;
				activeRun = null;
				activeController = null;
				writeState({ lastCompletedRun: snapshot });
			} else {
				activeRun = null;
				activeController = null;
				writeState();
			}
		}
	};

	const tick = async (reason = "timer") => {
		if (stopping || ticking || activeRun) return;
		ticking = true;
		try {
			ensureTwinFiles(root);
			if (!canAssumeLeadership()) {
				isLeader = false;
				return;
			}
			await tryWithOwnerFileLock(lockFile, async () => {
				isLeader = true;
				writeState({ lastTickAt: new Date().toISOString(), startedAt: readJsonSafe(stateFile, {})?.startedAt ?? new Date().toISOString() });

				const settings = readTwinSettings(root);
				if (isSpokeRole(settings)) {
					const curState = readJsonSafe(stateFile, {});
					const syncSec = settings.federation?.syncIntervalSec ?? 45;
					const lastSyncMs = Date.parse(curState?.lastSyncAt ?? "");
					const dueByTime = !Number.isFinite(lastSyncMs) || (Date.now() - lastSyncMs >= syncSec * 1000);
					if (reason === "watch" || reason === "manual" || dueByTime) {
						let hubOnline = false;
						let syncError = null;
						try {
							const flushRes = await flushSpokeToHub(root, paths);
							const mirRes = await syncVaultMirrorFromHub(root);
							hubOnline = Boolean(flushRes.ok || mirRes.ok);
						} catch (err) {
							syncError = err instanceof Error ? err.message : String(err);
						}
						writeState({
							mode: "spoke-sync",
							lastSyncAt: new Date().toISOString(),
							hubOnline,
							syncError,
						});
					}
					return;
				}
				if (!settings.enabled || isIncognitoActive(settings)) return;
				const quiet = isQuietHoursActive(settings);
				if (quiet && !settings.initiative.quietHours.allowSilentDream) return;

				const synthState = readSynthesisState(root);
				const cooldownMs = (settings.compute.budgets.cooldownMinutes ?? 20) * 60_000;
				const lastAttemptMs = Date.parse(synthState.lastAttemptAt ?? "");
				const inCooldown = Number.isFinite(lastAttemptMs) && (Date.now() - lastAttemptMs < cooldownMs);

				const routines = listTwinRoutines(root);
				const peek = peekPendingSignals(root);
				const idleEpisodes = readUntappedEpisodes(root, { idleMinutes: settings.compute.budgets.idleDreamMinutes ?? 10 });

				// Check portfolio fingerprint change cleanly (<15ms stat hash)
				let portfolioChanged = false;
				try {
					const curFp = computePortfolioFingerprint(paths);
					const prevFp = readJsonSafe(fpFile, {});
					if (prevFp?.fingerprint && prevFp.fingerprint !== curFp.fingerprint) {
						portfolioChanged = true;
					}
					writeAtomic(fpFile, JSON.stringify({ fingerprint: curFp.fingerprint, checkedAt: new Date().toISOString() }, null, 2) + "\n");
				} catch {}

				// 1. Check High-Tension or Cron Stage 2 Routines
				const now = new Date();
				for (const r of routines) {
					if (!r.enabled) continue;
					if (quiet && !r.allowInQuietHours) continue;
					if (r.trigger?.type === "cron" && matchesCron(r.trigger.cron, now)) {
						const lastRunDate = r.stats?.lastRunAt ? new Date(r.stats.lastRunAt) : null;
						const ranThisMinute = lastRunDate && Math.abs(now.getTime() - lastRunDate.getTime()) < 90_000;
						if (!ranThisMinute) {
							await executeRun({ stage: r.stage, routineId: r.id, trigger: `cron:${r.id}` });
							return;
						}
					}
					if (r.id === "cross-project-patrol" && !inCooldown) {
						if (r.trigger?.onHighTension && peek.highTensionCount > 0) {
							await executeRun({ stage: 2, routineId: r.id, trigger: "high_tension" });
							return;
						}
						const intervalHours = Number(r.trigger?.intervalHours ?? 6);
						if (intervalHours > 0) {
							const refMs = Date.parse(synthState.lastStage2At || synthState.lastRunAt || synthState.initializedAt);
							if (Number.isFinite(refMs) && (Date.now() - refMs >= intervalHours * 3600_000)) {
								await executeRun({ stage: 2, routineId: r.id, trigger: "interval" });
								return;
							}
						}
					}
				}

				// 2. Check Stage 1 Episodic Dream & Fast Signal Triage
				const dreamerRoutine = routines.find((r) => r.id === "episodic-dream");
				if (dreamerRoutine?.enabled && !inCooldown && (!quiet || dreamerRoutine.allowInQuietHours)) {
					const sigThresh = Number(dreamerRoutine.trigger?.signalThreshold ?? 4);
					if (idleEpisodes.length > 0 || (sigThresh > 0 && peek.pendingCount >= sigThresh) || (portfolioChanged && peek.pendingCount > 0)) {
						await executeRun({ stage: 1, routineId: dreamerRoutine.id, trigger: reason === "watch" ? "signal_watch" : "idle_or_threshold" });
					}
				}
			}, { staleMs: 120_000 });
		} catch {
			// Scheduler tick errors are logged per-run; never crash parent daemon.
		} finally {
			ticking = false;
		}
	};

	const start = () => {
		if (started) return;
		started = true;
		stopping = false;
		ensureTwinFiles(root);
		writeState({ startedAt: new Date().toISOString() });

		tickTimer = setInterval(() => void tick("timer"), 60_000);
		tickTimer.unref?.();

		try {
			fsWatcher = watch(root, (_eventType, filename) => {
				if (!filename || !["signals.jsonl", "spool-signals.jsonl", "episode-cursors.json"].includes(String(filename))) return;
				clearTimeout(watchDebounce);
				watchDebounce = setTimeout(() => void tick("watch"), 4000);
				watchDebounce.unref?.();
			});
			fsWatcher.unref?.();
		} catch {}
	};

	const stop = async () => {
		stopping = true;
		started = false;
		clearInterval(tickTimer);
		tickTimer = null;
		clearTimeout(watchDebounce);
		watchDebounce = null;
		try { fsWatcher?.close(); } catch {}
		fsWatcher = null;
		if (activeController) {
			try { activeController.abort(new Error("Scheduler stopping")); } catch {}
		}
		if (isLeader) {
			const cur = readJsonSafe(stateFile, null);
			if (cur?.pid === process.pid) {
				try { unlinkSync(stateFile); } catch {}
			}
		}
	};

	return {
		start,
		stop,
		tick,
		runNow: executeRun,
		getJob: () => activeRun,
		cancelJob(id) {
			if (!activeRun?.busy || (id && id !== activeRun.id) || !activeController) {
				throw new Error("No active companion job is running.");
			}
			activeController.abort(new Error("Cancelled by user"));
			return { ...activeRun, cancelled: true };
		},
		status: () => ({ started, isLeader, activeRun, state: readJsonSafe(stateFile, {}) }),
	};
}
