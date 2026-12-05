import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readdir, lstat, realpath } from "node:fs/promises";
import { resolve, join, relative, isAbsolute, sep } from "node:path";

const run = promisify(execFile);
const gitRoots = new Map();
const statusReads = new Map();
const rootTtl = 3000;
const statusTtl = 1000;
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

function cacheRead(cache, key, ttl, load) {
  const old = cache.get(key);
  if (old && Date.now() - old.at < ttl) {
    cache.delete(key);
    cache.set(key, old);
    return old.promise;
  }
  let entry;
  const promise = Promise.resolve()
    .then(load)
    .catch((error) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
  entry = { at: Date.now(), promise };
  cache.set(key, entry);
  if (cache.size > 64) cache.delete(cache.keys().next().value);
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
  if (exists) {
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

async function gitStatus(repo, dir) {
  const key = repo.root + "\0" + repo.prefix + "\0" + dir;
  return cacheRead(statusReads, key, statusTtl, async () => {
    const scope = [repo.prefix, dir].filter(Boolean).join("/") || ".";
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
  });
}

function checkIgnore(repo, paths) {
  if (!paths.length) return Promise.resolve(new Set());
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      ["check-ignore", "-z", "--stdin"],
      { cwd: repo.root, stdio: ["pipe", "pipe", "pipe"] },
    );
    const out = [];
    const errors = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => errors.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0 && code !== 1) {
        reject(Error(Buffer.concat(errors).toString("utf8").trim() || "Git ignore check failed"));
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
      resolve(ignored);
    });
    child.stdin.end(
      paths
        .map((path) => "./" + [repo.prefix, path].filter(Boolean).join("/"))
        .join("\0") + "\0",
    );
  });
}

async function trackedIgnoredDirectories(repo, dirs) {
  const visible = new Set();
  for (let i = 0; i < dirs.length; i += 128) {
    const batch = dirs.slice(i, i + 128);
    const repoDirs = batch.map((dir) =>
      [repo.prefix, dir].filter(Boolean).join("/"),
    );
    const { stdout } = await run(
      "git",
      [
        "--literal-pathspecs",
        "ls-files",
        "--cached",
        "-z",
        "--",
        ...repoDirs,
      ],
      { cwd: repo.root, timeout: 2500, maxBuffer: 8 * 1024 * 1024 },
    );
    for (const path of stdout.split("\0").filter(Boolean)) {
      let local = path;
      if (repo.prefix) {
        if (path === repo.prefix) local = "";
        else if (path.startsWith(repo.prefix + "/"))
          local = path.slice(repo.prefix.length + 1);
        else continue;
      }
      for (const dir of batch)
        if (local === dir || local.startsWith(dir + "/")) visible.add(dir);
    }
  }
  return visible;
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
  const base = await realpath(cwd);
  const target = await directoryPath(base, dir);
  const repo = await repository(base);
  if (!target.exists && !repo) throw Error("Directory not found");
  const statuses = repo ? await gitStatus(repo, dir) : new Map();
  if (!target.exists) {
    const own = statuses.get(dir);
    const hasChildren = [...statuses.keys()].some((path) => path.startsWith(dir + "/"));
    if (own && !own.directory) throw Error("Path is not a directory");
    if (!(own && own.directory) && !hasChildren) throw Error("Directory not found");
  }

  const disk = target.exists
    ? await readdir(target.absolute, { withFileTypes: true })
    : [];
  const directPaths = disk
    .filter((entry) => entry.name !== ".git")
    .map((entry) => publicPath(dir, entry.name));
  const ignored = repo ? await checkIgnore(repo, directPaths) : new Set();
  const ignoredDirs = disk
    .filter(
      (entry) =>
        entry.name !== ".git" &&
        entry.isDirectory() &&
        ignored.has(publicPath(dir, entry.name)),
    )
    .map((entry) => publicPath(dir, entry.name));
  if (repo && ignoredDirs.length) {
    const trackedDirs = await trackedIgnoredDirectories(repo, ignoredDirs);
    for (const path of trackedDirs) ignored.delete(path);
  }

  const rootStatus = statuses.get(dir);
  const inherited =
    rootStatus?.directory && rootStatus.status === "untracked"
      ? "untracked"
      : "clean";
  const aggregate = repo ? directoryStatuses(statuses) : new Map();
  const entries = new Map();

  for (const item of disk) {
    if (item.name === ".git") continue;
    const path = publicPath(dir, item.name);
    if (ignored.has(path)) continue;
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
    if (!name || name === ".git") continue;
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
