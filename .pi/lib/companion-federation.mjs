import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { syncTwinIndex } from "./companion-index.mjs";
import { readTwinSettings } from "./companion-settings.mjs";
import {
	advanceEpisodeCursors,
	captureTwinSignal,
	extractEpisodeDeltaText,
	readGitHead,
	readUntappedEpisodes,
} from "./companion-twin.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";

const VAULT_FILE_RE = /^(MIND\.md|THREADS\.md|notes\/[a-z0-9][a-z0-9-]{0,63}\.md)$/;
const NODE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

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

function readJsonlSafe(filePath) {
	if (!existsSync(filePath)) return [];
	try {
		return readFileSync(filePath, "utf8")
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line) => {
				try {
					return JSON.parse(line);
				} catch {
					return null;
				}
			})
			.filter(Boolean);
	} catch {
		return [];
	}
}

function writeJsonlAtomic(filePath, rows) {
	const body = rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
	writeAtomic(filePath, body, 0o600);
}

function digestSecret(secret) {
	return createHash("sha256").update(String(secret ?? "")).digest();
}

function secretMatch(a, b) {
	if (!a || !b) return false;
	return timingSafeEqual(digestSecret(a), digestSecret(b));
}

// --- Token Management (0600, gitignored) ---

export function peerTokensPath(root) {
	return join(root, "peer-tokens.json");
}

export function readPeerTokens(root) {
	const raw = readJsonSafe(peerTokensPath(root), {});
	return {
		serverToken: typeof raw?.serverToken === "string" ? raw.serverToken : "",
		hubToken: typeof raw?.hubToken === "string" ? raw.hubToken : "",
		peers: raw?.peers && typeof raw.peers === "object" ? { ...raw.peers } : {},
	};
}

export function writePeerTokens(root, patch = {}) {
	const cur = readPeerTokens(root);
	const next = {
		serverToken: typeof patch.serverToken === "string" ? patch.serverToken : cur.serverToken,
		hubToken: typeof patch.hubToken === "string" ? patch.hubToken : cur.hubToken,
		peers: {
			...cur.peers,
			...(patch.peers && typeof patch.peers === "object" ? patch.peers : {}),
		},
	};
	writeAtomic(peerTokensPath(root), `${JSON.stringify(next, null, 2)}\n`, 0o600);
	return next;
}

export function ensurePeerServerToken(root) {
	const cur = readPeerTokens(root);
	if (cur.serverToken && cur.serverToken.length >= 32) return cur.serverToken;
	const serverToken = randomBytes(32).toString("hex");
	writePeerTokens(root, { serverToken });
	return serverToken;
}

export function setHubToken(root, token) {
	const clean = String(token ?? "").trim();
	return writePeerTokens(root, { hubToken: clean });
}

export function setPeerToken(root, nodeId, token) {
	const pid = String(nodeId ?? "").trim().toLowerCase();
	if (!NODE_ID_RE.test(pid)) throw new Error(`Invalid nodeId: ${nodeId}`);
	const cur = readPeerTokens(root);
	return writePeerTokens(root, {
		peers: { ...cur.peers, [pid]: String(token ?? "").trim() },
	});
}

export function removePeerToken(root, nodeId) {
	const pid = String(nodeId ?? "").trim().toLowerCase();
	const cur = readPeerTokens(root);
	const nextPeers = { ...cur.peers };
	delete nextPeers[pid];
	const next = { ...cur, peers: nextPeers };
	writeAtomic(peerTokensPath(root), `${JSON.stringify(next, null, 2)}\n`, 0o600);
	return next;
}

export function verifyInboundPeerToken(root, authHeader) {
	const raw = String(authHeader ?? "").trim();
	const match = /^Bearer\s+(.+)$/i.exec(raw);
	if (!match) return false;
	const token = match[1].trim();
	const { serverToken } = readPeerTokens(root);
	return secretMatch(token, serverToken);
}

// --- URL & HTTP Transport ---

export function normalizePeerUrl(url) {
	const clean = String(url ?? "").trim().replace(/\/+$/, "");
	if (!clean) return "";
	const u = new URL(clean);
	if (!["http:", "https:"].includes(u.protocol)) {
		throw new Error(`Unsupported peer protocol: ${u.protocol}`);
	}
	return u.origin;
}

export async function peerJsonRequest(
	baseUrl,
	apiPath,
	{ method = "GET", token, body, timeoutMs = 30_000, signal } = {},
) {
	const origin = normalizePeerUrl(baseUrl);
	if (!origin) throw new Error("Peer URL is empty.");
	const url = `${origin}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
	const timeoutSignal = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 30_000));
	const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const headers = {
		...(token ? { Authorization: `Bearer ${token}` } : {}),
		...(body !== undefined ? { "Content-Type": "application/json" } : {}),
	};
	const res = await fetch(url, {
		method,
		headers,
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		signal: combinedSignal,
	});
	const text = await res.text();
	let data = {};
	try {
		data = text ? JSON.parse(text) : {};
	} catch {
		data = { raw: text };
	}
	if (!res.ok) {
		const err = new Error(data?.error || `Peer request ${method} ${apiPath} failed (HTTP ${res.status})`);
		err.status = res.status;
		err.payload = data;
		throw err;
	}
	return data;
}

// --- Federated Selector Parser ---

export function parseFederatedProjectSelector(rawSelector, { localNodeId, peerIds = [] } = {}) {
	const raw = String(rawSelector ?? "").trim();
	const colon = raw.indexOf(":");
	if (colon > 1) {
		const candidate = raw.slice(0, colon).trim().toLowerCase();
		const known = new Set([localNodeId, ...peerIds].filter(Boolean).map((s) => String(s).toLowerCase()));
		if (NODE_ID_RE.test(candidate) && known.has(candidate)) {
			return { nodeId: candidate, project: raw.slice(colon + 1).trim() };
		}
	}
	return { nodeId: null, project: raw };
}

// --- Spoke Signal Spool ---

export function spoolPath(root) {
	return join(root, "spool-signals.jsonl");
}

function spoolLockPath(root) {
	return join(root, ".spool.lock");
}

export async function enqueueSpokeSignal(root, signal = {}) {
	ensureDir(root);
	const hash = String(signal.hash || createHash("sha256").update(JSON.stringify(signal)).digest("hex"));
	return await withOwnerFileLock(spoolLockPath(root), async () => {
		const rows = readJsonlSafe(spoolPath(root));
		if (rows.some((r) => r?.hash === hash)) {
			return { queued: false, duplicate: true };
		}
		const row = {
			...signal,
			hash,
			spooledAt: signal.spooledAt || new Date().toISOString(),
		};
		rows.push(row);
		writeJsonlAtomic(spoolPath(root), rows.slice(-1000));
		return { queued: true, hash };
	});
}

export function readSpokeSpool(root) {
	return readJsonlSafe(spoolPath(root));
}

export async function ackSpokeSpool(root, ackedHashes = []) {
	const set = new Set((ackedHashes ?? []).map(String).filter(Boolean));
	if (!set.size) return { remaining: readSpokeSpool(root).length };
	return await withOwnerFileLock(spoolLockPath(root), async () => {
		const rows = readSpokeSpool(root);
		const kept = rows.filter((r) => !set.has(String(r?.hash ?? "")));
		writeJsonlAtomic(spoolPath(root), kept);
		return { removed: rows.length - kept.length, remaining: kept.length };
	});
}

// --- Hub Vault Snapshot & Spoke Mirror ---

export function mirrorStatePath(root) {
	return join(root, "mirror-state.json");
}

export function buildVaultSnapshotPayload(root, { sinceCommit = null } = {}) {
	const commit = readGitHead(root) || null;
	if (sinceCommit && commit && sinceCommit === commit) {
		return { unchanged: true, commit, generatedAt: new Date().toISOString(), files: [] };
	}
	const files = [];
	for (const rel of ["MIND.md", "THREADS.md"]) {
		const abs = join(root, rel);
		if (existsSync(abs)) {
			files.push({ path: rel, content: readFileSync(abs, "utf8") });
		}
	}
	const notesDir = join(root, "notes");
	if (existsSync(notesDir)) {
		for (const file of readdirSync(notesDir).sort()) {
			if (!file.endsWith(".md")) continue;
			const rel = `notes/${file}`;
			if (!VAULT_FILE_RE.test(rel)) continue;
			files.push({ path: rel, content: readFileSync(join(notesDir, file), "utf8") });
		}
	}
	return {
		unchanged: false,
		commit,
		generatedAt: new Date().toISOString(),
		files,
	};
}

export function applyVaultMirrorSnapshot(root, snapshot = {}) {
	ensureDir(root);
	ensureDir(join(root, "notes"));
	if (snapshot.unchanged) {
		const cur = readJsonSafe(mirrorStatePath(root), {});
		writeAtomic(mirrorStatePath(root), `${JSON.stringify({ ...cur, lastCheckedAt: new Date().toISOString() }, null, 2)}\n`, 0o600);
		return { applied: 0, deleted: 0, unchanged: true, commit: snapshot.commit ?? cur.commit ?? null };
	}
	const expectedNotes = new Set();
	let applied = 0;
	for (const entry of snapshot.files ?? []) {
		const rel = String(entry?.path ?? "").trim();
		if (!VAULT_FILE_RE.test(rel)) continue;
		const abs = join(root, rel);
		const content = String(entry?.content ?? "");
		const cur = existsSync(abs) ? readFileSync(abs, "utf8") : null;
		if (cur !== content) {
			writeAtomic(abs, content, 0o600);
			applied += 1;
		}
		if (rel.startsWith("notes/")) expectedNotes.add(rel.slice(6));
	}
	let deleted = 0;
	const notesDir = join(root, "notes");
	if (existsSync(notesDir)) {
		for (const file of readdirSync(notesDir)) {
			if (!file.endsWith(".md")) continue;
			if (!expectedNotes.has(file)) {
				rmSync(join(notesDir, file), { force: true });
				deleted += 1;
			}
		}
	}
	writeAtomic(
		mirrorStatePath(root),
		`${JSON.stringify({
			commit: snapshot.commit ?? null,
			syncedAt: new Date().toISOString(),
			lastCheckedAt: new Date().toISOString(),
			fileCount: (snapshot.files ?? []).length,
		}, null, 2)}\n`,
		0o600,
	);
	syncTwinIndex(root);
	return { applied, deleted, unchanged: false, commit: snapshot.commit ?? null };
}

export async function syncVaultMirrorFromHub(root, { force = false, timeoutMs = 15_000 } = {}) {
	const settings = readTwinSettings(root);
	const hub = settings.federation?.hub;
	if (!hub?.enabled || !hub?.url) {
		return { ok: false, skipped: "no_hub" };
	}
	const { hubToken } = readPeerTokens(root);
	if (!hubToken) return { ok: false, skipped: "no_hub_token" };

	const state = readJsonSafe(mirrorStatePath(root), {});
	const sinceCommit = !force && state?.commit ? String(state.commit) : "";
	const query = sinceCommit ? `?sinceCommit=${encodeURIComponent(sinceCommit)}` : "";
	const snapshot = await peerJsonRequest(hub.url, `/api/companion/peer/vault-snapshot${query}`, {
		method: "GET",
		token: hubToken,
		timeoutMs,
	});
	const res = applyVaultMirrorSnapshot(root, snapshot);
	return { ok: true, ...res };
}

// --- Hub Peer Snapshot Cache ---

export function peerSnapshotsDir(root) {
	return join(root, "peer-snapshots");
}

export function readPeerSnapshot(root, nodeId) {
	const pid = String(nodeId ?? "").trim().toLowerCase();
	if (!NODE_ID_RE.test(pid)) return null;
	return readJsonSafe(join(peerSnapshotsDir(root), `${pid}.json`), null);
}

export function writePeerSnapshot(root, nodeId, payload = {}) {
	const pid = String(nodeId ?? "").trim().toLowerCase();
	if (!NODE_ID_RE.test(pid)) throw new Error(`Invalid peer nodeId: ${nodeId}`);
	const prev = readPeerSnapshot(root, pid) || {};
	const next = {
		...prev,
		...payload,
		nodeId: pid,
		lastSeenAt: new Date().toISOString(),
	};
	writeAtomic(join(peerSnapshotsDir(root), `${pid}.json`), `${JSON.stringify(next, null, 2)}\n`, 0o600);
	return next;
}

export function listPeerSnapshots(root) {
	const dir = peerSnapshotsDir(root);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.map((f) => readJsonSafe(join(dir, f), null))
		.filter(Boolean);
}

// --- Spoke Flush -> Hub ---

export async function flushSpokeToHub(
	root,
	paths,
	{ includePulse = true, includeEpisodes = true, timeoutMs = 15_000 } = {},
) {
	const settings = readTwinSettings(root);
	const hub = settings.federation?.hub;
	if (settings.federation?.role !== "spoke" || !hub?.enabled || !hub?.url) {
		return { ok: false, skipped: "not_spoke" };
	}
	const { hubToken } = readPeerTokens(root);
	if (!hubToken) return { ok: false, skipped: "no_hub_token" };

	const nodeId = settings.federation.nodeId;
	const nodeLabel = settings.federation.nodeLabel || nodeId;
	const spooled = readSpokeSpool(root);

	// Convert untapped idle episodes into compact chat signals so Hub dreams over Spoke conversations too.
	const episodeSignals = [];
	const cursorUpdates = [];
	if (includeEpisodes) {
		const idleMin = settings.compute?.budgets?.idleDreamMinutes ?? 10;
		const untapped = readUntappedEpisodes(root, { idleMinutes: idleMin, forceAll: false });
		for (const ep of untapped.slice(0, 6)) {
			const delta = extractEpisodeDeltaText(ep.sessionFile, ep.lastTappedByteOffset ?? 0, 8000);
			cursorUpdates.push({ sessionId: ep.sessionId, endOffset: delta.endOffset });
			if (delta.text) {
				episodeSignals.push({
					kind: "chat",
					proposer: "model",
					source: "peer-episode",
					projectKey: ep.projectKey ?? undefined,
					projectName: ep.projectName ?? undefined,
					branchName: ep.branchName ?? undefined,
					workspaceRoot: ep.workspaceRoot ?? undefined,
					pointer: `session:${ep.sessionId}:${ep.lastTappedByteOffset ?? 0}-${delta.endOffset}`,
					text: `[${nodeId}/${ep.projectName || "companion"}] 会话增量:\n${delta.text}`,
					hash: createHash("sha256")
						.update(`ep:${nodeId}:${ep.sessionId}:${ep.lastTappedByteOffset ?? 0}:${delta.endOffset}`)
						.digest("hex"),
				});
			}
		}
	}

	let pulse = null;
	if (includePulse) {
		try {
			const { discoverPortfolioWorkspaces, readPortfolioPulse } = await import("./companion-portfolio.mjs");
			const pulseRes = await readPortfolioPulse(paths, { includePeers: false });
			const disc = discoverPortfolioWorkspaces(paths);
			pulse = {
				projects: pulseRes.projects ?? [],
				registered: Object.keys(settings.scope?.projects ?? {}),
				discovered: disc.discovered ?? [],
				modes: settings.scope?.projects ?? {},
			};
		} catch {
			pulse = null;
		}
	}

	const allSignals = [...spooled, ...episodeSignals];
	const result = await peerJsonRequest(hub.url, "/api/companion/peer/signal", {
		method: "POST",
		token: hubToken,
		timeoutMs,
		body: {
			nodeId,
			nodeLabel,
			url: null,
			signals: allSignals,
			pulse,
		},
	});

	if (spooled.length) {
		await ackSpokeSpool(root, spooled.map((s) => s.hash));
	}
	if (cursorUpdates.length) {
		await advanceEpisodeCursors(root, cursorUpdates);
	}
	return {
		ok: true,
		flushedSignals: allSignals.length,
		episodesTapped: cursorUpdates.length,
		hubCommit: result.hubCommit ?? null,
	};
}

// --- Outbound RPC / Forwarding ---

export async function callPeerRpc(root, nodeId, payload = {}, { timeoutMs } = {}) {
	const settings = readTwinSettings(root);
	const pid = String(nodeId ?? "").trim().toLowerCase();
	const peer = settings.federation?.peers?.[pid];
	if (!peer || !peer.enabled || !peer.url) {
		throw new Error(`Peer "${nodeId}" is not configured or disabled.`);
	}
	const { peers: tokenMap } = readPeerTokens(root);
	const token = tokenMap[pid];
	if (!token) throw new Error(`No peer token configured for "${pid}".`);
	return await peerJsonRequest(peer.url, "/api/companion/peer/rpc", {
		method: "POST",
		token,
		timeoutMs: timeoutMs ?? peer.timeoutMs ?? 30_000,
		body: payload,
	});
}

export async function callHubForward(root, payload = {}, { timeoutMs = 120_000 } = {}) {
	const settings = readTwinSettings(root);
	const hub = settings.federation?.hub;
	if (!hub?.enabled || !hub?.url) {
		throw new Error("Hub is not configured on this Spoke.");
	}
	const { hubToken } = readPeerTokens(root);
	if (!hubToken) throw new Error("No hubToken configured on this Spoke.");
	return await peerJsonRequest(hub.url, "/api/companion/peer/forward", {
		method: "POST",
		token: hubToken,
		timeoutMs,
		body: {
			fromNodeId: settings.federation.nodeId,
			...payload,
		},
	});
}

export async function callHubUi(root, input = {}, { timeoutMs = 60_000 } = {}) {
	const settings = readTwinSettings(root);
	const hub = settings.federation?.hub;
	if (!hub?.enabled || !hub?.url) {
		throw new Error("Hub is not configured on this Spoke.");
	}
	const { hubToken } = readPeerTokens(root);
	if (!hubToken) throw new Error("No hubToken configured on this Spoke.");
	return await peerJsonRequest(hub.url, "/api/companion/peer/ui", {
		method: "POST",
		token: hubToken,
		timeoutMs,
		body: input,
	});
}

export async function ingestPeerSignalPayload(root, body = {}) {
	const nodeId = String(body?.nodeId ?? "").trim().toLowerCase();
	if (!NODE_ID_RE.test(nodeId)) {
		throw new Error("Invalid or missing peer nodeId.");
	}
	const nodeLabel = String(body?.nodeLabel ?? "").trim() || nodeId;
	const signals = Array.isArray(body?.signals) ? body.signals : [];
	const ackedHashes = [];

	for (const sig of signals.slice(0, 120)) {
		if (!sig || !sig.text) continue;
		await captureTwinSignal(root, {
			...sig,
			nodeId,
			nodeLabel,
			fromPeer: true,
		});
		if (sig.hash) ackedHashes.push(String(sig.hash));
	}

	if (body?.pulse && typeof body.pulse === "object") {
		writePeerSnapshot(root, nodeId, {
			nodeLabel,
			online: true,
			projects: Array.isArray(body.pulse.projects) ? body.pulse.projects : [],
			registered: Array.isArray(body.pulse.registered) ? body.pulse.registered : [],
			discovered: Array.isArray(body.pulse.discovered) ? body.pulse.discovered : [],
			modes: body.pulse.modes && typeof body.pulse.modes === "object" ? body.pulse.modes : {},
		});
	}

	return {
		ok: true,
		ackedHashes,
		hubCommit: readGitHead(root) || null,
		serverTime: new Date().toISOString(),
	};
}

export function readFederationStatus(root) {
	const settings = readTwinSettings(root);
	const fed = settings.federation ?? {};
	const snapshots = new Map(listPeerSnapshots(root).map((s) => [s.nodeId, s]));
	const mirrorState = readJsonSafe(mirrorStatePath(root), null);
	const spool = readSpokeSpool(root);

	const peers = Object.values(fed.peers ?? {}).map((p) => {
		const snap = snapshots.get(p.nodeId);
		return {
			nodeId: p.nodeId,
			label: p.label || snap?.nodeLabel || p.nodeId,
			url: p.url,
			enabled: p.enabled !== false,
			online: snap ? (snap.online !== false) : null,
			lastSeenAt: snap?.lastSeenAt ?? null,
			projectCount: Array.isArray(snap?.projects) ? snap.projects.length : 0,
		};
	});

	return {
		nodeId: fed.nodeId,
		nodeLabel: fed.nodeLabel || fed.nodeId,
		role: fed.role || "standalone",
		hub: fed.hub ? { nodeId: fed.hub.nodeId, label: fed.hub.label, url: fed.hub.url, enabled: fed.hub.enabled } : null,
		peers,
		syncIntervalSec: fed.syncIntervalSec ?? 45,
		mirrorCommit: mirrorState?.commit ?? null,
		mirrorSyncedAt: mirrorState?.syncedAt ?? null,
		pendingSpoolCount: spool.length,
	};
}
