// One ledger per device, alongside host capabilities. No project contents or
// peer credentials in the activity log. A peer redeems only an opaque ticket.
import { randomUUID } from "node:crypto";
import { mkdirSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactConversationText } from "./sensitive-text.mjs";

const MAX_INIT_STORES = 64;
const initializedAccessStores = new Set();
const ACCESS_SCHEMA_SQL = `PRAGMA busy_timeout=4000;
	PRAGMA journal_mode=WAL;
	PRAGMA synchronous=NORMAL;
	CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, source TEXT, target TEXT,
		kind TEXT, resource TEXT, session TEXT, expires INTEGER, data TEXT);
	CREATE TABLE IF NOT EXISTS tickets(id TEXT PRIMARY KEY, targetNode TEXT, expires INTEGER, data TEXT);
	CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, at INTEGER, source TEXT, data TEXT);
	CREATE TABLE IF NOT EXISTS transfers(id TEXT PRIMARY KEY, at INTEGER, source TEXT, data TEXT);
	CREATE TABLE IF NOT EXISTS directory(node TEXT PRIMARY KEY, at INTEGER, data TEXT);`;

function accessStoreIdentity(file) {
	try {
		const st = statSync(file);
		if (!st.isFile() || st.size === 0) return null;
		return `${resolve(file)}\0${st.dev}:${st.ino}`;
	} catch {
		return null;
	}
}

function rememberAccessStore(key) {
	if (!key) return;
	initializedAccessStores.delete(key);
	initializedAccessStores.add(key);
	while (initializedAccessStores.size > MAX_INIT_STORES) {
		const oldest = initializedAccessStores.values().next().value;
		if (oldest === undefined) break;
		initializedAccessStores.delete(oldest);
	}
}

const storeFile = paths => join(paths.stateRoot, "capabilities", "project-access.sqlite");
export function withAccessStore(paths, fn, { existingOnly = false } = {}) {
	const file = storeFile(paths);
	if (existingOnly && !existsSync(file)) return null;
	mkdirSync(join(paths.stateRoot, "capabilities"), { recursive: true, mode: 0o700 });
	const existingKey = accessStoreIdentity(file);
	const initialized = existingKey !== null && initializedAccessStores.has(existingKey);
	const db = new DatabaseSync(file);
	try {
		if (initialized) {
			db.exec("PRAGMA busy_timeout=4000; PRAGMA synchronous=NORMAL;");
			rememberAccessStore(existingKey);
		} else {
			db.exec(ACCESS_SCHEMA_SQL);
			rememberAccessStore(accessStoreIdentity(file));
		}
		return fn(db);
	} finally { db.close(); }
}

export function rememberDirectory(paths, node, targets) {
	withAccessStore(paths, db => db.prepare("INSERT OR REPLACE INTO directory VALUES (?,?,?)")
		.run(node, Date.now(), JSON.stringify(targets)));
}

export function grantMatches(grant, req) {
	return grant.source.ref === req.source.ref && grant.target.ref === req.target.ref
		&& grant.kind === req.kind && (!grant.session || grant.session === req.session)
		&& (!grant.expires || grant.expires > Date.now())
		&& (grant.resource === req.resource || (grant.kind === "files" &&
			(grant.resource === "." || req.resource.startsWith(grant.resource + "/"))));
}

export function findProjectGrant(paths, req) {
	return withAccessStore(paths, db => db.prepare("SELECT data FROM grants WHERE source=? AND target=? AND kind=?")
		.all(req.source.ref, req.target.ref, req.kind).map(row => JSON.parse(row.data)).find(g => grantMatches(g, req)));
}

export function saveProjectGrant(paths, req, scope) {
	if (!["session", "project"].includes(scope) || req.kind === "transcript" && scope === "project")
		throw Error("Invalid project permission duration");
	const grant = {
		id: randomUUID(), source: req.source, target: req.target, kind: req.kind, resource: req.resource, scope,
		session: scope === "session" ? req.session : null, created: Date.now(),
		expires: scope === "session" ? Date.now() + 86400000 : null,
	};
	withAccessStore(paths, db => db.prepare("INSERT INTO grants VALUES (?,?,?,?,?,?,?,?)")
		.run(grant.id, grant.source.ref, grant.target.ref, grant.kind, grant.resource, grant.session, grant.expires, JSON.stringify(grant)));
	return grant;
}

export function revokeProjectGrant(paths, id, source) {
	return withAccessStore(paths, db => db.prepare("DELETE FROM grants WHERE id=? AND (? IS NULL OR source=?)")
		.run(id, source ?? null, source ?? null).changes === 1);
}

export function recordAccess(paths, req, status, result = {}) {
	const evt = {
		id: randomUUID(), at: Date.now(), source: req.source, target: req.target,
		kind: req.kind, resource: req.resource, op: req.args.op, status, scope: req.scope,
		reason: redactConversationText(req.args.reason || "").slice(0, 400),
		session: req.session, grantId: req.grantId, requestId: req.id, references: result.references ?? [],
	};
	withAccessStore(paths, db => db.prepare("INSERT INTO events VALUES (?,?,?,?)")
		.run(evt.id, evt.at, evt.source.ref, JSON.stringify(evt)));
	return evt;
}

export function projectAccessReport(paths, source) {
	return withAccessStore(paths, db => {
		const rows = (table, condition, ...args) => db.prepare("SELECT data FROM " + table + " " + condition)
			.all(...args).map(r => JSON.parse(r.data));
		const history = table => rows(table, "WHERE (? IS NULL OR source=?) ORDER BY at DESC, rowid DESC LIMIT 80", source ?? null, source ?? null);
		return {
			grants: rows("grants", "WHERE (expires IS NULL OR expires>?) AND (? IS NULL OR source=?) ORDER BY rowid DESC",
				Date.now(), source ?? null, source ?? null),
			events: history("events"), transfers: history("transfers"),
		};
	});
}

export function issueTicket(paths, req) {
	const id = randomUUID();
	withAccessStore(paths, db => {
		db.prepare("DELETE FROM tickets WHERE expires<=?").run(Date.now());
		db.prepare("INSERT INTO tickets VALUES (?,?,?,?)").run(id, req.target.nodeId, Date.now() + 30000, JSON.stringify(req));
	});
	return id;
}

export function cancelTicket(paths, id) {
	withAccessStore(paths, db => db.prepare("DELETE FROM tickets WHERE id=?").run(id));
}

export function consumeTicket(paths, id, node) {
	return withAccessStore(paths, db => {
		const row = db.prepare("DELETE FROM tickets WHERE id=? AND targetNode=? AND expires>? RETURNING data").get(id, node, Date.now());
		if (!row) throw Error("Access request is unknown, expired or already used");
		const req = JSON.parse(row.data);
		if (req.scope !== "once") {
			const grant = db.prepare("SELECT data FROM grants WHERE id=?").get(req.grantId);
			if (!grant || !grantMatches(JSON.parse(grant.data), req)) throw Error("Project access was revoked or expired");
		}
		return req;
	});
}
