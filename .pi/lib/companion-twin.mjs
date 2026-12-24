import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	computeEffectiveConfidence,
	countDistinctOrigins,
	findStaleWatchMatches,
	isCardFingerprintSuppressed,
	listIndexedNotes,
	parseNoteFrontmatter,
	rebuildTwinIndex,
	recordFeedbackInIndex,
	searchTwinIndex,
	serializeNoteDocument,
	syncTwinIndex,
} from "./companion-index.mjs";
import {
	readTwinSettings,
	resolveAutoCaptureTwinRoot,
	resolveTwinProjectPolicy,
	writeTwinSettings,
} from "./companion-settings.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
import { redactConversationText } from "./sensitive-text.mjs";

export {
	computeEffectiveConfidence,
	countDistinctOrigins,
	parseNoteFrontmatter,
	rebuildTwinIndex,
	resolveAutoCaptureTwinRoot,
	resolveTwinProjectPolicy,
	searchTwinIndex,
	serializeNoteDocument,
	syncTwinIndex,
};

// --- Constants ---

const EVENT_TEXT_MAX_CHARS = 4000;
const SIGNAL_DEDUP_WINDOW = 300;
const SIGNAL_ROTATE_THRESHOLD = 1500;
const DIFF_MAX_BYTES = 32 * 1024;

const VALID_KINDS = new Set([
	"user_thought",
	"transition",
	"experiment",
	"validity_failure",
	"frontier",
	"transfer_outcome",
	"note",
	"idea",
	"taste",
	"correction",
	"cross_project",
	"reading",
	"chat",
]);
const HIGH_TENSION_KINDS = new Set(["transition", "validity_failure", "transfer_outcome"]);
const VALID_PROPOSERS = new Set(["user", "model", "leader", "experiment"]);
const VALID_NOTE_STATUSES = new Set(["spark", "mapped", "diagnostic", "validated", "refuted", "superseded", "active", "tentative"]);
const VALID_NOTE_KINDS = new Set([
	"structure_mapping",
	"failed_analogy",
	"confounder_pattern",
	"diagnostic_recipe",
	"domain_bridge",
	"note",
	"structural_motif",
	"cross_project_transfer",
	"philosophy_principle",
	"methodological_lesson",
	"frontier_watch",
]);
const VALID_CARD_KINDS = new Set(["mind_proposal", "leader_proposal", "routine_suggestion", "stale_warning", "confounder", "insight"]);
const VALID_DISMISS_CATEGORIES = new Set(["already_known", "false_analogy", "wrong_timing", "stale_premise", "low_value", "noise", "other"]);
const BACKGROUND_MIND_BLOCKED_ROLES = new Set(["background", "dreamer", "stage1-dreamer", "synthesis", "synthesis-agent", "mcp-auto", "routine"]);

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ALLOWED_DOC_RE = /^(MIND\.md|THREADS\.md|notes\/[a-z0-9][a-z0-9-]{0,63}\.md)$/;
const NOTE_DOC_RE = /^notes\/([a-z0-9][a-z0-9-]{0,63})\.md$/;
const GIT_HASH_RE = /^[0-9a-f]{7,40}$/i;

const GIT_COMMIT_ARGS = [
	"-c", "user.name=Research Pi Twin",
	"-c", "user.email=twin@research-pi.local",
	"-c", "commit.gpgsign=false",
];

const COMPANION_V4_GITIGNORE = `# Transient V4 runtime state (Git tracks MIND.md, THREADS.md, notes/, routines.json, skills/)
.companion-root
twin-settings.json
twin-index-v4.sqlite*
signals.jsonl
signals-cursor.json
signals-lease.json
episode-cursors.json
portfolio-fingerprints.json
briefings.jsonl
taste-calibration.jsonl
routines-state.json
synthesis-lease.json
synthesis-state.json
scheduler-leader.lock*
scheduler-state.json
scheduler-logs/
archive/
frontier-state.json
peer-tokens.json
spool-signals.jsonl
mirror-state.json
peer-snapshots/
.*lock*
*.tmp
.DS_Store
`;

const MIND_TEMPLATE = `# 研究思维与母问题

## 母问题

## 核心研究品味与方法论原则

## 明确禁令与反模式

## 曾纠正的盲区
`;

const LEGACY_MIND_TEMPLATE = `# 研究思维与母问题

## 母问题

## 常用抽象切面与研究哲学张力

## 研究习惯与决策偏好

## 曾纠正的盲区
`;

const THREADS_TEMPLATE = `# 开放问题与火花

## 进行中
`;

const LEGACY_DEBRIS_PATHS = [
	"PROFILE.md",
	"TWIN.md",
	"CASEBOOK",
	"CHANGELOG.md",
	"changes.jsonl",
	"claims.jsonl",
	"history",
	"inbox.jsonl",
	"inbox-done.jsonl",
	"inbox-lease.json",
	"journal",
	"journal.jsonl",
	"local-attempt.json",
	"twin-store.json",
	"boards",
	"evaluation",
	"runs",
	"tmp",
	"patrol-config.json",
	"workspaces.json",
	"excluded-workspaces.json",
	".migrated-from-twin-store",
];

// --- Low-level Helpers ---

function sha256(value) {
	return createHash("sha256").update(String(value ?? "")).digest("hex");
}

function ensureDir(dir) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writeAtomic(filePath, content, mode = 0o600) {
	ensureDir(dirname(filePath));
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, content, { mode });
	renameSync(tmp, filePath);
}

function readJson(filePath, fallback) {
	if (!existsSync(filePath)) return fallback;
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return fallback;
	}
}

function writeJson(filePath, data) {
	writeAtomic(filePath, JSON.stringify(data, null, 2) + "\n", 0o600);
}

function readJsonl(filePath) {
	if (!existsSync(filePath)) return [];
	const rows = [];
	for (const line of readFileSync(filePath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			rows.push(JSON.parse(line));
		} catch {
			// Skip malformed trailing line gracefully.
		}
	}
	return rows;
}

function appendJsonl(filePath, rows) {
	if (!rows.length) return;
	ensureDir(dirname(filePath));
	const payload = rows.map((row) => JSON.stringify(row) + "\n").join("");
	appendFileSync(filePath, payload, { mode: 0o600 });
}

function writeJsonl(filePath, rows) {
	const payload = rows.map((row) => JSON.stringify(row) + "\n").join("");
	writeAtomic(filePath, payload, 0o600);
}

function lockPath(root) {
	return join(root, ".twin.lock");
}

function signalsLockPath(root) {
	return join(root, ".signals.lock");
}

function cardsLockPath(root) {
	return join(root, ".cards.lock");
}

function truncateText(value, maxChars) {
	const text = String(value ?? "").trim();
	if (text.length <= maxChars) return text;
	return text.slice(0, maxChars);
}

function generateId(prefix) {
	return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function todayIsoDate(now = new Date()) {
	return now.toISOString().slice(0, 10);
}

function isLeaseActive(lease, nowMs = Date.now()) {
	if (!lease || !lease.batchId || !lease.expiresAt) return false;
	const exp = Date.parse(lease.expiresAt);
	return Number.isFinite(exp) && exp > nowMs;
}

function runGit(root, args, { allowFailure = false, maxBuffer = 2 * 1024 * 1024 } = {}) {
	try {
		return execFileSync("git", ["-C", root, ...GIT_COMMIT_ARGS, ...args], {
			encoding: "utf8",
			maxBuffer,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		if (allowFailure) return null;
		const stderr = error?.stderr ? String(error.stderr).trim() : "";
		throw new Error(stderr || (error instanceof Error ? error.message : String(error)));
	}
}

function ensureGitRepo(root) {
	const gitDir = join(root, ".git");
	if (!existsSync(gitDir)) {
		runGit(root, ["init", "-q"]);
	}
}

export function readGitHead(root) {
	if (!existsSync(join(root, ".git"))) return null;
	const out = runGit(root, ["rev-parse", "--short", "HEAD"], { allowFailure: true });
	return out ? out.trim() || null : null;
}

function commitIfDirtyUnlocked(root, message = "Update twin memory", { includeGitignore = false } = {}) {
	ensureGitRepo(root);
	const targets = ["MIND.md", "THREADS.md", "notes", "routines.json", "skills"];
	if (includeGitignore && existsSync(join(root, ".gitignore"))) {
		targets.push(".gitignore");
	}
	const existingTargets = targets.filter((t) => existsSync(join(root, t)));
	if (!existingTargets.length) return { committed: false, commit: readGitHead(root), files: [] };

	const status = runGit(root, ["status", "--porcelain=v1", "--", ...existingTargets], { allowFailure: true }) ?? "";
	if (!status.trim()) {
		return { committed: false, commit: readGitHead(root), files: [] };
	}

	runGit(root, ["add", "-A", "--", ...existingTargets]);
	const stagedCheck = runGit(root, ["diff", "--cached", "--name-only"], { allowFailure: true }) ?? "";
	if (!stagedCheck.trim()) {
		return { committed: false, commit: readGitHead(root), files: [] };
	}

	const cleanMsg = String(message ?? "Update twin memory").replace(/[\r\n]+/g, " ").trim().slice(0, 200) || "Update twin memory";
	runGit(root, ["commit", "-q", "-m", cleanMsg]);
	const commit = readGitHead(root);
	const files = stagedCheck.split("\n").map((s) => s.trim()).filter(Boolean);
	return { committed: true, commit, files };
}

// --- Shared Helpers ---

export const companionRoot = (paths) => join(paths.memoryDir, "companion");

export function loadJSON(filePath, fallback) {
	if (!existsSync(filePath) && fallback !== undefined) return fallback;
	return JSON.parse(readFileSync(filePath, "utf8"));
}

export function saveJSON(filePath, data) {
	writeAtomic(filePath, JSON.stringify(data, null, 2) + "\n", 0o600);
}

export function extractJsonObject(text) {
	const raw = String(text ?? "").trim();
	if (!raw) throw new Error("Empty model output");
	const candidates = [];
	const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenceMatch) candidates.push(fenceMatch[1].trim());
	candidates.push(raw);

	for (const candidate of candidates) {
		let searchFrom = 0;
		while (searchFrom < candidate.length) {
			const start = candidate.indexOf("{", searchFrom);
			if (start === -1) break;
			let depth = 0;
			let inString = false;
			let escaped = false;
			let matched = false;
			for (let i = start; i < candidate.length; i++) {
				const ch = candidate[i];
				if (inString) {
					if (escaped) escaped = false;
					else if (ch === "\\") escaped = true;
					else if (ch === '"') inString = false;
					continue;
				}
				if (ch === '"') inString = true;
				else if (ch === "{") depth++;
				else if (ch === "}") {
					depth--;
					if (depth === 0) {
						matched = true;
						try {
							return JSON.parse(candidate.slice(start, i + 1));
						} catch {
							searchFrom = start + 1;
							break;
						}
					}
				}
			}
			if (!matched) break;
		}
	}
	throw new Error("Could not extract a valid JSON object from model output");
}

export function isCompanionWorkspace(cwd) {
	if (!cwd) return false;
	try {
		return existsSync(join(resolve(cwd), ".companion-root"));
	} catch {
		return false;
	}
}

export function shouldCaptureExperiment(record) {
	if (!record || typeof record !== "object") return false;
	if (record.validityJudgment === "invalid") return true;
	if (record.evidenceMode === "validity_failure") return true;
	if (
		record.validityJudgment === "valid"
		&& (record.evidenceMode === "confirmatory" || record.evidenceMode === "diagnostic")
	) {
		return true;
	}
	if (record.validityJudgment === "valid" && record.evidenceMode === "exploratory") {
		const text = `${record.conclusion ?? ""}\n${record.observation ?? ""}`.toLowerCase();
		if (/(?:refut|falsif|contradict|disprov|invalidat|推翻|证伪|反例)/.test(text)) {
			return true;
		}
	}
	return false;
}

// --- Clean V1/V2 Purge & Initialization ---

function hasMeaningfulBody(markdown) {
	return String(markdown ?? "")
		.split(/\r?\n/)
		.some((line) => {
			const t = line.trim();
			return t && !/^#+\s/.test(t);
		});
}

function inferNoteFrontmatter(slug, body) {
	const lines = String(body ?? "").split(/\r?\n/);
	const h1 = lines.find((l) => l.startsWith("# "));
	const title = h1 ? h1.slice(2).trim() : slug;
	const statusMatch = body.match(/^-\s*状态[:：]\s*([a-zA-Z_-]+)/m);
	const rawStatus = statusMatch ? statusMatch[1].toLowerCase() : "mapped";
	const status = VALID_NOTE_STATUSES.has(rawStatus) ? rawStatus : "mapped";

	const projectNames = [];
	const projLine = body.match(/^-\s*项目[:：]\s*([^\n]+)/m)?.[1] ?? "";
	for (const token of projLine.split(/[；;，,]/)) {
		const name = token.replace(/诊断参照[:：]/, "").split("/")[0].trim();
		if (name && !projectNames.includes(name) && projectNames.length < 6) {
			projectNames.push(name);
		}
	}

	const expMatches = [...new Set((body.match(/exp-[a-z0-9]+/gi) ?? []))].slice(0, 6);
	const origin_refs = expMatches.map((id) => ({
		ref: id,
		proposer: "experiment",
		root_hash: sha256(id).slice(0, 16),
	}));

	const updatedMatch = body.match(/更新[:：]\s*(\d{4}-\d{2}-\d{2})/);
	const lastVerified = updatedMatch?.[1] ?? todayIsoDate();
	const createdMatch = body.match(/初记[:：]\s*(\d{4}-\d{2}-\d{2})/);
	const createdAt = createdMatch ? `${createdMatch[1]}T00:00:00Z` : new Date().toISOString();

	const domains = [];
	const structural_motifs = [];
	if (/ldpc|外信息|信息论|擦除/i.test(body)) domains.push("information-theory");
	if (/kv|attention|transformer/i.test(body)) domains.push("llm-state-evolution");
	if (/中继|relay|直读/i.test(body)) structural_motifs.push("relay-vs-direct-read");
	if (/外信息|同源|独立证据/i.test(body)) structural_motifs.push("extrinsic-information");
	if (/状态|递推|充足/i.test(body)) structural_motifs.push("state-sufficiency");
	if (!domains.length) domains.push("research-methodology");
	if (!structural_motifs.length) structural_motifs.push("structure-mapping");

	return {
		id: `note-${slug}`,
		title,
		kind: "structure_mapping",
		status,
		projects: [],
		project_names: projectNames,
		domains,
		structural_motifs,
		confidence: origin_refs.some((r) => r.proposer === "experiment" || r.proposer === "user") ? 0.65 : 0.45,
		pinned: false,
		origin_refs,
		created_at: createdAt,
		last_verified: lastVerified,
		stale_when: {
			project_names: projectNames,
			ttl_days: 45,
		},
		stale_flag: false,
		stale_reason: null,
		superseded_by: null,
	};
}

export function cleanLegacyTwinDebris(root) {
	ensureDir(root);
	ensureDir(join(root, "notes"));

	// 1. Ensure settings imported legacy workspaces.json / excluded-workspaces.json / patrol-config.json first.
	readTwinSettings(root);

	// 2. Migrate PROFILE.md -> MIND.md if MIND.md absent and PROFILE had real content.
	const mindPath = join(root, "MIND.md");
	const legacyProfile = join(root, "PROFILE.md");
	if (!existsSync(mindPath)) {
		const legacyContent = existsSync(legacyProfile) ? readFileSync(legacyProfile, "utf8") : "";
		writeAtomic(mindPath, hasMeaningfulBody(legacyContent) ? legacyContent : MIND_TEMPLATE, 0o600);
	} else {
		const curMind = readFileSync(mindPath, "utf8");
		if (curMind.trim() === LEGACY_MIND_TEMPLATE.trim()) {
			writeAtomic(mindPath, MIND_TEMPLATE, 0o600);
		}
	}

	// 3. Migrate missing CASEBOOK/*.md -> notes/*.md before deleting CASEBOOK.
	const legacyCasebook = join(root, "CASEBOOK");
	if (existsSync(legacyCasebook)) {
		for (const file of readdirSync(legacyCasebook)) {
			if (!file.endsWith(".md")) continue;
			const slug = file.slice(0, -3);
			if (!SLUG_RE.test(slug)) continue;
			const dst = join(root, "notes", file);
			if (!existsSync(dst)) {
				writeAtomic(dst, readFileSync(join(legacyCasebook, file), "utf8"), 0o600);
			}
		}
	}

	// 4. Upgrade notes/*.md without YAML frontmatter cleanly without losing body prose.
	const notesDir = join(root, "notes");
	for (const file of readdirSync(notesDir)) {
		if (!file.endsWith(".md")) continue;
		const slug = file.slice(0, -3);
		if (!SLUG_RE.test(slug)) continue;
		const abs = join(notesDir, file);
		const raw = readFileSync(abs, "utf8");
		const parsed = parseNoteFrontmatter(raw);
		if (!parsed.hasFrontmatter) {
			const fm = inferNoteFrontmatter(slug, parsed.body);
			writeAtomic(abs, serializeNoteDocument(fm, parsed.body), 0o600);
		}
	}

	// 5. Clean legacy `claim:cl-legacy-...` suffixes from THREADS.md.
	const threadsPath = join(root, "THREADS.md");
	if (existsSync(threadsPath)) {
		const rawThreads = readFileSync(threadsPath, "utf8");
		const cleaned = rawThreads.replace(/[，,]\s*claim:cl-[a-z0-9-]+/gi, "");
		if (cleaned !== rawThreads) writeAtomic(threadsPath, cleaned, 0o600);
	} else {
		writeAtomic(threadsPath, THREADS_TEMPLATE, 0o600);
	}

	// 6. Purge all v1/v2 leftover files and folders.
	let removed = [];
	for (const name of LEGACY_DEBRIS_PATHS) {
		const abs = join(root, name);
		if (existsSync(abs)) {
			rmSync(abs, { recursive: true, force: true });
			removed.push(name);
		}
	}
	const legacySystemSkills = join(root, "skills", "system");
	if (existsSync(legacySystemSkills)) {
		rmSync(legacySystemSkills, { recursive: true, force: true });
		removed.push("skills/system");
		const skillsDir = join(root, "skills");
		if (existsSync(skillsDir) && readdirSync(skillsDir).length === 0) {
			rmSync(skillsDir, { recursive: true, force: true });
		}
	}

	return { removed };
}

export function ensureTwinFiles(root) {
	ensureDir(root);
	ensureDir(join(root, "notes"));

	const markerPath = join(root, ".companion-root");
	if (!existsSync(markerPath)) writeAtomic(markerPath, "research-pi-companion\n", 0o600);

	cleanLegacyTwinDebris(root);

	const gitignorePath = join(root, ".gitignore");
	if (
		!existsSync(gitignorePath) ||
		!readFileSync(gitignorePath, "utf8").includes("twin-index-v4.sqlite") ||
		!readFileSync(gitignorePath, "utf8").includes(".companion-root") ||
		!readFileSync(gitignorePath, "utf8").includes("peer-tokens.json")
	) {
		writeAtomic(gitignorePath, COMPANION_V4_GITIGNORE, 0o600);
	}

	ensureGitRepo(root);
	const hadHead = Boolean(readGitHead(root));
	commitIfDirtyUnlocked(root, hadHead ? "Upgrade digital twin store to V4" : "Initialize digital twin V4 mind store", {
		includeGitignore: true,
	});
	syncTwinIndex(root);
	return root;
}

// --- Doc & Git Operations ---

export function normalizeTwinDocPath(docPath) {
	const raw = String(docPath ?? "").trim().replace(/^\/+/, "");
	if (!raw) throw new Error("Document path is required");
	if (ALLOWED_DOC_RE.test(raw)) return raw;
	if (SLUG_RE.test(raw)) return `notes/${raw}.md`;
	const mdMatch = raw.match(/^([a-z0-9][a-z0-9-]{0,63})\.md$/);
	if (mdMatch && SLUG_RE.test(mdMatch[1])) return `notes/${mdMatch[1]}.md`;
	throw new Error(`Invalid twin document path: ${raw} (allowed: MIND.md, THREADS.md, notes/<slug>.md, or <slug>)`);
}

function assertMindWriteAllowed(root, relPath, authorRole) {
	if (relPath !== "MIND.md") return;
	const settings = readTwinSettings(root);
	if (settings.initiative.approvals.mindEdits === "always_ask" && BACKGROUND_MIND_BLOCKED_ROLES.has(authorRole)) {
		throw new Error(
			"Background agents cannot directly overwrite MIND.md when approvals.mindEdits is always_ask. Emit a mind_proposal action card via twin_cards / twin_propose_card instead.",
		);
	}
}

export function readTwinDoc(root, docPath) {
	ensureTwinFiles(root);
	const relPath = normalizeTwinDocPath(docPath);
	const abs = join(root, relPath);
	if (!existsSync(abs)) {
		return {
			path: relPath,
			exists: false,
			content: "",
			sha256: null,
			frontmatter: {},
			body: "",
			updatedAt: null,
		};
	}
	const content = readFileSync(abs, "utf8");
	const parsed = parseNoteFrontmatter(content);
	return {
		path: relPath,
		exists: true,
		content,
		sha256: sha256(content),
		frontmatter: parsed.frontmatter,
		body: parsed.body,
		updatedAt: statSync(abs).mtime.toISOString(),
	};
}

export async function writeTwinDoc(root, docPath, content, { message, author = "twin", authorRole = "user" } = {}) {
	ensureTwinFiles(root);
	const relPath = normalizeTwinDocPath(docPath);
	assertMindWriteAllowed(root, relPath, authorRole);

	let text = typeof content === "string" ? content : String(content ?? "");
	// Enforce LDPC confidence cap when writing a note with YAML frontmatter.
	if (NOTE_DOC_RE.test(relPath)) {
		const parsed = parseNoteFrontmatter(text);
		if (parsed.hasFrontmatter) {
			const fm = { ...parsed.frontmatter };
			fm.confidence = computeEffectiveConfidence(fm);
			if (fm.status && !VALID_NOTE_STATUSES.has(fm.status)) {
				throw new Error(`Invalid note status: ${fm.status}`);
			}
			if (fm.kind && !VALID_NOTE_KINDS.has(fm.kind)) {
				throw new Error(`Invalid note kind: ${fm.kind}`);
			}
			text = serializeNoteDocument(fm, parsed.body);
		} else {
			const slug = relPath.slice(6, -3);
			const fm = inferNoteFrontmatter(slug, parsed.body);
			text = serializeNoteDocument(fm, parsed.body);
		}
	}

	const commitMsg = String(message ?? "").trim() || `Update ${relPath} (${author})`;
	return await withOwnerFileLock(lockPath(root), async () => {
		const abs = join(root, relPath);
		writeAtomic(abs, text, 0o600);
		const gitRes = commitIfDirtyUnlocked(root, commitMsg);
		syncTwinIndex(root);
		return {
			path: relPath,
			bytes: Buffer.byteLength(text, "utf8"),
			sha256: sha256(text),
			committed: gitRes.committed,
			commit: gitRes.commit,
		};
	});
}

function replaceMarkdownSection(body, heading, newContent) {
	const target = `## ${String(heading ?? "").trim()}`;
	const clean = String(newContent ?? "").trimEnd();
	const lines = String(body ?? "").replace(/\r\n/g, "\n").split("\n");
	const startIdx = lines.findIndex((l) => l.trim() === target);
	if (startIdx === -1) {
		const base = String(body ?? "").trimEnd();
		return `${base ? base + "\n\n" : ""}${target}\n${clean ? clean + "\n" : ""}`;
	}
	let endIdx = lines.length;
	for (let i = startIdx + 1; i < lines.length; i += 1) {
		if (/^##\s+/.test(lines[i])) {
			endIdx = i;
			break;
		}
	}
	const before = lines.slice(0, startIdx + 1);
	const after = lines.slice(endIdx);
	const secLines = clean ? [...clean.split("\n"), ""] : [""];
	return [...before, ...secLines, ...after].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function appendDatedEvolution(body, entry, date = todayIsoDate()) {
	const target = "## 后续演化";
	const cleanEntry = String(entry ?? "").trim();
	if (!cleanEntry) return body;
	const bullet = cleanEntry.startsWith("-") ? cleanEntry : `- [${date}] ${cleanEntry}`;
	const lines = String(body ?? "").replace(/\r\n/g, "\n").split("\n");
	const startIdx = lines.findIndex((l) => l.trim() === target);
	if (startIdx === -1) {
		const base = String(body ?? "").trimEnd();
		return `${base ? base + "\n\n" : ""}${target}\n${bullet}\n`;
	}
	let endIdx = lines.length;
	for (let i = startIdx + 1; i < lines.length; i += 1) {
		if (/^##\s+/.test(lines[i])) {
			endIdx = i;
			break;
		}
	}
	const before = lines.slice(0, endIdx);
	while (before.length && before[before.length - 1].trim() === "") before.pop();
	const after = lines.slice(endIdx);
	return [...before, bullet, ...(after.length ? ["", ...after] : [])].join("\n").trimEnd() + "\n";
}

function upsertThreadBullet(markdown, { id, status = "open", projects = [], text, date = todayIsoDate() }) {
	const cleanText = String(text ?? "").trim();
	if (!cleanText) throw new Error("upsert_thread requires non-empty text");
	const threadId = String(id ?? "").trim() || `th-${sha256(cleanText).slice(0, 6)}`;
	const projTag = Array.isArray(projects) && projects.length ? projects.join("/") : "";
	const suffix = [projTag, date, `id:${threadId}`].filter(Boolean).join("，");
	const newLine = `- [${status}] ${cleanText}（${suffix}）`;

	const lines = String(markdown ?? THREADS_TEMPLATE).replace(/\r\n/g, "\n").split("\n");
	const idx = lines.findIndex((l) => l.includes(`id:${threadId}`));
	if (idx !== -1) {
		lines[idx] = newLine;
		return lines.join("\n").trimEnd() + "\n";
	}
	const inProgIdx = lines.findIndex((l) => l.trim() === "## 进行中");
	if (inProgIdx !== -1) {
		lines.splice(inProgIdx + 1, 0, newLine);
		return lines.join("\n").trimEnd() + "\n";
	}
	return `${lines.join("\n").trimEnd()}\n\n## 进行中\n${newLine}\n`;
}

function applyMindOp(markdown, op) {
	const targetSection = op.section ? `## ${String(op.section).trim()}` : "## 核心研究品味与方法论原则";
	const mindId = String(op.targetId ?? "").trim() || `m-${randomBytes(3).toString("hex")}`;
	const pinned = op.pinned === true;
	const originAttr = op.originRef ? ` origin=${String(op.originRef).trim()}` : "";
	const anchor = `<!-- mind:id=${mindId} pinned=${pinned}${originAttr} verified=${todayIsoDate()} -->`;
	const lines = String(markdown ?? MIND_TEMPLATE).replace(/\r\n/g, "\n").split("\n");

	const existingIdx = lines.findIndex((l) => l.includes(`mind:id=${mindId}`));
	if (existingIdx !== -1) {
		const isExistingPinned = /pinned=true\b/.test(lines[existingIdx]);
		if (isExistingPinned && !op.allowUnpin) {
			throw new Error(`MIND item ${mindId} is pinned; pass allowUnpin=true to modify or retire it.`);
		}
		if (op.op === "retire") {
			lines.splice(existingIdx, 1);
			return lines.join("\n").trimEnd() + "\n";
		}
		const cleanText = String(op.proposedMarkdown ?? op.content ?? "").trim();
		lines[existingIdx] = `- ${cleanText.replace(/^-+\s*/, "")} ${anchor}`;
		return lines.join("\n").trimEnd() + "\n";
	}

	if (op.op === "retire") return markdown;
	const cleanText = String(op.proposedMarkdown ?? op.content ?? "").trim();
	const newLine = `- ${cleanText.replace(/^-+\s*/, "")} ${anchor}`;
	const secIdx = lines.findIndex((l) => l.trim() === targetSection);
	if (secIdx !== -1) {
		lines.splice(secIdx + 1, 0, newLine);
		return lines.join("\n").trimEnd() + "\n";
	}
	return `${lines.join("\n").trimEnd()}\n\n${targetSection}\n${newLine}\n`;
}

export async function patchTwinDoc(root, { path: rawPath, baseSha256, ops = [], message, author = "twin", authorRole = "background" } = {}) {
	ensureTwinFiles(root);
	const relPath = normalizeTwinDocPath(rawPath);
	assertMindWriteAllowed(root, relPath, authorRole);
	if (!Array.isArray(ops) || !ops.length) {
		throw new Error("patchTwinDoc requires non-empty ops array");
	}

	return await withOwnerFileLock(lockPath(root), async () => {
		const abs = join(root, relPath);
		const existed = existsSync(abs);
		const raw = existed ? readFileSync(abs, "utf8") : (relPath === "THREADS.md" ? THREADS_TEMPLATE : relPath === "MIND.md" ? MIND_TEMPLATE : "");
		const currentSha = existed ? sha256(raw) : null;
		if (baseSha256 && currentSha && baseSha256 !== currentSha) {
			throw new Error(`Optimistic lock conflict on ${relPath}: expected sha256=${baseSha256}, current=${currentSha}`);
		}

		let nextContent = raw;
		const appliedOps = [];
		const isNote = NOTE_DOC_RE.test(relPath);
		let parsed = isNote ? parseNoteFrontmatter(raw) : { frontmatter: {}, body: raw, hasFrontmatter: false };
		if (isNote && !parsed.hasFrontmatter) {
			const slug = relPath.slice(6, -3);
			parsed = { frontmatter: inferNoteFrontmatter(slug, parsed.body), body: parsed.body, hasFrontmatter: true };
		}

		for (const item of ops) {
			if (!item || typeof item !== "object") throw new Error("Each patch op must be an object");
			const op = String(item.op ?? "").trim();
			if (op === "patch_frontmatter") {
				if (!isNote) throw new Error("patch_frontmatter is only supported on notes/*.md");
				const patch = item.patch && typeof item.patch === "object" ? item.patch : {};
				if (patch.status && !VALID_NOTE_STATUSES.has(patch.status)) throw new Error(`Invalid note status: ${patch.status}`);
				if (patch.kind && !VALID_NOTE_KINDS.has(patch.kind)) throw new Error(`Invalid note kind: ${patch.kind}`);
				const merged = { ...parsed.frontmatter, ...patch };
				if (Array.isArray(patch.append_origin_refs)) {
					const existingRefs = Array.isArray(merged.origin_refs) ? [...merged.origin_refs] : [];
					for (const ref of patch.append_origin_refs) existingRefs.push(ref);
					merged.origin_refs = existingRefs;
					delete merged.append_origin_refs;
				}
				merged.confidence = computeEffectiveConfidence(merged);
				if (!merged.last_verified) merged.last_verified = todayIsoDate();
				parsed.frontmatter = merged;
				appliedOps.push(op);
			} else if (op === "replace_section") {
				if (!item.heading) throw new Error("replace_section requires heading");
				if (isNote) {
					parsed.body = replaceMarkdownSection(parsed.body, item.heading, item.content);
				} else {
					nextContent = replaceMarkdownSection(nextContent, item.heading, item.content);
				}
				appliedOps.push(`${op}:${item.heading}`);
			} else if (op === "append_evolution") {
				if (isNote) {
					parsed.body = appendDatedEvolution(parsed.body, item.entry, item.date);
					parsed.frontmatter.last_verified = item.date || todayIsoDate();
				} else {
					nextContent = appendDatedEvolution(nextContent, item.entry, item.date);
				}
				appliedOps.push(op);
			} else if (op === "upsert_thread") {
				if (relPath !== "THREADS.md") throw new Error("upsert_thread is only valid on THREADS.md");
				nextContent = upsertThreadBullet(nextContent, item);
				appliedOps.push(`upsert_thread:${item.id ?? "new"}`);
			} else if (op === "supersede_note") {
				if (!isNote) throw new Error("supersede_note is only valid on notes/*.md");
				parsed.frontmatter.status = "superseded";
				parsed.frontmatter.superseded_by = item.supersededBy ? String(item.supersededBy) : null;
				if (item.reason) {
					parsed.body = appendDatedEvolution(parsed.body, `Superseded: ${item.reason}`, todayIsoDate());
				}
				appliedOps.push("supersede_note");
			} else if (op === "apply_mind_proposal" || op === "add" || op === "update" || op === "retire") {
				if (relPath !== "MIND.md") throw new Error(`${op} is only valid on MIND.md`);
				nextContent = applyMindOp(nextContent, item);
				appliedOps.push(op);
			} else {
				throw new Error(`Unsupported patch op: ${op}`);
			}
		}

		if (isNote) {
			nextContent = serializeNoteDocument(parsed.frontmatter, parsed.body);
		}
		writeAtomic(abs, nextContent, 0o600);
		const commitMsg = String(message ?? "").trim() || `Patch ${relPath} (${appliedOps.join(", ")}) [${author}]`;
		const gitRes = commitIfDirtyUnlocked(root, commitMsg);
		syncTwinIndex(root);
		return {
			path: relPath,
			sha256: sha256(nextContent),
			appliedOps,
			committed: gitRes.committed,
			commit: gitRes.commit,
		};
	});
}

export async function deleteTwinNote(root, slugOrPath, { hard, supersededBy = null, message, author = "twin", authorRole = "user" } = {}) {
	ensureTwinFiles(root);
	const relPath = normalizeTwinDocPath(slugOrPath);
	const match = relPath.match(NOTE_DOC_RE);
	if (!match) {
		throw new Error(`Only notes/<slug>.md can be deleted/archived (got ${relPath})`);
	}
	const settings = readTwinSettings(root);
	const shouldHardDelete = typeof hard === "boolean"
		? hard
		: settings.initiative.approvals.noteDeletion === "allow_hard_delete" || authorRole === "user-hard";

	if (!shouldHardDelete) {
		return await patchTwinDoc(root, {
			path: relPath,
			ops: [{ op: "supersede_note", supersededBy, reason: message || "Archived by twin policy" }],
			message: message || `Archive ${relPath} as superseded (${author})`,
			author,
			authorRole,
		});
	}

	const commitMsg = String(message ?? "").trim() || `Delete ${relPath} (${author})`;
	return await withOwnerFileLock(lockPath(root), async () => {
		const abs = join(root, relPath);
		if (!existsSync(abs)) {
			return { path: relPath, deleted: false, committed: false, commit: readGitHead(root) };
		}
		unlinkSync(abs);
		const gitRes = commitIfDirtyUnlocked(root, commitMsg);
		syncTwinIndex(root);
		return {
			path: relPath,
			deleted: true,
			committed: gitRes.committed,
			commit: gitRes.commit,
		};
	});
}

export async function commitTwinWorkspaceIfDirty(root, message = "Update twin memory", options = {}) {
	ensureTwinFiles(root);
	return await withOwnerFileLock(lockPath(root), async () => {
		const res = commitIfDirtyUnlocked(root, message, options);
		if (res.committed) syncTwinIndex(root);
		return res;
	});
}

export function listTwinGitLog(root, { limit = 20 } = {}) {
	ensureTwinFiles(root);
	const cap = Math.max(1, Math.min(100, Number(limit) || 20));
	const raw = runGit(
		root,
		[
			"log",
			"-n", String(cap),
			"--format=%x1e%H%x1f%h%x1f%aI%x1f%an%x1f%s",
			"--name-only",
			"--",
			"MIND.md", "THREADS.md", "notes", "routines.json", "skills",
		],
		{ allowFailure: true },
	);
	if (!raw || !raw.trim()) return [];
	const entries = [];
	for (const chunk of raw.split("\x1e")) {
		const trimmed = chunk.trim();
		if (!trimmed) continue;
		const lines = trimmed.split("\n");
		const [hash, shortHash, at, author, subject] = lines[0].split("\x1f");
		const files = lines.slice(1).map((l) => l.trim()).filter(Boolean);
		if (!hash) continue;
		entries.push({ hash, shortHash, at, author, subject, files });
	}
	return entries;
}

export function readTwinCommitDiff(root, hash) {
	ensureTwinFiles(root);
	const clean = String(hash ?? "").trim();
	if (!GIT_HASH_RE.test(clean)) {
		throw new Error(`Invalid commit hash: ${clean}`);
	}
	const raw = runGit(root, ["show", "--stat", "--patch", clean, "--", "MIND.md", "THREADS.md", "notes", "routines.json", "skills"]);
	const buf = Buffer.from(raw, "utf8");
	if (buf.length > DIFF_MAX_BYTES) {
		return {
			hash: clean,
			diff: buf.subarray(0, DIFF_MAX_BYTES).toString("utf8") + "\n... [diff truncated at 32KB]",
			truncated: true,
		};
	}
	return { hash: clean, diff: raw, truncated: false };
}

export async function revertTwinCommit(root, hash) {
	ensureTwinFiles(root);
	const clean = String(hash ?? "").trim();
	if (!GIT_HASH_RE.test(clean)) {
		throw new Error(`Invalid commit hash: ${clean}`);
	}
	return await withOwnerFileLock(lockPath(root), async () => {
		try {
			runGit(root, ["revert", "--no-edit", clean]);
			syncTwinIndex(root);
			return { reverted: true, hash: clean, commit: readGitHead(root) };
		} catch (error) {
			runGit(root, ["revert", "--abort"], { allowFailure: true });
			throw new Error(`Failed to revert ${clean}: ${error instanceof Error ? error.message : String(error)}`);
		}
	});
}

// --- Monotonic Sequence Signals (locked via .signals.lock) ---

function readSignalCursor(root) {
	const data = readJson(join(root, "signals-cursor.json"), {});
	const nextSeq = Number.isInteger(data?.nextSeq) ? data.nextSeq : null;
	const lastAckedSeq = Number.isInteger(data?.lastAckedSeq) ? data.lastAckedSeq : 0;
	const ackedSeqs = Array.isArray(data?.ackedSeqs) ? data.ackedSeqs.filter(Number.isInteger) : [];
	const ackedIds = Array.isArray(data?.ackedIds) ? data.ackedIds.map(String) : [];
	return { nextSeq, lastAckedSeq, ackedSeqs, ackedIds, updatedAt: data?.updatedAt ?? null };
}

function getNormalizedSignals(root) {
	const rows = readJsonl(join(root, "signals.jsonl"));
	let maxSeq = 0;
	return rows.map((row, idx) => {
		const seq = Number.isInteger(row?.seq) ? row.seq : (maxSeq + 1);
		if (seq > maxSeq) maxSeq = seq;
		return { ...row, seq: row?.seq ?? (idx + 1) };
	});
}

function getPendingSignalRows(root) {
	const rows = getNormalizedSignals(root);
	const cursor = readSignalCursor(root);
	const ackedSeqSet = new Set(cursor.ackedSeqs);
	const ackedIdSet = new Set(cursor.ackedIds);
	return rows
		.filter((row) => row?.id && row.seq > cursor.lastAckedSeq && !ackedSeqSet.has(row.seq) && !ackedIdSet.has(row.id))
		.sort((a, b) => (a.seq - b.seq) || String(a.at ?? "").localeCompare(String(b.at ?? "")));
}

function maybeRotateAckedSignalsUnlocked(root) {
	const signalsPath = join(root, "signals.jsonl");
	if (!existsSync(signalsPath)) return;
	const rows = getNormalizedSignals(root);
	const cursor = readSignalCursor(root);
	if (rows.length <= SIGNAL_ROTATE_THRESHOLD) return;

	const ackedSeqSet = new Set(cursor.ackedSeqs);
	const ackedIdSet = new Set(cursor.ackedIds);
	const archived = [];
	const kept = [];
	for (const row of rows) {
		const isAcked = row.seq <= cursor.lastAckedSeq || ackedSeqSet.has(row.seq) || ackedIdSet.has(row.id);
		if (isAcked && rows.length - archived.length > 300) {
			archived.push(row);
		} else {
			kept.push(row);
		}
	}
	if (!archived.length) return;
	const archiveFile = join(root, "archive", `signals-${todayIsoDate().slice(0, 7)}.jsonl`);
	appendJsonl(archiveFile, archived);
	writeJsonl(signalsPath, kept);
	const maxArchivedSeq = archived.reduce((m, r) => Math.max(m, r.seq), cursor.lastAckedSeq);
	writeJson(join(root, "signals-cursor.json"), {
		nextSeq: Math.max(cursor.nextSeq ?? 1, maxArchivedSeq + 1),
		lastAckedSeq: Math.max(cursor.lastAckedSeq, maxArchivedSeq),
		ackedSeqs: cursor.ackedSeqs.filter((s) => s > maxArchivedSeq),
		ackedIds: cursor.ackedIds.slice(-300),
		updatedAt: new Date().toISOString(),
	});
}

export async function captureTwinSignal(root, signal = {}) {
	ensureDir(root);
	const rawKind = VALID_KINDS.has(signal.kind) ? signal.kind : "note";
	let proposer = VALID_PROPOSERS.has(signal.proposer) ? signal.proposer : "model";
	const source = String(signal.source ?? "unknown").trim() || "unknown";
	const rawText = signal.text ?? signal.hint ?? "";
	const text = truncateText(redactConversationText(String(rawText)), EVENT_TEXT_MAX_CHARS);
	if (!text) return { captured: false };

	const quote = signal.quote
		? truncateText(redactConversationText(String(signal.quote)), EVENT_TEXT_MAX_CHARS)
		: undefined;

	// Epistemic invariant: LLM calls from Project Leaders cannot claim proposer="user" without a verbatim quote.
	let kind = rawKind;
	if (source === "leader" && proposer === "user" && !quote) {
		proposer = "leader";
		if (["user_thought", "taste", "correction"].includes(kind)) kind = "note";
	}

	const refs = Array.isArray(signal.refs)
		? [...new Set(signal.refs.map((r) => String(r ?? "").trim()).filter(Boolean))]
		: [];
	const pointer = signal.pointer
		? String(signal.pointer).trim()
		: (refs.length ? refs.join(", ") : undefined);
	const highTension = typeof signal.highTension === "boolean"
		? signal.highTension
		: HIGH_TENSION_KINDS.has(kind);

	const hash = sha256([kind, proposer, source, text, pointer ?? ""].join("\0"));

	return await withOwnerFileLock(signalsLockPath(root), async () => {
		const signalsPath = join(root, "signals.jsonl");
		const existing = getNormalizedSignals(root);
		const tail = existing.slice(-SIGNAL_DEDUP_WINDOW);
		if (tail.some((row) => row?.hash === hash)) {
			return { captured: false, duplicate: true };
		}

		const cursor = readSignalCursor(root);
		const prevMaxSeq = existing.length ? existing[existing.length - 1].seq : 0;
		const seq = Math.max(cursor.nextSeq ?? 1, prevMaxSeq + 1);
		writeJson(join(root, "signals-cursor.json"), {
			nextSeq: seq + 1,
			lastAckedSeq: cursor.lastAckedSeq,
			ackedSeqs: cursor.ackedSeqs,
			ackedIds: cursor.ackedIds,
			updatedAt: new Date().toISOString(),
		});

		const row = {
			id: generateId("sig"),
			seq,
			at: new Date().toISOString(),
			hash,
			kind,
			proposer,
			source,
			highTension,
			text,
			...(quote ? { quote } : {}),
			...(pointer ? { pointer } : {}),
			...(refs.length ? { refs } : {}),
			...(signal.relatedNote ? { relatedNote: String(signal.relatedNote).trim() } : {}),
			...(signal.projectKey ? { projectKey: String(signal.projectKey) } : {}),
			...(signal.projectName ? { projectName: String(signal.projectName) } : {}),
			...(signal.branchName ? { branchName: String(signal.branchName) } : {}),
			...(signal.workspaceRoot ? { workspaceRoot: String(signal.workspaceRoot) } : {}),
			...(signal.nodeId ? { nodeId: String(signal.nodeId) } : {}),
			...(signal.nodeLabel ? { nodeLabel: String(signal.nodeLabel) } : {}),
		};
		appendJsonl(signalsPath, [row]);
		try {
			const settings = readTwinSettings(root);
			if (settings.federation?.role === "spoke" && signal.fromSpool !== true && signal.fromPeer !== true) {
				const fed = await import("./companion-federation.mjs");
				await fed.enqueueSpokeSignal(root, {
					...row,
					nodeId: signal.nodeId || settings.federation.nodeId,
					nodeLabel: signal.nodeLabel || settings.federation.nodeLabel || settings.federation.nodeId,
				});
			}
		} catch {
			// Spoke spooling must never block local signal capture.
		}
		return { captured: true, id: row.id, seq, kind, proposer, highTension };
	});
}

export function extractEpisodeDeltaText(sessionFile, fromOffset, maxBytes = 28 * 1024) {
	if (!sessionFile || !existsSync(sessionFile)) return { text: "", endOffset: fromOffset };
	const fd = openSync(sessionFile, "r");
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(0, Math.min(fromOffset, size));
		if (size <= start) return { text: "", endOffset: size };
		const toRead = Math.min(size - start, 256 * 1024);
		const buf = Buffer.alloc(toRead);
		const n = readSync(fd, buf, 0, toRead, start);
		const raw = buf.subarray(0, n).toString("utf8");
		const lines = raw.split("\n");
		const snippets = [];
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line);
				if (entry?.type === "message" && entry?.message) {
					const role = entry.message.role;
					if (role !== "user" && role !== "assistant") continue;
					const content = typeof entry.message.content === "string"
						? entry.message.content
						: Array.isArray(entry.message.content)
							? entry.message.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
							: "";
					const clean = redactConversationText(content).trim();
					if (clean) snippets.push(`[${role}]: ${clean.slice(0, 1200)}`);
				} else if (entry?.type === "custom" && ["research-experiment", "research-transition"].includes(entry?.customType)) {
					snippets.push(`[${entry.customType}]: ${redactConversationText(JSON.stringify(entry.data ?? {})).slice(0, 800)}`);
				}
			} catch {
				// Ignore partial line at tail.
			}
		}
		let joined = snippets.join("\n");
		if (joined.length > maxBytes) joined = joined.slice(joined.length - maxBytes);
		return { text: joined, endOffset: start + n };
	} finally {
		closeSync(fd);
	}
}

export const captureTwinEvent = captureTwinSignal;

export async function evaluateTwinStaleness(root, { eventKind, projectKey, projectName, text = "", hypothesisIds = [], ref } = {}) {
	if (!existsSync(root)) return [];
	const matches = findStaleWatchMatches(root, { eventKind, projectKey, projectName, text, hypothesisIds, ref });
	if (!matches.length) return [];

	const flagged = [];
	for (const hit of matches) {
		try {
			await patchTwinDoc(root, {
				path: hit.path,
				ops: [
					{
						op: "patch_frontmatter",
						patch: { stale_flag: true, stale_reason: hit.reason },
					},
					{
						op: "append_evolution",
						entry: `[stale-watch] ${hit.reason}`,
					},
				],
				message: `Mark ${hit.path} stale (${eventKind})`,
				author: "staleness-watch",
				authorRole: "staleness-watch",
			});
			flagged.push(hit);
			if (hit.pinned || hit.status === "validated" || hit.status === "diagnostic") {
				await recordTwinActionCard(root, {
					kind: "stale_warning",
					source: "staleness-watch",
					title: `前提可能已失活：${hit.title}`,
					summary: `${hit.path} 所依赖的假设或研究路线刚刚发生变化：${hit.reason}`,
					projects: [projectKey || projectName].filter(Boolean),
					relatedNotes: [hit.path],
					originRefs: ref ? [ref] : [],
					actionPayload: {
						type: "mark_note_refuted",
						params: { path: hit.path, reason: hit.reason },
					},
				});
			}
		} catch {
			// Ignore individual watch patch failures without breaking project flow.
		}
	}
	return flagged;
}

export async function captureFrontierChange(root, { projectKey, branchId, projectName, branchName, workspaceRoot, state, source = "compact", ref } = {}) {
	if (!state || typeof state !== "object") return { captured: false };
	const researchQuestion = String(state.researchQuestion ?? "").trim();
	const currentClaim = String(state.currentClaim ?? "").trim();
	const hypotheses = Array.isArray(state.hypotheses)
		? state.hypotheses
			.filter((h) => h && typeof h === "object")
			.map((h) => ({
				id: String(h.id ?? ""),
				status: String(h.status ?? ""),
				statement: String(h.statement ?? ""),
			}))
		: [];
	if (!researchQuestion && !currentClaim && !hypotheses.length) return { captured: false };

	const key = `${projectKey || "unknown"}:${branchId || "legacy"}`;
	const snapshot = { researchQuestion, currentClaim, hypotheses };
	const hash = sha256(JSON.stringify(snapshot));

	ensureDir(root);
	const statePath = join(root, "frontier-state.json");
	const { prev, lines, shiftedHypothesisIds } = await withOwnerFileLock(signalsLockPath(root), async () => {
		const allStates = readJson(statePath, {});
		const prior = allStates[key];
		if (prior?.hash === hash) return { prev: prior, lines: [], shiftedHypothesisIds: [] };

		const diffLines = [];
		const shiftedIds = [];
		if (!prior) {
			diffLines.push("初次记录");
			if (researchQuestion) diffLines.push(`问题: ${researchQuestion}`);
			if (currentClaim) diffLines.push(`主张: ${currentClaim}`);
			if (hypotheses.length) {
				diffLines.push(`假设: ${hypotheses.map((h) => `${h.id}[${h.status}] ${h.statement}`).join("；")}`);
			}
		} else {
			if (prior.researchQuestion !== researchQuestion) {
				diffLines.push(`问题: ${prior.researchQuestion || "(空)"} → ${researchQuestion || "(空)"}`);
			}
			if (prior.currentClaim !== currentClaim) {
				diffLines.push(`主张: ${prior.currentClaim || "(空)"} → ${currentClaim || "(空)"}`);
			}
			const prevHypMap = new Map((prior.hypotheses ?? []).map((h) => [h.id, h]));
			const nextHypMap = new Map(hypotheses.map((h) => [h.id, h]));
			const hypDiffs = [];
			for (const h of hypotheses) {
				const old = prevHypMap.get(h.id);
				if (!old) {
					hypDiffs.push(`+${h.id}[${h.status}] ${h.statement}`);
					shiftedIds.push(h.id);
				} else if (old.status !== h.status || old.statement !== h.statement) {
					hypDiffs.push(`${h.id}: ${old.status}→${h.status} (${h.statement})`);
					if (["rejected", "weakened", "inconclusive"].includes(h.status)) shiftedIds.push(h.id);
				}
			}
			for (const [id, old] of prevHypMap) {
				if (!nextHypMap.has(id)) {
					hypDiffs.push(`-${id}[${old.status}]`);
					shiftedIds.push(id);
				}
			}
			if (hypDiffs.length) diffLines.push(`假设状态变化: ${hypDiffs.join("；")}`);
		}
		allStates[key] = { hash, ...snapshot };
		writeJson(statePath, allStates);
		return { prev: prior, lines: diffLines, shiftedHypothesisIds: shiftedIds };
	});

	if (!lines.length && prev?.hash === hash) return { captured: false };
	const summaryText = lines.join("\n");
	const sigRes = await captureTwinSignal(root, {
		kind: "frontier",
		proposer: "leader",
		source,
		highTension: shiftedHypothesisIds.length > 0,
		projectKey,
		projectName,
		branchName,
		workspaceRoot,
		...(ref ? { pointer: ref, refs: [ref] } : {}),
		text: summaryText,
	});
	if (shiftedHypothesisIds.length > 0 || source === "amend_project_state") {
		await evaluateTwinStaleness(root, {
			eventKind: source,
			projectKey,
			projectName,
			text: summaryText,
			hypothesisIds: shiftedHypothesisIds,
			ref,
		});
	}
	return sigRes;
}

export function peekPendingSignals(root) {
	ensureDir(root);
	const pending = getPendingSignalRows(root);
	const lease = readJson(join(root, "signals-lease.json"), null);
	const activeLease = isLeaseActive(lease) ? { batchId: lease.batchId, holder: lease.holder, expiresAt: lease.expiresAt } : null;
	return {
		pendingCount: pending.length,
		highTensionCount: pending.filter((s) => Boolean(s.highTension)).length,
		oldestAt: pending[0]?.at ?? null,
		lease: activeLease,
	};
}

export function readPendingSignals(root, { limit = 30 } = {}) {
	const peek = peekPendingSignals(root);
	const cap = Math.max(1, Number(limit) || 30);
	const signals = getPendingSignalRows(root).slice().reverse().slice(0, cap);
	return { ...peek, signals };
}

export async function claimPendingSignals(root, { holder, limit = 40, leaseMinutes = 30, peek = false } = {}) {
	ensureDir(root);
	if (peek) return peekPendingSignals(root);

	const owner = String(holder ?? "").trim();
	if (!owner) throw new Error("claimPendingSignals requires a holder");

	const leaseFile = join(root, "signals-lease.json");
	return await withOwnerFileLock(signalsLockPath(root), async () => {
		const pending = getPendingSignalRows(root);
		const pendingById = new Map(pending.map((s) => [s.id, s]));
		const existingLease = readJson(leaseFile, null);

		if (isLeaseActive(existingLease)) {
			if (existingLease.holder === owner) {
				const signals = (existingLease.signalIds ?? []).map((id) => pendingById.get(id)).filter(Boolean);
				return { batchId: existingLease.batchId, signals, pendingCount: pending.length };
			}
			return {
				leased: true,
				holder: existingLease.holder,
				expiresAt: existingLease.expiresAt,
				signals: [],
				pendingCount: pending.length,
			};
		}

		if (!pending.length) {
			return { batchId: null, signals: [], pendingCount: 0 };
		}

		const cap = Math.max(1, Number(limit) || 40);
		const signals = pending.slice(0, cap);
		const batchId = generateId("batch");
		const expiresAt = new Date(Date.now() + Math.max(1, Number(leaseMinutes) || 30) * 60_000).toISOString();
		writeJson(leaseFile, {
			batchId,
			holder: owner,
			signalIds: signals.map((s) => s.id),
			signalSeqs: signals.map((s) => s.seq),
			expiresAt,
		});
		return { batchId, signals, pendingCount: pending.length };
	});
}

export async function ackSignalBatch(root, batchId, { holder } = {}) {
	ensureDir(root);
	const targetBatch = String(batchId ?? "").trim();
	if (!targetBatch) throw new Error("batchId is required");
	const leaseFile = join(root, "signals-lease.json");
	const cursorFile = join(root, "signals-cursor.json");
	return await withOwnerFileLock(signalsLockPath(root), async () => {
		const lease = readJson(leaseFile, null);
		if (!isLeaseActive(lease)) {
			throw new Error(`Lease for batchId ${targetBatch} is missing or expired`);
		}
		if (lease.batchId !== targetBatch) {
			throw new Error(`batchId mismatch: expected ${lease.batchId}, got ${targetBatch}`);
		}
		if (holder && lease.holder !== holder) {
			throw new Error(`Lease holder mismatch: leased by ${lease.holder}, caller is ${holder}`);
		}
		const cursor = readSignalCursor(root);
		const allSignals = getNormalizedSignals(root);
		const maxSeq = allSignals.reduce((m, s) => Math.max(m, s.seq), 0);
		const newlyAcked = new Set([...cursor.ackedSeqs, ...(lease.signalSeqs ?? [])]);
		let lastContiguous = cursor.lastAckedSeq;
		const minUnackedExisting = allSignals
			.filter((s) => s.seq > lastContiguous && !newlyAcked.has(s.seq) && !(lease.signalIds ?? []).includes(s.id))
			.reduce((m, s) => Math.min(m, s.seq), Infinity);

		if (minUnackedExisting === Infinity) {
			lastContiguous = Math.max(lastContiguous, ...(lease.signalSeqs ?? [0]));
		} else {
			lastContiguous = Math.max(lastContiguous, minUnackedExisting - 1);
		}
		const remainingAckedSeqs = [...newlyAcked].filter((s) => s > lastContiguous);

		writeJson(cursorFile, {
			nextSeq: Math.max(cursor.nextSeq ?? 1, maxSeq + 1),
			lastAckedSeq: lastContiguous,
			ackedSeqs: remainingAckedSeqs,
			ackedIds: [],
			updatedAt: new Date().toISOString(),
		});
		if (existsSync(leaseFile)) unlinkSync(leaseFile);
		maybeRotateAckedSignalsUnlocked(root);
		return { acked: true, batchId: targetBatch, count: (lease.signalIds ?? []).length };
	});
}

export async function releaseSignalLease(root, batchId) {
	ensureDir(root);
	const leaseFile = join(root, "signals-lease.json");
	return await withOwnerFileLock(signalsLockPath(root), async () => {
		if (!existsSync(leaseFile)) return { released: false };
		const lease = readJson(leaseFile, null);
		if (!batchId || lease?.batchId === batchId) {
			unlinkSync(leaseFile);
			return { released: true };
		}
		return { released: false };
	});
}

// --- Episode Tap Watermarks (Tier 0, Zero LLM on agent_end) ---

export async function recordEpisodeTapWatermark(
	root,
	{ sessionId, sessionFile, projectKey, projectName, branchName, workspaceRoot, isCompanion = false } = {},
) {
	if (!sessionId || !sessionFile) return { recorded: false };
	ensureDir(root);
	const file = join(root, "episode-cursors.json");
	return await withOwnerFileLock(join(root, ".episodes.lock"), async () => {
		const cursors = readJson(file, {});
		const existing = cursors[sessionId] ?? { lastTappedByteOffset: 0, pendingTurns: 0 };
		let currentSize = 0;
		try {
			currentSize = statSync(sessionFile).size;
		} catch {
			return { recorded: false };
		}
		cursors[sessionId] = {
			sessionId,
			sessionFile,
			projectKey: projectKey ?? existing.projectKey ?? null,
			projectName: projectName ?? existing.projectName ?? null,
			branchName: branchName ?? existing.branchName ?? null,
			workspaceRoot: workspaceRoot ?? existing.workspaceRoot ?? null,
			isCompanion: Boolean(isCompanion || existing.isCompanion),
			lastTappedByteOffset: existing.lastTappedByteOffset ?? 0,
			latestSizeBytes: currentSize,
			lastTurnAt: new Date().toISOString(),
			pendingTurns: (existing.pendingTurns ?? 0) + 1,
		};
		writeJson(file, cursors);
		return { recorded: true, untappedBytes: Math.max(0, currentSize - (existing.lastTappedByteOffset ?? 0)) };
	});
}

export function readUntappedEpisodes(root, { idleMinutes = 10, forceAll = false, nowMs = Date.now() } = {}) {
	ensureDir(root);
	const cursors = readJson(join(root, "episode-cursors.json"), {});
	const idleMs = Math.max(0, Number(idleMinutes) || 0) * 60_000;
	const due = [];
	for (const entry of Object.values(cursors)) {
		if (!entry?.sessionFile || !existsSync(entry.sessionFile)) continue;
		let currentSize = 0;
		try {
			currentSize = statSync(entry.sessionFile).size;
		} catch {
			continue;
		}
		const offset = Number(entry.lastTappedByteOffset ?? 0);
		if (currentSize <= offset) continue;
		const lastTurnMs = Date.parse(entry.lastTurnAt ?? "");
		const isIdle = forceAll || !Number.isFinite(lastTurnMs) || (nowMs - lastTurnMs >= idleMs);
		if (isIdle) {
			due.push({ ...entry, latestSizeBytes: currentSize, untappedBytes: currentSize - offset });
		}
	}
	return due.sort((a, b) => String(a.lastTurnAt ?? "").localeCompare(String(b.lastTurnAt ?? "")));
}

export async function advanceEpisodeCursors(root, updates = []) {
	if (!updates.length) return;
	const file = join(root, "episode-cursors.json");
	await withOwnerFileLock(join(root, ".episodes.lock"), async () => {
		const cursors = readJson(file, {});
		for (const u of updates) {
			if (!u?.sessionId || !cursors[u.sessionId]) continue;
			cursors[u.sessionId].lastTappedByteOffset = Math.max(
				Number(cursors[u.sessionId].lastTappedByteOffset ?? 0),
				Number(u.byteOffset ?? 0),
			);
			cursors[u.sessionId].pendingTurns = 0;
			cursors[u.sessionId].lastDreamedAt = new Date().toISOString();
		}
		writeJson(file, cursors);
	});
}

// --- V4 Typed Action Cards & Taste Calibration ---

function computeCardFingerprint(input) {
	const core = [
		String(input.kind ?? "insight"),
		String(input.title ?? "").trim().toLowerCase(),
		...(Array.isArray(input.projects) ? [...input.projects].sort() : []),
		...(Array.isArray(input.relatedNotes) ? [...input.relatedNotes].sort() : []),
	].join("|");
	return sha256(core).slice(0, 24);
}

function cardRequiresApproval(settings, kind, explicitRequires) {
	if (typeof explicitRequires === "boolean") return explicitRequires;
	const app = settings?.initiative?.approvals ?? {};
	if (kind === "mind_proposal") return app.mindEdits !== "auto_apply";
	if (kind === "leader_proposal") return app.leaderProposals !== "always_allow";
	if (kind === "routine_suggestion") return app.newRoutines !== "auto_enable";
	return false;
}

export async function recordTwinActionCard(root, input = {}) {
	ensureDir(root);
	const title = String(input.title ?? "").trim();
	const summary = String(input.summary ?? "").trim();
	if (!title) throw new Error("Action card title is required");
	if (!summary) throw new Error("Action card summary is required");

	const kind = VALID_CARD_KINDS.has(input.kind) ? input.kind : "insight";
	const settings = readTwinSettings(root);
	const projects = Array.isArray(input.projects) ? [...new Set(input.projects.map(String).map((s) => s.trim()).filter(Boolean))].slice(0, 12) : [];
	const relatedNotes = Array.isArray(input.relatedNotes) ? [...new Set(input.relatedNotes.map(String).map((s) => s.trim()).filter(Boolean))].slice(0, 12) : [];
	const originRefs = Array.isArray(input.originRefs) ? [...new Set(input.originRefs.map(String).map((s) => s.trim()).filter(Boolean))].slice(0, 16) : [];
	const fingerprint = computeCardFingerprint({ kind, title, projects, relatedNotes });

	if (!input.force && isCardFingerprintSuppressed(root, fingerprint)) {
		return { created: false, suppressed: true, reason: "prior_dismiss_feedback", fingerprint };
	}

	return await withOwnerFileLock(cardsLockPath(root), async () => {
		const filePath = join(root, "briefings.jsonl");
		const existing = readJsonl(filePath);
		const dup = existing.find(
			(c) => c?.cardFingerprint === fingerprint && ["unread", "pending_approval"].includes(c?.status),
		);
		if (dup && !input.force) {
			return { created: false, duplicate: true, card: dup };
		}

		// Check daily cap for unsolicited cards unless approval-gated or forced
		const today = todayIsoDate();
		const todayCount = existing.filter((c) => String(c?.at ?? "").startsWith(today)).length;
		const maxCards = settings.initiative.maxCardsPerDay ?? 5;
		const needsApproval = cardRequiresApproval(settings, kind, input.requiresApproval);
		if (!input.force && maxCards > 0 && todayCount >= maxCards && kind !== "stale_warning" && !needsApproval) {
			return { created: false, capped: true, reason: `daily_cap_${maxCards}` };
		}

		const card = {
			id: generateId("card"),
			at: new Date().toISOString(),
			kind,
			status: needsApproval ? "pending_approval" : "unread",
			cardFingerprint: fingerprint,
			source: String(input.source ?? "synthesis").trim() || "synthesis",
			title: truncateText(redactConversationText(title), 240),
			summary: truncateText(redactConversationText(summary), 2500),
			...(input.reason ? { reason: truncateText(redactConversationText(String(input.reason)), 600) } : {}),
			...(input.suggestedDiagnostic ? { suggestedDiagnostic: truncateText(redactConversationText(String(input.suggestedDiagnostic)), 1200) } : {}),
			projects,
			relatedNotes,
			originRefs,
			...(input.actionPayload ? { actionPayload: input.actionPayload } : {}),
			resolution: null,
		};
		appendJsonl(filePath, [card]);
		return { created: true, ...card };
	});
}

export const recordTwinBriefing = recordTwinActionCard;

export function listTwinActionCards(root, { status, kind, projectKey, includeResolved = false, limit = 25 } = {}) {
	ensureDir(root);
	const rows = readJsonl(join(root, "briefings.jsonl"));
	const filtered = rows.filter((row) => {
		if (!row?.id) return false;
		if (status && row.status !== status) return false;
		if (!status && !includeResolved && !["unread", "pending_approval"].includes(row.status)) return false;
		if (kind && row.kind !== kind) return false;
		if (projectKey && !(row.projects ?? []).includes(projectKey)) return false;
		return true;
	});
	const cap = Math.max(1, Math.min(100, Number(limit) || 25));
	return filtered.slice().reverse().slice(0, cap);
}

export const listTwinBriefings = listTwinActionCards;

export async function resolveTwinActionCard(
	root,
	{ id, decision = "dismiss", editedPayload, category, reason, executeAction } = {},
) {
	ensureDir(root);
	const targetId = String(id ?? "").trim();
	if (!targetId) throw new Error("Card id is required");
	const filePath = join(root, "briefings.jsonl");

	let targetCard = null;
	const rows = await withOwnerFileLock(cardsLockPath(root), async () => {
		const list = readJsonl(filePath);
		const found = list.find((r) => r?.id === targetId);
		if (!found) throw new Error(`Unknown card id: ${targetId}`);
		targetCard = found;
		return list;
	});

	let nextStatus = "dismissed";
	let receipt = null;
	const effectivePayload = editedPayload ?? targetCard.actionPayload;

	if (["approve", "edit_and_approve", "always_allow_project"].includes(decision)) {
		if (decision === "always_allow_project" && targetCard.kind === "leader_proposal") {
			writeTwinSettings(root, { initiative: { approvals: { leaderProposals: "always_allow" } } });
		}
		if (effectivePayload && typeof effectivePayload === "object") {
			if (effectivePayload.type === "patch_mind_doc") {
				const p = effectivePayload.params ?? {};
				receipt = await patchTwinDoc(root, {
					path: "MIND.md",
					ops: Array.isArray(p.ops) ? p.ops : [{ op: "apply_mind_proposal", ...p }],
					message: p.message || `Approve MIND proposal: ${targetCard.title}`,
					author: "user-approval",
					authorRole: "approval",
				});
			} else if (effectivePayload.type === "mark_note_refuted") {
				const p = effectivePayload.params ?? {};
				receipt = await patchTwinDoc(root, {
					path: p.path,
					ops: [
						{ op: "patch_frontmatter", patch: { status: "refuted", stale_flag: false } },
						{ op: "append_evolution", entry: `Confirmed refuted: ${p.reason || targetCard.summary}` },
					],
					message: `Mark ${p.path} refuted after review`,
					author: "user-approval",
					authorRole: "approval",
				});
			} else if (typeof executeAction === "function") {
				receipt = await executeAction(effectivePayload, targetCard);
			}
		}
		nextStatus = receipt ? "executed" : "approved";
	} else if (decision === "discuss") {
		nextStatus = "discussed";
	} else {
		nextStatus = "dismissed";
	}

	const cleanCategory = category && VALID_DISMISS_CATEGORIES.has(category) ? category : null;
	const cleanReason = reason ? truncateText(redactConversationText(String(reason)), 400) : null;
	const nowIso = new Date().toISOString();
	const resolution = {
		by: "user",
		at: nowIso,
		decision,
		category: cleanCategory,
		reason: cleanReason,
		receipt,
	};

	await withOwnerFileLock(cardsLockPath(root), async () => {
		const latestRows = readJsonl(filePath);
		const updated = latestRows.map((row) => (row?.id === targetId ? { ...row, status: nextStatus, resolution } : row));
		writeJsonl(filePath, updated);
	});

	const feedbackEntry = {
		id: targetId,
		at: nowIso,
		cardKind: targetCard.kind,
		title: targetCard.title,
		decision,
		category: cleanCategory,
		reason: cleanReason,
		fingerprint: targetCard.cardFingerprint,
		projects: targetCard.projects ?? [],
		motifs: [],
	};
	appendJsonl(join(root, "taste-calibration.jsonl"), [feedbackEntry]);
	recordFeedbackInIndex(root, feedbackEntry);

	// If user marked false_analogy on a single related note, annotate it cleanly.
	if (decision === "dismiss" && cleanCategory === "false_analogy" && (targetCard.relatedNotes?.length ?? 0) === 1) {
		try {
			await patchTwinDoc(root, {
				path: targetCard.relatedNotes[0],
				ops: [{
					op: "append_evolution",
					entry: `[user-dismissed: false_analogy] ${cleanReason || targetCard.title}`,
				}],
				message: `Log false analogy feedback on ${targetCard.relatedNotes[0]}`,
				author: "taste-calibration",
				authorRole: "calibration",
			});
		} catch {}
	}

	return { id: targetId, status: nextStatus, decision, receipt };
}

export async function dismissTwinBriefing(root, id, opts = {}) {
	return await resolveTwinActionCard(root, { id, decision: "dismiss", ...opts });
}

export function readTasteCalibrationSummary(root, { limit = 15 } = {}) {
	ensureDir(root);
	const rows = readJsonl(join(root, "taste-calibration.jsonl"));
	return rows.slice(-Math.max(1, limit)).reverse();
}

// --- Synthesis & Scheduler State ---

export function readSynthesisState(root) {
	ensureDir(root);
	const file = join(root, "synthesis-state.json");
	const existed = existsSync(file);
	const raw = readJson(file, {});
	const state = {
		initializedAt: raw?.initializedAt ?? new Date().toISOString(),
		lastRunAt: raw?.lastRunAt ?? null,
		lastStage1At: raw?.lastStage1At ?? null,
		lastStage2At: raw?.lastStage2At ?? null,
		lastAttemptAt: raw?.lastAttemptAt ?? null,
		lastTrigger: raw?.lastTrigger ?? null,
		lastStage: raw?.lastStage ?? null,
		lastStatus: raw?.lastStatus ?? "idle",
		lastSummary: raw?.lastSummary ?? null,
		lastCommit: raw?.lastCommit ?? null,
		lastSignalsCount: Number(raw?.lastSignalsCount ?? 0) || 0,
		lastBriefingsCount: Number(raw?.lastBriefingsCount ?? 0) || 0,
		lastError: raw?.lastError ?? null,
		consecutiveErrors: Number(raw?.consecutiveErrors ?? 0) || 0,
	};
	if (!existed || !raw?.initializedAt) writeJson(file, state);
	return state;
}

export function writeSynthesisState(root, patch = {}) {
	ensureDir(root);
	const file = join(root, "synthesis-state.json");
	const current = readSynthesisState(root);
	const next = { ...current, ...patch };
	writeJson(file, next);
	return next;
}

export function readSchedulerState(root) {
	return readJson(join(root, "scheduler-state.json"), {
		hostKind: null,
		pid: null,
		startedAt: null,
		heartbeatAt: null,
		activeRun: null,
		lastTickAt: null,
	});
}

export function readSchedulerLogs(root, { limit = 25 } = {}) {
	const dir = join(root, "scheduler-logs");
	if (!existsSync(dir)) return [];
	const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
	const out = [];
	const cap = Math.max(1, Math.min(100, Number(limit) || 25));
	for (const f of files) {
		const rows = readJsonl(join(dir, f)).reverse();
		for (const row of rows) {
			out.push(row);
			if (out.length >= cap) return out;
		}
	}
	return out;
}

export function appendSchedulerLog(root, entry) {
	const dir = join(root, "scheduler-logs");
	ensureDir(dir);
	appendJsonl(join(dir, `${todayIsoDate()}.jsonl`), [{ at: new Date().toISOString(), ...entry }]);
}

export async function acquireSynthesisLease(root, { holder = "synthesis-agent", leaseMinutes = 15 } = {}) {
	ensureDir(root);
	const leaseFile = join(root, "synthesis-lease.json");
	return await withOwnerFileLock(lockPath(root), async () => {
		const existing = readJson(leaseFile, null);
		if (isLeaseActive(existing)) {
			return { acquired: false, holder: existing.holder, expiresAt: existing.expiresAt };
		}
		const batchId = generateId("synth");
		const expiresAt = new Date(Date.now() + Math.max(1, Number(leaseMinutes) || 15) * 60_000).toISOString();
		writeJson(leaseFile, { batchId, holder, expiresAt });
		return { acquired: true, batchId, holder, expiresAt };
	});
}

export async function releaseSynthesisLease(root, batchId) {
	ensureDir(root);
	const leaseFile = join(root, "synthesis-lease.json");
	return await withOwnerFileLock(lockPath(root), async () => {
		if (!existsSync(leaseFile)) return { released: false };
		const existing = readJson(leaseFile, null);
		if (!batchId || existing?.batchId === batchId) {
			unlinkSync(leaseFile);
			return { released: true };
		}
		return { released: false };
	});
}

// --- Overview (SQLite-backed, zero O(N) full-file scan) ---

export function readTwinOverview(root) {
	ensureTwinFiles(root);
	const mind = readFileSync(join(root, "MIND.md"), "utf8");
	const threads = readFileSync(join(root, "THREADS.md"), "utf8");
	const notes = listIndexedNotes(root);
	const pending = peekPendingSignals(root);
	const untappedEpisodes = readUntappedEpisodes(root, { forceAll: true });
	const activeCards = listTwinActionCards(root, { includeResolved: false, limit: 25 });
	const recentResolvedCards = listTwinActionCards(root, { includeResolved: true, limit: 15 })
		.filter((c) => !["unread", "pending_approval"].includes(c.status))
		.slice(0, 6);
	const settings = readTwinSettings(root);
	const synthesisState = readSynthesisState(root);
	const schedulerState = readSchedulerState(root);

	return {
		mind,
		threads,
		notes,
		pending,
		untappedEpisodesCount: untappedEpisodes.length,
		unreadBriefings: activeCards.filter((c) => c.status === "unread").length,
		pendingApprovalCount: activeCards.filter((c) => c.status === "pending_approval").length,
		recentCards: [...activeCards.slice(0, 8), ...recentResolvedCards.slice(0, 4)],
		tasteSummary: readTasteCalibrationSummary(root, { limit: 8 }),
		settings,
		synthesisState,
		schedulerState,
		gitHead: readGitHead(root),
	};
}
