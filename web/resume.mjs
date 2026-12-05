import { open, readdir, realpath, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
const idPattern = /^[a-zA-Z0-9-]{8,80}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// All worktrees share the install's session directory. Only the explicit chooser
// reads this index. Concurrent callers share the scan and unchanged files need
// only a stat on the next visit.
const indexes = new Map();
async function readSummary(path, file, stat) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(Math.min(stat.size, 16384));
    await f.read(buf, 0, buf.length, 0);
    const lines = buf.toString().split("\n");
    const header = JSON.parse(lines.shift());
    if (
      header.type !== "session" ||
      !idPattern.test(header.id) ||
      !file.endsWith("_" + header.id + ".jsonl") ||
      !header.cwd
    )
      return null;
    let name = "",
      first = "";
    const end = Buffer.alloc(Math.min(stat.size, 8192));
    if (stat.size > buf.length) {
      await f.read(end, 0, end.length, stat.size - end.length);
      lines.push(...end.toString().split("\n").slice(1));
    }
    for (const line of lines) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type === "session_info" && e.name) name = e.name;
      if (!first && e.type === "message" && e.message?.role === "user") {
        const c = e.message.content;
        first =
          typeof c === "string" ? c : c?.find((x) => x.type === "text")?.text;
      }
    }
    return {
      cwd: header.cwd,
      id: header.id,
      name: (name || first || "Untitled session").replace(/\s+/g, " ").slice(0, 160),
      modified: stat.mtime.toISOString(),
    };
  } finally {
    await f.close();
  }
}
async function scan(directory, cache) {
  const names = await readdir(directory).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const present = new Set(names.filter((n) => n.endsWith(".jsonl")));
  for (const file of cache.files.keys())
    if (!present.has(file)) cache.files.delete(file);
  for (const file of present) {
    const path = join(directory, file);
    try {
      const stat = await lstat(path);
      if (!stat.isFile()) {
        cache.files.delete(file);
        continue;
      }
      const tag = [stat.ino, stat.size, stat.mtimeMs].join(":");
      if (cache.files.get(file)?.tag === tag) continue;
      cache.files.delete(file);
      const data = await readSummary(path, file, stat);
      cache.files.set(file, { tag, data });
    } catch (e) {
      cache.files.delete(file);
      if (!["ENOENT", "ELOOP"].includes(e.code) && !(e instanceof SyntaxError))
        throw e;
    }
  }
  cache.at = Date.now();
}
export async function listSessions(directory, cwd) {
  const cache = indexes.get(directory) || {
    files: new Map(),
    at: 0,
    pending: null,
  };
  indexes.set(directory, cache);
  if (Date.now() - cache.at > 5000) {
    cache.pending ??= scan(directory, cache).finally(() => {
      cache.pending = null;
    });
    await cache.pending;
  }
  const base = await realpath(cwd),
    paths = new Map(),
    rows = [];
  for (const { data } of cache.files.values()) {
    if (!data) continue;
    const { cwd: owner, ...item } = data;
    if (!paths.has(owner))
      paths.set(owner, await realpath(owner).catch(() => null));
    if (paths.get(owner) === base) rows.push(item);
  }
  return rows.sort((a, b) => b.modified.localeCompare(a.modified));
}
const inProgress = new Set();
export async function resumeSession({
  directory,
  project,
  target,
  owner,
  WS,
  Terminal,
  cookie,
  checkOtherOwners,
}) {
  if (!idPattern.test(target) || !idPattern.test(owner) || target === owner)
    throw Error("Select another saved session");
  if (inProgress.has(project.instance)) throw Error("Session switch already in progress");
  inProgress.add(project.instance);
  const url = project.gateway,
    headers = {
      Cookie: cookie,
      Origin: url.origin,
      "Content-Type": "application/json",
    };
  let socket,
    term,
    seq = -1,
    hasSnapshot = false,
    disconnected = false,
    opened = false,
    submitted = false;
  const state = async () => {
    const r = await fetch(url.origin + "/api/session", {
      headers,
      signal: AbortSignal.timeout(6000),
    });
    const d = await r.json();
    if (!r.ok) throw Error(d.error || "Host not connected");
    return d.result;
  };
  const lines = () => {
    if (!term) return [];
    const b = term.buffer.active;
    return Array.from(
      { length: term.rows },
      (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) || "",
    );
  };
  const isPicker = (rows) =>
    rows.some((s) => s.includes("Resume Session")) &&
    rows.some((s) => s.includes("re:<pattern>"));
  const until = async (fn, reason, timeout = 30000) => {
    const end = Date.now() + timeout;
    do {
      if (disconnected) throw Error("Host connection closed");
      if (await fn()) return;
      await sleep(80);
    } while (Date.now() < end);
    throw Error(reason);
  };
  const input = (data) => socket.send(JSON.stringify({ type: "input", data }));
  const query = "re:^" + target;
  try {
    const candidates = (await listSessions(directory, project.cwd)).filter(
      (s) => s.id === target,
    );
    if (candidates.length !== 1) throw Error("No unique matching session in this worktree");
    await checkOtherOwners(target);
    const current = await state();
    if (
      current?.sessionId !== owner ||
      !current.idle ||
      current.nativePrompt ||
      current.dialogs?.length
    )
      throw Error("Active session changed or is currently running");
    socket = new WS("ws://" + url.host + "/ws", {
      origin: url.origin,
      headers: { Cookie: cookie },
    });
    socket.on("error", () => (disconnected = true));
    socket.on("close", () => (disconnected = true));
    socket.on("message", (raw) => {
      const e = JSON.parse(raw);
      if (e.type === "terminal_snapshot") {
        term = new Terminal({
          cols: e.cols,
          rows: e.rows,
          scrollback: 0,
          allowProposedApi: true,
        });
        seq = e.seq;
        term.write(e.data, () => {
          hasSnapshot = true;
        });
      } else if (term && e.type === "terminal_resize")
        term.resize(e.cols, e.rows);
      else if (term && e.type === "terminal" && e.seq > seq) {
        seq = e.seq;
        term.write(e.data);
      }
    });
    await until(() => hasSnapshot, "Timed out waiting for Host terminal view", 7000);
    if (isPicker(lines()))
      throw Error("Host resume picker is already open; finish or close it first");
    const r = await fetch(url.origin + "/api/command", {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: randomUUID(),
        sessionId: owner,
        method: "terminal.command",
        params: { command: "/resume" },
      }),
      signal: AbortSignal.timeout(7000),
    });
    const ack = await r.json();
    if (!r.ok || !ack.ok) throw Error(ack.error || "Unable to open session picker");
    await until(() => isPicker(lines()), "Pi session picker not detected");
    opened = true;
    input(query);
    await until(() => {
      const rows = lines();
      return (
        isPicker(rows) &&
        rows.some((s) => s.includes(query)) &&
        !rows.some((s) => /Loading (?:\d|\.\.\.)/.test(s)) &&
        rows.filter((s) => /^\s*› /.test(s)).length === 1
      );
    }, "Pi did not match the target session");
    const before = await state();
    if (
      before?.sessionId !== owner ||
      !before.idle ||
      !isPicker(lines()) ||
      !lines().some((s) => s.includes(query))
    )
      throw Error("Session picker state changed");
    submitted = true;
    input("\r");
    await until(
      async () => {
        const s = await state().catch(() => null);
        return s?.ready && s.sessionId === target;
      },
      "Host did not confirm resuming target session",
      15000,
    );
    return { sessionId: target };
  } finally {
    if (opened && !submitted && !disconnected && isPicker(lines()))
      input("\x1b");
    socket?.close();
    term?.dispose();
    inProgress.delete(project.instance);
  }
}
