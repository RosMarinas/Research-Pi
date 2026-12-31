import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactConversationText } from "./sensitive-text.mjs";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INDEX_SCHEMA_VERSION = "4";

function sha256(val) {
	return createHash("sha256").update(String(val ?? "")).digest("hex");
}

// --- Lightweight YAML Frontmatter Parser / Serializer ---

function parseInlineValue(raw) {
	const text = String(raw ?? "").trim();
	if (!text || text === "null" || text === "~") return null;
	if (text === "true") return true;
	if (text === "false") return false;
	if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
	if ((text.startsWith("[") && text.endsWith("]")) || (text.startsWith("{") && text.endsWith("}"))) {
		try {
			return JSON.parse(text);
		} catch {
			if (text.startsWith("[") && text.endsWith("]")) {
				return text
					.slice(1, -1)
					.split(",")
					.map((s) => parseInlineValue(s))
					.filter((v) => v !== null && v !== "");
			}
		}
	}
	if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
		if (text.startsWith('"')) {
			try { return JSON.parse(text); } catch {}
		}
		return text.slice(1, -1);
	}
	return text;
}

export function parseNoteFrontmatter(markdown) {
	const raw = String(markdown ?? "").replace(/\r\n/g, "\n");
	if (!raw.startsWith("---\n")) {
		return { frontmatter: {}, body: raw, hasFrontmatter: false };
	}
	const endIdx = raw.indexOf("\n---\n", 4);
	const altEndIdx = endIdx === -1 && raw.endsWith("\n---") ? raw.length - 4 : endIdx;
	if (altEndIdx === -1) {
		return { frontmatter: {}, body: raw, hasFrontmatter: false };
	}
	const yamlBlock = raw.slice(4, altEndIdx);
	const body = raw.slice(altEndIdx + 5).replace(/^\n+/, "");
	const fm = {};
	const lines = yamlBlock.split("\n");
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (!line.trim() || line.trim().startsWith("#")) {
			i += 1;
			continue;
		}
		const m = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
		if (!m) {
			i += 1;
			continue;
		}
		const key = m[1];
		const rest = m[2].trim();
		if (rest !== "") {
			fm[key] = parseInlineValue(rest);
			i += 1;
			continue;
		}
		// Inspect indented block (array of `- ...` or nested key: val)
		const subLines = [];
		let j = i + 1;
		while (j < lines.length && (/^\s+/.test(lines[j]) || !lines[j].trim())) {
			if (lines[j].trim()) subLines.push(lines[j]);
			j += 1;
		}
		if (!subLines.length) {
			fm[key] = null;
		} else if (subLines[0].trim().startsWith("- ")) {
			const arr = [];
			for (const sl of subLines) {
				const itemText = sl.trim().slice(2).trim();
				arr.push(parseInlineValue(itemText));
			}
			fm[key] = arr;
		} else {
			const obj = {};
			for (let k = 0; k < subLines.length; k += 1) {
				const sm = subLines[k].trim().match(/^([A-Za-z0-9_]+):\s*(.*)$/);
				if (!sm) continue;
				const subKey = sm[1];
				const subRest = sm[2].trim();
				if (subRest !== "") {
					obj[subKey] = parseInlineValue(subRest);
				} else {
					const items = [];
					while (k + 1 < subLines.length && subLines[k + 1].trim().startsWith("- ")) {
						k += 1;
						items.push(parseInlineValue(subLines[k].trim().slice(2).trim()));
					}
					obj[subKey] = items;
				}
			}
			fm[key] = obj;
		}
		i = j;
	}
	return { frontmatter: fm, body, hasFrontmatter: true };
}

function formatYamlValue(val) {
	if (val === null || val === undefined) return "null";
	if (typeof val === "boolean" || typeof val === "number") return String(val);
	if (typeof val === "string") {
		if (/^[A-Za-z0-9_.:/-]+$/.test(val) && !["true", "false", "null"].includes(val)) return val;
		return JSON.stringify(val);
	}
	return JSON.stringify(val);
}

export function serializeNoteDocument(frontmatter = {}, body = "") {
	const keyOrder = [
		"id",
		"title",
		"kind",
		"status",
		"projects",
		"project_names",
		"domains",
		"structural_motifs",
		"confidence",
		"pinned",
		"origin_refs",
		"created_at",
		"last_verified",
		"stale_when",
		"stale_flag",
		"stale_reason",
		"superseded_by",
	];
	const lines = ["---"];
	const seen = new Set();
	const emit = (k, v) => {
		if (v === undefined) return;
		if (k === "stale_when" && v && typeof v === "object" && !Array.isArray(v)) {
			lines.push("stale_when:");
			for (const [sk, sv] of Object.entries(v)) {
				if (sv === undefined) continue;
				lines.push(`  ${sk}: ${formatYamlValue(sv)}`);
			}
			return;
		}
		if (k === "origin_refs" && Array.isArray(v)) {
			if (!v.length) {
				lines.push("origin_refs: []");
			} else {
				lines.push("origin_refs:");
				for (const item of v) lines.push(`  - ${JSON.stringify(item)}`);
			}
			return;
		}
		lines.push(`${k}: ${formatYamlValue(v)}`);
	};
	for (const k of keyOrder) {
		seen.add(k);
		if (k in frontmatter) emit(k, frontmatter[k]);
	}
	for (const [k, v] of Object.entries(frontmatter)) {
		if (!seen.has(k)) emit(k, v);
	}
	lines.push("---", "");
	const cleanBody = String(body ?? "").replace(/^\n+/, "");
	return lines.join("\n") + (cleanBody ? (cleanBody.endsWith("\n") ? cleanBody : `${cleanBody}\n`) : "");
}

// LDPC extrinsic provenance counting: repeated citations sharing one root_hash count once.
export function countDistinctOrigins(originRefs = []) {
	if (!Array.isArray(originRefs)) return { total: 0, independentEmpiricalOrUser: 0 };
	const allRoots = new Set();
	const strongRoots = new Set();
	for (const item of originRefs) {
		if (!item) continue;
		const ref = typeof item === "string" ? item : String(item.ref ?? "").trim();
		const proposer = typeof item === "object" ? String(item.proposer ?? "model").trim() : "model";
		const rootHash = (typeof item === "object" && item.root_hash)
			? String(item.root_hash)
			: sha256(ref || JSON.stringify(item)).slice(0, 16);
		allRoots.add(rootHash);
		if (proposer === "user" || proposer === "experiment" || /^exp:/.test(ref)) {
			strongRoots.add(rootHash);
		}
	}
	return { total: allRoots.size, independentEmpiricalOrUser: strongRoots.size };
}

export function computeEffectiveConfidence(frontmatter = {}) {
	const raw = Number(frontmatter.confidence);
	const base = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.45;
	const origins = countDistinctOrigins(frontmatter.origin_refs);
	if (origins.independentEmpiricalOrUser === 0) {
		return Math.min(0.5, base);
	}
	return base;
}

// --- SQLite Index Engine ---

const MAX_INDEX_CACHE_ENTRIES = 64;
const initializedIndexDbs = new Set();
const syncFreshness = new Map();

function boundedSetAdd(set, key, max = MAX_INDEX_CACHE_ENTRIES) {
	set.delete(key);
	set.add(key);
	while (set.size > max) {
		const oldest = set.values().next().value;
		if (oldest === undefined) break;
		set.delete(oldest);
	}
}

function boundedMapSet(map, key, value, max = MAX_INDEX_CACHE_ENTRIES) {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

function indexDbIdentity(dbPath) {
	try {
		const st = statSync(dbPath);
		if (!st.isFile() || st.size === 0) return null;
		return `${resolve(dbPath)}\0${st.dev}:${st.ino}`;
	} catch {
		return null;
	}
}

export function indexDbPath(root) {
	return join(root, "twin-index-v4.sqlite");
}

function openIndexDb(root) {
	const dbPath = indexDbPath(root);
	const existingKey = indexDbIdentity(dbPath);
	const alreadyInitialized = existingKey !== null && initializedIndexDbs.has(existingKey);
	const db = new DatabaseSync(dbPath);
	if (alreadyInitialized) {
		db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;");
		boundedSetAdd(initializedIndexDbs, existingKey);
		return db;
	}
	try {
		db.exec("PRAGMA busy_timeout=5000;");
		db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
		db.exec(`
		CREATE TABLE IF NOT EXISTS twin_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS twin_docs (
			rowid INTEGER PRIMARY KEY,
			id TEXT UNIQUE NOT NULL,
			path TEXT UNIQUE NOT NULL,
			doc_type TEXT NOT NULL,
			title TEXT NOT NULL,
			kind TEXT NOT NULL,
			status TEXT NOT NULL,
			confidence REAL NOT NULL DEFAULT 0.45,
			distinct_origins INTEGER NOT NULL DEFAULT 0,
			pinned INTEGER NOT NULL DEFAULT 0,
			stale_flag INTEGER NOT NULL DEFAULT 0,
			stale_reason TEXT,
			superseded_by TEXT,
			last_verified TEXT,
			ttl_days INTEGER,
			domains_json TEXT NOT NULL DEFAULT '[]',
			domains_text TEXT NOT NULL DEFAULT '',
			motifs_json TEXT NOT NULL DEFAULT '[]',
			motifs_text TEXT NOT NULL DEFAULT '',
			projects_json TEXT NOT NULL DEFAULT '[]',
			project_names_json TEXT NOT NULL DEFAULT '[]',
			headings_json TEXT NOT NULL DEFAULT '[]',
			headings_text TEXT NOT NULL DEFAULT '',
			preview TEXT NOT NULL DEFAULT '',
			body_text TEXT NOT NULL DEFAULT '',
			content_hash TEXT NOT NULL,
			char_count INTEGER NOT NULL DEFAULT 0,
			mtime_ms INTEGER NOT NULL DEFAULT 0
		);
		CREATE VIRTUAL TABLE IF NOT EXISTS twin_docs_fts USING fts5(
			title,
			headings_text,
			domains_text,
			motifs_text,
			body_text,
			content='twin_docs',
			content_rowid='rowid',
			tokenize='trigram'
		);
		CREATE TRIGGER IF NOT EXISTS twin_docs_ai AFTER INSERT ON twin_docs BEGIN
			INSERT INTO twin_docs_fts(rowid, title, headings_text, domains_text, motifs_text, body_text)
			VALUES (new.rowid, new.title, new.headings_text, new.domains_text, new.motifs_text, new.body_text);
		END;
		CREATE TRIGGER IF NOT EXISTS twin_docs_ad AFTER DELETE ON twin_docs BEGIN
			INSERT INTO twin_docs_fts(twin_docs_fts, rowid, title, headings_text, domains_text, motifs_text, body_text)
			VALUES ('delete', old.rowid, old.title, old.headings_text, old.domains_text, old.motifs_text, old.body_text);
		END;
		CREATE TRIGGER IF NOT EXISTS twin_docs_au AFTER UPDATE ON twin_docs BEGIN
			INSERT INTO twin_docs_fts(twin_docs_fts, rowid, title, headings_text, domains_text, motifs_text, body_text)
			VALUES ('delete', old.rowid, old.title, old.headings_text, old.domains_text, old.motifs_text, old.body_text);
			INSERT INTO twin_docs_fts(rowid, title, headings_text, domains_text, motifs_text, body_text)
			VALUES (new.rowid, new.title, new.headings_text, new.domains_text, new.motifs_text, new.body_text);
		END;
		CREATE TABLE IF NOT EXISTS twin_doc_origins (
			doc_id TEXT NOT NULL,
			origin_ref TEXT NOT NULL,
			proposer TEXT NOT NULL,
			root_hash TEXT NOT NULL,
			PRIMARY KEY(doc_id, origin_ref)
		);
		CREATE TABLE IF NOT EXISTS twin_watches (
			doc_id TEXT NOT NULL,
			project_key TEXT,
			project_name TEXT,
			watch_kind TEXT NOT NULL,
			watch_value TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS twin_feedback (
			id TEXT PRIMARY KEY,
			at TEXT NOT NULL,
			card_kind TEXT NOT NULL,
			decision TEXT NOT NULL,
			category TEXT,
			reason TEXT,
			fingerprint TEXT,
			projects_json TEXT NOT NULL DEFAULT '[]',
			motifs_json TEXT NOT NULL DEFAULT '[]'
		);
	`);
		db.prepare("INSERT OR REPLACE INTO twin_meta(key, value) VALUES('schema_version', ?)").run(INDEX_SCHEMA_VERSION);
		const createdKey = indexDbIdentity(dbPath);
		if (createdKey) boundedSetAdd(initializedIndexDbs, createdKey);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

function listDocFilesOnDisk(root) {
	const files = [];
	for (const rel of ["MIND.md", "THREADS.md"]) {
		const abs = join(root, rel);
		if (existsSync(abs)) files.push({ relPath: rel, absPath: abs, docType: rel === "MIND.md" ? "mind" : "threads" });
	}
	const notesDir = join(root, "notes");
	if (existsSync(notesDir)) {
		for (const name of readdirSync(notesDir).sort()) {
			if (!name.endsWith(".md")) continue;
			const slug = name.slice(0, -3);
			if (!SLUG_RE.test(slug)) continue;
			files.push({ relPath: `notes/${name}`, absPath: join(notesDir, name), docType: "note" });
		}
	}
	return files;
}

function extractHeadings(body) {
	return String(body ?? "")
		.split(/\r?\n/)
		.filter((l) => /^#{2,3}\s+/.test(l))
		.map((l) => l.replace(/^#{2,3}\s+/, "").trim())
		.filter(Boolean);
}

function buildPreview(body, maxChars = 420) {
	const text = String(body ?? "")
		.split(/\r?\n/)
		.filter((l) => !/^#\s+/.test(l))
		.join("\n")
		.trim();
	return text.length <= maxChars ? text : `${text.slice(0, maxChars).trimEnd()}…`;
}

function parseDocForIndex(file, rawText, st) {
	const { frontmatter: fm, body } = parseNoteFrontmatter(rawText);
	const lines = body.split(/\r?\n/);
	const h1 = lines.find((l) => l.startsWith("# "));
	const slug = file.relPath.startsWith("notes/") ? file.relPath.slice(6, -3) : file.docType;
	const id = String(fm.id || (file.docType === "note" ? `note-${slug}` : file.docType));
	const title = String(fm.title || (h1 ? h1.slice(2).trim() : slug));
	const kind = String(fm.kind || (file.docType === "note" ? "note" : file.docType));
	const status = String(fm.status || (file.docType === "note" ? "mapped" : "active"));
	const confidence = computeEffectiveConfidence(fm);
	const origins = countDistinctOrigins(fm.origin_refs);
	const pinned = fm.pinned === true || file.docType === "mind" ? 1 : 0;
	const staleFlag = fm.stale_flag === true ? 1 : 0;
	const staleReason = fm.stale_reason ? String(fm.stale_reason) : null;
	const supersededBy = fm.superseded_by ? String(fm.superseded_by) : null;
	const lastVerified = fm.last_verified ? String(fm.last_verified) : st.mtime.toISOString().slice(0, 10);
	const ttlDays = Number.isFinite(Number(fm.ttl_days))
		? Number(fm.ttl_days)
		: (Number.isFinite(Number(fm.stale_when?.ttl_days)) ? Number(fm.stale_when.ttl_days) : null);

	const domains = Array.isArray(fm.domains) ? fm.domains.map(String).filter(Boolean) : [];
	const motifs = Array.isArray(fm.structural_motifs) ? fm.structural_motifs.map(String).filter(Boolean) : [];
	const projects = Array.isArray(fm.projects) ? fm.projects.map(String).filter(Boolean) : [];
	const projectNames = Array.isArray(fm.project_names) ? fm.project_names.map(String).filter(Boolean) : [];
	const headings = extractHeadings(body);
	const safeBody = redactConversationText(body);

	const watches = [];
	const sw = fm.stale_when && typeof fm.stale_when === "object" ? fm.stale_when : {};
	const watchProjKeys = Array.isArray(sw.project_keys) ? sw.project_keys.map(String) : projects;
	const watchProjNames = Array.isArray(sw.project_names) ? sw.project_names.map(String) : projectNames;
	const addWatch = (watchKind, val) => {
		const clean = String(val ?? "").trim();
		if (!clean) return;
		const pk = watchProjKeys[0] ?? null;
		const pn = watchProjNames[0] ?? null;
		watches.push({ docId: id, projectKey: pk, projectName: pn, watchKind, watchValue: clean });
	};
	for (const v of sw.on_transition_from ?? []) addWatch("transition_from", v);
	for (const v of sw.watch_hypotheses ?? []) addWatch("hypothesis", v);
	for (const v of sw.watch_keywords ?? []) addWatch("keyword", v);
	for (const ref of Array.isArray(fm.origin_refs) ? fm.origin_refs : []) {
		const r = typeof ref === "string" ? ref : ref?.ref;
		if (r && /^exp:/.test(String(r))) addWatch("experiment_ref", r);
	}

	return {
		id,
		path: file.relPath,
		docType: file.docType,
		title,
		kind,
		status,
		confidence,
		distinctOrigins: origins.total,
		pinned,
		staleFlag,
		staleReason,
		supersededBy,
		lastVerified,
		ttlDays,
		domainsJson: JSON.stringify(domains),
		domainsText: domains.join(" "),
		motifsJson: JSON.stringify(motifs),
		motifsText: motifs.join(" "),
		projectsJson: JSON.stringify(projects),
		projectNamesJson: JSON.stringify(projectNames),
		headingsJson: JSON.stringify(headings),
		headingsText: headings.join(" · "),
		preview: buildPreview(safeBody),
		bodyText: safeBody,
		contentHash: sha256(rawText),
		charCount: rawText.length,
		mtimeMs: Math.floor(st.mtimeMs),
		originRefs: Array.isArray(fm.origin_refs) ? fm.origin_refs : [],
		watches,
	};
}

export function syncTwinIndex(root, { force = false } = {}) {
	if (!existsSync(root)) return { synced: 0, deleted: 0 };
	const rootKey = resolve(root);
	const dbPath = indexDbPath(root);
	const files = listDocFilesOnDisk(root);
	const fileStats = new Array(files.length);
	const currentSigs = new Map();
	for (let i = 0; i < files.length; i += 1) {
		const file = files[i];
		const st = statSync(file.absPath);
		fileStats[i] = st;
		currentSigs.set(file.relPath, `${st.mtimeMs}:${st.size}:${st.ino}`);
	}

	const preDbKey = indexDbIdentity(dbPath);
	const cached = syncFreshness.get(rootKey);
	if (
		!force
		&& cached
		&& preDbKey !== null
		&& cached.dbKey === preDbKey
		&& initializedIndexDbs.has(preDbKey)
		&& cached.files.size === currentSigs.size
	) {
		let allMatch = true;
		for (const [relPath, sig] of currentSigs) {
			if (cached.files.get(relPath) !== sig) {
				allMatch = false;
				break;
			}
		}
		if (allMatch) {
			boundedMapSet(syncFreshness, rootKey, cached);
			return { synced: 0, deleted: 0 };
		}
	}

	const db = openIndexDb(root);
	try {
		const diskPaths = new Set(files.map((f) => f.relPath));
		const existingRows = db.prepare("SELECT path, mtime_ms, content_hash FROM twin_docs").all();
		const existingByPath = new Map(existingRows.map((r) => [r.path, r]));

		let deleted = 0;
		const delStmt = db.prepare("DELETE FROM twin_docs WHERE path = ?");
		const delOrig = db.prepare("DELETE FROM twin_doc_origins WHERE doc_id IN (SELECT id FROM twin_docs WHERE path = ?)");
		const delWatch = db.prepare("DELETE FROM twin_watches WHERE doc_id IN (SELECT id FROM twin_docs WHERE path = ?)");

		db.exec("BEGIN");
		try {
			for (const row of existingRows) {
				if (!diskPaths.has(row.path)) {
					delOrig.run(row.path);
					delWatch.run(row.path);
					delStmt.run(row.path);
					deleted += 1;
				}
			}

			const upsertDoc = db.prepare(`
				INSERT INTO twin_docs (
					id, path, doc_type, title, kind, status, confidence, distinct_origins,
					pinned, stale_flag, stale_reason, superseded_by, last_verified, ttl_days,
					domains_json, domains_text, motifs_json, motifs_text, projects_json,
					project_names_json, headings_json, headings_text, preview, body_text,
					content_hash, char_count, mtime_ms
				) VALUES (
					?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
				)
				ON CONFLICT(path) DO UPDATE SET
					id=excluded.id, doc_type=excluded.doc_type, title=excluded.title, kind=excluded.kind,
					status=excluded.status, confidence=excluded.confidence, distinct_origins=excluded.distinct_origins,
					pinned=excluded.pinned, stale_flag=excluded.stale_flag, stale_reason=excluded.stale_reason,
					superseded_by=excluded.superseded_by, last_verified=excluded.last_verified, ttl_days=excluded.ttl_days,
					domains_json=excluded.domains_json, domains_text=excluded.domains_text, motifs_json=excluded.motifs_json,
					motifs_text=excluded.motifs_text, projects_json=excluded.projects_json,
					project_names_json=excluded.project_names_json, headings_json=excluded.headings_json,
					headings_text=excluded.headings_text, preview=excluded.preview, body_text=excluded.body_text,
					content_hash=excluded.content_hash, char_count=excluded.char_count, mtime_ms=excluded.mtime_ms
			`);
			const clearOrig = db.prepare("DELETE FROM twin_doc_origins WHERE doc_id = ?");
			const insOrig = db.prepare("INSERT OR REPLACE INTO twin_doc_origins(doc_id, origin_ref, proposer, root_hash) VALUES(?, ?, ?, ?)");
			const clearWatch = db.prepare("DELETE FROM twin_watches WHERE doc_id = ?");
			const insWatch = db.prepare("INSERT INTO twin_watches(doc_id, project_key, project_name, watch_kind, watch_value) VALUES(?, ?, ?, ?, ?)");
			const updateMtime = db.prepare("UPDATE twin_docs SET mtime_ms = ? WHERE path = ?");

			let synced = 0;
			for (let i = 0; i < files.length; i += 1) {
				const file = files[i];
				const st = fileStats[i];
				const prev = existingByPath.get(file.relPath);
				const prevSig = cached?.files?.get(file.relPath);
				const curSig = currentSigs.get(file.relPath);
				const sameMsMutation = prevSig !== undefined && prevSig !== curSig;
				if (prev && !sameMsMutation && prev.mtime_ms === Math.floor(st.mtimeMs)) continue;
				const rawText = readFileSync(file.absPath, "utf8");
				const hash = sha256(rawText);
				if (prev && prev.content_hash === hash) {
					updateMtime.run(Math.floor(st.mtimeMs), file.relPath);
					continue;
				}
				const doc = parseDocForIndex(file, rawText, st);
				upsertDoc.run(
					doc.id, doc.path, doc.docType, doc.title, doc.kind, doc.status, doc.confidence, doc.distinctOrigins,
					doc.pinned, doc.staleFlag, doc.staleReason, doc.supersededBy, doc.lastVerified, doc.ttlDays,
					doc.domainsJson, doc.domainsText, doc.motifsJson, doc.motifsText, doc.projectsJson,
					doc.projectNamesJson, doc.headingsJson, doc.headingsText, doc.preview, doc.bodyText,
					doc.contentHash, doc.charCount, doc.mtimeMs,
				);
				clearOrig.run(doc.id);
				for (const item of doc.originRefs) {
					const ref = typeof item === "string" ? item : String(item?.ref ?? "");
					if (!ref) continue;
					const proposer = typeof item === "object" && item?.proposer ? String(item.proposer) : "model";
					const rootHash = typeof item === "object" && item?.root_hash ? String(item.root_hash) : sha256(ref).slice(0, 16);
					insOrig.run(doc.id, ref, proposer, rootHash);
				}
				clearWatch.run(doc.id);
				for (const w of doc.watches) {
					insWatch.run(w.docId, w.projectKey, w.projectName, w.watchKind, w.watchValue);
				}
				synced += 1;
			}
			db.exec("COMMIT");
			const postDbKey = indexDbIdentity(dbPath);
			if (postDbKey) boundedMapSet(syncFreshness, rootKey, { dbKey: postDbKey, files: currentSigs });
			return { synced, deleted };
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} finally {
		db.close();
	}
}

export function rebuildTwinIndex(root) {
	if (!existsSync(root)) return { synced: 0, deleted: 0 };
	syncFreshness.delete(resolve(root));
	const db = openIndexDb(root);
	try {
		db.exec("DELETE FROM twin_doc_origins; DELETE FROM twin_watches; DELETE FROM twin_docs;");
	} finally {
		db.close();
	}
	return syncTwinIndex(root, { force: true });
}

function formatIndexedRow(row, score = 0) {
	const parseArr = (txt) => {
		try {
			const v = JSON.parse(txt);
			return Array.isArray(v) ? v : [];
		} catch {
			return [];
		}
	};
	return {
		id: row.id,
		slug: row.path.startsWith("notes/") ? row.path.slice(6, -3) : row.doc_type,
		path: row.path,
		docType: row.doc_type,
		title: row.title,
		kind: row.kind,
		status: row.status,
		confidence: row.confidence,
		distinctOrigins: row.distinct_origins,
		pinned: Boolean(row.pinned),
		staleFlag: Boolean(row.stale_flag),
		staleReason: row.stale_reason ?? null,
		supersededBy: row.superseded_by ?? null,
		lastVerified: row.last_verified ?? null,
		ttlDays: row.ttl_days ?? null,
		domains: parseArr(row.domains_json),
		structuralMotifs: parseArr(row.motifs_json),
		projects: parseArr(row.projects_json),
		projectNames: parseArr(row.project_names_json),
		headings: parseArr(row.headings_json),
		preview: row.preview,
		charCount: row.char_count,
		updatedAt: row.mtime_ms ? new Date(row.mtime_ms).toISOString() : null,
		score,
	};
}

function buildTrigramTerms(query) {
	const clean = String(query ?? "").trim();
	if (!clean) return [];
	return clean
		.split(/[\s,，。；;、|/]+/)
		.map((t) => t.trim())
		.filter((t) => t.length >= 2)
		.slice(0, 8);
}

export function searchTwinIndex(
	root,
	{
		query = "",
		docTypes,
		kinds,
		statuses,
		projectKey,
		projectName,
		domain,
		motif,
		includeStale = true,
		includeSuperseded = false,
		limit = 8,
	} = {},
) {
	syncTwinIndex(root);
	const db = openIndexDb(root);
	const cap = Math.max(1, Math.min(50, Number(limit) || 8));
	try {
		const cleanQuery = String(query ?? "").trim();
		let candidates = [];

		if (cleanQuery) {
			const terms = buildTrigramTerms(cleanQuery);
			const longTerms = terms.filter((t) => t.length >= 3);
			if (longTerms.length) {
				const ftsExpr = longTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
				try {
					candidates = db.prepare(`
						SELECT d.*, (-bm25(twin_docs_fts, 4.0, 2.5, 3.0, 3.5, 1.0)) AS raw_bm25
						FROM twin_docs_fts f
						JOIN twin_docs d ON d.rowid = f.rowid
						WHERE twin_docs_fts MATCH ?
						LIMIT 60
					`).all(ftsExpr);
				} catch {
					candidates = [];
				}
			}
			// Fallback / merge LIKE matches for <3 char terms or exact token matches
			if (!candidates.length && terms.length) {
				const allRows = db.prepare("SELECT *, 0 AS raw_bm25 FROM twin_docs").all();
				const lowTerms = terms.map((t) => t.toLowerCase());
				candidates = allRows.filter((row) => {
					const hay = `${row.title}\n${row.headings_text}\n${row.domains_text}\n${row.motifs_text}\n${row.body_text}`.toLowerCase();
					return lowTerms.some((t) => hay.includes(t));
				});
			}
		} else {
			candidates = db.prepare("SELECT *, 0 AS raw_bm25 FROM twin_docs").all();
		}

		const typeSet = Array.isArray(docTypes) && docTypes.length ? new Set(docTypes) : null;
		const kindSet = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
		const statusSet = Array.isArray(statuses) && statuses.length ? new Set(statuses) : null;

		const scored = [];
		for (const row of candidates) {
			if (typeSet && !typeSet.has(row.doc_type)) continue;
			if (kindSet && !kindSet.has(row.kind)) continue;
			if (statusSet && !statusSet.has(row.status)) continue;
			if (!includeSuperseded && row.status === "superseded") continue;
			if (!includeStale && row.stale_flag) continue;

			const item = formatIndexedRow(row, Number(row.raw_bm25) || 0);
			if (projectKey && !item.projects.includes(projectKey)) continue;
			if (projectName && !item.projectNames.some((p) => p.toLowerCase() === projectName.toLowerCase())) continue;
			if (domain && !item.domains.some((d) => d.toLowerCase().includes(domain.toLowerCase()))) continue;
			if (motif && !item.structuralMotifs.some((m) => m.toLowerCase().includes(motif.toLowerCase()))) continue;

			let score = Number(row.raw_bm25) || 0;
			if (cleanQuery) {
				const qLow = cleanQuery.toLowerCase();
				if (item.title.toLowerCase().includes(qLow)) score += 18;
				if (item.structuralMotifs.some((m) => qLow.includes(m.toLowerCase()))) score += 14;
				if (item.domains.some((d) => qLow.includes(d.toLowerCase()))) score += 10;
			}
			if (item.pinned) score += 8;
			if (item.status === "refuted" || item.kind === "failed_analogy") score += 12;
			score += Math.log1p(item.distinctOrigins) * 6 + item.confidence * 5;
			if (item.ttlDays && item.lastVerified) {
				const ageDays = Math.max(0, (Date.now() - Date.parse(item.lastVerified)) / 86_400_000);
				if (Number.isFinite(ageDays) && ageDays > item.ttlDays && !item.pinned && item.status !== "refuted") {
					score *= Math.exp(-(ageDays - item.ttlDays) / Math.max(7, item.ttlDays));
				}
			}
			if (item.staleFlag) score -= 25;
			item.score = Number(score.toFixed(3));
			scored.push(item);
		}

		scored.sort((a, b) => (b.score - a.score) || String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
		return scored.slice(0, cap);
	} finally {
		db.close();
	}
}

export function listIndexedNotes(root) {
	return searchTwinIndex(root, { docTypes: ["note"], includeSuperseded: true, limit: 100 });
}

export function recordFeedbackInIndex(root, entry) {
	const db = openIndexDb(root);
	try {
		db.prepare(`
			INSERT OR REPLACE INTO twin_feedback(id, at, card_kind, decision, category, reason, fingerprint, projects_json, motifs_json)
			VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			entry.id,
			entry.at,
			entry.cardKind ?? "insight",
			entry.decision,
			entry.category ?? null,
			entry.reason ?? null,
			entry.fingerprint ?? null,
			JSON.stringify(entry.projects ?? []),
			JSON.stringify(entry.motifs ?? []),
		);
	} finally {
		db.close();
	}
}

export function isCardFingerprintSuppressed(root, fingerprint) {
	if (!fingerprint) return false;
	const db = openIndexDb(root);
	try {
		const row = db.prepare(`
			SELECT decision, category FROM twin_feedback
			WHERE fingerprint = ?
			ORDER BY at DESC LIMIT 1
		`).get(fingerprint);
		if (!row) return false;
		if (row.decision === "dismiss" && ["already_known", "false_analogy", "low_value", "noise"].includes(row.category ?? "")) {
			return true;
		}
		return false;
	} finally {
		db.close();
	}
}

export function findStaleWatchMatches(root, { eventKind, projectKey, projectName, text = "", hypothesisIds = [], ref } = {}) {
	syncTwinIndex(root);
	const db = openIndexDb(root);
	try {
		const rows = db.prepare(`
			SELECT w.*, d.path, d.title, d.status, d.pinned, d.stale_flag
			FROM twin_watches w
			JOIN twin_docs d ON d.id = w.doc_id
			WHERE d.status != 'superseded'
		`).all();
		const lowText = String(text ?? "").toLowerCase();
		const hypSet = new Set((hypothesisIds ?? []).map(String));
		const matched = new Map();

		for (const row of rows) {
			if (row.project_key && projectKey && row.project_key !== projectKey) continue;
			if (!row.project_key && row.project_name && projectName && row.project_name.toLowerCase() !== projectName.toLowerCase()) continue;

			let hitReason = null;
			const val = String(row.watch_value ?? "").trim();
			if (row.watch_kind === "experiment_ref" && ref && val === ref) {
				hitReason = `Evidence ${ref} updated/invalidated`;
			} else if (row.watch_kind === "hypothesis" && hypSet.has(val)) {
				hitReason = `Watched hypothesis ${val} shifted (${eventKind})`;
			} else if (row.watch_kind === "transition_from" && val && lowText.includes(val.toLowerCase())) {
				hitReason = `Route transitioned away from "${val}"`;
			} else if (row.watch_kind === "keyword" && val && lowText.includes(val.toLowerCase())) {
				hitReason = `Matched watch keyword "${val}" on ${eventKind}`;
			}

			if (hitReason && !matched.has(row.path)) {
				matched.set(row.path, {
					docId: row.doc_id,
					path: row.path,
					title: row.title,
					status: row.status,
					pinned: Boolean(row.pinned),
					reason: hitReason,
				});
			}
		}
		return [...matched.values()];
	} finally {
		db.close();
	}
}
