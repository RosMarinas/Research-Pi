import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
const run = promisify(execFile);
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
export async function workspaceIndex(install, stateRoot, hosts) {
  const { resolveResearchRuntime } = await import(
    pathToFileURL(join(install, ".pi/lib/research-runtime.mjs"))
  );
  const runtimeRoot = join(stateRoot, "runtime", "projects"),
    index = new Map(),
    repos = new Map();
  async function entry(cwd, tree, main, host) {
    const id =
      host?.id || createHash("sha256").update(cwd).digest("hex").slice(0, 24);
    if (index.has(id) && !host) return;
    const identity = await resolveResearchRuntime(cwd, { runtimeRoot });
    const suffix = tree ? relative(tree.path, cwd) : "";
    index.set(id, {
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
      connected: !!host?.gateway,
      running: !!host,
      instance: host?.instance,
    });
  }
  for (const host of hosts) {
    let trees = [];
    try {
      const common = (
        await run("git", [
          "-C",
          host.cwd,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ])
      ).stdout.trim();
      if (!repos.has(common)) {
        const found = readTrees(
          (
            await run("git", [
              "-C",
              host.cwd,
              "worktree",
              "list",
              "--porcelain",
              "-z",
            ])
          ).stdout,
        );
        const valid = [];
        for (const tree of found) {
          try {
            valid.push({ ...tree, path: await realpath(tree.path) });
          } catch {}
        }
        repos.set(common, valid);
        for (const tree of valid)
          await entry(
            tree.path,
            tree,
            valid[0]?.path,
            hosts.find((h) => h.cwd === tree.path),
          );
      }
      trees = repos.get(common);
    } catch {}
    const own = trees
      ?.filter((t) => host.cwd === t.path || host.cwd.startsWith(t.path + "/"))
      .sort((a, b) => b.path.length - a.path.length)[0];
    await entry(host.cwd, own, trees?.[0]?.path, host);
  }
  return [...index.values()];
}
