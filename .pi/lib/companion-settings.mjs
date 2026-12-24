import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { resolveResearchPiPaths } from "./runtime-paths.mjs";

const VALID_MODES = new Set(["full", "read_only", "excluded"]);
const VALID_AMBIENT = new Set(["off", "compact", "standard"]);
const VALID_PROJECT_AMBIENT = new Set(["inherit", "off", "compact", "standard"]);
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_FEDERATION_ROLES = new Set(["standalone", "hub", "spoke"]);
const FEDERATION_NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MODEL_SPEC_RE = /^[^/\s]+\/\S+$/;

export function defaultNodeId() {
	const raw = String(hostname() || "local")
		.toLowerCase()
		.replace(/\.local$/, "")
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return raw && FEDERATION_NODE_ID_RE.test(raw) ? raw : "local-node";
}

export const DEFAULT_TWIN_SETTINGS = Object.freeze({
	schemaVersion: 4,
	enabled: true,
	incognitoUntil: null,
	scope: {
		defaultDiscoveredMode: "read_only",
		defaultRegisteredMode: "full",
		autoDreamFromProjects: true,
		capture: {
			experiments: true,
			exploratoryFalsifications: true,
			transitions: true,
			stateAmendments: true,
			companionEpisodes: true,
			projectLeaderEpisodes: true,
			analysisEpisodes: false,
		},
		projects: {},
	},
	recall: {
		leaderAmbientLevel: "compact",
		includePortfolioRadar: true,
		maxAmbientChars: 1400,
	},
	initiative: {
		quietHours: {
			enabled: false,
			start: "01:30",
			end: "08:00",
			allowSilentDream: true,
		},
		maxCardsPerDay: 5,
		approvals: {
			mindEdits: "always_ask",
			leaderProposals: "always_ask",
			newRoutines: "always_ask",
			noteDeletion: "archive_only",
		},
	},
	compute: {
		dreamerModel: null,
		dreamerThinking: "low",
		synthesisModel: null,
		synthesisThinking: "high",
		advisorModel: null,
		advisorThinking: "high",
		budgets: {
			idleDreamMinutes: 10,
			stage1TimeoutSec: 180,
			stage2TimeBudgetSec: 600,
			stage2MaxSteps: 20,
			stage2MaxConsults: 3,
			cooldownMinutes: 20,
			dailyStage1Cap: 32,
			dailyStage2Cap: 8,
			autoPauseAfterErrors: 3,
		},
	},
	federation: {
		nodeId: "",
		nodeLabel: "",
		role: "standalone",
		hub: {
			nodeId: "",
			label: "",
			url: "",
			enabled: false,
		},
		peers: {},
		syncIntervalSec: 45,
	},
});

function ensureDir(dir) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeAtomic(filePath, content, mode = 0o600) {
	ensureDir(dirname(filePath));
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, content, { mode });
	renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
	if (!existsSync(filePath)) return fallback;
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return fallback;
	}
}

function normalizePath(value) {
	if (!value || typeof value !== "string") return null;
	const resolved = resolve(value.trim());
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function canonicalProjectRootForPath(dir) {
	const norm = normalizePath(dir);
	if (!norm) return dir;
	const marker = `${sep}.worktrees${sep}`;
	const idx = norm.indexOf(marker);
	if (idx > 0) {
		const repoRoot = norm.slice(0, idx);
		if (existsSync(repoRoot)) return repoRoot;
	}
	return norm;
}

function numOr(val, fallback, min, max) {
	if (val === undefined || val === null) return fallback;
	const n = Number(val);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, n));
}

function intOr(val, fallback, min, max) {
	return Math.floor(numOr(val, fallback, min, max));
}

function boolOr(val, fallback) {
	return typeof val === "boolean" ? val : fallback;
}

function modelOr(val, fallback = null) {
	if (val === null || val === "") return null;
	if (typeof val === "string" && MODEL_SPEC_RE.test(val.trim())) return val.trim();
	return fallback;
}

function thinkingOr(val, fallback) {
	return VALID_THINKING.has(val) ? val : fallback;
}

function normalizeProjectEntry(raw, fallbackMode = "full") {
	const src = raw && typeof raw === "object" ? raw : {};
	const mode = VALID_MODES.has(src.mode) ? src.mode : fallbackMode;
	const ambientRecall = VALID_PROJECT_AMBIENT.has(src.ambientRecall) ? src.ambientRecall : "inherit";
	return {
		...(src.projectKey ? { projectKey: String(src.projectKey) } : {}),
		mode,
		autoDream: boolOr(src.autoDream, mode === "full"),
		ambientRecall,
		domains: Array.isArray(src.domains)
			? [...new Set(src.domains.map((d) => String(d ?? "").trim()).filter(Boolean))].slice(0, 20)
			: [],
	};
}

export function normalizeTwinSettings(raw = {}) {
	const src = raw && typeof raw === "object" ? raw : {};
	const def = DEFAULT_TWIN_SETTINGS;
	const rawScope = src.scope && typeof src.scope === "object" ? src.scope : {};
	const rawCapture = rawScope.capture && typeof rawScope.capture === "object" ? rawScope.capture : {};
	const rawProjects = rawScope.projects && typeof rawScope.projects === "object" ? rawScope.projects : {};
	const rawRecall = src.recall && typeof src.recall === "object" ? src.recall : {};
	const rawInit = src.initiative && typeof src.initiative === "object" ? src.initiative : {};
	const rawQuiet = rawInit.quietHours && typeof rawInit.quietHours === "object" ? rawInit.quietHours : {};
	const rawApp = rawInit.approvals && typeof rawInit.approvals === "object" ? rawInit.approvals : {};
	const rawComp = src.compute && typeof src.compute === "object" ? src.compute : {};
	const rawBud = rawComp.budgets && typeof rawComp.budgets === "object" ? rawComp.budgets : {};

	const projects = {};
	for (const [k, v] of Object.entries(rawProjects)) {
		const norm = normalizePath(k);
		if (!norm) continue;
		projects[norm] = normalizeProjectEntry(v, def.scope.defaultRegisteredMode);
	}

	const ambientLevel = VALID_AMBIENT.has(rawRecall.leaderAmbientLevel)
		? rawRecall.leaderAmbientLevel
		: def.recall.leaderAmbientLevel;

	return {
		schemaVersion: 4,
		enabled: boolOr(src.enabled, def.enabled),
		incognitoUntil: typeof src.incognitoUntil === "string" && Number.isFinite(Date.parse(src.incognitoUntil))
			? src.incognitoUntil
			: null,
		scope: {
			defaultDiscoveredMode: VALID_MODES.has(rawScope.defaultDiscoveredMode)
				? rawScope.defaultDiscoveredMode
				: def.scope.defaultDiscoveredMode,
			defaultRegisteredMode: VALID_MODES.has(rawScope.defaultRegisteredMode)
				? rawScope.defaultRegisteredMode
				: def.scope.defaultRegisteredMode,
			autoDreamFromProjects: boolOr(rawScope.autoDreamFromProjects, def.scope.autoDreamFromProjects),
			capture: {
				experiments: boolOr(rawCapture.experiments, def.scope.capture.experiments),
				exploratoryFalsifications: boolOr(rawCapture.exploratoryFalsifications, def.scope.capture.exploratoryFalsifications),
				transitions: boolOr(rawCapture.transitions, def.scope.capture.transitions),
				stateAmendments: boolOr(rawCapture.stateAmendments, def.scope.capture.stateAmendments),
				companionEpisodes: boolOr(rawCapture.companionEpisodes, def.scope.capture.companionEpisodes),
				projectLeaderEpisodes: boolOr(rawCapture.projectLeaderEpisodes, def.scope.capture.projectLeaderEpisodes),
				analysisEpisodes: boolOr(rawCapture.analysisEpisodes, def.scope.capture.analysisEpisodes),
			},
			projects,
		},
		recall: {
			leaderAmbientLevel: ambientLevel,
			includePortfolioRadar: boolOr(rawRecall.includePortfolioRadar, def.recall.includePortfolioRadar),
			maxAmbientChars: intOr(
				rawRecall.maxAmbientChars,
				ambientLevel === "standard" ? 2600 : def.recall.maxAmbientChars,
				400,
				6000,
			),
		},
		initiative: {
			quietHours: {
				enabled: boolOr(rawQuiet.enabled, def.initiative.quietHours.enabled),
				start: /^\d{2}:\d{2}$/.test(String(rawQuiet.start ?? "")) ? String(rawQuiet.start) : def.initiative.quietHours.start,
				end: /^\d{2}:\d{2}$/.test(String(rawQuiet.end ?? "")) ? String(rawQuiet.end) : def.initiative.quietHours.end,
				allowSilentDream: boolOr(rawQuiet.allowSilentDream, def.initiative.quietHours.allowSilentDream),
			},
			maxCardsPerDay: intOr(rawInit.maxCardsPerDay, def.initiative.maxCardsPerDay, 0, 50),
			approvals: {
				mindEdits: rawApp.mindEdits === "auto_apply" ? "auto_apply" : "always_ask",
				leaderProposals: rawApp.leaderProposals === "always_allow" ? "always_allow" : "always_ask",
				newRoutines: rawApp.newRoutines === "auto_enable" ? "auto_enable" : "always_ask",
				noteDeletion: rawApp.noteDeletion === "allow_hard_delete" ? "allow_hard_delete" : "archive_only",
			},
		},
		compute: {
			dreamerModel: modelOr(rawComp.dreamerModel, null),
			dreamerThinking: thinkingOr(rawComp.dreamerThinking, def.compute.dreamerThinking),
			synthesisModel: modelOr(rawComp.synthesisModel, null),
			synthesisThinking: thinkingOr(rawComp.synthesisThinking, def.compute.synthesisThinking),
			advisorModel: modelOr(rawComp.advisorModel, null),
			advisorThinking: thinkingOr(rawComp.advisorThinking, def.compute.advisorThinking),
			budgets: {
				idleDreamMinutes: intOr(rawBud.idleDreamMinutes, def.compute.budgets.idleDreamMinutes, 1, 1440),
				stage1TimeoutSec: intOr(rawBud.stage1TimeoutSec, def.compute.budgets.stage1TimeoutSec, 15, 900),
				stage2TimeBudgetSec: intOr(rawBud.stage2TimeBudgetSec, def.compute.budgets.stage2TimeBudgetSec, 30, 1800),
				stage2MaxSteps: intOr(rawBud.stage2MaxSteps, def.compute.budgets.stage2MaxSteps, 2, 60),
				stage2MaxConsults: intOr(rawBud.stage2MaxConsults, def.compute.budgets.stage2MaxConsults, 0, 12),
				cooldownMinutes: intOr(rawBud.cooldownMinutes, def.compute.budgets.cooldownMinutes, 0, 10080),
				dailyStage1Cap: intOr(rawBud.dailyStage1Cap, def.compute.budgets.dailyStage1Cap, 0, 500),
				dailyStage2Cap: intOr(rawBud.dailyStage2Cap, def.compute.budgets.dailyStage2Cap, 0, 100),
				autoPauseAfterErrors: intOr(rawBud.autoPauseAfterErrors, def.compute.budgets.autoPauseAfterErrors, 1, 50),
			},
		},
		federation: normalizeFederationSettings(src.federation),
	};
}

function normalizeNodeSlug(value, fallback = "") {
	const clean = String(value ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return clean && FEDERATION_NODE_ID_RE.test(clean) ? clean : fallback;
}

function normalizeFederationUrl(rawUrl) {
	const s = String(rawUrl ?? "").trim().replace(/\/+$/, "");
	if (!s) return "";
	try {
		const u = new URL(s);
		if (!["http:", "https:"].includes(u.protocol)) return "";
		return u.origin;
	} catch {
		return "";
	}
}

function normalizeFederationSettings(raw = {}) {
	const src = raw && typeof raw === "object" ? raw : {};
	const nodeId = normalizeNodeSlug(src.nodeId, defaultNodeId());
	const nodeLabel = String(src.nodeLabel ?? "").trim().slice(0, 80);
	const role = VALID_FEDERATION_ROLES.has(src.role) ? src.role : "standalone";
	const rawHub = src.hub && typeof src.hub === "object" ? src.hub : {};
	const hubUrl = normalizeFederationUrl(rawHub.url);
	const hub = {
		nodeId: normalizeNodeSlug(rawHub.nodeId, ""),
		label: String(rawHub.label ?? "").trim().slice(0, 80),
		url: hubUrl,
		enabled: Boolean(rawHub.enabled && hubUrl),
	};
	const peers = {};
	if (src.peers && typeof src.peers === "object") {
		for (const [k, v] of Object.entries(src.peers)) {
			const pid = normalizeNodeSlug(v?.nodeId || k, "");
			if (!pid) continue;
			const pUrl = normalizeFederationUrl(v?.url);
			if (!pUrl) continue;
			peers[pid] = {
				nodeId: pid,
				label: String(v?.label ?? "").trim().slice(0, 80),
				url: pUrl,
				enabled: v?.enabled !== false,
				timeoutMs: intOr(v?.timeoutMs, 30_000, 2000, 180_000),
			};
		}
	}
	return {
		nodeId,
		nodeLabel,
		role,
		hub,
		peers,
		syncIntervalSec: intOr(src.syncIntervalSec, 45, 5, 3600),
	};
}

export function isHubRole(settings) {
	const role = settings?.federation?.role ?? "standalone";
	return role === "hub";
}

export function isSpokeRole(settings) {
	return settings?.federation?.role === "spoke";
}

export function setFederationConfig(root, patch = {}) {
	return writeTwinSettings(root, { federation: patch });
}

export function upsertPeerConfig(root, spec = {}) {
	const current = readTwinSettings(root);
	const pid = normalizeNodeSlug(spec.nodeId, "");
	if (!pid) throw new Error("Invalid peer nodeId (expected lowercase slug a-z0-9_-).");
	const pUrl = normalizeFederationUrl(spec.url);
	if (!pUrl) throw new Error("Invalid peer URL (expected http:// or https:// origin).");
	return writeTwinSettings(root, {
		federation: {
			peers: {
				...(current.federation?.peers ?? {}),
				[pid]: {
					nodeId: pid,
					label: String(spec.label ?? "").trim().slice(0, 80),
					url: pUrl,
					enabled: spec.enabled !== false,
					timeoutMs: intOr(spec.timeoutMs, 30_000, 2000, 180_000),
				},
			},
		},
	});
}

export function removePeerConfig(root, nodeId) {
	const pid = normalizeNodeSlug(nodeId, "");
	const current = readTwinSettings(root);
	const nextPeers = { ...(current.federation?.peers ?? {}) };
	delete nextPeers[pid];
	const next = normalizeTwinSettings({
		...current,
		federation: {
			...current.federation,
			peers: nextPeers,
		},
	});
	writeAtomic(settingsPath(root), JSON.stringify(next, null, 2) + "\n", 0o600);
	return next;
}

function migrateLegacySettingsIntoV4(root) {
	const legacyWorkspaces = readJsonSafe(join(root, "workspaces.json"), null);
	const legacyExcluded = readJsonSafe(join(root, "excluded-workspaces.json"), null);
	const legacyPatrol = readJsonSafe(join(root, "patrol-config.json"), null);

	const projects = {};
	const addPaths = (rawList, mode) => {
		const list = Array.isArray(rawList)
			? rawList
			: Array.isArray(rawList?.workspaces)
				? rawList.workspaces
				: [];
		for (const item of list) {
			const candidate = typeof item === "string" ? item : item?.workspaceRoot ?? item?.path;
			const norm = normalizePath(candidate);
			if (!norm) continue;
			projects[norm] = { mode, autoDream: mode === "full", ambientRecall: "inherit", domains: [] };
		}
	};
	addPaths(legacyWorkspaces, "full");
	addPaths(legacyExcluded, "excluded");

	const patch = { scope: { projects } };
	if (legacyPatrol && typeof legacyPatrol === "object") {
		if (legacyPatrol.mode === "paused") patch.enabled = false;
		patch.compute = {
			...(legacyPatrol.model ? { synthesisModel: legacyPatrol.model } : {}),
			...(VALID_THINKING.has(legacyPatrol.thinking) ? { synthesisThinking: legacyPatrol.thinking } : {}),
			...(legacyPatrol.cooldownMinutes !== undefined
				? { budgets: { cooldownMinutes: legacyPatrol.cooldownMinutes } }
				: {}),
		};
	}
	return normalizeTwinSettings(patch);
}

export function settingsPath(root) {
	return join(root, "twin-settings.json");
}

export function readTwinSettings(root) {
	ensureDir(root);
	const file = settingsPath(root);
	if (existsSync(file)) {
		return normalizeTwinSettings(readJsonSafe(file, {}));
	}
	const migrated = migrateLegacySettingsIntoV4(root);
	writeAtomic(file, JSON.stringify(migrated, null, 2) + "\n", 0o600);
	return migrated;
}

function deepMerge(base, patch) {
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
	const out = { ...(base && typeof base === "object" ? base : {}) };
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) continue;
		if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
			out[k] = k === "projects" ? { ...out[k], ...v } : deepMerge(out[k], v);
		} else {
			out[k] = v;
		}
	}
	return out;
}

export function writeTwinSettings(root, patch = {}) {
	ensureDir(root);
	const current = readTwinSettings(root);
	const next = normalizeTwinSettings(deepMerge(current, patch));
	writeAtomic(settingsPath(root), JSON.stringify(next, null, 2) + "\n", 0o600);
	return next;
}

export function setProjectScopeMode(root, workspacePath, mode, extra = {}) {
	if (!VALID_MODES.has(mode)) {
		throw new Error(`Invalid project mode: ${mode} (expected full, read_only, or excluded)`);
	}
	const norm = normalizePath(workspacePath);
	if (!norm) throw new Error("Workspace path is required");
	if (existsSync(join(norm, ".companion-root"))) {
		throw new Error("The Companion memory directory cannot be registered as a project workspace.");
	}
	const current = readTwinSettings(root);
	const existing = current.scope.projects[norm] ?? {};
	const nextEntry = normalizeProjectEntry(
		{
			...existing,
			...extra,
			mode,
			autoDream: extra.autoDream !== undefined ? extra.autoDream : mode === "full",
		},
		mode,
	);
	return writeTwinSettings(root, {
		scope: {
			projects: {
				...current.scope.projects,
				[norm]: nextEntry,
			},
		},
	});
}

export function removeProjectScope(root, workspacePath) {
	return setProjectScopeMode(root, workspacePath, "excluded");
}

export function setTwinIncognito(root, spec = "2h") {
	if (spec === null || spec === false || spec === "off" || spec === "0") {
		return writeTwinSettings(root, { incognitoUntil: null });
	}
	let untilMs;
	const raw = String(spec).trim().toLowerCase();
	if (raw === "today" || raw === "tomorrow") {
		const d = new Date();
		d.setDate(d.getDate() + 1);
		d.setHours(8, 0, 0, 0);
		untilMs = d.getTime();
	} else if (/^\d+(?:\.\d+)?h$/.test(raw)) {
		untilMs = Date.now() + Number(raw.slice(0, -1)) * 3600_000;
	} else if (/^\d+m$/.test(raw)) {
		untilMs = Date.now() + Number(raw.slice(0, -1)) * 60_000;
	} else if (Number.isFinite(Date.parse(raw))) {
		untilMs = Date.parse(raw);
	} else {
		untilMs = Date.now() + 2 * 3600_000;
	}
	return writeTwinSettings(root, { incognitoUntil: new Date(untilMs).toISOString() });
}

export function isIncognitoActive(settings, nowMs = Date.now()) {
	if (!settings?.incognitoUntil) return false;
	const ms = Date.parse(settings.incognitoUntil);
	return Number.isFinite(ms) && ms > nowMs;
}

export function isQuietHoursActive(settings, nowDate = new Date()) {
	const q = settings?.initiative?.quietHours;
	if (!q?.enabled) return false;
	const parseHM = (str) => {
		const [h, m] = String(str ?? "").split(":").map(Number);
		return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
	};
	const start = parseHM(q.start);
	const end = parseHM(q.end);
	if (start === null || end === null || start === end) return false;
	const cur = nowDate.getHours() * 60 + nowDate.getMinutes();
	if (start < end) return cur >= start && cur < end;
	return cur >= start || cur < end;
}

// --- Anti-Pollution & Workspace Policy Resolution ---

function systemTempPrefixes() {
	const raw = [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
	const prefixes = new Set();
	for (const item of raw) {
		if (!item) continue;
		const resolved = resolve(item);
		prefixes.add(resolved.endsWith(sep) ? resolved : resolved + sep);
		try {
			const real = realpathSync(resolved);
			prefixes.add(real.endsWith(sep) ? real : real + sep);
		} catch {
			// Ignore missing system temp paths.
		}
	}
	return [...prefixes];
}

function isPathInsideTemp(targetPath) {
	if (!targetPath) return false;
	const prefixes = systemTempPrefixes();
	const candidates = [resolve(targetPath)];
	try {
		const real = realpathSync(candidates[0]);
		if (real !== candidates[0]) candidates.push(real);
	} catch {}
	return candidates.some((candidate) => {
		const withSep = candidate.endsWith(sep) ? candidate : candidate + sep;
		return prefixes.some((prefix) => withSep.startsWith(prefix));
	});
}

export function resolveAutoCaptureTwinRoot(harnessRoot, { cwd, env = process.env } = {}) {
	if (env.RESEARCH_PI_DISABLE_AUTO_TWIN === "1") return null;
	if (Boolean(env.NODE_TEST_CONTEXT)) {
		if (env.RESEARCH_PI_ENABLE_TEST_TWIN !== "1" || !env.RESEARCH_PI_STATE_DIR) return null;
	}
	if (Boolean(env.RESEARCH_PI_RUNTIME_DIR) && !env.RESEARCH_PI_STATE_DIR) return null;
	if (cwd && isPathInsideTemp(cwd)) {
		if (!env.RESEARCH_PI_STATE_DIR || !isPathInsideTemp(env.RESEARCH_PI_STATE_DIR)) return null;
	}
	const paths = resolveResearchPiPaths({ harnessRoot, environment: env });
	return join(paths.memoryDir, "companion");
}

export function resolveProjectEntryForCwd(settings, cwd) {
	const projects = settings?.scope?.projects ?? {};
	const exact = normalizePath(cwd);
	if (exact && projects[exact]) return { path: exact, entry: projects[exact] };
	const canonical = exact ? canonicalProjectRootForPath(exact) : null;
	if (canonical && projects[canonical]) return { path: canonical, entry: projects[canonical] };
	return null;
}

export function resolveTwinProjectPolicy(harnessRoot, { cwd, env = process.env } = {}) {
	const root = resolveAutoCaptureTwinRoot(harnessRoot, { cwd, env });
	if (!root) return null;
	const paths = resolveResearchPiPaths({ harnessRoot, environment: env });
	const settings = readTwinSettings(root);
	const incognito = isIncognitoActive(settings);
	if (!settings.enabled || incognito) {
		return {
			root,
			paths,
			enabled: false,
			incognito,
			mode: "excluded",
			canCapture: false,
			canDream: false,
			canRecall: false,
			ambientLevel: "off",
			settings,
		};
	}

	const isCompanion = cwd && existsSync(join(resolve(cwd), ".companion-root"));
	if (isCompanion) {
		return {
			root,
			paths,
			enabled: true,
			incognito: false,
			mode: "full",
			isCompanion: true,
			canCapture: true,
			canDream: settings.scope.capture.companionEpisodes,
			canRecall: true,
			ambientLevel: settings.recall.leaderAmbientLevel,
			settings,
		};
	}

	const matched = cwd ? resolveProjectEntryForCwd(settings, cwd) : null;
	const mode = matched?.entry?.mode ?? settings.scope.defaultDiscoveredMode;
	const ambientLevel = matched?.entry?.ambientRecall && matched.entry.ambientRecall !== "inherit"
		? matched.entry.ambientRecall
		: settings.recall.leaderAmbientLevel;

	return {
		root,
		paths,
		enabled: true,
		incognito: false,
		mode,
		isCompanion: false,
		matchedPath: matched?.path ?? null,
		projectEntry: matched?.entry ?? null,
		canCapture: mode === "full",
		canDream: mode === "full" && settings.scope.autoDreamFromProjects && (matched?.entry?.autoDream ?? true),
		canRecall: mode !== "excluded" && ambientLevel !== "off",
		ambientLevel: mode === "excluded" ? "off" : ambientLevel,
		settings,
	};
}
