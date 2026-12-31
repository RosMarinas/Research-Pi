import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { discoverSessionHeaders } from "./lazy-session-history.mjs";
import { readMcpAnalysisContext, queueCodexAnalysisHandoff, CODEX_ANALYSIS_HANDOFF_MAX_CHARS } from "./research-analysis-bridge.mjs";
import { selectResearchBranch } from "./research-branches.mjs";
import { readParameters, readResearchMemory, searchParameters, searchResearchMemory, sessionDir } from "./research-memory-service.mjs";
import { readRuntimeSnapshot, resolveResearchRuntime, runtimeSessionInheritancePolicy, RUNTIME_SESSION_POLICY_ENTRY_KIND, RESEARCH_LEADER_ACTOR_ID } from "./research-runtime.mjs";
import { redactSensitiveText } from "./sensitive-text.mjs";

const MARKER_SCAN_CHUNK_BYTES = 256 * 1024;
const MARKER_BOUNDARY_BYTES = 256;
const MAX_MARKER_CACHE_ENTRIES = 512;
const TAIL_INITIAL_CHUNK_BYTES = 256 * 1024;
const TAIL_MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const BRANCH_MARKER_BUF = Buffer.from('"research-runtime-branch"');
const POLICY_MARKER_BUF = Buffer.from(RUNTIME_SESSION_POLICY_ENTRY_KIND);
const MESSAGE_LINE_PREFIX_BUF = Buffer.from('{"type":"message",');
const NON_INDEXED_MESSAGE_PREFIX_RE =
	/^\{"type":"message","id":"([^"\\]+)","parentId":(null|"([^"\\]+)")(?:,"timestamp":"[^"\\]*")?,"message":\{"role":"(?!user"|assistant")([^"\\]+)"[,}]/;

const sessionMarkerCache = new Map();

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function scalar(value, maxChars = null) {
	if (typeof value !== "string") return "";
	const text = value.replace(/\r\n/g, "\n").trim();
	if (maxChars !== null && text.length > maxChars) {
		throw new Error(`Memory field is ${text.length} characters. Rewrite the complete field in at most ${maxChars} characters; Research Pi will not cut it.`);
	}
	return text;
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

async function readExactRange(handle, start, length) {
	const buf = Buffer.allocUnsafe(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset);
		if (bytesRead <= 0) return buf.subarray(0, offset);
		offset += bytesRead;
	}
	return buf;
}

async function readBoundaryHashAsync(handle, offset) {
	if (offset <= 0) return null;
	const len = Math.min(MARKER_BOUNDARY_BYTES, offset);
	const buf = await readExactRange(handle, offset - len, len);
	return buf.length === len ? sha256(buf) : null;
}

function touchMarkerCache(key, entry) {
	sessionMarkerCache.delete(key);
	sessionMarkerCache.set(key, entry);
	while (sessionMarkerCache.size > MAX_MARKER_CACHE_ENTRIES) {
		const oldest = sessionMarkerCache.keys().next().value;
		sessionMarkerCache.delete(oldest);
	}
}

function parseMarkerLine(lineBuf) {
	if (!lineBuf.includes(BRANCH_MARKER_BUF) && !lineBuf.includes(POLICY_MARKER_BUF)) return null;
	let entry;
	try {
		entry = JSON.parse(lineBuf.toString("utf8"));
	} catch {
		return null;
	}
	if (
		entry
		&& entry.type === "custom"
		&& (entry.customType === "research-runtime-branch" || entry.customType === RUNTIME_SESSION_POLICY_ENTRY_KIND)
	) {
		return entry;
	}
	return null;
}

function startsWithMessagePrefix(buf, start = 0, end = buf.length) {
	if (end - start < MESSAGE_LINE_PREFIX_BUF.length) return false;
	for (let i = 0; i < MESSAGE_LINE_PREFIX_BUF.length; i++) {
		if (buf[start + i] !== MESSAGE_LINE_PREFIX_BUF[i]) return false;
	}
	return true;
}

// Headers have no role or research binding. Only parse the persisted custom
// entries needed for ownership, without materializing historical message objects.
export async function sessionMarkers(path) {
	const resolvedPath = resolve(path);
	const initialStat = await stat(resolvedPath, { bigint: true });
	const initialSize = Number(initialStat.size);
	const cached = sessionMarkerCache.get(resolvedPath);
	if (
		cached
		&& cached.mtimeNs === initialStat.mtimeNs
		&& cached.size === initialSize
		&& cached.ino === initialStat.ino
		&& cached.dev === initialStat.dev
	) {
		touchMarkerCache(resolvedPath, cached);
		return cached.allMarkers;
	}

	const handle = await open(resolvedPath, "r");
	try {
		const fileStat = await handle.stat({ bigint: true });
		const fileSize = Number(fileStat.size);
		let startOffset = 0;
		let markersAtOffset = [];

		if (
			cached
			&& cached.ino === fileStat.ino
			&& cached.dev === fileStat.dev
			&& cached.offset > 0
			&& fileSize >= cached.offset
		) {
			const boundaryHash = await readBoundaryHashAsync(handle, cached.offset);
			if (boundaryHash && boundaryHash === cached.boundaryHash) {
				startOffset = cached.offset;
				markersAtOffset = [...cached.markersAtOffset];
			}
		}

		const markers = [...markersAtOffset];
		let lastNewlineOffset = startOffset;
		let pos = startOffset;
		const chunk = Buffer.allocUnsafe(Math.min(MARKER_SCAN_CHUNK_BYTES, Math.max(4096, fileSize - startOffset)));
		let carryChunks = [];
		let carryLen = 0;
		let skipLine = false;
		let checkedPrefix = false;

		const finishLine = (pieceStart, pieceEnd, endedByNewline) => {
			if (skipLine) {
				skipLine = false;
				checkedPrefix = false;
				carryChunks = [];
				carryLen = 0;
				return;
			}
			let lineBuf;
			if (carryLen === 0) {
				if (pieceEnd <= pieceStart) {
					checkedPrefix = false;
					return;
				}
				if (startsWithMessagePrefix(chunk, pieceStart, pieceEnd)) {
					checkedPrefix = false;
					return;
				}
				lineBuf = chunk.subarray(pieceStart, pieceEnd);
			} else {
				if (pieceEnd > pieceStart) {
					carryChunks.push(Buffer.from(chunk.subarray(pieceStart, pieceEnd)));
					carryLen += pieceEnd - pieceStart;
				}
				lineBuf = carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryLen);
				carryChunks = [];
				carryLen = 0;
			}
			checkedPrefix = false;
			const marker = parseMarkerLine(lineBuf);
			if (marker) {
				markers.push(marker);
				if (endedByNewline) markersAtOffset.push(marker);
			}
		};

		while (pos < fileSize) {
			const toRead = Math.min(chunk.length, fileSize - pos);
			const { bytesRead } = await handle.read(chunk, 0, toRead, pos);
			if (bytesRead <= 0) break;
			const chunkStartPos = pos;
			pos += bytesRead;
			let begin = 0;
			while (begin < bytesRead) {
				const nl = chunk.indexOf(0x0a, begin);
				if (nl >= 0 && nl < bytesRead) {
					finishLine(begin, nl, true);
					lastNewlineOffset = chunkStartPos + nl + 1;
					begin = nl + 1;
					continue;
				}
				if (!skipLine) {
					carryChunks.push(Buffer.from(chunk.subarray(begin, bytesRead)));
					carryLen += bytesRead - begin;
					if (!checkedPrefix && carryLen >= MESSAGE_LINE_PREFIX_BUF.length) {
						checkedPrefix = true;
						let head = carryChunks[0];
						if (head.length < MESSAGE_LINE_PREFIX_BUF.length && carryChunks.length > 1) {
							head = Buffer.concat(carryChunks, carryLen);
						}
						if (startsWithMessagePrefix(head)) {
							skipLine = true;
							carryChunks = [];
							carryLen = 0;
						}
					}
				}
				break;
			}
		}

		if (carryLen > 0 || skipLine) {
			finishLine(0, 0, false);
		}

		const newBoundaryHash = lastNewlineOffset > 0 ? await readBoundaryHashAsync(handle, lastNewlineOffset) : null;
		const nextEntry = {
			mtimeNs: pos === fileSize ? fileStat.mtimeNs : -1n,
			size: pos,
			ino: fileStat.ino,
			dev: fileStat.dev,
			offset: newBoundaryHash ? lastNewlineOffset : 0,
			boundaryHash: newBoundaryHash,
			markersAtOffset: newBoundaryHash ? markersAtOffset : [],
			allMarkers: markers,
		};
		touchMarkerCache(resolvedPath, nextEntry);
		return markers;
	} finally {
		await handle.close();
	}
}

export function clearSessionMarkerCache() {
	sessionMarkerCache.clear();
}

function parseTailEntryBuffer(lineBuf) {
	if (isBlankSlice(lineBuf)) return { blank: true };
	if (lineBuf.length >= 64) {
		const prefixMatch = NON_INDEXED_MESSAGE_PREFIX_RE.exec(lineBuf.toString("utf8", 0, Math.min(lineBuf.length, 512)));
		if (prefixMatch) {
			if (lastNonWhitespaceByte(lineBuf) !== 0x7d) return { invalid: true };
			return {
				node: {
					id: prefixMatch[1],
					parentId: prefixMatch[2] === "null" ? null : prefixMatch[3],
					unit: null,
				},
			};
		}
	}
	let entry;
	try {
		entry = JSON.parse(lineBuf.toString("utf8"));
	} catch {
		return { invalid: true };
	}
	if (!entry || typeof entry !== "object" || entry.type === "session" || !entry.id) return { ignore: true };
	let unit = null;
	if (entry.type === "message") {
		const role = entry.message?.role;
		if (role === "user" || role === "assistant") {
			const original = String(messageText(entry.message) ?? "");
			if (original.trim()) {
				unit = {
					entryId: String(entry.id),
					role,
					timestamp: scalar(entry.timestamp, 80),
					text: redactSensitiveText(original),
					contentHash: sha256(original),
				};
			}
		}
	}
	return {
		node: {
			id: entry.id,
			parentId: entry.parentId ?? null,
			unit,
		},
	};
}

async function parseHugeTailLine(handle, startOffset, endOffset) {
	const length = endOffset - startOffset;
	if (length <= 0) return { blank: true };
	if (length >= 64) {
		const headLen = Math.min(512, length);
		const headBuf = await readExactRange(handle, startOffset, headLen);
		const prefixMatch = NON_INDEXED_MESSAGE_PREFIX_RE.exec(headBuf.toString("utf8"));
		if (prefixMatch) {
			const tailLen = Math.min(64, length);
			const tailBuf = await readExactRange(handle, endOffset - tailLen, tailLen);
			if (lastNonWhitespaceByte(tailBuf) !== 0x7d) return { invalid: true };
			return {
				node: {
					id: prefixMatch[1],
					parentId: prefixMatch[2] === "null" ? null : prefixMatch[3],
					unit: null,
				},
			};
		}
	}
	const fullBuf = await readExactRange(handle, startOffset, length);
	return parseTailEntryBuffer(fullBuf);
}

export async function readSessionTail(path, { limit = 20, maxChars = 12000 } = {}) {
	const targetLimit = Math.max(1, Number(limit) || 20);
	const handle = await open(resolve(path), "r");
	try {
		const fileStat = await handle.stat();
		const fileSize = fileStat.size;
		if (fileSize === 0) return { entries: [], invalidLines: 0, bytesRead: 0 };

		const byId = new Map();
		let lastEntryId = null;
		let invalidLines = 0;
		let walkStarted = false;
		let walkCursor = null;
		const visited = new Set();
		const collected = [];
		let pendingLineEnd = fileSize;
		let scanEnd = fileSize;
		let chunkSize = TAIL_INITIAL_CHUNK_BYTES;
		let totalBytesRead = 0;

		const recordParsed = (parsed) => {
			if (parsed.invalid) {
				invalidLines += 1;
				return;
			}
			if (!parsed.node) return;
			if (lastEntryId === null) lastEntryId = parsed.node.id;
			if (!byId.has(parsed.node.id)) byId.set(parsed.node.id, parsed.node);
		};

		const advanceWalk = () => {
			if (!walkStarted && lastEntryId !== null) {
				walkStarted = true;
				walkCursor = lastEntryId;
			}
			while (walkCursor !== null && collected.length < targetLimit) {
				if (visited.has(walkCursor)) {
					walkCursor = null;
					break;
				}
				const node = byId.get(walkCursor);
				if (!node) break;
				visited.add(walkCursor);
				if (node.unit) collected.push(node.unit);
				walkCursor = node.parentId ?? null;
			}
		};

		while (scanEnd > 0) {
			const chunkStart = Math.max(0, scanEnd - chunkSize);
			const readLen = scanEnd - chunkStart;
			const chunk = await readExactRange(handle, chunkStart, readLen);
			totalBytesRead += chunk.length;
			const firstNl = chunk.indexOf(0x0a);
			const lastNl = firstNl >= 0 ? chunk.lastIndexOf(0x0a) : -1;

			if (firstNl < 0 && chunkStart > 0) {
				// Entire chunk lies inside one large line ending at pendingLineEnd.
				scanEnd = chunkStart;
				chunkSize = Math.min(TAIL_MAX_CHUNK_BYTES, chunkSize * 2);
				continue;
			}

			let localEnd = chunk.length;
			if (pendingLineEnd > scanEnd) {
				const hugeStart = lastNl >= 0 ? chunkStart + lastNl + 1 : 0;
				recordParsed(await parseHugeTailLine(handle, hugeStart, pendingLineEnd));
				localEnd = lastNl >= 0 ? lastNl : 0;
			}

			const localCompleteStart = chunkStart === 0 ? 0 : firstNl + 1;
			if (localEnd > localCompleteStart) {
				let segEnd = localEnd;
				while (segEnd > localCompleteStart) {
					const prevNl = chunk.lastIndexOf(0x0a, segEnd - 1);
					const segStart = prevNl >= localCompleteStart ? prevNl + 1 : localCompleteStart;
					recordParsed(parseTailEntryBuffer(chunk.subarray(segStart, segEnd)));
					if (prevNl < localCompleteStart) break;
					segEnd = prevNl;
				}
			}

			pendingLineEnd = chunkStart === 0 ? 0 : chunkStart + firstNl;
			scanEnd = chunkStart;
			chunkSize = Math.min(TAIL_MAX_CHUNK_BYTES, chunkSize * 2);

			advanceWalk();
			if (collected.length >= targetLimit || (walkStarted && walkCursor === null)) break;
		}

		let remaining = maxChars;
		const entries = collected.map(unit => {
			const entry = { entryId: unit.entryId, role: unit.role, timestamp: unit.timestamp, contentHash: unit.contentHash };
			if (unit.text.length > remaining) return { ...entry, omittedChars: unit.text.length };
			remaining -= unit.text.length;
			return { ...entry, text: unit.text };
		}).reverse();
		return { entries, invalidLines, bytesRead: totalBytesRead };
	} finally {
		await handle.close();
	}
}

export async function leaderSessions(workspace, { branchId, sessionId, limit = 20, directory = sessionDir, targetRuntime }) {
	let runtime = targetRuntime ?? await resolveResearchRuntime(workspace);
	if (branchId && branchId !== runtime.branchId) runtime = await selectResearchBranch(runtime, branchId);
	const snapshot = await readRuntimeSnapshot(runtime);
	const current = snapshot.attachments.find(item => item.actorId === RESEARCH_LEADER_ACTOR_ID)?.sessionId;
	const candidates = discoverSessionHeaders(directory)
		.filter(header => (!sessionId || header.id === sessionId) && typeof header.cwd === "string")
		.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
	const sessions = [];
	for (const header of candidates) {
		const cwd = resolve(header.cwd);
		if (cwd !== runtime.workspaceRoot && cwd !== runtime.cwd && !cwd.startsWith(runtime.workspaceRoot + "/") && cwd !== resolve(workspace)) continue;
		const markers = await sessionMarkers(header.path);
		if (runtimeSessionInheritancePolicy(markers, snapshot, header.id) === "analysis") continue;
		const binding = markers.findLast(entry => entry.customType === "research-runtime-branch")?.data;
		const migrated = snapshot.legacyMigration?.sessions?.some(item => item.id === header.id && item.path === header.path);
		if (binding?.projectKey && binding.projectKey !== runtime.projectKey) continue;
		if (binding?.workspaceKey && binding.workspaceKey !== runtime.workspaceKey) continue;
		if ((binding?.branchId ?? (migrated ? runtime.branchId : null)) !== runtime.branchId) continue;
		if (!binding && !migrated && cwd !== runtime.workspaceRoot && (await resolveResearchRuntime(cwd)).workspaceKey !== runtime.workspaceKey) continue;
		sessions.push({ path: header.path, sessionId: header.id, projectKey: runtime.projectKey, branchId: runtime.branchId,
			generation: binding?.generation ?? 0, timestamp: header.timestamp, updatedAt: new Date(header.mtime).toISOString(),
			fileName: basename(header.path), cwd: header.cwd, attached: header.id === current });
		if (sessions.length === limit) break;
	}
	return sessions;
}

async function sessionTail(workspace, args) {
	const [session] = await leaderSessions(workspace, { ...args, limit: 1 });
	if (!session) {
		if (args.sessionId) throw new Error("No matching Leader session in this workspace and branch");
		return { session: null, entries: [] };
	}
	const { path, ...metadata } = session;
	const { entries, invalidLines } = await readSessionTail(path, {
		limit: args.limit ?? 20,
		maxChars: args.maxChars ?? 12000,
	});
	return { session: metadata, entries, invalidLines };
}

const workspace = Type.String({ minLength: 1, description: "Absolute path to the Research Pi project directory" });
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }));
const branchId = Type.Optional(Type.String({ minLength: 1 }));
function tool(name, description, fields, run, readOnlyHint = true) {
	return { name, description, inputSchema: Type.Object({ workspace, ...fields }, { additionalProperties: false }),
		annotations: { readOnlyHint, openWorldHint: false }, run };
}
const tools = [
	tool("research_memory_search", "Search indexed research history. Defaults to the current branch. MCP has no current session to exclude.", searchParameters.properties, searchResearchMemory),
	tool("research_memory_read", "Read complete indexed entries around an exact search hit, including provenance and oversized-entry notices.", readParameters.properties, readResearchMemory),
	tool("research_analysis_context", "Read the ProjectView, Git snapshot and recent experiment summary.", {}, readMcpAnalysisContext),
	tool("research_analysis_send", "Write to the Research Pi Leader mailbox. Call only when the user explicitly asks to deliver this synthesis.",
		{ message: Type.String({ minLength: 1, maxLength: CODEX_ANALYSIS_HANDOFF_MAX_CHARS }) },
		async (cwd, args) => ({ message: await queueCodexAnalysisHandoff(cwd, args.message, { source: "mcp" }) }), false),
	tool("research_leader_sessions", "List project Leader and historical sessions, newest activity first. Defaults to the current branch.", { branchId, limit },
		async (cwd, args) => ({ sessions: (await leaderSessions(cwd, args)).map(({ path, ...metadata }) => metadata) })),
	tool("research_leader_session_tail", "Read the latest active-path user/assistant messages. Defaults to the most recently modified matching session and 20 messages.",
		{ sessionId: Type.Optional(Type.String({ minLength: 1 })), branchId, limit, maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 40000 })) }, sessionTail),
];

export async function serveResearchMcp(version) {
	const server = new Server({ name: "research-pi", version }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(({ run, ...definition }) => definition) }));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
		try {
			const selected = tools.find(item => item.name === params.name);
			if (!selected) throw new Error("Unknown Research Pi tool");
			const args = params.arguments;
			if (!Check(selected.inputSchema, args)) throw new Error("Invalid arguments for " + selected.name + ". See the tool input schema.");
			if (!isAbsolute(args.workspace) || !(await stat(args.workspace)).isDirectory()) throw new Error("workspace must be an existing absolute directory");
			const result = await selected.run(args.workspace, args);
			const text = JSON.stringify(result, (_key, value) => typeof value === "string" ? redactSensitiveText(value) : value);
			return { content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
		} catch (error) {
			return { isError: true, content: [{ type: "text", text: redactSensitiveText(error.message) }] };
		}
	});
	server.onerror = error => process.stderr.write(redactSensitiveText(error.message) + "\n");
	await server.connect(new StdioServerTransport());
}
