import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const run = promisify(execFile);
const WORKSPACE_INDEX_TTL_MS = 3000;
const WORKSPACE_ENTRY_TTL_MS = 5000;
const GIT_TIMEOUT_MS = 3000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const CONCURRENCY = 8;

const runtimeModuleCache = new Map();
const indexCache = new Map();
const entryCache = new Map();

function loadRuntimeModule(install) {
  let mod = runtimeModuleCache.get(install);
  if (!mod) {
    mod = import(
      pathToFileURL(join(install, ".pi/lib/research-runtime.mjs"))
    ).catch((err) => {
      if (runtimeModuleCache.get(install) === mod) runtimeModuleCache.delete(install);
      throw err;
    });
    runtimeModuleCache.set(install, mod);
  }
  return mod;
}

async function mapConcurrent(items, limit, fn) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function readTrees(output) {
  return output
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const fields = record.split("\0"),
        field = (k) =>
          fields.find((v) => v.startsWith(k + " "))?.slice(k.length + 1);
      return {
        path: field("worktree"),
        branch:
          field("branch")?.replace(/^refs\/heads\//, "") ||
          field("HEAD")?.slice(0, 8),
        skip: fields.some((v) => v === "bare" || v.startsWith("prunable")),
      };
    })
    .filter((t) => t.path && !t.skip);
}

function hostsSignature(hosts) {
  return hosts
    .map((h) => `${h.id}\0${h.instance || ""}\0${h.cwd}`)
    .sort()
    .join("\n");
}

export function invalidateWorkspaceIndex(stateRoot) {
  if (!stateRoot) {
    indexCache.clear();
    entryCache.clear();
    return;
  }
  for (const key of [...indexCache.keys()]) {
    if (key.endsWith("\0" + stateRoot)) indexCache.delete(key);
  }
  entryCache.delete(stateRoot);
}

export function cachedWorkspaceEntry(stateRoot, id) {
  const saved = entryCache.get(stateRoot);
  if (!saved) return null;
  if (Date.now() - saved.at > WORKSPACE_ENTRY_TTL_MS) {
    entryCache.delete(stateRoot);
    return null;
  }
  return saved.byId.get(id) || null;
}

async function computeWorkspaceIndex(install, stateRoot, hosts) {
  const { resolveResearchRuntime } = await loadRuntimeModule(install);
  const runtimeRoot = join(stateRoot, "runtime", "projects");
  const hostsByCwd = new Map();
  for (const host of hosts) {
    if (!hostsByCwd.has(host.cwd)) hostsByCwd.set(host.cwd, host);
  }

  // 1. Discover git common-dir per unique host cwd in parallel with timeout.
  const uniqueCwds = [...hostsByCwd.keys()];
  const commonByCwd = new Map();
  await mapConcurrent(uniqueCwds, CONCURRENCY, async (cwd) => {
    try {
      const { stdout } = await run(
        "git",
        ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
      );
      const common = stdout.trim();
      if (common) commonByCwd.set(cwd, common);
    } catch {}
  });

  // 2. List worktrees once per unique git common-dir in parallel with timeout.
  const repoSampleCwd = new Map();
  for (const [cwd, common] of commonByCwd) {
    if (!repoSampleCwd.has(common)) repoSampleCwd.set(common, cwd);
  }
  const repos = new Map();
  await mapConcurrent([...repoSampleCwd.entries()], CONCURRENCY, async ([common, cwd]) => {
    try {
      const { stdout } = await run(
        "git",
        ["-C", cwd, "worktree", "list", "--porcelain", "-z"],
        { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
      );
      const found = readTrees(stdout);
      const resolved = await mapConcurrent(found, CONCURRENCY, async (tree) => {
        try {
          return { ...tree, path: await realpath(tree.path) };
        } catch {
          return null;
        }
      });
      repos.set(common, resolved.filter(Boolean));
    } catch {
      repos.set(common, []);
    }
  });

  // 3. Deduplicate worktree + host entries before resolving runtime identities.
  const targets = new Map();
  const seenRepos = new Set();
  for (const host of hosts) {
    const common = commonByCwd.get(host.cwd);
    const trees = common ? repos.get(common) || [] : [];
    if (common && !seenRepos.has(common)) {
      seenRepos.add(common);
      const main = trees[0]?.path;
      for (const tree of trees) {
        const treeHost = hostsByCwd.get(tree.path);
        const id =
          treeHost?.id ||
          createHash("sha256").update(tree.path).digest("hex").slice(0, 24);
        if (targets.has(id) && !treeHost) continue;
        targets.set(id, { id, cwd: tree.path, tree, main, host: treeHost });
      }
    }
    const existing = targets.get(host.id);
    if (existing && existing.host === host && existing.cwd === host.cwd) {
      continue;
    }
    const own = trees
      .filter((t) => host.cwd === t.path || host.cwd.startsWith(t.path + "/"))
      .sort((a, b) => b.path.length - a.path.length)[0];
    targets.set(host.id, {
      id: host.id,
      cwd: host.cwd,
      tree: own,
      main: trees[0]?.path,
      host,
    });
  }

  // 4. Resolve research runtime identity for each deduplicated entry in parallel.
  const targetList = [...targets.values()];
  const entries = await mapConcurrent(targetList, CONCURRENCY, async ({ id, cwd, tree, main, host }) => {
    const identity = await resolveResearchRuntime(cwd, { runtimeRoot });
    const suffix = tree ? relative(tree.path, cwd) : "";
    return {
      id,
      cwd,
      name: basename(cwd),
      projectKey: identity.projectKey,
      projectName: basename(main || identity.workspaceRoot),
      treeLabel:
        (tree?.branch || basename(identity.workspaceRoot)) +
        (suffix ? " / " + suffix : ""),
      branchName: identity.branchName,
      branchId: identity.branchId,
      workspaceKey: identity.workspaceKey,
      main: tree?.path === main && !suffix,
      connected: !!host,
      running: !!host,
      instance: host?.instance,
    };
  });

  const byId = new Map(entries.map((item) => [item.id, item]));
  entryCache.set(stateRoot, { at: Date.now(), byId });
  if (entryCache.size > 16) entryCache.delete(entryCache.keys().next().value);
  return entries;
}

export async function workspaceIndex(install, stateRoot, hosts) {
  const key = install + "\0" + stateRoot;
  const sig = hostsSignature(hosts);
  const now = Date.now();
  const cached = indexCache.get(key);
  if (cached && cached.sig === sig) {
    if (cached.promise) return await cached.promise;
    if (now - cached.at < WORKSPACE_INDEX_TTL_MS) return cached.value;
  }
  const slot = { sig, at: now, value: null, promise: null };
  slot.promise = computeWorkspaceIndex(install, stateRoot, hosts)
    .then((value) => {
      if (indexCache.get(key) === slot) {
        slot.value = value;
        slot.at = Date.now();
        slot.promise = null;
      }
      return value;
    })
    .catch((err) => {
      if (indexCache.get(key) === slot) indexCache.delete(key);
      throw err;
    });
  indexCache.set(key, slot);
  if (indexCache.size > 16) indexCache.delete(indexCache.keys().next().value);
  return await slot.promise;
}
