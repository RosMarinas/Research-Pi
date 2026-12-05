import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listWorktreeFiles, parsePorcelain } from "./worktree-files.mjs";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, stdio: "ignore" });
}

async function temporary() {
  return mkdtemp(join(tmpdir(), "rpi-file-tree-"));
}

test("porcelain parser handles NUL paths, rename pairs, and conflicts", () => {
  const parsed = parsePorcelain(
    " M file with spaces.txt\0?? new-dir/\0R  renamed.txt\0old.txt\0UU conflict.txt\0",
  );
  assert.deepEqual(parsed.get("file with spaces.txt"), {
    status: "modified",
    directory: false,
  });
  assert.deepEqual(parsed.get("new-dir"), {
    status: "untracked",
    directory: true,
  });
  assert.deepEqual(parsed.get("renamed.txt"), {
    status: "renamed",
    directory: false,
  });
  assert.equal(parsed.has("old.txt"), false);
  assert.equal(parsed.get("conflict.txt").status, "conflict");
});

test("Git tree lists clean and dirty paths, aggregates directories, and keeps deletions", async () => {
  const root = await temporary();
  try {
    const cwd = join(root, "project");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(join(cwd, "gone"), { recursive: true });
    await writeFile(join(cwd, ".gitignore"), "ignored.txt\nignored-dir/\n");
    await writeFile(join(cwd, "clean.txt"), "clean\n");
    await writeFile(join(cwd, "src", "clean.py"), "clean\n");
    await writeFile(join(cwd, "src", "modified.py"), "before\n");
    await writeFile(join(cwd, "src", "deleted.py"), "deleted\n");
    await writeFile(join(cwd, "src", "old-name.py"), "rename\n");
    await writeFile(join(cwd, "gone", "old.py"), "gone\n");
    git(cwd, ["init", "-q"]);
    git(cwd, ["add", "."]);
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "initial",
    ]);
    await mkdir(join(cwd, "ignored-dir"));
    await writeFile(join(cwd, "ignored-dir", "tracked.txt"), "tracked\n");
    git(cwd, ["add", "-f", "ignored-dir/tracked.txt"]);
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "forced tracked file",
    ]);

    await writeFile(join(cwd, "src", "modified.py"), "changed\n");
    await writeFile(join(cwd, "src", "staged.py"), "staged\n");
    git(cwd, ["add", "src/staged.py"]);
    await rm(join(cwd, "src", "deleted.py"));
    await rm(join(cwd, "src", "old-name.py"));
    await writeFile(join(cwd, "src", "new-name.py"), "rename\n");
    git(cwd, ["add", "-A", "src"]);
    await writeFile(join(cwd, "src", "new.py"), "new\n");
    await mkdir(join(cwd, "src", "untracked-dir"));
    await writeFile(join(cwd, "src", "untracked-dir", "inside.py"), "new\n");
    await rm(join(cwd, "gone"), { recursive: true });
    await writeFile(join(cwd, "ignored.txt"), "ignored\n");
    await writeFile(join(cwd, "ignored-dir", "ignored.txt"), "ignored\n");

    const rootTree = await listWorktreeFiles(cwd);
    assert.equal(rootTree.git, true);
    const rootEntries = new Map(rootTree.entries.map((entry) => [entry.name, entry]));
    assert.equal(rootEntries.get("clean.txt").status, "clean");
    assert.equal(rootEntries.get("clean.txt").openable, true);
    assert.equal(rootEntries.get("src").status, "modified");
    assert.equal(rootEntries.has("ignored.txt"), false);
    assert.equal(rootEntries.has("ignored-dir"), true);
    assert.equal(rootEntries.get("gone").status, "deleted");
    assert.equal(rootEntries.get("gone").directory, true);
    assert.equal(rootEntries.get("gone").openable, false);

    const srcTree = await listWorktreeFiles(cwd, "src");
    const srcEntries = new Map(srcTree.entries.map((entry) => [entry.name, entry]));
    assert.equal(srcEntries.get("clean.py").status, "clean");
    assert.equal(srcEntries.get("modified.py").status, "modified");
    assert.equal(srcEntries.get("deleted.py").status, "deleted");
    assert.equal(srcEntries.get("deleted.py").openable, false);
    assert.equal(srcEntries.get("staged.py").status, "added");
    assert.equal(srcEntries.get("new.py").status, "untracked");
    assert.equal(srcEntries.get("untracked-dir").status, "untracked");
    const nestedUntracked = await listWorktreeFiles(cwd, "src/untracked-dir");
    assert.equal(nestedUntracked.entries[0].status, "untracked");
    assert.equal(srcEntries.get("new-name.py").status, "renamed");
    assert.equal(srcEntries.has("old-name.py"), false);

    const deletedTree = await listWorktreeFiles(cwd, "gone");
    assert.equal(deletedTree.entries[0].name, "old.py");
    assert.equal(deletedTree.entries[0].status, "deleted");
    assert.equal(deletedTree.entries[0].openable, false);

    const ignoredTree = await listWorktreeFiles(cwd, "ignored-dir");
    assert.deepEqual(
      ignoredTree.entries.map((entry) => entry.name),
      ["tracked.txt"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("non-Git tree lists local files as clean and disables symlink traversal", async () => {
  const root = await temporary();
  try {
    const cwd = join(root, "project"),
      outside = join(root, "outside");
    await mkdir(cwd);
    await mkdir(outside);
    await mkdir(join(outside, "secret"));
    await writeFile(join(cwd, "note.txt"), "hello\n");
    await symlink(outside, join(cwd, "escape"), "dir");

    const tree = await listWorktreeFiles(cwd);
    const entries = new Map(tree.entries.map((entry) => [entry.name, entry]));
    assert.equal(tree.git, false);
    assert.equal(entries.get("note.txt").status, "clean");
    assert.equal(entries.get("escape").directory, false);
    assert.equal(entries.get("escape").type, "symlink");
    assert.equal(entries.get("escape").openable, false);
    await assert.rejects(
      listWorktreeFiles(cwd, "escape/secret"),
      /symbolic link/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects absolute paths and parent traversal", async () => {
  const root = await temporary();
  try {
    await assert.rejects(listWorktreeFiles(root, "../outside"), /escapes/);
    await assert.rejects(listWorktreeFiles(root, "/etc"), /relative/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("nested project cwd strips the repository path prefix", async () => {
  const root = await temporary();
  try {
    const repo = join(root, "repository"),
      cwd = join(repo, "prototype");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "clean.txt"), "clean\n");
    git(repo, ["init", "-q"]);
    git(repo, ["add", "."]);
    git(repo, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "initial",
    ]);
    await writeFile(join(cwd, "new.txt"), "new\n");

    const tree = await listWorktreeFiles(cwd);
    const entries = new Map(tree.entries.map((entry) => [entry.name, entry]));
    assert.equal(tree.git, true);
    assert.equal(entries.has("prototype"), false);
    assert.equal(entries.get("clean.txt").path, "clean.txt");
    assert.equal(entries.get("clean.txt").status, "clean");
    assert.equal(entries.get("new.txt").path, "new.txt");
    assert.equal(entries.get("new.txt").status, "untracked");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
