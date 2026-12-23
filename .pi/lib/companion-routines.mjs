import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { ensureTwinFiles } from "./companion-twin.mjs";

const ROUTINE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const DEFAULT_ROUTINES = [
	{
		id: "episodic-dream",
		label: "Episodic Dreaming & Triage (Stage 1)",
		skill: "episodic-dream",
		stage: 1,
		builtIn: true,
		enabled: true,
		allowInQuietHours: true,
		trigger: { type: "idle_or_signals", idleMinutes: 10, signalThreshold: 4 },
		description: "Fast 3m low-thinking distillation of untapped conversations & signals; drops noise and decides whether to wake Stage 2.",
	},
	{
		id: "cross-project-patrol",
		label: "Cross-Project Synthesis Patrol (Stage 2)",
		skill: "cross-project-patrol",
		stage: 2,
		builtIn: true,
		enabled: true,
		allowInQuietHours: false,
		trigger: { type: "escalation_or_interval", intervalHours: 6, onHighTension: true },
		description: "Deep 10m Gentner structure-mapping across workspaces using project_inspect verification before mutating notes or proposing cards.",
	},
	{
		id: "staleness-and-calibration",
		label: "Staleness & Counterexample Watch (Stage 2)",
		skill: "staleness-and-calibration",
		stage: 2,
		builtIn: true,
		enabled: true,
		allowInQuietHours: true,
		trigger: { type: "event", events: ["watch_hit", "transition", "validity_failure"] },
		description: "Re-evaluates watched hypotheses when projects shift routes or falsify assumptions, converting broken analogies to refuted.",
	},
	{
		id: "memory-defrag",
		label: "Nightly Memory Defrag & Index Check (Stage 2)",
		skill: "memory-defrag",
		stage: 2,
		builtIn: true,
		enabled: true,
		allowInQuietHours: true,
		trigger: { type: "cron", cron: "0 3 * * *" },
		description: "Daily 03:00 maintenance pass to merge duplicate threads, verify stale flags, and archive superseded notes.",
	},
	{
		id: "taste-and-mind-review",
		label: "Weekly MIND & Taste Calibration Review (Stage 2)",
		skill: "taste-and-mind-review",
		stage: 2,
		builtIn: true,
		enabled: true,
		allowInQuietHours: false,
		trigger: { type: "cron", cron: "0 10 * * 0" },
		description: "Sunday 10:00 reflection summarizing verbatim researcher shifts and card dismissal feedback into 0-3 MIND approval proposals.",
	},
];

function writeAtomic(filePath, content) {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, content, { mode: 0o600 });
	renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
	if (!existsSync(filePath)) return fallback;
	try { return JSON.parse(readFileSync(filePath, "utf8")); } catch { return fallback; }
}

export function routinesPath(root) {
	return join(root, "routines.json");
}

export function routinesStatePath(root) {
	return join(root, "routines-state.json");
}

export function readRoutineRuntimeState(root) {
	return readJsonSafe(routinesStatePath(root), {});
}

export function writeRoutineRuntimeState(root, state) {
	writeAtomic(routinesStatePath(root), JSON.stringify(state, null, 2) + "\n");
	return state;
}

export function listTwinRoutines(root) {
	ensureTwinFiles(root);
	const file = routinesPath(root);
	let defs = readJsonSafe(file, null);
	if (!Array.isArray(defs) || !defs.length) {
		defs = structuredClone(DEFAULT_ROUTINES);
		writeAtomic(file, JSON.stringify(defs, null, 2) + "\n");
	}
	const runtimeState = readRoutineRuntimeState(root);
	return defs.map((def) => ({
		...def,
		stats: runtimeState[def.id] ?? {
			lastRunAt: null,
			lastStatus: "idle",
			lastError: null,
			consecutiveErrors: 0,
			runsToday: 0,
			runsDate: null,
		},
	}));
}

export function upsertTwinRoutine(root, spec = {}) {
	ensureTwinFiles(root);
	const id = String(spec.id ?? "").trim();
	if (!ROUTINE_ID_RE.test(id)) {
		throw new Error(`Invalid routine id: ${id}`);
	}
	const file = routinesPath(root);
	const current = Array.isArray(readJsonSafe(file, null)) ? readJsonSafe(file, []) : structuredClone(DEFAULT_ROUTINES);
	const idx = current.findIndex((r) => r.id === id);
	const normalized = {
		id,
		label: String(spec.label ?? (idx >= 0 ? current[idx].label : id)).trim(),
		skill: String(spec.skill ?? (idx >= 0 ? current[idx].skill : id)).trim(),
		stage: spec.stage === 1 ? 1 : (spec.stage === 2 ? 2 : (idx >= 0 ? current[idx].stage : 2)),
		builtIn: idx >= 0 ? Boolean(current[idx].builtIn) : false,
		enabled: typeof spec.enabled === "boolean" ? spec.enabled : (idx >= 0 ? current[idx].enabled : true),
		allowInQuietHours: typeof spec.allowInQuietHours === "boolean" ? spec.allowInQuietHours : (idx >= 0 ? current[idx].allowInQuietHours : false),
		trigger: spec.trigger && typeof spec.trigger === "object" ? spec.trigger : (idx >= 0 ? current[idx].trigger : { type: "manual" }),
		description: String(spec.description ?? (idx >= 0 ? current[idx].description : "")).trim(),
	};
	if (idx >= 0) current[idx] = normalized;
	else current.push(normalized);
	writeAtomic(file, JSON.stringify(current, null, 2) + "\n");
	return listTwinRoutines(root).find((r) => r.id === id);
}

export function toggleTwinRoutine(root, id, enabled) {
	return upsertTwinRoutine(root, { id, enabled: Boolean(enabled) });
}

export function recordRoutineRunStats(root, id, { ok, error = null, now = new Date() } = {}) {
	const today = now.toISOString().slice(0, 10);
	const state = readRoutineRuntimeState(root);
	const prev = state[id] ?? {};
	const sameDay = prev.runsDate === today;
	state[id] = {
		lastRunAt: now.toISOString(),
		lastStatus: ok ? "ok" : "error",
		lastError: error ? String(error).slice(0, 400) : null,
		consecutiveErrors: ok ? 0 : (Number(prev.consecutiveErrors ?? 0) + 1),
		runsDate: today,
		runsToday: (sameDay ? Number(prev.runsToday ?? 0) : 0) + 1,
	};
	writeRoutineRuntimeState(root, state);
	return state[id];
}

export function readRoutineSkillPrompt(root, harnessRoot, skillName) {
	const customPath = join(root, "skills", `${skillName}.md`);
	if (existsSync(customPath)) return readFileSync(customPath, "utf8").trim();
	const builtInPath = join(harnessRoot, ".pi", "skills", "twin-routines", skillName, "SKILL.md");
	if (existsSync(builtInPath)) return readFileSync(builtInPath, "utf8").trim();
	return null;
}

// 5-field cron matcher: minute hour dayOfMonth month dayOfWeek
function matchCronField(expr, value, min, max) {
	const raw = String(expr ?? "*").trim();
	if (raw === "*") return true;
	for (const part of raw.split(",")) {
		const [rangeStr, stepStr] = part.split("/");
		const step = stepStr ? Math.max(1, Number(stepStr)) : 1;
		if (rangeStr === "*") {
			if ((value - min) % step === 0) return true;
			continue;
		}
		if (rangeStr.includes("-")) {
			const [a, b] = rangeStr.split("-").map(Number);
			if (value >= a && value <= b && (value - a) % step === 0) return true;
			continue;
		}
		if (Number(rangeStr) === value && Number.isFinite(Number(rangeStr)) && value >= min && value <= max) return true;
	}
	return false;
}

export function matchesCron(expr, date = new Date()) {
	const fields = String(expr ?? "").trim().split(/\s+/);
	if (fields.length !== 5) return false;
	return (
		matchCronField(fields[0], date.getMinutes(), 0, 59)
		&& matchCronField(fields[1], date.getHours(), 0, 23)
		&& matchCronField(fields[2], date.getDate(), 1, 31)
		&& matchCronField(fields[3], date.getMonth() + 1, 1, 12)
		&& matchCronField(fields[4], date.getDay(), 0, 7)
	);
}
