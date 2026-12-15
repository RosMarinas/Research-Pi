import {changeHostSession} from "./session-transfer.mjs";
import { open, readdir, realpath, lstat } from "node:fs/promises";
import { constants, watch as watchFs } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const idPattern = /^[a-zA-Z0-9-]{8,80}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SCAN_CONCURRENCY = 16;
const HEAD_BYTES = 32768;
const TAIL_BYTES = 32768;
const REALPATH_TTL_MS = 30_000;
const REALPATH_MAX_ENTRIES = 128;

// All worktrees share the install's session directory. Only the explicit chooser
// reads this index. Concurrent callers share the scan and unchanged files need
// only a stat on the next visit.
const indexes = new Map();
const realpathCache = new Map();

async function cachedRealpath(target) {
  const now = Date.now();
  const cached = realpathCache.get(target);
  if (cached && now - cached.at < REALPATH_TTL_MS) {
    realpathCache.delete(target);
    realpathCache.set(target, cached);
    return cached.value;
  }
  const value = await realpath(target).catch(() => null);
  realpathCache.set(target, { at: now, value });
  if (realpathCache.size > REALPATH_MAX_ENTRIES) {
    realpathCache.delete(realpathCache.keys().next().value);
  }
  return value;
}

async function runConcurrent(items, limit, fn) {
  if (!items.length) return;
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}

function decodeCompleteLines(buf, { dropFirst = false, dropLast = false } = {}) {
  let slice = buf;
  if (dropFirst) {
    const firstNl = slice.indexOf(10);
    if (firstNl < 0) return [];
    slice = slice.subarray(firstNl + 1);
  }
  if (dropLast) {
    const lastNl = slice.lastIndexOf(10);
    if (lastNl < 0) return [];
    slice = slice.subarray(0, lastNl);
  }
  if (!slice.length) return [];
  const decoder = new StringDecoder("utf8");
  const text = decoder.write(slice) + decoder.end();
  return text.split(/\r?\n/);
}

async function readSummary(path, file, stat) {
  if (!stat.size) return null;
  const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const headLen = Math.min(stat.size, HEAD_BYTES);
    const buf = Buffer.alloc(headLen);
    let headGot = 0;
    while (headGot < headLen) {
      const r = await f.read(buf, headGot, headLen - headGot, headGot);
      if (!r.bytesRead) break;
      headGot += r.bytesRead;
    }
    const headSlice = buf.subarray(0, headGot);
    const headTruncated = stat.size > headGot;
    const headLines = decodeCompleteLines(headSlice, { dropLast: headTruncated });
    if (!headLines.length) return null;
    const header = JSON.parse(headLines.shift());
    if (
      header.type !== "session" ||
      !idPattern.test(header.id) ||
      !file.endsWith("_" + header.id + ".jsonl") ||
      !header.cwd
    )
      return null;
    let name = "",
      first = "";
    const lines = headLines;
    if (headTruncated) {
      const tailLen = Math.min(stat.size - headGot, TAIL_BYTES);
      const end = Buffer.alloc(tailLen);
      let tailGot = 0;
      const tailOffset = stat.size - tailLen;
      while (tailGot < tailLen) {
        const r = await f.read(end, tailGot, tailLen - tailGot, tailOffset + tailGot);
        if (!r.bytesRead) break;
        tailGot += r.bytesRead;
      }
      lines.push(
        ...decodeCompleteLines(end.subarray(0, tailGot), { dropFirst: true }),
      );
    }
    for (const line of lines) {
      if (!line) continue;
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

function attachWatcher(directory, cache) {
  if (cache.watcher) return;
  try {
    const watcher = watchFs(directory, { persistent: false }, () => {
      cache.dirty = true;
    });
    watcher.on("error", () => {
      try {
        watcher.close();
      } catch {}
      if (cache.watcher === watcher) cache.watcher = null;
    });
    watcher.unref?.();
    cache.watcher = watcher;
  } catch {
    cache.watcher = null;
  }
}

async function scan(directory, cache) {
  const names = await readdir(directory).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  attachWatcher(directory, cache);
  const present = new Set(names.filter((n) => n.endsWith(".jsonl")));
  for (const file of cache.files.keys())
    if (!present.has(file)) cache.files.delete(file);
  const filesToCheck = [...present];
  await runConcurrent(filesToCheck, SCAN_CONCURRENCY, async (file) => {
    const path = join(directory, file);
    try {
      const stat = await lstat(path);
      if (!stat.isFile()) {
        cache.files.delete(file);
        return;
      }
      const tag = [stat.ino, stat.size, stat.mtimeMs].join(":");
      if (cache.files.get(file)?.tag === tag) return;
      cache.files.delete(file);
      const data = await readSummary(path, file, stat);
      cache.files.set(file, { tag, data });
    } catch (e) {
      cache.files.delete(file);
      if (!["ENOENT", "ELOOP"].includes(e.code) && !(e instanceof SyntaxError))
        throw e;
    }
  });
  cache.at = Date.now();
  cache.dirty = false;
}

export async function listSessions(directory, cwd, withFilename = false) {
  const cache = indexes.get(directory) || {
    files: new Map(),
    at: 0,
    pending: null,
    dirty: true,
    watcher: null,
  };
  indexes.set(directory, cache);
  const ttl = cache.watcher ? 15_000 : 5000;
  if (cache.dirty || Date.now() - cache.at > ttl) {
    cache.pending ??= scan(directory, cache).finally(() => {
      cache.pending = null;
    });
    await cache.pending;
  }
  const base = await realpath(cwd);
  const owners = new Set();
  for (const { data } of cache.files.values()) {
    if (data?.cwd) owners.add(data.cwd);
  }
  const paths = new Map();
  await runConcurrent([...owners], SCAN_CONCURRENCY, async (owner) => {
    paths.set(owner, await cachedRealpath(owner));
  });
  const rows = [];
  for (const [file, { data }] of cache.files) {
    if (!data) continue;
    const { cwd: owner, ...item } = data;
    if (paths.get(owner) === base) rows.push(withFilename ? { ...item, file } : item);
  }
  return rows.sort((a, b) => b.modified.localeCompare(a.modified));
}
const inProgress = new Set();
export async function resumeSession({
  directory,
  project,
  bridge,
  target,
  owner,
  Terminal,
  checkOtherOwners,
}) {
  if (!idPattern.test(target) || !idPattern.test(owner) || target === owner)
    throw Error("Select another saved session");
  if (inProgress.has(project.instance)) throw Error("Session switch already in progress");
  inProgress.add(project.instance);
  let termSession,
    term,
    seq = -1,
    hasSnapshot = false,
    disconnected = false,
    opened = false,
    submitted = false;
  const state = async () => await bridge.getState();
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
  const input = (data) => termSession?.sendInput(data);
  const query = "re:^" + target;
  try {
    const candidates = (await listSessions(directory, project.cwd, true)).filter(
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
    if (current.webCatalogId) {
      const result = await changeHostSession(bridge,owner,"session.resume",{file:join(directory,candidates[0].file)});
      if (result.cancelled) throw Error("Session resume cancelled");
      if (result.sessionId !== target) throw Error("Host did not confirm the selected session");
      return result;
    }
    termSession = bridge.openTerminalSession();
    termSession.onClose(() => (disconnected = true));
    termSession.onEvent((e) => {
      if (e.type === "terminal_snapshot") {
        term?.dispose();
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
    await bridge.command({
      id: randomUUID(),
      sessionId: owner,
      method: "terminal.command",
      params: { command: "/resume" },
    });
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
    termSession?.close();
    term?.dispose();
    inProgress.delete(project.instance);
  }
}
