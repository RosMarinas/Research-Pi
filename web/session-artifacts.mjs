import { realpath, open, readdir, stat } from "node:fs/promises";
import {
  basename,
  resolve,
  relative,
  extname,
  isAbsolute,
  sep,
} from "node:path";
import { imageType, mediaType } from "./files.mjs";
const indexes = new Map();

// Track byte offsets while scanning so opening an inline image only rereads
// its own JSONL entry. The cache holds references, never decoded images.
async function* lines(file) {
  let offset = 0,
    len = 0,
    parts = [];
  for await (const chunk of file.createReadStream({ autoClose: false })) {
    let start = 0;
    for (
      let end = chunk.indexOf(10);
      end >= 0;
      end = chunk.indexOf(10, start)
    ) {
      const part = chunk.subarray(start, end);
      parts.push(part);
      len += part.length;
      yield {
        offset,
        length: len,
        text: Buffer.concat(parts, len).toString("utf8"),
      };
      offset += len + 1;
      start = end + 1;
      len = 0;
      parts = [];
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start);
      parts.push(tail);
      len += tail.length;
    }
  }
  if (len)
    yield {
      offset,
      length: len,
      text: Buffer.concat(parts, len).toString("utf8"),
    };
}
async function scan(path, cwd, sessionId, projectId, source) {
  const file = await open(path, "r"),
    paths = new Map(),
    images = new Map(),
    refs = [];
  const candidate = (raw, entryId) => {
    if (typeof raw !== "string" || raw.length > 2048) return;
    let target = raw.replace(/#L\d+(?:-L?\d+)?$|:\d+$/, "");
    try {
      target = decodeURIComponent(target);
    } catch {
      return;
    }
    if (
      !target ||
      /^[\w+.-]+:\/\/|^\/\/|^data:/i.test(target) ||
      target.includes("\0")
    )
      return;
    const rel = relative(cwd, resolve(cwd, target));
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
      return;
    if (!paths.has(rel)) paths.set(rel, { entryId, path: rel });
  };
  try {
    let header = false;
    for await (const { offset, length, text } of lines(file)) {
      let e;
      try {
        e = JSON.parse(text);
      } catch {
        if (!header) throw Error("Session header is unavailable");
        continue;
      }
      if (!header) {
        if (
          e.type !== "session" ||
          e.id !== sessionId ||
          (await realpath(e.cwd)) !== cwd
        )
          throw Error("Session does not belong to this worktree");
        header = true;
        continue;
      }
      if (
        !e.id ||
        (e.type !== "message" &&
          !(e.type === "custom_message" && e.display !== false))
      )
        continue;
      const m = e.message || e,
        blocks = Array.isArray(m.content) ? m.content : [{ text: m.content }];
      for (const [index, b] of blocks.entries()) {
        if (b.type === "image" && typeof b.data === "string") {
          const key = e.id + "." + index;
          images.set(key, { offset, length, index, id: e.id });
          refs.push({
            kind: "image",
            sessionImage: key,
            path: "",
            entryId: e.id,
            label: "Image · " + e.id.slice(-6) + " · " + (index + 1),
            url:
              "/api/projects/" +
              projectId +
              "/session-image?session=" +
              encodeURIComponent(sessionId) + source +
              "&image=" +
              encodeURIComponent(key),
          });
        }
        if (b.type === "toolCall") {
          for (const k of ["path", "filePath", "file_path"])
            candidate(b.arguments?.[k], e.id);
        }
        if (typeof b.text !== "string") continue;
        for (const hit of b.text.matchAll(
          /!?\[[^\]\n]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"]*?["'])?\s*\)|<(?:img|video|source)\b[^>]*?\bsrc=["']([^"']+)["']/gi,
        ))
          candidate(hit[1] || hit[2] || hit[3], e.id);
        for (const hit of b.text.matchAll(
          /`([^`\n]{1,384}\.[\w]{1,10})`|(?:^|\n)(tmp\/research-pi-uploads\/[^\n]+)/g,
        ))
          candidate(hit[1] || hit[2], e.id);
      }
    }
    if (!header) throw Error("Session header is unavailable");
  } finally {
    await file.close();
  }
  const base = cwd,
    entries = [...paths.values()];
  // Resolve candidates in batches, including symlinks, before publishing chips.
  for (let i = 0; i < entries.length; i += 24) {
    const batch = await Promise.all(
      entries.slice(i, i + 24).map(async (item) => {
        const target = await realpath(resolve(base, item.path)).catch(
          () => null,
        );
        if (!target) return;
        const rel = relative(base, target);
        if (
          rel.startsWith(".." + sep) ||
          rel === ".." ||
          isAbsolute(rel) ||
          !(await stat(target).catch(() => null))?.isFile()
        )
          return;
        const ext = extname(rel).toLowerCase(),
          kind = mediaType(rel)
            ? "video"
            : [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)
              ? "image"
              : "file";
        return { ...item, label: basename(rel), kind };
      }),
    );
    refs.push(...batch.filter(Boolean));
  }
  return { refs, images };
}
export async function sessionArtifacts(directory, project, params, res) {
  const session = params.get("session");
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(session || ""))
    throw Error("Invalid session");
  const files = (await readdir(directory)).filter((n) =>
    n.endsWith("_" + session + ".jsonl"),
  );
  if (files.length !== 1) throw Error("Session history is unavailable");
  const path = resolve(await realpath(directory), files[0]),
    cwd = await realpath(project.cwd);
  if ((await realpath(path)) !== path) throw Error("Invalid session path");
  const info = await stat(path),
    tag = [info.ino, info.size, info.mtimeMs].join(":"),
    k = JSON.stringify([path, cwd, project.id]);
  let saved = indexes.get(k);
  if (!saved || saved.tag !== tag) {
    const read = scan(path, cwd, session, project.id, params.get("source") === "pi-actor" ? "&source=pi-actor" : "");
    saved = { tag, read };
    indexes.set(k, saved);
    if (indexes.size > 8) indexes.delete(indexes.keys().next().value);
    read.catch(() => {
      if (indexes.get(k) === saved) indexes.delete(k);
    });
  }
  const { refs, images } = await saved.read;
  if (!res) return refs;
  const meta = images.get(params.get("image"));
  if (!meta) throw Error("Image entry not found");
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(meta.length);
    let got = 0;
    while (got < bytes.length) {
      const r = await file.read(
        bytes,
        got,
        bytes.length - got,
        meta.offset + got,
      );
      if (!r.bytesRead) throw Error("Session changed");
      got += r.bytesRead;
    }
    const entry = JSON.parse(bytes.toString());
    if (entry.id !== meta.id) throw Error("Session changed");
    const b = (entry.message || entry).content[meta.index],
      buffer = Buffer.from(b.data, "base64"),
      mime = imageType(buffer);
    if (!mime) throw Error("Unsupported image");
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": buffer.length,
      "Cache-Control": "private, no-store",
    });
    res.end(buffer);
  } finally {
    await file.close();
  }
}
