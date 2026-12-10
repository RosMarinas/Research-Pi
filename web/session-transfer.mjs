import { constants, createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile, realpath, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, relative, resolve, isAbsolute, sep } from "node:path";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { CURRENT_SESSION_VERSION } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js";

// JSONL is a portable conversation. The imported copy belongs to the selected
// worktree, even if the export came from another machine or a live session.
async function stageImport(req, dir, cwd) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 64 * 1024 * 1024) throw Error("Session exceeds 64 MiB");
    chunks.push(chunk);
  }
  const lines = Buffer.concat(chunks)
    .toString("utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim());
  let header;
  try {
    header = JSON.parse(lines[0] || "null");
  } catch {
    throw Error("Invalid Pi session header");
  }
  const version = header?.version ?? 1;
  if (
    header?.type !== "session" ||
    typeof header.id !== "string" ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > CURRENT_SESSION_VERSION
  )
    throw Error("Unsupported Pi session header");
  const ids = new Set();
  for (let i = 1; i < lines.length; i++) {
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      throw Error("Invalid JSON on line " + (i + 1));
    }
    if (
      !e ||
      typeof e.type !== "string" ||
      e.type === "session" ||
      (e.type === "message" && !e.message?.role)
    )
      throw Error("Invalid session entry on line " + (i + 1));
    if (version >= 2) {
      if (
        typeof e.id !== "string" ||
        !e.id ||
        ids.has(e.id) ||
        (e.parentId !== null && !ids.has(e.parentId))
      )
        throw Error("Invalid session tree on line " + (i + 1));
      ids.add(e.id);
    }
  }
  const id = randomUUID(),
    timestamp = new Date().toISOString();
  lines[0] = JSON.stringify({ type: "session", version, id, cwd, timestamp });
  const file = join(dir, timestamp.replace(/[:.]/g, "-") + "_" + id + ".jsonl");
  await writeFile(file, lines.join("\n") + "\n", { mode: 0o600 });
  return file;
}

export async function sessionTransfer({
  action,
  req,
  res,
  query,
  project,
  bridge,
}) {
  if (query.get("instance") !== project.instance)
    throw Error("Worktree Host changed");
  const sessionId = query.get("session");
  const dir = await mkdtemp(join(tmpdir(), "research-pi-transfer-"));
  try {
    if (action === "export") {
      const format = query.get("format");
      if (!["html", "jsonl"].includes(format))
        throw Error("Choose HTML or JSONL");
      const file = join(dir, "session." + format);
      await bridge.command({
        sessionId,
        method: "session.export",
        params: { file, format },
      });
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "Content-Disposition": 'attachment; filename="session.' + format + '"',
      });
      await pipeline(createReadStream(file), res);
      return;
    }
    let file;
    if (query.has("path")) {
      if (!query.get("path").toLowerCase().endsWith(".jsonl"))
        throw Error("Choose a JSONL file");
      const base = await realpath(project.cwd),
        path = await realpath(resolve(base, query.get("path")));
      const rel = relative(base, path);
      if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
        throw Error("File is outside this worktree");
      const source = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (!(await source.stat()).isFile()) throw Error("Choose a JSONL file");
        file = await stageImport(
          source.createReadStream({ autoClose: false }),
          dir,
          base,
        );
      } finally {
        await source.close();
      }
    } else file = await stageImport(req, dir, project.cwd);
    return await changeHostSession(bridge, sessionId, "session.import", {
      file,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function changeHostSession(bridge, sessionId, method, params) {
  const id = randomUUID();
  try {
    await bridge.command({ id, sessionId, method, params });
  } catch (error) {
    if (error.message !== "Native bridge disconnected") throw error;
  }
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    try {
      const op = await bridge.command({
        sessionId,
        method: "session.fork.status",
        params: { id },
      });
      if (!op.pending) {
        if (op.error) throw Error(op.error);
        return { cancelled: !!op.cancelled, sessionId: op.destination };
      }
    } catch (error) {
      if (
        !/^(Native bridge disconnected|Native bridge is reconnecting|Pi is not ready)$/.test(
          error.message,
        )
      )
        throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw Error("Session change unconfirmed. Refresh before retrying.");
}
