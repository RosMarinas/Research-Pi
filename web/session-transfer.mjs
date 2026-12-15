import { constants, createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, realpath, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join, relative, resolve, isAbsolute, sep } from "node:path";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { CURRENT_SESSION_VERSION } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js";

const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

// JSONL is a portable conversation. The imported copy belongs to the selected
// worktree, even if the export came from another machine or a live session.
async function stageImport(req, dir, cwd) {
  const id = randomUUID();
  const timestamp = new Date().toISOString();
  const file = join(dir, timestamp.replace(/[:.]/g, "-") + "_" + id + ".jsonl");
  const out = createWriteStream(file, { flags: "wx", mode: 0o600 });
  let streamError = null;
  out.on("error", (err) => {
    streamError = err;
  });

  const writeLine = async (line) => {
    if (streamError) throw streamError;
    if (!out.write(line + "\n")) {
      await new Promise((resolveWrite, rejectWrite) => {
        const onDrain = () => {
          out.off("error", onErr);
          resolveWrite();
        };
        const onErr = (err) => {
          out.off("drain", onDrain);
          rejectWrite(err);
        };
        out.once("drain", onDrain);
        out.once("error", onErr);
      });
    }
  };

  let bytes = 0;
  let lineIndex = 0;
  let version = 1;
  const ids = new Set();

  const processLine = async (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) return;
    if (lineIndex === 0) {
      let header;
      try {
        header = JSON.parse(line);
      } catch {
        throw Error("Invalid Pi session header");
      }
      version = header?.version ?? 1;
      if (
        header?.type !== "session" ||
        typeof header.id !== "string" ||
        !Number.isInteger(version) ||
        version < 1 ||
        version > CURRENT_SESSION_VERSION
      )
        throw Error("Unsupported Pi session header");
      await writeLine(
        JSON.stringify({ type: "session", version, id, cwd, timestamp }),
      );
      lineIndex++;
      return;
    }
    const humanLine = lineIndex + 1;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      throw Error("Invalid JSON on line " + humanLine);
    }
    if (
      !e ||
      typeof e.type !== "string" ||
      e.type === "session" ||
      (e.type === "message" && !e.message?.role)
    )
      throw Error("Invalid session entry on line " + humanLine);
    if (version >= 2) {
      if (
        typeof e.id !== "string" ||
        !e.id ||
        ids.has(e.id) ||
        (e.parentId !== null && !ids.has(e.parentId))
      )
        throw Error("Invalid session tree on line " + humanLine);
      ids.add(e.id);
    }
    await writeLine(line);
    lineIndex++;
  };

  try {
    let parts = [];
    let len = 0;
    for await (const raw of req) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      bytes += chunk.length;
      if (bytes > MAX_IMPORT_BYTES) throw Error("Session exceeds 64 MiB");
      let start = 0;
      for (
        let end = chunk.indexOf(10);
        end >= 0;
        end = chunk.indexOf(10, start)
      ) {
        const slice = chunk.subarray(start, end);
        let line;
        if (parts.length === 0) {
          line = slice.toString("utf8");
        } else {
          parts.push(slice);
          len += slice.length;
          line = Buffer.concat(parts, len).toString("utf8");
          parts = [];
          len = 0;
        }
        await processLine(line);
        start = end + 1;
      }
      if (start < chunk.length) {
        const tail = chunk.subarray(start);
        parts.push(tail);
        len += tail.length;
      }
    }
    if (len > 0) {
      const lastLine =
        parts.length === 1
          ? parts[0].toString("utf8")
          : Buffer.concat(parts, len).toString("utf8");
      await processLine(lastLine);
    }
    if (lineIndex === 0) throw Error("Unsupported Pi session header");
    if (streamError) throw streamError;
    out.end();
    await once(out, "finish");
    if (streamError) throw streamError;
    return file;
  } catch (err) {
    out.destroy();
    await rm(file, { force: true }).catch(() => {});
    throw err;
  }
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
