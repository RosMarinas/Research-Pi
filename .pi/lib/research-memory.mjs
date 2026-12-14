import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "./sensitive-text.mjs";

export { redactSensitiveText } from "./sensitive-text.mjs";

export const MEMORY_SCHEMA_VERSION = 3;
export const MEMORY_EXTRACTOR_VERSION = "research-pi-memory-v5-history";

const DEFAULT_RESULT_LIMIT = 6;
const STREAM_CHUNK_BYTES = 256 * 1024;
const TAIL_BOUNDARY_BYTES = 256;
const MAINTENANCE_ROW_THRESHOLD = 100;
const NON_INDEXED_MESSAGE_PREFIX_RE =
	/^\{"type":"message","id":"([^"\\]+)","parentId":(null|"([^"\\]+)")(?:,"timestamp":"[^"\\]*")?,"message":\{"role":"(?!user"|assistant")([^"\\]+)"[,}]/;
const ACTIVITY_ASSISTANT_BUF = Buffer.from('"assistant"');
const ACTIVITY_MESSAGE_BUF = Buffer.from('"message"');

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

export function memoryProjectKey(projectCwd) {
	return `project-${sha256(resolve(projectCwd || ".")).slice(0, 24)}`;
}

function memoryRef(projectCwd, sessionId, entryId, projectKey, branchId) {
	return `P:${projectKey || memoryProjectKey(projectCwd)}${branchId ? `/B:${branchId}` : ""}/S:${sessionId}/E:${entryId}`;
}

function scalar(value, maxChars = null) {
	if (typeof value !== "string") return "";
	const text = value.replace(/\r\n/g, "\n").trim();
	if (maxChars !== null && text.length > maxChars) {
		throw new Error(`Memory field is ${text.length} characters. Rewrite the complete field in at most ${maxChars} characters; Research Pi will not cut it.`);
	}
	return text;
}

function indexText(value) {
	return redactSensitiveText(value);
}

function messageText(message) {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((item) => item && item.type === "text" && typeof item.text === "string")
		.map((item) => item.text)
		.join("\n");
}

function experimentText(record) {
	return [
		`Experiment ${scalar(record.id, 160)}`,
		`Question: ${scalar(record.question)}`,
		`Hypothesis: ${scalar(record.hypothesis)}`,
		`Intervention: ${scalar(record.intervention)}`,
		`Prediction: ${scalar(record.prediction)}`,
		`Prediction status: ${scalar(record.predictionStatus, 80)}`,
		`Evidence mode: ${scalar(record.evidenceMode, 80)}`,
		`Registration reference: ${scalar(record.registrationRef, 1_000)}`,
		`Validity checks: ${Array.isArray(record.validityChecks) ? record.validityChecks.map((v) => scalar(v, 500)).join("; ") : ""}`,
		`Observation: ${scalar(record.observation, 4_000)}`,
		`Validity: ${scalar(record.validityJudgment, 80)}`,
		`Conclusion: ${scalar(record.conclusion, 4_000)}`,
		`Next step: ${scalar(record.nextStep, 2_000)}`,
		`Run ID: ${scalar(record.runId, 300)}`,
		`Run Git commit: ${scalar(record.runGitCommit, 160)}`,
		`Recorded-at Git commit: ${scalar(record.recordedAtGit?.commit ?? record.git?.commit, 160)}`,
		`Artifacts: ${Array.isArray(record.artifacts) ? record.artifacts.map((v) => scalar(v, 500)).join("; ") : ""}`,
	]
		.filter((line) => !line.endsWith(": "))
		.join("\n");
}

function checkpointText(record) {
	return [
		`Research checkpoint ${scalar(record.id, 160)}`,
		`Label: ${scalar(record.label, 500)}`,
		`Rationale: ${scalar(record.rationale, 2_000)}`,
		`Repository: ${scalar(record.repository, 1_000)}`,
		`Ref: ${scalar(record.ref, 1_000)}`,
		`Commit: ${scalar(record.commit, 160)}`,
	]
		.filter((line) => !line.endsWith(": "))
		.join("\n");
}

function sideText(record) {
	return [
		`Side conversation ${scalar(record.id, 160)}`,
		`Question: ${scalar(record.question, 4_000)}`,
		`Answer: ${scalar(record.answer, 12_000)}`,
		`Model: ${scalar(record.model?.provider, 160)}/${scalar(record.model?.id, 160)}`,
	]
		.filter((line) => !line.endsWith(": "))
		.join("\n");
}

function transitionText(record) {
	return [
		`Research transition ${scalar(record.id, 160)}`,
		`From: ${scalar(record.from, 500)}`,
		`To: ${scalar(record.to, 500)}`,
		`Old route disposition: ${scalar(record.oldDisposition, 80)}`,
		`Reason: ${scalar(record.reason, 4_000)}`,
		`Next decision: ${scalar(record.nextDecision, 2_000)}`,
		`Authority: ${Array.isArray(record.authorityRefs) ? record.authorityRefs.map((value) => scalar(value, 700)).join("; ") : ""}`,
	]
		.filter((line) => !line.endsWith(": "))
		.join("\n");
}

function lastNonWhitespaceByte(buf, start = 0, end = buf.length) {
	for (let i = end - 1; i >= start; i--) {
		const b = buf[i];
		if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) return b;
	}
	return -1;
}

function isBlankSlice(buf, start = 0, end = buf.length) {
	for (let i = start; i < end; i++) {
		const b = buf[i];
		if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) return false;
	}
	return true;
}

function matchNonIndexedMessagePrefix(prefixStr) {
	const match = NON_INDEXED_MESSAGE_PREFIX_RE.exec(prefixStr);
	if (!match) return null;
	return {
		id: match[1],
		parentId: match[2] === "null" ? null : match[3],
	};
}

function readBoundaryHash(fd, offset) {
	if (offset <= 0) return null;
	const len = Math.min(TAIL_BOUNDARY_BYTES, offset);
	const buf = Buffer.allocUnsafe(len);
	let read = 0;
	while (read < len) {
		const n = readSync(fd, buf, read, len - read, offset - len + read);
		if (n <= 0) return null;
		read += n;
	}
	return sha256(buf);
}

function streamLinesFromFd(fd, startOffset, endOffset, handlers) {
	const {
		fastSkipNonIndexedMessage = false,
		onLine,
		onFastSkippedMessage,
		onInvalidLine = () => {},
	} = handlers;
	const totalBytes = Math.max(0, endOffset - startOffset);
	const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(4096, totalBytes)));
	let pos = startOffset;
	let carryChunks = [];
	let carryLen = 0;
	let checkedPrefix = false;
	let fastSkipped = null;
	let skippedLastNonWs = -1;
	let lastByte = -1;
	let aborted = false;

	const finishLine = (pieceStart, pieceEnd) => {
		if (fastSkipped) {
			const b = lastNonWhitespaceByte(chunk, pieceStart, pieceEnd);
			if (b !== -1) skippedLastNonWs = b;
			const skipped = fastSkipped;
			const lastNonWs = skippedLastNonWs;
			fastSkipped = null;
			skippedLastNonWs = -1;
			checkedPrefix = false;
			carryChunks = [];
			carryLen = 0;
			if (lastNonWs === 0x7d) {
				if (onFastSkippedMessage(skipped) === false) aborted = true;
			} else {
				onInvalidLine();
			}
			return;
		}
		if (carryLen === 0) {
			if (isBlankSlice(chunk, pieceStart, pieceEnd)) {
				checkedPrefix = false;
				return;
			}
			if (fastSkipNonIndexedMessage && pieceEnd - pieceStart >= 64) {
				const prefixEnd = Math.min(pieceEnd, pieceStart + 512);
				const skipped = matchNonIndexedMessagePrefix(chunk.toString("utf8", pieceStart, prefixEnd));
				if (skipped) {
					if (lastNonWhitespaceByte(chunk, pieceStart, pieceEnd) === 0x7d) {
						if (onFastSkippedMessage(skipped) === false) aborted = true;
					} else {
						onInvalidLine();
					}
					checkedPrefix = false;
					return;
				}
			}
			const lineBuf = chunk.subarray(pieceStart, pieceEnd);
			if (onLine(lineBuf) === false) aborted = true;
			checkedPrefix = false;
			return;
		}
		if (pieceEnd > pieceStart) {
			carryChunks.push(Buffer.from(chunk.subarray(pieceStart, pieceEnd)));
			carryLen += pieceEnd - pieceStart;
		}
		const lineBuf = carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryLen);
		carryChunks = [];
		carryLen = 0;
		checkedPrefix = false;
		if (isBlankSlice(lineBuf)) return;
		if (fastSkipNonIndexedMessage && lineBuf.length >= 64) {
			const skipped = matchNonIndexedMessagePrefix(lineBuf.toString("utf8", 0, Math.min(lineBuf.length, 512)));
			if (skipped) {
				if (lastNonWhitespaceByte(lineBuf) === 0x7d) {
					if (onFastSkippedMessage(skipped) === false) aborted = true;
				} else {
					onInvalidLine();
				}
				return;
			}
		}
		if (onLine(lineBuf) === false) aborted = true;
	};

	while (pos < endOffset && !aborted) {
		const toRead = Math.min(chunk.length, endOffset - pos);
		const n = readSync(fd, chunk, 0, toRead, pos);
		if (n <= 0) break;
		pos += n;
		lastByte = chunk[n - 1];
		let begin = 0;
		while (begin < n && !aborted) {
			const nl = chunk.indexOf(0x0a, begin);
			if (nl >= 0 && nl < n) {
				finishLine(begin, nl);
				begin = nl + 1;
				continue;
			}
			if (fastSkipped) {
				const b = lastNonWhitespaceByte(chunk, begin, n);
				if (b !== -1) skippedLastNonWs = b;
			} else {
				const sliceLen = n - begin;
				carryChunks.push(Buffer.from(chunk.subarray(begin, n)));
				carryLen += sliceLen;
				if (fastSkipNonIndexedMessage && !checkedPrefix && carryLen >= 512) {
					checkedPrefix = true;
					let head = carryChunks[0];
					if (head.length < 512 && carryChunks.length > 1) {
						const parts = [];
						let acc = 0;
						for (const part of carryChunks) {
							parts.push(part);
							acc += part.length;
							if (acc >= 512) break;
						}
						head = Buffer.concat(parts, acc);
					}
					const skipped = matchNonIndexedMessagePrefix(head.toString("utf8", 0, Math.min(head.length, 512)));
					if (skipped) {
						fastSkipped = skipped;
						skippedLastNonWs = -1;
						for (let i = carryChunks.length - 1; i >= 0 && skippedLastNonWs === -1; i--) {
							skippedLastNonWs = lastNonWhitespaceByte(carryChunks[i]);
						}
						carryChunks = [];
						carryLen = 0;
					}
				}
			}
			break;
		}
	}

	if (!aborted && (carryLen > 0 || fastSkipped)) {
		finishLine(0, 0);
	}

	return {
		aborted,
		bytesRead: pos - startOffset,
		endPos: pos,
		endedWithNewline: pos > startOffset && lastByte === 0x0a,
	};
}

function deduplicateUnits(units) {
	if (units.length <= 1) return units;
	const byKey = new Map();
	for (const unit of units) {
		byKey.set(`${unit.entryId}\u0000${unit.kind}`, unit);
	}
	return byKey.size === units.length ? units : [...byKey.values()];
}

function extractActivityText(path) {
	const parts = [];
	const fd = openSync(path, "r");
	try {
		const fstat = fstatSync(fd);
		streamLinesFromFd(fd, 0, fstat.size, {
			onLine: (lineBuf) => {
				if (!lineBuf.includes(ACTIVITY_ASSISTANT_BUF) && !lineBuf.includes(ACTIVITY_MESSAGE_BUF)) return;
				try {
					const record = JSON.parse(lineBuf.toString("utf8"));
					if (record && (record.category === "assistant" || record.category === "message")) {
						parts.push(record.text ?? "");
					}
				} catch {
					// ignore invalid activity line
				}
			},
		});
	} finally {
		closeSync(fd);
	}
	return parts.join("\n\n");
}

function makeUnit({ sourcePath, sourceKind, sessionId, projectCwd, sessionName, entry, kind, role, text, active }) {
	const original = String(text ?? "");
	if (!original.trim()) return undefined;
	return {
		sourcePath,
		sourceKind,
		sessionId,
		projectCwd,
		sessionName,
		entryId: String(entry.id),
		parentId: typeof entry.parentId === "string" ? entry.parentId : null,
		timestamp: scalar(entry.timestamp, 80),
		kind,
		role: role || null,
		activeBranch: active ? 1 : 0,
		text: indexText(original),
		contentHash: sha256(original),
	};
}

function buildSessionUnitFromEntry(entry, { sourcePath, sessionId, projectCwd, sessionName, active }) {
	if (entry.type === "message") {
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") return undefined;
		return makeUnit({
			sourcePath,
			sourceKind: "session",
			sessionId,
			projectCwd,
			sessionName,
			entry,
			kind: role === "user" ? "user" : "assistant",
			role,
			text: messageText(entry.message),
			active,
		});
	}
	if (entry.type === "compaction") {
		return makeUnit({
			sourcePath,
			sourceKind: "session",
			sessionId,
			projectCwd,
			sessionName,
			entry,
			kind: "compaction",
			text: entry.summary,
			active,
		});
	}
	if (entry.type === "branch_summary") {
		return makeUnit({
			sourcePath,
			sourceKind: "session",
			sessionId,
			projectCwd,
			sessionName,
			entry,
			kind: "branch_summary",
			text: entry.summary,
			active,
		});
	}
	if (entry.type === "custom" && entry.customType === "research-experiment") {
		return makeUnit({
			sourcePath,
			sourceKind: "session",
			sessionId,
			projectCwd,
			sessionName,
			entry,
			kind: "experiment",
			text: experimentText(entry.data ?? {}),
			active,
		});
	}
	if (entry.type === "custom" && entry.customType === "research-checkpoint") {
		return makeUnit({
			sourcePath,
			sourceKind: "session",
			sessionId,
			projectCwd,
			sessionName,
			entry,
			kind: "checkpoint",
			text: checkpointText(entry.data ?? {}),
			active,
		});
	}
	if (entry.type === "custom" && entry.customType === "research-side") {
		return makeUnit({
			sourcePath,
			sourceKind: "session",
			sessionId,
			projectCwd,
			sessionName,
			entry,
			kind: "side",
			text: sideText(entry.data ?? {}),
			active,
		});
	}
	if (entry.type === "custom" && entry.customType === "research-transition") {
		return makeUnit({
			sourcePath,
			sourceKind: "session",
			sessionId,
			projectCwd,
			sessionName,
			entry,
			kind: "transition",
			text: transitionText(entry.data ?? {}),
			active,
		});
	}
	return undefined;
}

function scanSessionFileFull(path) {
	const sourcePath = resolve(path);
	const fd = openSync(sourcePath, "r");
	try {
		const fstat = fstatSync(fd);
		const parentById = new Map();
		let lastEntryId = null;
		let header = null;
		let sessionName;
		let binding;
		let invalidLines = 0;
		const rawUnits = [];
		const placeholder = { sourcePath, sessionId: "", projectCwd: "", sessionName: undefined, active: false };

		const result = streamLinesFromFd(fd, 0, fstat.size, {
			fastSkipNonIndexedMessage: true,
			onFastSkippedMessage: ({ id, parentId }) => {
				parentById.set(id, parentId);
				lastEntryId = id;
			},
			onInvalidLine: () => {
				invalidLines += 1;
			},
			onLine: (lineBuf) => {
				let entry;
				try {
					entry = JSON.parse(lineBuf.toString("utf8"));
				} catch {
					invalidLines += 1;
					return;
				}
				if (!entry || typeof entry !== "object") return;
				if (entry.type === "session") {
					if (!header) header = entry;
					return;
				}
				if (!entry.id) return;
				parentById.set(entry.id, entry.parentId ?? null);
				lastEntryId = entry.id;
				if (entry.type === "session_info" && typeof entry.name === "string") {
					sessionName = entry.name;
					return;
				}
				if (entry.type === "custom" && entry.customType === "research-runtime-branch") {
					binding = entry.data;
					return;
				}
				const unit = buildSessionUnitFromEntry(entry, placeholder);
				if (unit) rawUnits.push({ rawId: entry.id, unit });
			},
		});

		const active = new Set();
		let cursor = lastEntryId;
		while (cursor !== null && cursor !== undefined && !active.has(cursor)) {
			active.add(cursor);
			const parent = parentById.get(cursor);
			cursor = parent && parentById.has(parent) ? parent : null;
		}

		const sessionId = scalar(header?.id, 200) || sourcePath.split("/").at(-1)?.replace(/\.jsonl$/, "") || "unknown";
		const projectCwd = scalar(header?.cwd, 4_000);
		const units = deduplicateUnits(
			rawUnits.map(({ rawId, unit }) => {
				unit.sessionId = sessionId;
				unit.projectCwd = projectCwd;
				unit.sessionName = sessionName;
				unit.activeBranch = active.has(rawId) ? 1 : 0;
				if (binding) {
					unit.projectKey = binding.projectKey;
					unit.branchId = binding.branchId ?? null;
					unit.generation = binding.generation ?? 0;
				}
				return unit;
			}),
		);

		const canTailIndex = result.endedWithNewline && (lastEntryId === null || typeof lastEntryId === "string");
		const indexedByteOffset = canTailIndex ? result.endPos : 0;
		const boundaryHash = indexedByteOffset > 0 ? readBoundaryHash(fd, indexedByteOffset) : null;
		const tailState = indexedByteOffset > 0 && boundaryHash
			? {
				lastEntryId: typeof lastEntryId === "string" ? lastEntryId : null,
				sessionId,
				projectCwd,
				sessionName: sessionName ?? null,
				hasSessionName: sessionName !== undefined,
				binding: binding ? {
					projectKey: binding.projectKey,
					branchId: binding.branchId ?? null,
					generation: binding.generation ?? 0,
				} : null,
				boundaryHash,
			}
			: null;

		return {
			units,
			invalidLines,
			sessionId,
			projectCwd,
			fileStat: fstat,
			indexedByteOffset,
			tailState,
		};
	} finally {
		closeSync(fd);
	}
}

function scanSessionFileTail(path, priorOffset, priorTailState, inheritedScopeHash) {
	if (!priorTailState || !priorOffset || priorOffset <= 0) return null;
	if ((priorTailState.inheritedScopeHash ?? null) !== (inheritedScopeHash ?? null)) return null;
	const sourcePath = resolve(path);
	const fd = openSync(sourcePath, "r");
	try {
		const fstat = fstatSync(fd);
		if (fstat.size < priorOffset) return null;
		const currentBoundaryHash = readBoundaryHash(fd, priorOffset);
		if (!currentBoundaryHash || currentBoundaryHash !== priorTailState.boundaryHash) return null;
		if (fstat.size === priorOffset) {
			return {
				tailOnly: true,
				units: [],
				invalidLines: 0,
				sessionId: priorTailState.sessionId,
				projectCwd: priorTailState.projectCwd,
				fileStat: fstat,
				indexedByteOffset: priorOffset,
				tailState: priorTailState,
			};
		}

		let expectedParentId = priorTailState.lastEntryId ?? null;
		const seenTailIds = new Set();
		const tailUnits = [];
		let invalidLines = 0;
		let fallback = false;
		const unitCtx = {
			sourcePath,
			sessionId: priorTailState.sessionId,
			projectCwd: priorTailState.projectCwd,
			sessionName: priorTailState.hasSessionName ? priorTailState.sessionName : undefined,
			active: true,
		};

		const result = streamLinesFromFd(fd, priorOffset, fstat.size, {
			fastSkipNonIndexedMessage: true,
			onFastSkippedMessage: ({ id, parentId }) => {
				if (seenTailIds.has(id) || (parentId ?? null) !== expectedParentId) {
					fallback = true;
					return false;
				}
				seenTailIds.add(id);
				expectedParentId = id;
			},
			onInvalidLine: () => {
				invalidLines += 1;
			},
			onLine: (lineBuf) => {
				let entry;
				try {
					entry = JSON.parse(lineBuf.toString("utf8"));
				} catch {
					invalidLines += 1;
					return;
				}
				if (!entry || typeof entry !== "object") return;
				if (
					entry.type === "session"
					|| entry.type === "session_info"
					|| (entry.type === "custom" && entry.customType === "research-runtime-branch")
				) {
					fallback = true;
					return false;
				}
				if (!entry.id) return;
				if (typeof entry.id !== "string" || seenTailIds.has(entry.id)) {
					fallback = true;
					return false;
				}
				const entryParent = typeof entry.parentId === "string" ? entry.parentId : null;
				if (entryParent !== expectedParentId) {
					fallback = true;
					return false;
				}
				seenTailIds.add(entry.id);
				expectedParentId = entry.id;
				const unit = buildSessionUnitFromEntry(entry, unitCtx);
				if (unit) {
					if (priorTailState.binding) {
						unit.projectKey = priorTailState.binding.projectKey;
						unit.branchId = priorTailState.binding.branchId ?? null;
						unit.generation = priorTailState.binding.generation ?? 0;
					}
					tailUnits.push(unit);
				}
			},
		});

		if (fallback || result.aborted || !result.endedWithNewline) return null;

		const newBoundaryHash = readBoundaryHash(fd, result.endPos);
		if (!newBoundaryHash) return null;

		return {
			tailOnly: true,
			units: tailUnits,
			invalidLines,
			sessionId: priorTailState.sessionId,
			projectCwd: priorTailState.projectCwd,
			fileStat: fstat,
			indexedByteOffset: result.endPos,
			tailState: {
				...priorTailState,
				lastEntryId: expectedParentId,
				boundaryHash: newBoundaryHash,
			},
		};
	} finally {
		closeSync(fd);
	}
}

export function extractSessionUnits(path) {
	const { units, invalidLines, sessionId, projectCwd } = scanSessionFileFull(path);
	return { units, invalidLines, sessionId, projectCwd };
}

export function extractExperimentLedgerUnits(path) {
	const sourcePath = resolve(path);
	const projectCwd = dirname(dirname(dirname(sourcePath)));
	const units = [];
	let invalidLines = 0;
	const fd = openSync(sourcePath, "r");
	try {
		const fstat = fstatSync(fd);
		streamLinesFromFd(fd, 0, fstat.size, {
			onInvalidLine: () => {
				invalidLines += 1;
			},
			onLine: (lineBuf) => {
				let record;
				try {
					record = JSON.parse(lineBuf.toString("utf8"));
				} catch {
					invalidLines += 1;
					return;
				}
				if (!record || typeof record.id !== "string") return;
				const unit = makeUnit({
					sourcePath,
					sourceKind: "experiment-ledger",
					sessionId: scalar(record.sessionId, 200) || "ledger",
					projectCwd,
					sessionName: "experiment ledger",
					entry: {
						id: record.id,
						parentId: null,
						timestamp: record.timestamp,
					},
					kind: "experiment",
					text: experimentText(record),
					active: true,
				});
				if (unit) units.push(unit);
			},
		});
	} finally {
		closeSync(fd);
	}
	return { units: deduplicateUnits(units), invalidLines };
}

export function openMemoryIndex(dbPath) {
	const db = new DatabaseSync(dbPath);
	db.exec("PRAGMA busy_timeout=5000;");
	const pageCount = Number(db.prepare("PRAGMA page_count").get()?.page_count ?? 0);
	if (pageCount === 0) {
		db.exec("PRAGMA auto_vacuum=INCREMENTAL;");
	}
	db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
	db.exec(`
		CREATE TABLE IF NOT EXISTS memory_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS memory_session_scopes (path TEXT PRIMARY KEY, scope TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS memory_sources (
			path TEXT PRIMARY KEY,
			source_kind TEXT NOT NULL,
			size INTEGER NOT NULL,
			mtime_ms INTEGER NOT NULL,
			extractor_version TEXT NOT NULL,
			indexed_at TEXT NOT NULL,
			invalid_lines INTEGER NOT NULL DEFAULT 0,
			indexed_byte_offset INTEGER NOT NULL DEFAULT 0,
			tail_state TEXT
		);
		CREATE TABLE IF NOT EXISTS memory_units (
			id INTEGER PRIMARY KEY,
			source_path TEXT NOT NULL,
			source_kind TEXT NOT NULL,
			session_id TEXT NOT NULL,
			project_cwd TEXT NOT NULL,
			project_key TEXT,
			branch_id TEXT,
			generation INTEGER NOT NULL DEFAULT 0,
			session_name TEXT,
			entry_id TEXT NOT NULL,
			parent_id TEXT,
			timestamp TEXT,
			kind TEXT NOT NULL,
			role TEXT,
			active_branch INTEGER NOT NULL,
			text TEXT NOT NULL,
			content_hash TEXT NOT NULL,
			UNIQUE(source_path, entry_id, kind)
		);
		CREATE INDEX IF NOT EXISTS memory_units_session_entry ON memory_units(session_id, entry_id);
		CREATE INDEX IF NOT EXISTS memory_units_project_time ON memory_units(project_cwd, timestamp);
		CREATE VIRTUAL TABLE IF NOT EXISTS memory_units_fts USING fts5(
			text,
			content='memory_units',
			content_rowid='id',
			tokenize='trigram'
		);
		CREATE TRIGGER IF NOT EXISTS memory_units_ai AFTER INSERT ON memory_units BEGIN
			INSERT INTO memory_units_fts(rowid, text) VALUES (new.id, new.text);
		END;
		CREATE TRIGGER IF NOT EXISTS memory_units_ad AFTER DELETE ON memory_units BEGIN
			INSERT INTO memory_units_fts(memory_units_fts, rowid, text) VALUES ('delete', old.id, old.text);
		END;
		CREATE TRIGGER IF NOT EXISTS memory_units_au AFTER UPDATE OF text ON memory_units BEGIN
			INSERT INTO memory_units_fts(memory_units_fts, rowid, text) VALUES ('delete', old.id, old.text);
			INSERT INTO memory_units_fts(rowid, text) VALUES (new.id, new.text);
		END;
	`);

	const sourceColumns = new Set(db.prepare("PRAGMA table_info(memory_sources)").all().map(column => column.name));
	if (!sourceColumns.has("indexed_byte_offset")) {
		db.exec("ALTER TABLE memory_sources ADD COLUMN indexed_byte_offset INTEGER NOT NULL DEFAULT 0");
	}
	if (!sourceColumns.has("tail_state")) {
		db.exec("ALTER TABLE memory_sources ADD COLUMN tail_state TEXT");
	}

	const columns = new Set(db.prepare("PRAGMA table_info(memory_units)").all().map(column => column.name));
	if (!columns.has("project_key")) db.exec("ALTER TABLE memory_units ADD COLUMN project_key TEXT");
	if (!columns.has("branch_id")) db.exec("ALTER TABLE memory_units ADD COLUMN branch_id TEXT");
	if (!columns.has("generation")) db.exec("ALTER TABLE memory_units ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
	db.exec("CREATE INDEX IF NOT EXISTS memory_units_branch_time ON memory_units(project_key, branch_id, timestamp)");

	const updateTriggerSql = db
		.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'memory_units_au'")
		.get()?.sql;
	if (updateTriggerSql && !/AFTER\s+UPDATE\s+OF\s+text\b/i.test(updateTriggerSql)) {
		db.exec(`
			DROP TRIGGER IF EXISTS memory_units_au;
			CREATE TRIGGER memory_units_au AFTER UPDATE OF text ON memory_units BEGIN
				INSERT INTO memory_units_fts(memory_units_fts, rowid, text) VALUES ('delete', old.id, old.text);
				INSERT INTO memory_units_fts(rowid, text) VALUES (new.id, new.text);
			END;
		`);
	}

	const version = db.prepare("SELECT value FROM memory_meta WHERE key = 'extractor_version'").get()?.value;
	if (version !== MEMORY_EXTRACTOR_VERSION) {
		db.exec("BEGIN IMMEDIATE; DELETE FROM memory_units; DELETE FROM memory_sources; DELETE FROM memory_meta WHERE key LIKE 'ledger_watermark:%';");
		db.prepare("INSERT OR REPLACE INTO memory_meta(key, value) VALUES ('extractor_version', ?)").run(
			MEMORY_EXTRACTOR_VERSION,
		);
		db.prepare("INSERT OR REPLACE INTO memory_meta(key, value) VALUES ('schema_version', ?)").run(
			String(MEMORY_SCHEMA_VERSION),
		);
		db.exec("COMMIT;");
	}
	return db;
}

function sourceFiles(sessionDir, experimentLedgerPaths = []) {
	const files = [];
	if (existsSync(sessionDir)) {
		for (const name of readdirSync(sessionDir)) {
			if (name.endsWith(".jsonl")) files.push({ path: resolve(join(sessionDir, name)), kind: "session" });
		}
	}
	for (const ledgerPath of experimentLedgerPaths) {
		if (existsSync(ledgerPath)) files.push({ path: resolve(ledgerPath), kind: "experiment-ledger" });
	}
	return files;
}

function unitDbValues(unit) {
	return {
		sourceKind: unit.sourceKind,
		sessionId: unit.sessionId,
		projectCwd: unit.projectCwd,
		sessionName: unit.sessionName ?? null,
		entryId: unit.entryId,
		parentId: unit.parentId ?? null,
		timestamp: unit.timestamp || null,
		kind: unit.kind,
		role: unit.role ?? null,
		activeBranch: unit.activeBranch,
		text: unit.text,
		contentHash: unit.contentHash,
		projectKey: unit.projectKey ?? null,
		branchId: unit.branchId ?? null,
		generation: unit.generation ?? 0,
	};
}

function unitMetadataChanged(prev, next) {
	return (
		prev.source_kind !== next.sourceKind
		|| prev.session_id !== next.sessionId
		|| prev.project_cwd !== next.projectCwd
		|| (prev.session_name ?? null) !== next.sessionName
		|| (prev.parent_id ?? null) !== next.parentId
		|| (prev.timestamp ?? null) !== next.timestamp
		|| (prev.role ?? null) !== next.role
		|| Number(prev.active_branch) !== next.activeBranch
		|| (prev.project_key ?? null) !== next.projectKey
		|| (prev.branch_id ?? null) !== next.branchId
		|| Number(prev.generation ?? 0) !== next.generation
	);
}

function prepareSyncStatements(db) {
	return {
		selectUnits: db.prepare(`
			SELECT id, source_kind, session_id, project_cwd, session_name, entry_id, parent_id,
				timestamp, kind, role, active_branch, content_hash, project_key, branch_id, generation
			FROM memory_units WHERE source_path = ? ORDER BY id ASC
		`),
		hasUnitKey: db.prepare("SELECT 1 FROM memory_units WHERE source_path = ? AND entry_id = ? AND kind = ?"),
		deleteBySource: db.prepare("DELETE FROM memory_units WHERE source_path = ?"),
		deleteById: db.prepare("DELETE FROM memory_units WHERE id = ?"),
		insertUnit: db.prepare(`
			INSERT INTO memory_units(
				source_path, source_kind, session_id, project_cwd, session_name, entry_id, parent_id,
				timestamp, kind, role, active_branch, text, content_hash, project_key, branch_id, generation
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
		updateUnitFull: db.prepare(`
			UPDATE memory_units SET
				source_kind = ?, session_id = ?, project_cwd = ?, session_name = ?, parent_id = ?,
				timestamp = ?, role = ?, active_branch = ?, text = ?, content_hash = ?,
				project_key = ?, branch_id = ?, generation = ?
			WHERE id = ?
		`),
		updateUnitMeta: db.prepare(`
			UPDATE memory_units SET
				source_kind = ?, session_id = ?, project_cwd = ?, session_name = ?, parent_id = ?,
				timestamp = ?, role = ?, active_branch = ?,
				project_key = ?, branch_id = ?, generation = ?
			WHERE id = ?
		`),
		upsertSource: db.prepare(`
			INSERT OR REPLACE INTO memory_sources(
				path, source_kind, size, mtime_ms, extractor_version, indexed_at, invalid_lines,
				indexed_byte_offset, tail_state
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`),
	};
}

function replaceSource(
	db,
	source,
	stat,
	extracted,
	{ manageTransaction = true, stmts = prepareSyncStatements(db), indexedByteOffset = 0, tailStateJson = null } = {},
) {
	const units = deduplicateUnits(extracted.units);
	let mutatedRows = 0;
	if (manageTransaction) db.exec("BEGIN IMMEDIATE;");
	try {
		const existingRows = stmts.selectUnits.all(source.path);
		const existingByKey = new Map();
		for (const row of existingRows) existingByKey.set(`${row.entry_id}\u0000${row.kind}`, row);

		let lastKeptId = -1;
		let sawNew = false;
		let orderPreserved = existingRows.length > 0;
		for (const unit of units) {
			const prev = existingByKey.get(`${unit.entryId}\u0000${unit.kind}`);
			if (prev) {
				if (sawNew || prev.id <= lastKeptId) {
					orderPreserved = false;
					break;
				}
				lastKeptId = prev.id;
			} else {
				sawNew = true;
			}
		}

		if (!orderPreserved) {
			if (existingRows.length > 0) {
				stmts.deleteBySource.run(source.path);
				mutatedRows += existingRows.length;
			}
			for (const unit of units) {
				const v = unitDbValues(unit);
				stmts.insertUnit.run(
					unit.sourcePath,
					v.sourceKind,
					v.sessionId,
					v.projectCwd,
					v.sessionName,
					v.entryId,
					v.parentId,
					v.timestamp,
					v.kind,
					v.role,
					v.activeBranch,
					v.text,
					v.contentHash,
					v.projectKey,
					v.branchId,
					v.generation,
				);
				mutatedRows += 1;
			}
		} else {
			const nextKeys = new Set(units.map((unit) => `${unit.entryId}\u0000${unit.kind}`));
			for (const row of existingRows) {
				if (!nextKeys.has(`${row.entry_id}\u0000${row.kind}`)) {
					stmts.deleteById.run(row.id);
					mutatedRows += 1;
				}
			}
			for (const unit of units) {
				const v = unitDbValues(unit);
				const prev = existingByKey.get(`${unit.entryId}\u0000${unit.kind}`);
				if (!prev) {
					stmts.insertUnit.run(
						unit.sourcePath,
						v.sourceKind,
						v.sessionId,
						v.projectCwd,
						v.sessionName,
						v.entryId,
						v.parentId,
						v.timestamp,
						v.kind,
						v.role,
						v.activeBranch,
						v.text,
						v.contentHash,
						v.projectKey,
						v.branchId,
						v.generation,
					);
					mutatedRows += 1;
				} else if (prev.content_hash !== v.contentHash) {
					stmts.updateUnitFull.run(
						v.sourceKind,
						v.sessionId,
						v.projectCwd,
						v.sessionName,
						v.parentId,
						v.timestamp,
						v.role,
						v.activeBranch,
						v.text,
						v.contentHash,
						v.projectKey,
						v.branchId,
						v.generation,
						prev.id,
					);
					mutatedRows += 1;
				} else if (unitMetadataChanged(prev, v)) {
					// Updating metadata only leaves `text` untouched so memory_units_au skips FTS5.
					stmts.updateUnitMeta.run(
						v.sourceKind,
						v.sessionId,
						v.projectCwd,
						v.sessionName,
						v.parentId,
						v.timestamp,
						v.role,
						v.activeBranch,
						v.projectKey,
						v.branchId,
						v.generation,
						prev.id,
					);
				}
			}
		}
		stmts.upsertSource.run(
			source.path,
			source.kind,
			stat.size,
			Math.trunc(stat.mtimeMs),
			MEMORY_EXTRACTOR_VERSION,
			new Date().toISOString(),
			extracted.invalidLines,
			indexedByteOffset,
			tailStateJson,
		);
		if (manageTransaction) db.exec("COMMIT;");
		return { mutatedRows, unitCount: units.length };
	} catch (error) {
		if (manageTransaction) {
			try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
		}
		throw error;
	}
}

function appendTailSource(stmts, source, stat, extracted, prior, { indexedByteOffset, tailStateJson }) {
	const units = deduplicateUnits(extracted.units);
	for (const unit of units) {
		if (stmts.hasUnitKey.get(source.path, unit.entryId, unit.kind)) {
			return { fallback: true, mutatedRows: 0, unitCount: 0 };
		}
	}
	for (const unit of units) {
		const v = unitDbValues(unit);
		stmts.insertUnit.run(
			unit.sourcePath,
			v.sourceKind,
			v.sessionId,
			v.projectCwd,
			v.sessionName,
			v.entryId,
			v.parentId,
			v.timestamp,
			v.kind,
			v.role,
			v.activeBranch,
			v.text,
			v.contentHash,
			v.projectKey,
			v.branchId,
			v.generation,
		);
	}
	stmts.upsertSource.run(
		source.path,
		source.kind,
		stat.size,
		Math.trunc(stat.mtimeMs),
		MEMORY_EXTRACTOR_VERSION,
		new Date().toISOString(),
		Number(prior?.invalid_lines ?? 0) + extracted.invalidLines,
		indexedByteOffset,
		tailStateJson,
	);
	return { fallback: false, mutatedRows: units.length, unitCount: units.length };
}

export function isMemorySourceFresh(db, sourcePath) {
	try {
		const prior = db
			.prepare("SELECT source_kind, size, mtime_ms, extractor_version FROM memory_sources WHERE path = ?")
			.get(sourcePath);
		if (!prior || prior.extractor_version !== MEMORY_EXTRACTOR_VERSION) return false;
		const fileStat = statSync(sourcePath);
		let expectedMtimeMs = fileStat.mtimeMs;
		if (prior.source_kind === "session") {
			const scopeRow = db.prepare("SELECT scope FROM memory_session_scopes WHERE path = ?").get(sourcePath);
			if (scopeRow?.scope) {
				expectedMtimeMs += Number.parseInt(sha256(JSON.stringify(JSON.parse(scopeRow.scope))).slice(0, 8), 16);
			}
		}
		return Number(prior.size) === fileStat.size && Number(prior.mtime_ms) === Math.trunc(expectedMtimeMs);
	} catch {
		return false;
	}
}

function parseTailState(raw) {
	if (typeof raw !== "string" || !raw) return null;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function applySourceScopes(units, source, inheritedScope, extractedSessionId) {
	if (inheritedScope && extractedSessionId === inheritedScope.sessionId) {
		for (const unit of units) {
			if (!unit.branchId || unit.branchId === inheritedScope.branchId) Object.assign(unit, inheritedScope);
		}
	}
	if (source.projectKey) {
		for (const unit of units) {
			unit.projectKey = source.projectKey;
			unit.branchId = source.branchId ?? null;
			unit.generation = source.generation ?? 0;
		}
	}
}

export function syncMemoryIndex(
	db,
	{ sessionDir, experimentLedgerPaths = [], recordSources = [], sessionScopes = {}, skipRecordPrune = false },
) {
	const storeScope = db.prepare("INSERT INTO memory_session_scopes(path, scope) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET scope=excluded.scope WHERE scope != excluded.scope");
	for (const [path, scope] of Object.entries(sessionScopes)) storeScope.run(path, JSON.stringify(scope));
	const inheritedScopes = new Map(db.prepare("SELECT path, scope FROM memory_session_scopes").all().map(row => [row.path, JSON.parse(row.scope)]));
	const priorSources = new Map(
		db
			.prepare("SELECT path, size, mtime_ms, extractor_version, invalid_lines, indexed_byte_offset, tail_state FROM memory_sources")
			.all()
			.map((row) => [row.path, row]),
	);
	const files = [...sourceFiles(sessionDir, experimentLedgerPaths), ...recordSources.filter((source) => source.text !== undefined || existsSync(source.path))];
	const liveSessions = new Set();
	const livePaths = new Set();
	let rebuiltSources = 0;
	let indexedUnits = 0;
	let invalidLines = 0;
	let mutatedRows = 0;
	let stmts = null;
	let inTx = false;
	let txBuilds = 0;
	const beginTx = () => {
		if (!inTx) {
			db.exec("BEGIN IMMEDIATE;");
			inTx = true;
			txBuilds = 0;
		}
	};
	const commitTx = () => {
		if (inTx) {
			db.exec("COMMIT;");
			inTx = false;
			txBuilds = 0;
		}
	};
	try {
		for (const source of files) {
			let stat;
			if (source.text !== undefined) {
				stat = {
					size: source.text.length,
					mtimeMs: Number.parseInt(sha256(JSON.stringify([source.text, source.projectKey, source.branchId, source.generation])).slice(0, 12), 16),
				};
				livePaths.add(source.path);
			} else {
				try {
					const rawStat = statSync(source.path);
					stat = { size: rawStat.size, mtimeMs: rawStat.mtimeMs };
				} catch (error) {
					if (error?.code === "ENOENT") continue;
					throw error;
				}
				livePaths.add(source.path);
				if (source.kind === "session") liveSessions.add(source.path);
			}
			// Session files are scanned globally. A sibling workspace must retain the
			// migration provenance learned from the workspace that owns the history.
			const inheritedScope = source.kind === "session" ? inheritedScopes.get(source.path) : null;
			const inheritedScopeHash = inheritedScope ? sha256(JSON.stringify(inheritedScope)) : null;
			const scopeMtimeOffset = inheritedScopeHash ? Number.parseInt(inheritedScopeHash.slice(0, 8), 16) : 0;
			if (scopeMtimeOffset) stat.mtimeMs += scopeMtimeOffset;
			const prior = priorSources.get(source.path);
			if (
				prior &&
				Number(prior.size) === stat.size &&
				Number(prior.mtime_ms) === Math.trunc(stat.mtimeMs) &&
				prior.extractor_version === MEMORY_EXTRACTOR_VERSION
			) {
				continue;
			}

			let extracted = null;
			try {
				if (source.kind === "session") {
					const priorOffset = Number(prior?.indexed_byte_offset ?? 0);
					const priorTailState = prior?.extractor_version === MEMORY_EXTRACTOR_VERSION ? parseTailState(prior.tail_state) : null;
					if (priorOffset > 0 && priorTailState && stat.size >= priorOffset) {
						extracted = scanSessionFileTail(source.path, priorOffset, priorTailState, inheritedScopeHash);
					}
					if (!extracted) {
						extracted = scanSessionFileFull(source.path);
					}
					if (extracted.fileStat) {
						stat = { size: extracted.fileStat.size, mtimeMs: extracted.fileStat.mtimeMs + scopeMtimeOffset };
					}
				} else if (source.kind === "experiment-ledger") {
					extracted = extractExperimentLedgerUnits(source.path);
				} else {
					extracted = {
						invalidLines: 0,
						units: [makeUnit({
							sourcePath: source.path,
							sourceKind: source.kind,
							sessionId: source.sessionId,
							projectCwd: source.cwd,
							sessionName: source.label,
							entry: { id: source.id, timestamp: source.timestamp },
							kind: source.kind,
							active: true,
							text: source.text ?? (source.format === "activity"
								? extractActivityText(source.path)
								: JSON.stringify(JSON.parse(readFileSync(source.path, "utf8")), null, 2)),
						})].filter(Boolean),
					};
				}
			} catch (error) {
				if (error?.code === "ENOENT") {
					livePaths.delete(source.path);
					liveSessions.delete(source.path);
					continue;
				}
				throw error;
			}

			applySourceScopes(extracted.units, source, inheritedScope, extracted.sessionId);
			stmts ??= prepareSyncStatements(db);
			beginTx();

			let outcome;
			if (extracted.tailOnly) {
				const tailStateJson = extracted.tailState
					? JSON.stringify({ ...extracted.tailState, inheritedScopeHash })
					: null;
				outcome = appendTailSource(stmts, source, stat, extracted, prior, {
					indexedByteOffset: extracted.indexedByteOffset ?? 0,
					tailStateJson,
				});
				if (outcome.fallback) {
					let full;
					try {
						full = scanSessionFileFull(source.path);
					} catch (error) {
						if (error?.code === "ENOENT") {
							livePaths.delete(source.path);
							liveSessions.delete(source.path);
							continue;
						}
						throw error;
					}
					if (full.fileStat) {
						stat = { size: full.fileStat.size, mtimeMs: full.fileStat.mtimeMs + scopeMtimeOffset };
					}
					applySourceScopes(full.units, source, inheritedScope, full.sessionId);
					const fullTailStateJson = full.tailState
						? JSON.stringify({ ...full.tailState, inheritedScopeHash })
						: null;
					extracted = full;
					outcome = replaceSource(db, source, stat, full, {
						manageTransaction: false,
						stmts,
						indexedByteOffset: full.indexedByteOffset ?? 0,
						tailStateJson: fullTailStateJson,
					});
				}
			} else {
				const tailStateJson = extracted.tailState
					? JSON.stringify({ ...extracted.tailState, inheritedScopeHash })
					: null;
				outcome = replaceSource(db, source, stat, extracted, {
					manageTransaction: false,
					stmts,
					indexedByteOffset: extracted.indexedByteOffset ?? 0,
					tailStateJson,
				});
			}

			rebuiltSources += 1;
			indexedUnits += outcome.unitCount;
			mutatedRows += outcome.mutatedRows;
			invalidLines += extracted.invalidLines;
			txBuilds += 1;
			if (txBuilds >= 200) commitTx();
		}
		commitTx();
	} catch (error) {
		if (inTx) {
			try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
		}
		throw error;
	}

	const sessionPrefix = `${resolve(sessionDir)}/`;
	const stalePaths = [];
	const staleSessions = db
		.prepare("SELECT path FROM memory_sources WHERE source_kind = 'session' AND substr(path, 1, ?) = ?")
		.all(sessionPrefix.length, sessionPrefix);
	for (const row of staleSessions) {
		if (!liveSessions.has(row.path)) stalePaths.push(row.path);
	}

	if (!skipRecordPrune) {
		const fileBackedSources = db
			.prepare("SELECT path FROM memory_sources WHERE source_kind IN ('job-result', 'experiment-ledger')")
			.all();
		for (const row of fileBackedSources) {
			if (livePaths.has(row.path)) continue;
			const backingPath = row.path.split("#", 1)[0];
			try {
				statSync(backingPath);
			} catch (error) {
				if (error?.code === "ENOENT") stalePaths.push(row.path);
			}
		}
	}

	if (stalePaths.length) {
		const deleteUnitsBySource = db.prepare("DELETE FROM memory_units WHERE source_path = ?");
		const deleteSourceByPath = db.prepare("DELETE FROM memory_sources WHERE path = ?");
		db.exec("BEGIN IMMEDIATE;");
		try {
			for (const path of stalePaths) {
				mutatedRows += Number(deleteUnitsBySource.run(path).changes ?? 0);
				deleteSourceByPath.run(path);
			}
			db.exec("COMMIT;");
		} catch (error) {
			try { db.exec("ROLLBACK;"); } catch { /* ignore */ }
			throw error;
		}
	}

	if (mutatedRows >= MAINTENANCE_ROW_THRESHOLD || stalePaths.length >= 5) {
		try {
			db.exec("INSERT INTO memory_units_fts(memory_units_fts, rank) VALUES('merge', -8);");
			db.exec("PRAGMA incremental_vacuum(64);");
			db.exec("PRAGMA wal_checkpoint(PASSIVE);");
		} catch {
			// Best-effort index maintenance must not fail an already-committed sync.
		}
	}

	return { scannedSources: files.length, rebuiltSources, indexedUnits, invalidLines, prunedSources: stalePaths.length };
}

function queryTokens(query) {
	return query.match(/[\p{L}\p{N}_./:-]+/gu) ?? [];
}

function codePointLength(value) {
	return [...value].length;
}

function quoteFts(value) {
	return `"${value.replaceAll('"', '""')}"`;
}

function buildFilters(options, alias = "u") {
	const clauses = [];
	const params = [];
	if (options.scope !== "all" && options.currentProjectKey && (options.currentBranchId || options.scope === "project")) {
		clauses.push(`${alias}.project_key = ?`);
		params.push(options.currentProjectKey);
		if (options.scope !== "project") {
			clauses.push(`${alias}.branch_id = ?`);
			params.push(options.currentBranchId);
			clauses.push(`${alias}.generation = ?`); params.push(options.currentGeneration ?? 0);
		}
	} else if (options.scope !== "all") {
		clauses.push(`${alias}.branch_id IS NULL`);
		const projectRoot = resolve(options.currentProjectRoot || options.currentCwd);
		const projectPrefix = `${projectRoot}/`;
		clauses.push(`(${alias}.project_cwd = ? OR substr(${alias}.project_cwd, 1, ?) = ?)`);
		params.push(projectRoot, projectPrefix.length, projectPrefix);
	}
	if (!options.includeAbandonedBranches) clauses.push(`${alias}.active_branch = 1`);
	if (!options.includeCurrentSession && options.currentSessionId) {
		clauses.push(`${alias}.session_id <> ?`);
		params.push(options.currentSessionId);
	}
	if (options.kinds?.length) {
		clauses.push(`${alias}.kind IN (${options.kinds.map(() => "?").join(", ")})`);
		params.push(...options.kinds);
	}
	if (options.after) {
		clauses.push(`${alias}.timestamp >= ?`);
		params.push(options.after);
	}
	if (options.before) {
		clauses.push(`${alias}.timestamp <= ?`);
		params.push(options.before);
	}
	return { sql: clauses.length ? ` AND ${clauses.join(" AND ")}` : "", params };
}

function candidateKey(row) {
	return `${row.source_path}\u0000${row.entry_id}\u0000${row.kind}`;
}

function snippetFor(text, query, tokens, maxChars = 420) {
	const needles = [query, ...tokens].map((value) => value.toLocaleLowerCase()).filter(Boolean);
	const segments = (String(text).match(/[^.!?。！？\n]+[.!?。！？]?/g) ?? [])
		.map((segment) => segment.replace(/\s+/g, " ").trim())
		.filter(Boolean);
	if (!segments.length) return "No readable text segment is available. Read the exact entry for details.";
	let index = segments.findIndex((segment) => needles.some((needle) => segment.toLocaleLowerCase().includes(needle)));
	if (index < 0) index = 0;
	const match = segments[index];
	if (match.length > maxChars) {
		return `The matching complete text segment is ${match.length} characters. Read the exact entry; no partial segment was returned.`;
	}
	const selected = [match];
	let used = match.length;
	for (let distance = 1; distance < segments.length; distance++) {
		for (const candidateIndex of [index - distance, index + distance]) {
			if (candidateIndex < 0 || candidateIndex >= segments.length) continue;
			const candidate = segments[candidateIndex];
			if (used + 1 + candidate.length > maxChars) continue;
			if (candidateIndex < index) selected.unshift(candidate);
			else selected.push(candidate);
			used += 1 + candidate.length;
		}
	}
	return selected.join(" ");
}

function reliability(kind) {
	if (kind === "experiment") return "recorded-evidence";
	if (kind === "checkpoint" || kind === "transition") return "recorded-state";
	if (kind === "user") return "user-statement";
	if (kind === "compaction" || kind === "branch_summary") return "derived-summary";
	return "assistant-synthesis";
}

export function searchMemory(db, options) {
	const query = scalar(options.query, 500);
	if (!query) throw new Error("query must not be empty");
	const limit = Math.max(1, Math.min(Number(options.limit) || DEFAULT_RESULT_LIMIT, 20));
	const tokens = queryTokens(query);
	const ftsTerms = [...new Set(tokens.filter((token) => codePointLength(token) >= 3))].slice(0, 12);
	const shortTerms = [...new Set(tokens.filter((token) => codePointLength(token) < 3))].slice(0, 6);
	const candidates = new Map();
	const filters = buildFilters(options);

	if (ftsTerms.length) {
		const expression = ftsTerms.map(quoteFts).join(" OR ");
		const rows = db
			.prepare(`
				SELECT u.*, bm25(memory_units_fts) AS fts_rank
				FROM memory_units_fts
				JOIN memory_units u ON u.id = memory_units_fts.rowid
				WHERE memory_units_fts MATCH ?${filters.sql}
				ORDER BY bm25(memory_units_fts)
				LIMIT 200
			`)
			.all(expression, ...filters.params);
		for (const row of rows) candidates.set(candidateKey(row), row);
	}

	if (shortTerms.length && (!ftsTerms.length || !candidates.size)) {
		const shortClauses = shortTerms.map(() => "instr(lower(u.text), lower(?)) > 0").join(" OR ");
		const rows = db
			.prepare(`
				SELECT u.*, 0 AS fts_rank FROM memory_units u
				WHERE (${shortClauses})${filters.sql}
				ORDER BY u.timestamp DESC
				LIMIT 200
			`)
			.all(...shortTerms, ...filters.params);
		for (const row of rows) candidates.set(candidateKey(row), row);
	}

	if (!candidates.size) {
		const rows = db
			.prepare(`
				SELECT u.*, 0 AS fts_rank FROM memory_units u
				WHERE instr(lower(u.text), lower(?)) > 0${filters.sql}
				ORDER BY u.timestamp DESC
				LIMIT 100
			`)
			.all(query, ...filters.params);
		for (const row of rows) candidates.set(candidateKey(row), row);
	}

	const queryLower = query.toLocaleLowerCase();
	const tokenLowers = tokens.map((token) => token.toLocaleLowerCase());
	const kindWeights = {
		experiment: 45,
		transition: 40,
		checkpoint: 28,
		user: 18,
		side: 8,
		assistant: 8,
		compaction: 4,
		branch_summary: 2,
	};
	const scored = [...candidates.values()].map((row) => {
		const lower = row.text.toLocaleLowerCase();
		const coverage = tokenLowers.filter((token) => lower.includes(token)).length;
		const exact = lower.includes(queryLower) ? 60 : 0;
		const branchBoost = row.active_branch ? 8 : 0;
		const rankBoost = Number.isFinite(Number(row.fts_rank)) ? Math.max(-20, -Number(row.fts_rank)) : 0;
		const score = exact + coverage * 12 + (kindWeights[row.kind] ?? 0) + branchBoost + rankBoost;
		return { row, score };
	});
	scored.sort((a, b) => b.score - a.score || String(b.row.timestamp).localeCompare(String(a.row.timestamp)));

	const seenHashes = new Set();
	const results = [];
	for (const { row, score } of scored) {
		if (seenHashes.has(row.content_hash)) continue;
		seenHashes.add(row.content_hash);
		results.push({
			ref: memoryRef(row.project_cwd, row.session_id, row.entry_id, row.project_key, row.branch_id),
			projectKey: row.project_key || memoryProjectKey(row.project_cwd),
			branchId: row.branch_id ?? null,
			generation: row.generation ?? 0,
			sessionId: row.session_id,
			entryId: row.entry_id,
			parentId: row.parent_id,
			projectCwd: row.project_cwd,
			sessionName: row.session_name ?? undefined,
			timestamp: row.timestamp,
			kind: row.kind,
			reliability: reliability(row.kind),
			activeBranch: Boolean(row.active_branch),
			snippet: snippetFor(row.text, query, tokens),
			contentHash: row.content_hash,
			score: Math.round(score * 100) / 100,
		});
		if (results.length >= limit) break;
	}
	return results;
}

export function readMemory(db, { projectKey, branchId, generation, sessionId, entryId, radius = 1, maxChars = 12_000 }) {
	const boundedRadius = Math.max(0, Math.min(Number(radius) || 0, 10));
	const boundedChars = Math.max(500, Math.min(Number(maxChars) || 12_000, 40_000));
	const candidates = db
		.prepare("SELECT * FROM memory_units WHERE session_id = ? AND entry_id = ? ORDER BY source_kind = 'experiment-ledger' DESC")
		.all(sessionId, entryId)
		.filter((row) => (!projectKey || (row.project_key || memoryProjectKey(row.project_cwd)) === projectKey)
			&& (branchId === undefined || (row.branch_id ?? null) === branchId)
			&& (generation === undefined || row.generation === generation));
	const distinctSources = new Map(candidates.map((row) => [row.source_path, row]));
	if (!projectKey && distinctSources.size > 1) {
		throw new Error(`Memory reference S:${sessionId}/E:${entryId} is ambiguous across projects; provide the projectKey returned by research_memory_search`);
	}
	if (projectKey && distinctSources.size > 1) {
		throw new Error(`Memory reference P:${projectKey}/S:${sessionId}/E:${entryId} is ambiguous across Session sources; refusing to choose one implicitly`);
	}
	const center = distinctSources.values().next().value;
	if (!center) return undefined;
	const beforeRows = boundedRadius > 0
		? db
			.prepare(`
				SELECT * FROM memory_units
				WHERE source_path = ? AND project_key IS ? AND branch_id IS ? AND generation = ? AND id < ?
				ORDER BY id DESC
				LIMIT ?
			`)
			.all(center.source_path, center.project_key, center.branch_id, center.generation, center.id, boundedRadius)
			.reverse()
		: [];
	const afterRows = boundedRadius > 0
		? db
			.prepare(`
				SELECT * FROM memory_units
				WHERE source_path = ? AND project_key IS ? AND branch_id IS ? AND generation = ? AND id > ?
				ORDER BY id ASC
				LIMIT ?
			`)
			.all(center.source_path, center.project_key, center.branch_id, center.generation, center.id, boundedRadius)
		: [];
	const rows = [...beforeRows, center, ...afterRows];
	let used = 0;
	const entries = [];
	for (const row of rows) {
		const fits = used + row.text.length <= boundedChars;
		if (fits) used += row.text.length;
		entries.push({
			ref: memoryRef(row.project_cwd, row.session_id, row.entry_id, row.project_key, row.branch_id),
			entryId: row.entry_id,
			parentId: row.parent_id,
			timestamp: row.timestamp,
			kind: row.kind,
			reliability: reliability(row.kind),
			activeBranch: Boolean(row.active_branch),
			contentHash: row.content_hash,
			text: fits ? row.text : "",
			omittedChars: fits ? 0 : row.text.length,
			omission: fits ? null : "The complete entry exceeds the requested context budget. No partial text was returned.",
		});
	}
	return {
		projectKey: center.project_key || memoryProjectKey(center.project_cwd),
		branchId: center.branch_id ?? null,
		generation: center.generation,
		sessionId: center.session_id,
		projectCwd: center.project_cwd,
		sessionName: center.session_name ?? undefined,
		sourcePath: center.source_path,
		entries,
		usedChars: used,
		maxChars: boundedChars,
	};
}

// Prune derived rows only when their actual backing file is gone. Branch
// archives and missing worktrees do not imply that historical evidence is gone.
export function pruneMemoryIndexSources(databasePath, { apply = false, projectKey } = {}) {
	if (!existsSync(databasePath)) return { dryRun: !apply, sources: [], removed: 0 };
	const db = new DatabaseSync(databasePath, { readOnly: !apply });
	try {
		let removed = 0;
		const sources = (projectKey
			? db.prepare("SELECT DISTINCT source_path AS path FROM memory_units WHERE project_key = ?").all(projectKey)
			: db.prepare("SELECT path FROM memory_sources").all()).filter(row => {
			try { statSync(row.path.split("#", 1)[0]); return false; }
			catch (error) { return error.code === "ENOENT"; }
		});
		if (apply) {
			db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
			try {
				for (const { path } of sources) {
					// Recheck after acquiring the database write transaction.
					try { statSync(path.split("#", 1)[0]); continue; }
					catch (error) { if (error.code !== "ENOENT") continue; }
					if (projectKey) db.prepare("DELETE FROM memory_units WHERE source_path = ? AND project_key = ?").run(path, projectKey);
					else db.prepare("DELETE FROM memory_units WHERE source_path = ?").run(path);
					if (db.prepare("DELETE FROM memory_sources WHERE path = ? AND NOT EXISTS (SELECT 1 FROM memory_units WHERE source_path = ?)").run(path, path).changes) removed += 1;
				}
				if (removed > 0) {
					db.exec("DELETE FROM memory_meta WHERE key LIKE 'ledger_watermark:%'");
				}
				db.exec("COMMIT");
			} catch (error) { db.exec("ROLLBACK"); throw error; }
		}
		return { dryRun: !apply, sources: sources.map(source => source.path), removed };
	} finally { db.close(); }
}
