import test from "node:test";
import assert from "node:assert/strict";
import { messages } from "./feed-rows.js";
import { activityInfo, activitySummary } from "./tool-activity.js";
import { actorNetwork } from "./runtime-panel.mjs";
import { metricRows } from "./charts.js";

test("paired and pending calls survive interleaved text, including empty results", () => {
  const call = (id, name, path) => ({
    id,
    type: "toolCall",
    name,
    arguments: { path },
  });
  const entry = (id, role, content, extra) => ({
    id,
    rowVersion: id,
    message: { role, content, ...extra },
  });
  const records = [
    entry("m", "assistant", [
      call("a", "read", "a.py"),
      { type: "text", text: "Checking" },
      call("b", "edit", "b.py"),
    ]),
    entry("result", "toolResult", [], { toolCallId: "a", toolName: "read" }),
  ];
  const rows = messages(records, true),
    tools = rows.filter((r) => r.kind === "tool");
  assert.deepEqual(
    tools.map((r) => [r.id, r.phase, activityInfo(r).object]),
    [
      ["call-a", "completed", "a.py"],
      ["call-b", "running", "b.py"],
    ],
  );
  assert.equal(activitySummary(tools), "Read 1 file, Edited 1 file");
  assert.equal(messages(records, false).at(-1).phase, "unconfirmed");
  records.push(entry("next", "user", "new turn"));
  assert.equal(messages(records, true)[2].phase, "unconfirmed");
});
test("network counts directed messages within this worktree", () => {
  const actors = [
    { id: "research-leader" },
    { id: "a", metadata: { workspaceKey: "here" } },
    { id: "b", metadata: { workspaceKey: "there" } },
  ];
  const data = actorNetwork(
    {
      actors,
      actions: [{ actorId: "a", status: "running" }],
      messages: [
        { from: "research-leader", to: "a" },
        { from: "research-leader", to: "a" },
        { from: "b", to: "a" },
      ],
    },
    "here",
    { runtimeActorBackend: (a) => a.metadata },
  );
  assert.deepEqual(data.edges, [
    { from: "research-leader", to: "a", count: 2 },
  ]);
  assert.equal(data.nodes[1].status, "running");
});
test("parses column JSON and tabular metrics", () => {
  assert.deepEqual(metricRows('{"step":[10,20],"loss":[1,0]}', "json"), [
    { step: 10, loss: 1 },
    { step: 20, loss: 0 },
  ]);
  assert.equal(metricRows("step,loss\n0,1\n10,0.8", "csv")[1].loss, "0.8");
});

test("artifact index includes older native images and excludes directories outside the worktree", async () => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises"),
    { tmpdir } = await import("node:os"),
    { join } = await import("node:path");
  const { sessionArtifacts } = await import("./session-artifacts.mjs");
  const directory = await mkdtemp(join(tmpdir(), "rpi-artifacts-"));
  try {
    const cwd = join(directory, "tree");
    await mkdir(cwd);
    await writeFile(join(cwd, "plot.csv"), "x,y\n0,1");
    const session = "fixture-session",
      params = new URLSearchParams({ session });
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const entries = [
      { type: "session", id: session, cwd },
      {
        type: "message",
        id: "first",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "[plot](plot.csv) [escape](../outside.txt)" },
            { type: "image", mimeType: "image/png", data: png },
          ],
        },
      },
      ...Array.from({ length: 170 }, (_, i) => ({
        type: "message",
        id: "m" + i,
        message: { role: "user", content: "ok" },
      })),
    ];
    await writeFile(
      join(directory, "day_" + session + ".jsonl"),
      entries.map((v) => JSON.stringify(v)).join("\r\n"),
    );
    const refs = await sessionArtifacts(directory, { cwd, id: "p" }, params);
    assert.deepEqual(
      refs.map((x) => x.kind),
      ["image", "file"],
    );
    assert.equal(refs[1].path, "plot.csv");
    let image;
    await sessionArtifacts(
      directory,
      { cwd, id: "p" },
      new URL(refs[0].url, "http://localhost").searchParams,
      {
        writeHead() {},
        end(bytes) {
          image = bytes;
        },
      },
    );
    assert.equal(image.toString("base64"), png);
    await assert.rejects(
      sessionArtifacts(directory, { cwd: directory, id: "q" }, params),
      /does not belong/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("inline basenames resolve only unambiguous files; hover and HEAD use the resolved path", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises"),
    { tmpdir } = await import("node:os"),
    { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process"),
    { projectFile } = await import("./preview-server.mjs");
  const cwd = await mkdtemp(join(tmpdir(), "rpi-filechips-"));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const get = async (params) => {
    let result;
    await projectFile(cwd, new URLSearchParams(params), {
      writeHead() {},
      end(buf) {
        result = JSON.parse(buf);
      },
    });
    return result;
  };
  try {
    git("init", "-q");
    await mkdir(join(cwd, "sim"));
    await mkdir(join(cwd, "old"));
    await writeFile(join(cwd, "sim", "actor.py"), "a=0\n");
    for (const d of ["sim", "old"])
      await writeFile(join(cwd, d, "both.py"), "pass\n");
    git("add", ".");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    await writeFile(
      join(cwd, "sim", "actor.py"),
      Array.from({ length: 30 }, (_, i) => "a=" + i).join("\n") + "\n",
    );
    assert.equal(
      (await get({ path: "actor.py", exists: "1", basename: "1" })).path,
      "sim/actor.py",
    );
    assert.equal(
      (await get({ path: "both.py", exists: "1", basename: "1" })).exists,
      false,
    );
    const hover = await get({ path: "sim/actor.py", hover: "1" });
    assert.equal(hover.preview.split("\n").length, 20);
    assert.equal(hover.diff.added, 29);
    const diff = await get({ path: "sim/actor.py", compare: "head" });
    assert.ok(diff.tracked && diff.text.includes("+a=29"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
