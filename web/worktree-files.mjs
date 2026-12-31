import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readdir, lstat, realpath } from "node:fs/promises";
import { resolve, join, relative, isAbsolute, sep } from "node:path";

const run = promisify(execFile);
const gitRoots = new Map();
const statusReads = new Map();
const fileListCache = new Map();
const changesCache = new Map();
const realPaths = new Map();
const rootTtl = 3000;
const statusTtl = 2500;
const changesTtl = 2500;
const fileListTtl = 5000;
const managedCaches = [
  { map: gitRoots, ttl: rootTtl },
  { map: statusReads, ttl: statusTtl },
  { map: fileListCache, ttl: fileListTtl },
  { map: changesCache, ttl: changesTtl },
  { map: realPaths, ttl: rootTtl },
];
let sweepTimer = null;

function ensureSweepTimer() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    let active = 0;
    for (const { map, ttl } of managedCaches) {
      for (const [k, entry] of map) {
        if (now - entry.at >= ttl) map.delete(k);
      }
      active += map.size;
    }
    if (active === 0) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, 15_000);
  sweepTimer.unref();
}

const statusRank = new Map([
  ["clean", 0],
  ["deleted", 1],
  ["untracked", 2],
  ["added", 3],
  ["renamed", 4],
  ["typechanged", 5],
  ["modified", 6],
  ["conflict", 7],
]);

function enforceCacheBudget(cache, maxEntries, maxBytes) {
  while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  if (maxBytes > 0) {
    let total = 0;
    for (const item of cache.values()) total += item.bytes || 0;
    while (total > maxBytes && cache.size > 1) {
      const oldestKey = cache.keys().next().value;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      total -= oldest?.bytes || 0;
    }
  }
}

function cacheRead(
  cache,
  key,
  ttl,
  load,
  { maxEntries = 64, maxBytes = 0, estimateBytes = null } = {},
) {
  const now = Date.now();
  const old = cache.get(key);
  if (old && now - old.at < ttl) {
    cache.delete(key);
    cache.set(key, old);
    return old.promise;
  }
  if (old) cache.delete(key);
  let entry;
  const promise = Promise.resolve()
    .then(load)
    .then((value) => {
      if (cache.get(key) === entry && estimateBytes) {
        entry.bytes = estimateBytes(value);
        enforceCacheBudget(cache, maxEntries, maxBytes);
      }
      return value;
    })
    .catch((error) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
  entry = { at: now, promise, bytes: 0 };
  cache.set(key, entry);
  enforceCacheBudget(cache, maxEntries, maxBytes);
  ensureSweepTimer();
  return promise;
}

function normalizedRelativePath(value) {
  return String(value || "")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function statusForCode(code) {
  if (code === "??") return "untracked";
  if (code.includes("U") || code === "AA" || code === "DD") return "conflict";
  if (code.includes("D")) return "deleted";
  if (code.includes("R") || code.includes("C")) return "renamed";
  if (code.includes("A")) return "added";
  if (code.includes("T")) return "typechanged";
  if (code.includes("M")) return "modified";
  return "clean";
}

export function parsePorcelain(output) {
  const records = new Map();
  const fields = String(output || "").split("\0");
  for (let i = 0; i < fields.length; ) {
    const record = fields[i++];
    if (!record || record.length < 4) continue;
    const code = record.slice(0, 2);
    const rawPath = record.slice(3);
    if (!rawPath) continue;
    const status = statusForCode(code);
    const path = normalizedRelativePath(rawPath);
    if (path) records.set(path, { status, directory: rawPath.endsWith("/") });
    if (code.includes("R") || code.includes("C")) i++;
  }
  return records;
}

function inside(base, target) {
  const rel = relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function normalizeDirectory(value) {
  if (typeof value !== "string" || value.length > 4096 || value.includes("\0"))
    throw Error("Invalid directory path");
  if (
    value.startsWith("/") ||
    value.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(value)
  )
    throw Error("Directory path must be relative");
  const parts = value.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) throw Error("Directory path escapes the project");
  return parts.join("/");
}

async function resolveBase(cwd) {
  return cacheRead(realPaths, cwd, rootTtl, () => realpath(cwd));
}

async function directoryPath(base, dir) {
  let current = base;
  let exists = true;
  const parts = dir ? dir.split("/") : [];
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    if (!exists) continue;
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        exists = false;
        continue;
      }
      throw error;
    }
    if (info.isSymbolicLink()) throw Error("Cannot browse through a symbolic link");
    if (!info.isDirectory()) throw Error("Path is not a directory");
  }
  if (exists && dir) {
    const target = await realpath(current);
    if (!inside(base, target)) throw Error("Directory is outside the project");
  }
  return { absolute: current, exists };
}

async function repository(base) {
  return cacheRead(gitRoots, base, rootTtl, async () => {
    try {
      const result = await run("git", ["rev-parse", "--show-toplevel"], {
        cwd: base,
        timeout: 2000,
        maxBuffer: 64 * 1024,
      });
      const root = await realpath(result.stdout.trim());
      if (!inside(root, base)) return null;
      return {
        root,
        prefix: relative(root, base).split(sep).join("/"),
      };
    } catch (error) {
      if (
        error.code === "ENOENT" ||
        /not a git repository|not a git directory/i.test(error.stderr || "")
      )
        return null;
      throw error;
    }
  });
}

async function gitStatus(repo) {
  const key = repo.root + "\0" + repo.prefix;
  return cacheRead(
    statusReads,
    key,
    statusTtl,
    async () => {
      const scope = repo.prefix || ".";
      const { stdout } = await run(
        "git",
        [
          "--no-optional-locks",
          "--literal-pathspecs",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=normal",
          "--",
          scope,
        ],
        { cwd: repo.root, timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
      );
      const records = new Map();
      for (const [path, record] of parsePorcelain(stdout)) {
        let local = path;
        if (repo.prefix) {
          if (path === repo.prefix) local = "";
          else if (path.startsWith(repo.prefix + "/"))
            local = path.slice(repo.prefix.length + 1);
          else continue;
        }
        records.set(local, record);
      }
      return records;
    },
    { maxEntries: 32 },
  );
}

function sliceGitStatus(allStatuses, dir) {
  if (!dir) return { statuses: allStatuses, untrackedAncestor: false };
  const statuses = new Map();
  const prefix = dir + "/";
  for (const [path, record] of allStatuses) {
    if (path === dir || path.startsWith(prefix)) statuses.set(path, record);
  }
  let untrackedAncestor = false;
  const parts = dir.split("/");
  for (let i = 1; i < parts.length; i++) {
    const rec = allStatuses.get(parts.slice(0, i).join("/"));
    if (rec?.directory && rec.status === "untracked") {
      untrackedAncestor = true;
      break;
    }
  }
  return { statuses, untrackedAncestor };
}

export function checkIgnore(
  repo,
  paths,
  { spawnProcess = spawn, timeoutMs = 4000, maxBuffer = 4 * 1024 * 1024 } = {},
) {
  if (!paths.length) return Promise.resolve(new Set());
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let child;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    try {
      child = spawnProcess(
        "git",
        ["check-ignore", "-z", "--stdin"],
        { cwd: repo.root, stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (error) {
      finish(error);
      return;
    }
    const out = [];
    const errors = [];
    let outBytes = 0;
    let errBytes = 0;
    const maxErrBytes = 256 * 1024;
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish(Error("Git ignore check timed out"));
    }, timeoutMs);
    timer.unref?.();
    child.stdin?.on("error", () => {});
    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outBytes += buf.length;
      if (outBytes > maxBuffer) {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish(Error("Git ignore check exceeded output limit"));
        return;
      }
      out.push(buf);
    });
    child.stderr?.on("data", (chunk) => {
      if (settled || errBytes >= maxErrBytes) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = maxErrBytes - errBytes;
      errors.push(buf.length > room ? buf.subarray(0, room) : buf);
      errBytes += Math.min(buf.length, room);
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (settled) return;
      if (signal || (code !== 0 && code !== 1)) {
        finish(
          Error(
            Buffer.concat(errors).toString("utf8").trim() ||
              "Git ignore check failed",
          ),
        );
        return;
      }
      const ignored = new Set();
      for (const raw of Buffer.concat(out).toString("utf8").split("\0").filter(Boolean)) {
        let path = normalizedRelativePath(raw);
        if (repo.prefix) {
          if (path === repo.prefix) path = "";
          else if (path.startsWith(repo.prefix + "/"))
            path = path.slice(repo.prefix.length + 1);
          else continue;
        }
        if (path) ignored.add(path);
      }
      finish(null, ignored);
    });
    try {
      child.stdin?.end(
        paths
          .map((path) => "./" + [repo.prefix, path].filter(Boolean).join("/"))
          .join("\0") + "\0",
      );
    } catch {}
  });
}

function aggregateStatus(values) {
  let result = "clean";
  for (const value of values) {
    if ((statusRank.get(value) || 0) > (statusRank.get(result) || 0))
      result = value;
  }
  return result;
}

function directoryStatuses(statuses) {
  const values = new Map();
  function add(path, status) {
    if (!values.has(path)) values.set(path, []);
    values.get(path).push(status);
  }
  for (const [path, record] of statuses) {
    const parts = path.split("/");
    if (record.directory) add(path, record.status);
    for (let i = 1; i < parts.length; i++)
      add(parts.slice(0, i).join("/"), record.status);
  }
  return values;
}

function relativeChild(dir, path) {
  if (!dir) return path;
  if (path === dir) return "";
  const prefix = dir + "/";
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

function publicPath(dir, name) {
  return dir ? dir + "/" + name : name;
}

export async function listWorktreeFiles(cwd, requestedDir = "") {
  const dir = normalizeDirectory(requestedDir);
  const base = await resolveBase(cwd);
  const target = await directoryPath(base, dir);
  const repo = await repository(base);
  if (!target.exists && !repo) throw Error("Directory not found");
  const allStatuses = repo ? await gitStatus(repo) : new Map();
  const { statuses, untrackedAncestor } = sliceGitStatus(allStatuses, dir);
  if (!target.exists) {
    const own = statuses.get(dir);
    const hasChildren = [...statuses.keys()].some((path) => path.startsWith(dir + "/"));
    if (own && !own.directory) throw Error("Path is not a directory");
    if (!(own && own.directory) && !hasChildren) throw Error("Directory not found");
  }

  const hidden = new Set([".git", ".DS_Store"]);
  const disk = target.exists
    ? (await readdir(target.absolute, { withFileTypes: true })).filter(item => !hidden.has(item.name))
    : [];
  // Git can collapse an untracked directory to one status record. Its
  // ignored children are still browsable, but should not inherit that mark.
  let untrackedParent =
    statuses.get(dir)?.status === "untracked" && statuses.get(dir).directory;
  if (!untrackedParent && untrackedAncestor && target.exists && repo) {
    untrackedParent = !(await checkIgnore(repo, [dir])).has(dir);
  }
  const ignored = untrackedParent
    ? await checkIgnore(repo, disk.map(item => publicPath(dir, item.name)))
    : new Set();
  const inheritedStatus = path => untrackedParent && !ignored.has(path) ? "untracked" : "clean";
  const aggregate = repo ? directoryStatuses(statuses) : new Map();
  const entries = new Map();

  for (const item of disk) {
    const path = publicPath(dir, item.name);
    const inherited = inheritedStatus(path);
    const symlink = item.isSymbolicLink();
    const directory = !symlink && item.isDirectory();
    const status = directory
      ? aggregateStatus([...(aggregate.get(path) || []), inherited])
      : statuses.get(path)?.status || inherited;
    entries.set(item.name, {
      name: item.name,
      path,
      directory,
      status,
      type: symlink ? "symlink" : directory ? "directory" : "file",
      openable: !symlink && (directory || item.isFile()),
      ...(symlink ? { symlink: true } : {}),
    });
  }

  for (const [path, record] of statuses) {
    const rest = relativeChild(dir, path);
    if (!rest) {
      if (rest === "" && record.directory && record.status === "untracked") {
        // Expanding an untracked directory inherits that status for its visible children.
      }
      continue;
    }
    const parts = rest.split("/");
    const name = parts[0];
    if (!name || hidden.has(name)) continue;
    const existing = entries.get(name);
    const nested = parts.length > 1 || record.directory;
    if (!existing) {
      const virtualPath = publicPath(dir, name);
      entries.set(name, {
        name,
        path: virtualPath,
        directory: nested,
        status: nested
          ? aggregateStatus(aggregate.get(virtualPath) || [record.status])
          : record.status,
        type: nested ? "directory" : "file",
        openable: false,
      });
    } else if (nested && !existing.symlink) {
      existing.directory = true;
      existing.type = "directory";
      existing.openable = target.exists;
    }
  }

  for (const item of entries.values()) {
    const inherited = inheritedStatus(item.path);
    if (item.directory)
      item.status = aggregateStatus([...(aggregate.get(item.path) || []), inherited]);
    else if (!item.symlink)
      item.status = statuses.get(item.path)?.status || inherited;
    if (!target.exists) item.openable = false;
  }

  return {
    entries: [...entries.values()].sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        a.name.localeCompare(b.name),
    ),
    git: !!repo,
  };
}

async function listAllWorktreePaths(base, repo) {
  return cacheRead(
    fileListCache,
    base,
    fileListTtl,
    async () => {
      if (repo) {
        const scope = repo.prefix || ".";
        const { stdout } = await run(
          "git",
          [
            "--no-optional-locks",
            "--literal-pathspecs",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            scope,
          ],
          { cwd: repo.root, timeout: 3000, maxBuffer: 16 * 1024 * 1024 },
        );
        const out = [];
        for (const raw of String(stdout || "").split("\0")) {
          if (!raw) continue;
          let local = raw;
          if (repo.prefix) {
            if (!raw.startsWith(repo.prefix + "/")) continue;
            local = raw.slice(repo.prefix.length + 1);
          }
          if (local) out.push(local);
        }
        return out;
      }

      const skip = new Set([".git", "node_modules", ".venv", "dist", "build", ".DS_Store"]);
      const out = [];
      const maxFiles = 2000;
      async function walk(dir, relPrefix, depth) {
        if (depth > 5 || out.length >= maxFiles) return;
        let items;
        try {
          items = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const item of items) {
          if (out.length >= maxFiles) break;
          if (skip.has(item.name) || item.isSymbolicLink()) continue;
          const rel = relPrefix ? relPrefix + "/" + item.name : item.name;
          if (item.isDirectory()) await walk(join(dir, item.name), rel, depth + 1);
          else if (item.isFile()) out.push(rel);
        }
      }
      await walk(base, "", 0);
      return out;
    },
    {
      maxEntries: 16,
      maxBytes: 16 * 1024 * 1024,
      estimateBytes: (list) =>
        list.reduce((sum, item) => sum + item.length * 2 + 16, 0),
    },
  );
}

const VIDEO_FILE_RE = /\.(?:mp4|m4v|webm|mov|ogv|mkv)$/i;

export async function searchWorktreeFiles(
  cwd,
  query = "",
  limit,
  { kind = "" } = {},
) {
  const normalizedKind = String(kind || "").trim().toLowerCase();
  const defaultLimit = normalizedKind === "video" ? 60 : 25;
  const parsedLimit =
    limit === undefined || limit === null ? defaultLimit : Number(limit);
  const safeLimit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(Math.trunc(parsedLimit), 100))
    : defaultLimit;
  const base = await resolveBase(cwd);
  const repo = await repository(base);
  const [paths, statuses] = await Promise.all([
    listAllWorktreePaths(base, repo),
    repo ? gitStatus(repo) : Promise.resolve(new Map()),
  ]);
  const q = String(query || "").trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  const scored = [];
  for (const path of paths) {
    if (normalizedKind === "video" && !VIDEO_FILE_RE.test(path)) continue;
    const status = statuses.get(path)?.status || "clean";
    if (!q) {
      scored.push({
        path,
        status,
        score: status !== "clean" ? 0 : 1,
      });
      continue;
    }
    const lower = path.toLowerCase();
    const baseName = path.split("/").pop().toLowerCase();
    let score = -1;
    if (baseName.startsWith(q)) score = 0;
    else if (baseName.includes(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    else if (tokens.length > 1 && tokens.every((t) => lower.includes(t))) score = 3;
    if (score >= 0) scored.push({ path, status, score });
  }
  scored.sort(
    (a, b) =>
      a.score - b.score ||
      a.path.length - b.path.length ||
      a.path.localeCompare(b.path),
  );
  return {
    files: scored.slice(0, safeLimit).map(({ path, status }) => ({
      path,
      status,
    })),
  };
}

export async function summarizeWorktreeChanges(cwd) {
  const base = await resolveBase(cwd);
  return cacheRead(
    changesCache,
    base,
    changesTtl,
    async () => {
      const repo = await repository(base);
      if (!repo) return { git: false, count: 0, added: 0, deleted: 0, files: [] };
      const statuses = await gitStatus(repo);
      if (!statuses.size) return { git: true, count: 0, added: 0, deleted: 0, files: [] };

      const scope = repo.prefix || ".";
      const numstat = async (args) => {
        const { stdout } = await run(
          "git",
          ["--no-optional-locks", "--literal-pathspecs", "diff", "--numstat", ...args, "--", scope],
          { cwd: repo.root, timeout: 4000, maxBuffer: 8 * 1024 * 1024 },
        );
        return stdout;
      };
      let rawStats = "";
      try {
        rawStats = await numstat(["HEAD"]);
      } catch {
        const [cached, work] = await Promise.all([
          numstat(["--cached"]).catch(() => ""),
          numstat([]).catch(() => ""),
        ]);
        rawStats = [cached, work].filter(Boolean).join("\n");
      }

      let added = 0;
      let deleted = 0;
      const perFile = new Map();
      for (const line of String(rawStats || "").split(/\r?\n/)) {
        if (!line) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const a = Number.parseInt(parts[0], 10);
        const d = Number.parseInt(parts[1], 10);
        let path = parts.slice(2).join("\t");
        if (repo.prefix) {
          if (!path.startsWith(repo.prefix + "/")) continue;
          path = path.slice(repo.prefix.length + 1);
        }
        const addCount = Number.isFinite(a) ? a : 0;
        const delCount = Number.isFinite(d) ? d : 0;
        added += addCount;
        deleted += delCount;
        const prev = perFile.get(path) || { added: 0, deleted: 0 };
        perFile.set(path, { added: prev.added + addCount, deleted: prev.deleted + delCount });
      }

      const files = [...statuses.entries()].slice(0, 50).map(([path, rec]) => ({
        path,
        status: rec.status,
        ...(perFile.get(path) || { added: 0, deleted: 0 }),
      }));
      return {
        git: true,
        count: statuses.size,
        added,
        deleted,
        files,
      };
    },
    { maxEntries: 32 },
  );
}
