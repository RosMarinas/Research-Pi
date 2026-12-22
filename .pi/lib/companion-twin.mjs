import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
import { resolveResearchPiPaths } from "./runtime-paths.mjs";
import { redactConversationText } from "./sensitive-text.mjs";

// --- Constants & Limits ---

export const PROFILE_MAX_CHARS = 4000;
export const THREADS_MAX_CHARS = 8000;
export const CASEBOOK_MAX_CHARS = 12000;
const EVENT_TEXT_MAX_CHARS = 4000;
const INBOX_DEDUP_WINDOW = 500;
const JOURNAL_SEARCH_DAYS = 60;

const VALID_KINDS = new Set([
	"idea", "taste", "correction", "cross_project", "reading",
	"note", "chat", "experiment", "transition", "frontier",
]);
const VALID_PROPOSERS = new Set(["user", "model", "leader", "experiment"]);
const VALID_CLAIM_STATUS = new Set(["open", "supported", "refuted", "superseded"]);
const VALID_ACTIONS = new Set(["write", "append", "replace_section", "delete"]);
const ALLOWED_PATH_RE = /^(PROFILE\.md|THREADS\.md|CASEBOOK\/[a-z0-9][a-z0-9-]{0,63}\.md)$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EVIDENCE_REF_RE = /^(exp|transition):/;

const PROFILE_TEMPLATE = `# 研究者画像

## 研究品味与原则

## 常用思维透镜与张力

## 母问题

## 近期关注

## 纠正与禁忌
`;

const THREADS_TEMPLATE = `# 开放问题与火花

## 进行中
`;

export const TWIN_APPLY_SCHEMA_TEXT = `applyTwinEdits payload JSON 结构：
{
  "batchId": "可选（整编已领取批次时必须原样带回）",
  "reason": "必填，1..500 字，说明本次变更原因",
  "edits": [
    {
      "path": "PROFILE.md | THREADS.md | CASEBOOK/<slug>.md（slug 仅允许小写字母、数字和连字符，最长 64）",
      "action": "write | append | replace_section | delete（delete 仅限 CASEBOOK）",
      "section": "replace_section 时必填，二级标题文字（不含 ## ）",
      "content": "write/append/replace_section 时提供的 Markdown 正文"
    }
  ],
  "claims": [
    {
      "op": "add",
      "id": "可选",
      "text": "论断表述",
      "proposer": "user | model | leader | experiment",
      "projects": ["可选"],
      "evidence": ["可选，仅允许事件 refs 中已有的 exp:... 或 transition:..."],
      "sourceEvents": ["必填，本次或历史 inbox 中已存在的事件 id"],
      "restates": "可选，若只是复述已有论断，填写其 claim id（不新增独立来源）",
      "status": "可选，open | supported | refuted | superseded（无 exp: 证据会被降级为 open）"
    },
    {
      "op": "update",
      "id": "已有 claim id",
      "status": "可选，open | supported | refuted | superseded",
      "evidence": ["可选，新增引用，必须出现在 inbox 事件 refs 中"],
      "supersededBy": "可选"
    }
  ],
  "journal": "可选，3..8 行今日认知演化日志"
}`;

export const TWIN_CONSOLIDATION_GUIDE = `你是研究者长期记忆的整编者。输入是一批原始事件、当前记忆核心和 payload 结构说明。你的输出是一次 applyTwinEdits 的 payload JSON。

## 去噪
- 去掉口语废话、错别字、寒暄和一次性执行细节。
- 保留思想本身、适用边界，以及“为什么改变了原有看法”。

## 归属铁律
- 只有 proposer 为 user 的事件，才可以写成“研究者认为 / 偏好 / 提出”。
- model 或 leader 提出的想法，只能记为 proposer:"model"（或 "leader"）的 claim，或写入 THREADS 并标注“模型提议”；**未经研究者明确认可，不得进入 PROFILE**。
- 研究者的认可必须体现在某个 proposer:"user" 的事件里。

## 外信息原则
- 同一个想法被多次复述，必须用 restates 指向已有论断，不得伪装成新的独立来源。
- claims.evidence 只能引用 inbox 事件 refs 中已有的 exp: 或 transition: 编号，绝不编造。
- 没有独立 exp: 实验证据支撑时，不得将论断标为 supported（程序也会自动降级为 open）。

## 各文件分工
- **PROFILE.md**：稳定的品味、原则、母问题与纠正，很少改动；优先使用 replace_section；总长不超过约 2000 汉字。
- **THREADS.md**：开放问题和火花，每条一行，格式：\`- [spark|open|resolved] 内容（项目，日期，claim:<id>）\`。
- **CASEBOOK/<slug>.md**：**只有当一个抽象至少包含“去名词后的结构 + 对应的学科”时才建立**，并严格按下方模板撰写。
- **journal**：当天发生了什么、哪些看法发生了变化，3 到 8 行。
- **失败的类比必须保留**：状态写 refuted，并在“后来发生了什么”里写明失效原因，防止重复踩坑。

## 案例模板（CASEBOOK/<slug>.md）
\`\`\`markdown
# <标题：一个问题>
- 状态: spark|mapped|diagnostic|validated|refuted
- 项目: ...
- 更新: YYYY-MM-DD
## 原始困惑
## 去名词后的结构
## 对应的学科与理论
## 关键失配
## 可判别的检验
## 后来发生了什么
## 来源
- claim:<id>
\`\`\`

## 反伪统一
- 只在抽象能带来新变量、新预测或新对照时才建立案例；否则留在 THREADS 作为火花，不要强行统一不同问题。

## 输出要求
- 只输出一个 JSON 对象，不要添加 Markdown 代码块外的多余文字。
- 如果本批事件没有值得沉淀的长期内容，输出 \`{"batchId":"原样带回","reason":"无长期价值","edits":[],"claims":[]}\`，以便标记事件已处理。

## 示例
{"batchId":"batch-example","reason":"提炼跨项目信用分配火花","edits":[{"path":"THREADS.md","action":"append","content":"- [spark] 截断 BPTT 与跨窗口 RL 都面临延迟归因难题（KV_Holes/GPTPi，2026-12-21，claim:cl-credit-1）"}],"claims":[{"op":"add","id":"cl-credit-1","text":"有限展开窗口下的远期信用分配是 KV_Holes 与 GPTPi 的共同开放难点","proposer":"user","projects":["KV_Holes","GPTPi"],"sourceEvents":["ev-xxx"],"status":"open"}],"journal":"记录了 KV_Holes 与 GPTPi 关于延迟归因的跨项目联想。"}`;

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
	return JSON.parse(readFileSync(filePath, "utf8"));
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
	const payload = rows.map(row => JSON.stringify(row) + "\n").join("");
	appendFileSync(filePath, payload, { mode: 0o600 });
}

function lockPath(root) {
	return join(root, ".twin.lock");
}

function truncateText(value, maxChars) {
	const text = String(value ?? "").trim();
	if (text.length <= maxChars) return text;
	return text.slice(0, maxChars);
}

function maxCharsForPath(relPath) {
	if (relPath === "PROFILE.md") return PROFILE_MAX_CHARS;
	if (relPath === "THREADS.md") return THREADS_MAX_CHARS;
	return CASEBOOK_MAX_CHARS;
}

function todayIsoDate(now = new Date()) {
	return now.toISOString().slice(0, 10);
}

function nowTimeHM(now = new Date()) {
	return now.toISOString().slice(11, 16);
}

function generateId(prefix) {
	return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function makeChangeId(now = new Date()) {
	const stamp = now.toISOString().replace(/[-:.]/g, "").slice(0, 15);
	return `chg-${stamp}-${randomBytes(3).toString("hex")}`;
}

function replaceSection(markdown, section, content) {
	const targetHeading = `## ${String(section ?? "").trim()}`;
	const body = String(content ?? "").trimEnd();
	const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
	const startIdx = lines.findIndex(line => line.trim() === targetHeading);
	if (startIdx === -1) {
		const trimmed = String(markdown ?? "").trimEnd();
		return `${trimmed ? trimmed + "\n\n" : ""}${targetHeading}\n${body ? body + "\n" : ""}`;
	}
	let endIdx = lines.length;
	for (let i = startIdx + 1; i < lines.length; i++) {
		if (/^##\s+/.test(lines[i])) {
			endIdx = i;
			break;
		}
	}
	const before = lines.slice(0, startIdx + 1);
	const after = lines.slice(endIdx);
	const sectionLines = body ? [...body.split("\n"), ""] : [""];
	return [...before, ...sectionLines, ...after].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function applyEditToContent(existing, edit) {
	if (edit.action === "write") return String(edit.content ?? "");
	if (edit.action === "append") {
		const add = String(edit.content ?? "").trimEnd();
		if (!add) return existing;
		const base = String(existing ?? "").trimEnd();
		return base ? `${base}\n${add}\n` : `${add}\n`;
	}
	if (edit.action === "replace_section") {
		return replaceSection(existing, edit.section, edit.content);
	}
	return existing;
}

function isLeaseActive(lease, nowMs = Date.now()) {
	if (!lease || !lease.batchId || !lease.expiresAt) return false;
	const exp = Date.parse(lease.expiresAt);
	return Number.isFinite(exp) && exp > nowMs;
}

function getPendingEvents(root) {
	const inbox = readJsonl(join(root, "inbox.jsonl"));
	const doneIds = new Set(readJsonl(join(root, "inbox-done.jsonl")).map(r => r.eventId));
	const pending = inbox.filter(ev => ev?.id && !doneIds.has(ev.id));
	pending.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
	return pending;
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

// Extract the outermost balanced JSON object from raw model output, stripping
// optional markdown code fences and surrounding prose while respecting string escapes.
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
			// Ignore missing system temp paths on non-macOS platforms.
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
	} catch {
		// Target path may not exist yet; rely on resolved path.
	}
	return candidates.some(candidate => {
		const withSep = candidate.endsWith(sep) ? candidate : candidate + sep;
		return prefixes.some(prefix => withSep.startsWith(prefix));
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
	return companionRoot(resolveResearchPiPaths({ harnessRoot, environment: env }));
}

// --- Initialization ---

export function isCompanionWorkspace(cwd) {
	if (!cwd) return false;
	try {
		return existsSync(join(resolve(cwd), ".companion-root"));
	} catch {
		return false;
	}
}

export function ensureTwinFiles(root) {
	ensureDir(root);
	ensureDir(join(root, "CASEBOOK"));
	ensureDir(join(root, "journal"));
	const markerPath = join(root, ".companion-root");
	if (!existsSync(markerPath)) writeAtomic(markerPath, "research-pi-companion\n", 0o600);
	const profilePath = join(root, "PROFILE.md");
	if (!existsSync(profilePath)) writeAtomic(profilePath, PROFILE_TEMPLATE, 0o600);
	const threadsPath = join(root, "THREADS.md");
	if (!existsSync(threadsPath)) writeAtomic(threadsPath, THREADS_TEMPLATE, 0o600);
	return root;
}

export async function readPendingEvents(root, { limit = 30 } = {}) {
	const peek = await claimPending(root, { peek: true });
	const cap = Math.max(1, Number(limit) || 30);
	const events = getPendingEvents(root).slice().reverse().slice(0, cap);
	return { ...peek, events };
}

// --- Capture (sync, zero LLM, no lock) ---

export function captureTwinEvent(root, event = {}) {
	ensureDir(root);
	const kind = VALID_KINDS.has(event.kind) ? event.kind : "note";
	const proposer = VALID_PROPOSERS.has(event.proposer) ? event.proposer : "model";
	const source = String(event.source ?? "unknown").trim() || "unknown";
	const text = truncateText(redactConversationText(String(event.text ?? "")), EVENT_TEXT_MAX_CHARS);
	if (!text) return { captured: false };

	const quote = event.quote
		? truncateText(redactConversationText(String(event.quote)), EVENT_TEXT_MAX_CHARS)
		: undefined;
	const refs = Array.isArray(event.refs)
		? [...new Set(event.refs.map(r => String(r ?? "").trim()).filter(Boolean))]
		: [];
	const hash = sha256([kind, source, text, refs.join(",")].join("\0"));

	const inboxPath = join(root, "inbox.jsonl");
	const existing = readJsonl(inboxPath).slice(-INBOX_DEDUP_WINDOW);
	if (existing.some(row => row?.hash === hash)) {
		return { captured: false, duplicate: true };
	}

	const row = {
		id: generateId("ev"),
		at: new Date().toISOString(),
		hash,
		kind,
		proposer,
		source,
		text,
		...(quote ? { quote } : {}),
		...(refs.length ? { refs } : {}),
		...(event.projectKey ? { projectKey: String(event.projectKey) } : {}),
		...(event.projectName ? { projectName: String(event.projectName) } : {}),
		...(event.branchName ? { branchName: String(event.branchName) } : {}),
	};
	appendJsonl(inboxPath, [row]);
	return { captured: true, id: row.id };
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
	return false;
}

export function captureFrontierChange(root, { projectKey, branchId, projectName, branchName, state } = {}) {
	if (!state || typeof state !== "object") return { captured: false };
	const researchQuestion = String(state.researchQuestion ?? "").trim();
	const currentClaim = String(state.currentClaim ?? "").trim();
	const hypotheses = Array.isArray(state.hypotheses)
		? state.hypotheses
			.filter(h => h && typeof h === "object")
			.map(h => ({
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
	const allStates = readJson(statePath, {});
	const prev = allStates[key];
	if (prev?.hash === hash) return { captured: false };

	const lines = [];
	if (!prev) {
		lines.push("初次记录");
		if (researchQuestion) lines.push(`问题: ${researchQuestion}`);
		if (currentClaim) lines.push(`主张: ${currentClaim}`);
		if (hypotheses.length) {
			lines.push(`假设: ${hypotheses.map(h => `${h.id}[${h.status}] ${h.statement}`).join("；")}`);
		}
	} else {
		if (prev.researchQuestion !== researchQuestion) {
			lines.push(`问题: ${prev.researchQuestion || "(空)"} → ${researchQuestion || "(空)"}`);
		}
		if (prev.currentClaim !== currentClaim) {
			lines.push(`主张: ${prev.currentClaim || "(空)"} → ${currentClaim || "(空)"}`);
		}
		const prevHypMap = new Map((prev.hypotheses ?? []).map(h => [h.id, h]));
		const nextHypMap = new Map(hypotheses.map(h => [h.id, h]));
		const hypDiffs = [];
		for (const h of hypotheses) {
			const old = prevHypMap.get(h.id);
			if (!old) hypDiffs.push(`+${h.id}[${h.status}] ${h.statement}`);
			else if (old.status !== h.status || old.statement !== h.statement) {
				hypDiffs.push(`${h.id}: ${old.status}→${h.status} (${h.statement})`);
			}
		}
		for (const [id, old] of prevHypMap) {
			if (!nextHypMap.has(id)) hypDiffs.push(`-${id}[${old.status}]`);
		}
		if (hypDiffs.length) lines.push(`假设状态变化: ${hypDiffs.join("；")}`);
	}

	allStates[key] = { hash, ...snapshot };
	writeJson(statePath, allStates);

	return captureTwinEvent(root, {
		kind: "frontier",
		proposer: "leader",
		source: "compact",
		projectKey,
		projectName,
		branchName,
		text: lines.join("\n"),
	});
}

// --- Batch Lease ---

export async function claimPending(root, { holder, limit = 40, leaseMinutes = 30, peek = false } = {}) {
	ensureDir(root);
	const leaseFile = join(root, "inbox-lease.json");
	if (peek) {
		const pending = getPendingEvents(root);
		const lease = readJson(leaseFile, null);
		const activeLease = isLeaseActive(lease) ? { holder: lease.holder, expiresAt: lease.expiresAt } : null;
		return {
			pendingCount: pending.length,
			oldestAt: pending[0]?.at ?? null,
			lease: activeLease,
		};
	}

	const owner = String(holder ?? "").trim();
	if (!owner) throw new Error("claimPending requires a holder");

	return await withOwnerFileLock(lockPath(root), async () => {
		const pending = getPendingEvents(root);
		const pendingById = new Map(pending.map(ev => [ev.id, ev]));
		const existingLease = readJson(leaseFile, null);

		if (isLeaseActive(existingLease)) {
			if (existingLease.holder === owner) {
				const events = (existingLease.eventIds ?? []).map(id => pendingById.get(id)).filter(Boolean);
				return {
					batchId: existingLease.batchId,
					events,
					pendingCount: pending.length,
				};
			}
			return {
				leased: true,
				holder: existingLease.holder,
				expiresAt: existingLease.expiresAt,
				events: [],
			};
		}

		if (!pending.length) {
			return { batchId: null, events: [], pendingCount: 0 };
		}

		const cap = Math.max(1, Number(limit) || 40);
		const events = pending.slice(0, cap);
		const batchId = generateId("batch");
		const expiresAt = new Date(Date.now() + Math.max(1, Number(leaseMinutes) || 30) * 60_000).toISOString();
		writeJson(leaseFile, {
			batchId,
			holder: owner,
			eventIds: events.map(ev => ev.id),
			expiresAt,
		});
		return { batchId, events, pendingCount: pending.length };
	});
}

export async function releaseLease(root, batchId) {
	ensureDir(root);
	const leaseFile = join(root, "inbox-lease.json");
	return await withOwnerFileLock(lockPath(root), async () => {
		if (!existsSync(leaseFile)) return { released: false };
		const lease = readJson(leaseFile, null);
		if (!batchId || lease?.batchId === batchId) {
			unlinkSync(leaseFile);
			return { released: true };
		}
		return { released: false };
	});
}

// --- Claims Folding (shared by readClaims and applyTwinEdits validation) ---

function readRevertedChangeIds(root) {
	const reverted = new Set();
	for (const row of readJsonl(join(root, "changes.jsonl"))) {
		if (row?.reverted && row?.changeId) reverted.add(row.changeId);
	}
	return reverted;
}

function foldClaims(rows, revertedIds) {
	const map = new Map();
	for (const row of rows) {
		if (!row?.id) continue;
		if (row.changeId && revertedIds.has(row.changeId)) continue;
		const existing = map.get(row.id) ?? {
			id: row.id,
			text: "",
			proposer: "model",
			status: "open",
			projects: [],
			evidence: [],
			sourceEvents: [],
			restates: null,
			supersededBy: null,
			createdAt: row.at ?? null,
			updatedAt: row.at ?? null,
		};
		if (row.op === "add" || !map.has(row.id)) {
			if (row.text !== undefined) existing.text = row.text;
			if (row.proposer !== undefined) existing.proposer = row.proposer;
			if (row.status !== undefined) existing.status = row.status;
			if (Array.isArray(row.projects)) existing.projects = [...new Set([...existing.projects, ...row.projects])];
			if (Array.isArray(row.evidence)) existing.evidence = [...new Set([...existing.evidence, ...row.evidence])];
			if (Array.isArray(row.sourceEvents)) existing.sourceEvents = [...new Set([...existing.sourceEvents, ...row.sourceEvents])];
			if (row.restates !== undefined) existing.restates = row.restates || null;
			if (row.supersededBy !== undefined) existing.supersededBy = row.supersededBy || null;
			if (!existing.createdAt && row.at) existing.createdAt = row.at;
		} else if (row.op === "update") {
			if (row.text !== undefined) existing.text = row.text;
			if (row.status !== undefined) existing.status = row.status;
			if (Array.isArray(row.evidence)) existing.evidence = [...new Set([...existing.evidence, ...row.evidence])];
			if (Array.isArray(row.projects)) existing.projects = [...new Set([...existing.projects, ...row.projects])];
			if (Array.isArray(row.sourceEvents)) existing.sourceEvents = [...new Set([...existing.sourceEvents, ...row.sourceEvents])];
			if (row.supersededBy !== undefined) existing.supersededBy = row.supersededBy || null;
		}
		if (row.at) existing.updatedAt = row.at;
		map.set(row.id, existing);
	}

	const restatedBy = new Map();
	for (const claim of map.values()) {
		if (claim.restates && map.has(claim.restates)) {
			if (!restatedBy.has(claim.restates)) restatedBy.set(claim.restates, []);
			restatedBy.get(claim.restates).push(claim.id);
		}
	}

	const findRoot = id => {
		let cur = id;
		const seen = new Set();
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			const next = map.get(cur)?.restates;
			if (!next || !map.has(next)) break;
			cur = next;
		}
		return cur;
	};

	const expByRoot = new Map();
	for (const claim of map.values()) {
		const rootId = findRoot(claim.id);
		if (!expByRoot.has(rootId)) expByRoot.set(rootId, new Set());
		const set = expByRoot.get(rootId);
		for (const ev of claim.evidence ?? []) {
			if (String(ev).startsWith("exp:")) set.add(ev);
		}
	}

	return [...map.values()].map(claim => {
		const rootId = findRoot(claim.id);
		return {
			...claim,
			supportCount: expByRoot.get(rootId)?.size ?? 0,
			restatedBy: restatedBy.get(claim.id) ?? [],
		};
	});
}

export function readClaims(root) {
	const reverted = readRevertedChangeIds(root);
	const rows = readJsonl(join(root, "claims.jsonl"));
	return foldClaims(rows, reverted);
}

// --- Apply Edits (locked, validate ALL before writing ANY) ---

export async function applyTwinEdits(root, payload, { holder } = {}) {
	ensureTwinFiles(root);
	const owner = String(holder ?? "").trim();
	if (!owner) throw new Error("applyTwinEdits requires a holder");

	return await withOwnerFileLock(lockPath(root), async () => {
		if (!payload || typeof payload !== "object") throw new Error("Invalid payload object");
		const reason = String(payload.reason ?? "").trim();
		if (!reason || reason.length > 500) {
			throw new Error("reason must be a string of 1..500 characters");
		}

		// Lease check if batchId provided
		const leaseFile = join(root, "inbox-lease.json");
		let activeLease = null;
		if (payload.batchId !== undefined && payload.batchId !== null && payload.batchId !== "") {
			const lease = readJson(leaseFile, null);
			if (!isLeaseActive(lease)) throw new Error(`Lease for batchId ${payload.batchId} is missing or expired`);
			if (lease.batchId !== payload.batchId) {
				throw new Error(`batchId mismatch: expected ${lease.batchId}, got ${payload.batchId}`);
			}
			if (lease.holder !== owner) {
				throw new Error(`Lease holder mismatch: leased by ${lease.holder}, caller is ${owner}`);
			}
			activeLease = lease;
		}

		// Validate file edits and compute final contents in memory
		const edits = Array.isArray(payload.edits) ? payload.edits : [];
		const stagedFiles = new Map(); // relPath -> { existed, oldContent, deleted, newContent }
		for (const edit of edits) {
			if (!edit || typeof edit !== "object") throw new Error("Each edit must be an object");
			const relPath = String(edit.path ?? "").trim();
			if (!ALLOWED_PATH_RE.test(relPath)) {
				throw new Error(`Invalid edit path: ${relPath}`);
			}
			const action = String(edit.action ?? "").trim();
			if (!VALID_ACTIONS.has(action)) {
				throw new Error(`Invalid edit action: ${action}`);
			}
			if (action === "delete" && !relPath.startsWith("CASEBOOK/")) {
				throw new Error(`delete action is only allowed for CASEBOOK/*, got ${relPath}`);
			}
			if (action === "replace_section" && !String(edit.section ?? "").trim()) {
				throw new Error(`replace_section requires a non-empty section for ${relPath}`);
			}

			let state = stagedFiles.get(relPath);
			if (!state) {
				const abs = join(root, relPath);
				const existed = existsSync(abs);
				const oldContent = existed ? readFileSync(abs, "utf8") : "";
				state = { existed, oldContent, deleted: false, newContent: oldContent };
				stagedFiles.set(relPath, state);
			}
			if (action === "delete") {
				state.deleted = true;
				state.newContent = "";
			} else {
				const next = applyEditToContent(state.deleted ? "" : state.newContent, edit);
				const max = maxCharsForPath(relPath);
				if (next.length > max) {
					throw new Error(`${relPath} would exceed max length (${next.length} > ${max})`);
				}
				state.deleted = false;
				state.newContent = next;
			}
		}

		// Validate claims against inbox and existing claims
		const claimOps = Array.isArray(payload.claims) ? payload.claims : [];
		const inboxRows = readJsonl(join(root, "inbox.jsonl"));
		const inboxById = new Map(inboxRows.filter(r => r?.id).map(r => [r.id, r]));
		const allRefs = new Set();
		for (const ev of inboxRows) {
			for (const ref of ev?.refs ?? []) allRefs.add(ref);
		}

		const revertedIds = readRevertedChangeIds(root);
		const existingClaimRows = readJsonl(join(root, "claims.jsonl"));
		const tempRows = [...existingClaimRows];
		const existingClaimIds = new Set(foldClaims(existingClaimRows, revertedIds).map(c => c.id));
		const nowIso = new Date().toISOString();
		const claimRowsToWrite = [];
		const pendingWarnings = [];
		let claimsAdded = 0;
		let claimsUpdated = 0;

		for (const opItem of claimOps) {
			if (!opItem || typeof opItem !== "object") throw new Error("Each claim operation must be an object");
			const op = String(opItem.op ?? "").trim();
			if (op !== "add" && op !== "update") {
				throw new Error(`Invalid claim op: ${op}`);
			}

			const evRefs = Array.isArray(opItem.evidence)
				? [...new Set(opItem.evidence.map(e => String(e ?? "").trim()).filter(Boolean))]
				: [];
			for (const ref of evRefs) {
				if (!EVIDENCE_REF_RE.test(ref)) {
					throw new Error(`Invalid evidence ref format (must start with exp: or transition:): ${ref}`);
				}
				if (!allRefs.has(ref)) {
					throw new Error(`Evidence ref not found in any inbox event: ${ref}`);
				}
			}

			if (op === "add") {
				const text = String(opItem.text ?? "").trim();
				if (!text) throw new Error("claim add requires non-empty text");
				const proposer = String(opItem.proposer ?? "").trim();
				if (!VALID_PROPOSERS.has(proposer)) {
					throw new Error(`Invalid claim proposer: ${proposer}`);
				}
				const sourceEvents = Array.isArray(opItem.sourceEvents)
					? [...new Set(opItem.sourceEvents.map(s => String(s ?? "").trim()).filter(Boolean))]
					: [];
				if (!sourceEvents.length) {
					throw new Error("claim add requires non-empty sourceEvents");
				}
				for (const evId of sourceEvents) {
					if (!inboxById.has(evId)) {
						throw new Error(`sourceEvent not found in inbox: ${evId}`);
					}
				}
				if (proposer === "user" && !sourceEvents.some(id => inboxById.get(id)?.proposer === "user")) {
					throw new Error("claim with proposer:\"user\" requires at least one sourceEvent with proposer:\"user\"");
				}
				const restates = opItem.restates ? String(opItem.restates).trim() : null;
				if (restates && !existingClaimIds.has(restates)) {
					throw new Error(`restates target claim does not exist: ${restates}`);
				}
				const status = opItem.status ? String(opItem.status).trim() : "open";
				if (!VALID_CLAIM_STATUS.has(status)) {
					throw new Error(`Invalid claim status: ${status}`);
				}
				const id = opItem.id ? String(opItem.id).trim() : generateId("cl");
				const row = {
					op: "add",
					id,
					text,
					proposer,
					status,
					projects: Array.isArray(opItem.projects) ? opItem.projects.map(String).filter(Boolean) : [],
					evidence: evRefs,
					sourceEvents,
					restates,
					at: nowIso,
				};
				existingClaimIds.add(id);
				claimRowsToWrite.push(row);
				tempRows.push(row);
				claimsAdded++;
			} else {
				const id = String(opItem.id ?? "").trim();
				if (!id || !existingClaimIds.has(id)) {
					throw new Error(`claim update target does not exist: ${id}`);
				}
				const row = { op: "update", id, at: nowIso };
				if (opItem.status !== undefined) {
					const status = String(opItem.status).trim();
					if (!VALID_CLAIM_STATUS.has(status)) {
						throw new Error(`Invalid claim status: ${status}`);
					}
					row.status = status;
				}
				if (evRefs.length) row.evidence = evRefs;
				if (opItem.supersededBy !== undefined) row.supersededBy = String(opItem.supersededBy || "");
				if (opItem.text !== undefined && String(opItem.text).trim()) row.text = String(opItem.text).trim();
				claimRowsToWrite.push(row);
				tempRows.push(row);
				claimsUpdated++;
			}
		}

		// Compute supportCount and downgrade unsupported "supported" claims with warning
		const foldedAfter = foldClaims(tempRows, revertedIds);
		const afterById = new Map(foldedAfter.map(c => [c.id, c]));
		for (const row of claimRowsToWrite) {
			if (row.status === "supported") {
				const folded = afterById.get(row.id);
				if (!folded || folded.supportCount === 0) {
					row.status = "open";
					if (folded) folded.status = "open";
					pendingWarnings.push(`Claim ${row.id} downgraded from supported to open (supportCount=0)`);
				}
			}
		}

		// --- All validations passed: commit atomically ---
		const now = new Date();
		const changeId = makeChangeId(now);
		const historyDir = join(root, "history", changeId);
		const fileRecords = [];

		for (const [relPath, state] of stagedFiles) {
			const backupPath = join(historyDir, relPath);
			if (state.existed) {
				writeAtomic(backupPath, state.oldContent, 0o600);
			}
			const abs = join(root, relPath);
			if (state.deleted) {
				if (existsSync(abs)) unlinkSync(abs);
			} else {
				writeAtomic(abs, state.newContent, 0o600);
			}
			fileRecords.push({ path: relPath, existed: state.existed });
		}

		const finalClaimRows = claimRowsToWrite.map(row => ({ ...row, changeId }));
		appendJsonl(join(root, "claims.jsonl"), finalClaimRows);

		const journalNote = typeof payload.journal === "string" ? payload.journal.trim() : "";
		if (journalNote) {
			const journalFile = join(root, "journal", `${todayIsoDate(now)}.md`);
			ensureDir(dirname(journalFile));
			const section = `## ${nowTimeHM(now)} · ${changeId}\n${journalNote}\n\n`;
			appendFileSync(journalFile, section, { mode: 0o600 });
		}

		const consolidatedEventIds = activeLease ? [...(activeLease.eventIds ?? [])] : [];
		if (consolidatedEventIds.length) {
			const doneRows = consolidatedEventIds.map(eventId => ({ eventId, changeId, at: nowIso }));
			appendJsonl(join(root, "inbox-done.jsonl"), doneRows);
		}
		if (activeLease && existsSync(leaseFile)) unlinkSync(leaseFile);

		const changeRecord = {
			changeId,
			at: nowIso,
			holder: owner,
			...(activeLease ? { batchId: activeLease.batchId } : {}),
			reason,
			files: fileRecords,
			claimIds: finalClaimRows.map(r => r.id),
			eventIds: consolidatedEventIds,
		};
		appendJsonl(join(root, "changes.jsonl"), [changeRecord]);

		const changelogEntry = [
			`## ${changeId} · ${nowIso} · ${owner}`,
			`- 原因: ${reason}`,
			`- 文件: ${fileRecords.length ? fileRecords.map(f => f.path).join(", ") : "(无)"}`,
			`- 论断: +${claimsAdded} ~${claimsUpdated}`,
			`- 事件: ${consolidatedEventIds.length}`,
			"",
		].join("\n") + "\n";
		appendFileSync(join(root, "CHANGELOG.md"), changelogEntry, { mode: 0o600 });

		return {
			changeId,
			files: fileRecords.map(f => f.path),
			claimsAdded,
			claimsUpdated,
			eventsConsolidated: consolidatedEventIds.length,
			warnings: pendingWarnings,
		};
	});
}

// --- Revert ---

export async function revertTwinChange(root, changeId) {
	ensureTwinFiles(root);
	const targetId = String(changeId ?? "").trim();
	if (!targetId) throw new Error("changeId is required");

	return await withOwnerFileLock(lockPath(root), async () => {
		const rows = readJsonl(join(root, "changes.jsonl"));
		const revertedIds = new Set(rows.filter(r => r?.reverted).map(r => r.changeId));
		const changeIdx = rows.findIndex(r => !r?.reverted && r?.changeId === targetId);
		if (changeIdx === -1) throw new Error(`Unknown changeId: ${targetId}`);
		if (revertedIds.has(targetId)) throw new Error(`Change already reverted: ${targetId}`);

		const target = rows[changeIdx];
		const targetFiles = new Set((target.files ?? []).map(f => f.path));
		const conflicts = [];
		for (let i = changeIdx + 1; i < rows.length; i++) {
			const later = rows[i];
			if (later?.reverted || !later?.changeId || revertedIds.has(later.changeId)) continue;
			if ((later.files ?? []).some(f => targetFiles.has(f.path))) {
				conflicts.push(later.changeId);
			}
		}
		if (conflicts.length) {
			throw new Error(`Cannot revert ${targetId}; later un-reverted changes touched the same files: ${conflicts.join(", ")}`);
		}

		const historyDir = join(root, "history", targetId);
		for (const fileInfo of target.files ?? []) {
			const abs = join(root, fileInfo.path);
			if (fileInfo.existed) {
				const backup = join(historyDir, fileInfo.path);
				if (!existsSync(backup)) {
					throw new Error(`Missing backup file for revert: ${backup}`);
				}
				writeAtomic(abs, readFileSync(backup, "utf8"), 0o600);
			} else if (existsSync(abs)) {
				unlinkSync(abs);
			}
		}

		const nowIso = new Date().toISOString();
		appendJsonl(join(root, "changes.jsonl"), [{ changeId: targetId, reverted: true, at: nowIso }]);
		appendFileSync(
			join(root, "CHANGELOG.md"),
			`## revert:${targetId} · ${nowIso}\n- 已撤销 ${targetId} 的文件与论断变更（事件保留已处理状态）\n\n`,
			{ mode: 0o600 },
		);
		return { reverted: true, changeId: targetId, files: (target.files ?? []).map(f => f.path) };
	});
}

// --- Reading & Search ---

function parseCaseMeta(slug, absPath, content) {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	const titleLine = lines.find(l => l.startsWith("# "));
	const title = titleLine ? titleLine.slice(2).trim() : slug;
	const statusLine = lines.find(l => /^-\s*状态[:：]/.test(l.trim()));
	const status = statusLine ? statusLine.replace(/^-\s*状态[:：]\s*/, "").trim() : "unknown";
	const structIdx = lines.findIndex(l => l.trim() === "## 去名词后的结构");
	let oneLine = "";
	if (structIdx !== -1) {
		for (let i = structIdx + 1; i < lines.length; i++) {
			if (/^##\s+/.test(lines[i])) break;
			if (lines[i].trim()) {
				oneLine = lines[i].trim().slice(0, 160);
				break;
			}
		}
	}
	const updatedAt = statSync(absPath).mtime.toISOString();
	return { slug, title, status, updatedAt, oneLine };
}

export function readCase(root, slug) {
	const clean = String(slug ?? "").trim();
	if (!SLUG_RE.test(clean)) throw new Error(`Invalid case slug: ${clean}`);
	const abs = join(root, "CASEBOOK", `${clean}.md`);
	if (!existsSync(abs)) throw new Error(`Unknown case: ${clean}`);
	return readFileSync(abs, "utf8");
}

function listCasebookSummaries(root) {
	const dir = join(root, "CASEBOOK");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter(name => name.endsWith(".md"))
		.map(name => name.slice(0, -3))
		.filter(slug => SLUG_RE.test(slug))
		.sort()
		.map(slug => {
			const abs = join(dir, `${slug}.md`);
			return parseCaseMeta(slug, abs, readFileSync(abs, "utf8"));
		});
}

export function readTwinCore(root) {
	ensureTwinFiles(root);
	const profile = readFileSync(join(root, "PROFILE.md"), "utf8");
	const threads = readFileSync(join(root, "THREADS.md"), "utf8");
	const casebook = listCasebookSummaries(root);
	const pendingList = getPendingEvents(root);
	const lease = readJson(join(root, "inbox-lease.json"), null);
	const pending = {
		pendingCount: pendingList.length,
		oldestAt: pendingList[0]?.at ?? null,
		lease: isLeaseActive(lease) ? { holder: lease.holder, expiresAt: lease.expiresAt } : null,
	};
	const rootClaims = readClaims(root).filter(c => !c.restates);
	const claims = {
		open: rootClaims.filter(c => c.status === "open").length,
		supported: rootClaims.filter(c => c.status === "supported").length,
		refuted: rootClaims.filter(c => c.status === "refuted").length,
		total: rootClaims.length,
	};
	return { profile, threads, casebook, pending, claims };
}

function extractSearchTerms(query) {
	const lower = String(query ?? "").trim().toLowerCase();
	if (!lower) return { full: "", phrases: [], tokens: [] };
	const phrases = lower.split(/\s+/).filter(Boolean);
	const tokenSet = new Set();
	for (const m of lower.matchAll(/[a-z0-9_.-]{2,}/g)) tokenSet.add(m[0]);
	for (const m of lower.matchAll(/[a-z0-9]+/g)) if (m[0].length === 1 && phrases.includes(m[0])) tokenSet.add(m[0]);
	for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
		const seq = m[0];
		if (seq.length === 1) tokenSet.add(seq);
		else for (let i = 0; i < seq.length - 1; i++) tokenSet.add(seq.slice(i, i + 2));
	}
	return { full: lower, phrases, tokens: [...tokenSet] };
}

function scoreUnit(title, content, parsed) {
	const titleText = String(title ?? "").toLowerCase();
	const bodyText = `${title}\n${content}`.toLowerCase();
	let score = 0;
	if (parsed.full && bodyText.includes(parsed.full)) score += 10;
	if (parsed.full && titleText.includes(parsed.full)) score += 6;
	for (const phrase of parsed.phrases) {
		if (phrase !== parsed.full && bodyText.includes(phrase)) score += 5;
	}
	for (const tok of parsed.tokens) {
		if (titleText.includes(tok)) score += 2;
		else if (bodyText.includes(tok)) score += 1;
	}
	return score;
}

function splitMarkdownSections(content, defaultTitle) {
	const lines = String(content ?? "").replace(/\r\n/g, "\n").split("\n");
	const sections = [];
	let currentTitle = defaultTitle;
	let currentLines = [];
	for (const line of lines) {
		if (/^##\s+/.test(line)) {
			const body = currentLines.join("\n").trim();
			if (body) sections.push({ title: currentTitle, content: body });
			currentTitle = line.replace(/^##\s+/, "").trim();
			currentLines = [];
		} else {
			currentLines.push(line);
		}
	}
	const tail = currentLines.join("\n").trim();
	if (tail) sections.push({ title: currentTitle, content: tail });
	return sections;
}

export function searchTwin(root, query, { limit = 6 } = {}) {
	ensureTwinFiles(root);
	const cap = Math.max(1, Number(limit) || 6);
	const cleanQuery = String(query ?? "").trim();
	if (!cleanQuery) {
		return listCasebookSummaries(root).slice(0, cap).map(meta => ({
			type: "casebook",
			path: `CASEBOOK/${meta.slug}.md`,
			title: meta.title,
			score: 0,
			content: readCase(root, meta.slug).slice(0, CASEBOOK_MAX_CHARS),
		}));
	}

	const units = [];
	for (const rel of ["PROFILE.md", "THREADS.md"]) {
		const content = readFileSync(join(root, rel), "utf8");
		for (const sec of splitMarkdownSections(content, rel)) {
			units.push({
				type: rel === "PROFILE.md" ? "profile" : "threads",
				path: rel,
				title: sec.title,
				content: sec.content.slice(0, 3000),
			});
		}
	}

	for (const meta of listCasebookSummaries(root)) {
		const content = readCase(root, meta.slug);
		units.push({
			type: "casebook",
			path: `CASEBOOK/${meta.slug}.md`,
			title: meta.title,
			content: content.slice(0, CASEBOOK_MAX_CHARS),
		});
	}

	const journalDir = join(root, "journal");
	if (existsSync(journalDir)) {
		const cutoffMs = Date.now() - JOURNAL_SEARCH_DAYS * 86_400_000;
		for (const file of readdirSync(journalDir).filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse()) {
			const dateMs = Date.parse(`${file.slice(0, 10)}T00:00:00Z`);
			if (Number.isFinite(dateMs) && dateMs < cutoffMs) continue;
			const content = readFileSync(join(journalDir, file), "utf8");
			for (const sec of splitMarkdownSections(content, file)) {
				units.push({
					type: "journal",
					path: `journal/${file}`,
					title: sec.title,
					content: sec.content.slice(0, 3000),
				});
			}
		}
	}

	for (const claim of readClaims(root)) {
		units.push({
			type: "claim",
			path: "claims.jsonl",
			title: `${claim.id} [${claim.status}]`,
			content: `${claim.text}\nproposer=${claim.proposer} supportCount=${claim.supportCount}${claim.projects.length ? ` projects=${claim.projects.join(",")}` : ""}`.slice(0, 3000),
		});
	}

	const parsed = extractSearchTerms(cleanQuery);
	return units
		.map(u => ({ ...u, score: scoreUnit(u.title, u.content, parsed) }))
		.filter(u => u.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, cap);
}

export function listTwinChanges(root, { limit = 20 } = {}) {
	const rows = readJsonl(join(root, "changes.jsonl"));
	const reverted = new Set(rows.filter(r => r?.reverted).map(r => r.changeId));
	return rows
		.filter(r => !r?.reverted && r?.changeId)
		.reverse()
		.slice(0, Math.max(1, Number(limit) || 20))
		.map(r => ({ ...r, reverted: reverted.has(r.changeId) }));
}

// --- Legacy Migration (reads twin-store.json read-only, never modifies it) ---

function slugForLegacyCard(card) {
	const ascii = String(card.title ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	if (ascii && ascii.length >= 3 && SLUG_RE.test(ascii)) return ascii;
	const suffix = String(card.id ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8) || randomBytes(4).toString("hex");
	return `case-${suffix}`;
}

export async function migrateLegacyTwinStore(root, { dryRun = false } = {}) {
	ensureTwinFiles(root);
	const markerPath = join(root, ".migrated-from-twin-store");
	if (existsSync(markerPath)) {
		return { skipped: true, reason: "already migrated" };
	}
	const legacyPath = join(root, "twin-store.json");
	if (!existsSync(legacyPath)) {
		return { skipped: true, reason: "no twin-store.json found" };
	}

	const parsed = loadJSON(legacyPath, {});
	const store = {
		lenses: Array.isArray(parsed?.lenses) ? parsed.lenses : [],
		mappings: Array.isArray(parsed?.mappings) ? parsed.mappings : [],
		insights: Array.isArray(parsed?.insights) ? parsed.insights : [],
	};
	const allCards = [
		...(store.lenses ?? []).map(c => ({ ...c, layer: c.layer || "lens" })),
		...(store.mappings ?? []).map(c => ({ ...c, layer: c.layer || "mapping" })),
		...(store.insights ?? []).map(c => ({ ...c, layer: c.layer || "insight" })),
	].filter(c => !c.archived);

	if (!allCards.length) {
		if (!dryRun) writeAtomic(markerPath, new Date().toISOString() + "\n", 0o600);
		return { skipped: true, reason: "no active legacy cards" };
	}

	const today = todayIsoDate();
	const edits = [];
	const claims = [];
	const journalLines = [];
	const usedSlugs = new Set();

	for (const [idx, card] of allCards.entries()) {
		const cardText = [
			`[${card.layer}/${card.stage}] ${card.title}`,
			card.summary,
			card.coreRelation ? `结构: ${card.coreRelation}` : "",
			card.externalField || card.principle ? `外部理论: ${[card.externalField, card.principle].filter(Boolean).join(" / ")}` : "",
			card.mismatch ? `失配: ${card.mismatch}` : "",
			card.diagnostic ? `检验: ${card.diagnostic}` : "",
		].filter(Boolean).join("\n");

		let sourceEventId = `preview-ev-${idx + 1}`;
		if (!dryRun) {
			const res = captureTwinEvent(root, {
				kind: "note",
				proposer: "model",
				source: "legacy-twin-store",
				text: cardText,
				projectName: card.projects?.[0],
			});
			if (res.captured) {
				sourceEventId = res.id;
			} else {
				// Duplicate already in inbox: look up matching id by text/source.
				const inbox = readJsonl(join(root, "inbox.jsonl"));
				const match = [...inbox].reverse().find(r => r.source === "legacy-twin-store" && r.text === truncateText(redactConversationText(cardText), EVENT_TEXT_MAX_CHARS));
				sourceEventId = match?.id ?? sourceEventId;
			}
		}

		const claimId = `cl-legacy-${String(card.id ?? idx).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 12) || idx}`;
		claims.push({
			op: "add",
			id: claimId,
			text: `${card.title}: ${card.summary ?? ""}`.trim(),
			proposer: "model",
			projects: Array.isArray(card.projects) ? card.projects : [],
			sourceEvents: [sourceEventId],
			status: card.stage === "refuted" ? "refuted" : "open",
		});

		if (card.layer === "lens") {
			edits.push({
				path: "PROFILE.md",
				action: "replace_section",
				section: "近期关注",
				content: [
					...edits
						.filter(e => e.path === "PROFILE.md" && e.section === "近期关注")
						.map(e => e.content),
					`- ${card.title}：${card.summary ?? ""}（迁移，待确认，claim:${claimId}）`,
				].join("\n"),
			});
		} else if (card.layer === "mapping" && ["mapped", "diagnostic", "validated", "refuted"].includes(card.stage)) {
			let slug = slugForLegacyCard(card);
			if (usedSlugs.has(slug)) slug = `${slug.slice(0, 56)}-${idx}`;
			usedSlugs.add(slug);
			const md = [
				`# ${card.title}`,
				`- 状态: ${card.stage}`,
				`- 项目: ${(card.projects ?? []).join(", ") || "未标注"}`,
				`- 更新: ${today}`,
				"",
				"## 原始困惑",
				card.summary ?? "",
				"",
				"## 去名词后的结构",
				card.coreRelation ?? "待补充",
				"",
				"## 对应的学科与理论",
				[card.externalField, card.principle].filter(Boolean).join(" · ") || "待补充",
				"",
				"## 关键失配",
				card.mismatch ?? "待补充",
				"",
				"## 可判别的检验",
				card.diagnostic ?? "待补充",
				"",
				"## 后来发生了什么",
				card.evolutionNote ?? "由旧 twin-store.json 迁移，待继续验证。",
				"",
				"## 来源",
				`- claim:${claimId}`,
				"",
			].join("\n");
			edits.push({ path: `CASEBOOK/${slug}.md`, action: "write", content: md });
		} else if (card.layer === "mapping") {
			edits.push({
				path: "THREADS.md",
				action: "append",
				content: `- [spark] ${card.title}：${card.summary ?? ""}（${(card.projects ?? []).join("/") || "未标注"}，${today}，claim:${claimId}）`,
			});
		} else {
			journalLines.push(`- ${card.title}：${card.summary ?? ""}（迁移，claim:${claimId}）`);
		}
	}

	// Keep only the last combined replace_section for PROFILE.md 近期关注
	const dedupedEdits = [];
	let lastProfileFocus = null;
	for (const e of edits) {
		if (e.path === "PROFILE.md" && e.section === "近期关注") lastProfileFocus = e;
		else dedupedEdits.push(e);
	}
	if (lastProfileFocus) dedupedEdits.unshift(lastProfileFocus);

	const payload = {
		reason: "迁移旧 twin-store",
		edits: dedupedEdits,
		claims,
		...(journalLines.length ? { journal: journalLines.join("\n") } : {}),
	};

	if (dryRun) {
		return { dryRun: true, cardsCount: allCards.length, payload };
	}

	const applied = await applyTwinEdits(root, payload, { holder: "migration" });
	writeAtomic(markerPath, new Date().toISOString() + "\n", 0o600);
	return { skipped: false, cardsCount: allCards.length, ...applied };
}
