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
import {
  readImageBlob,
  resolveMediaBlobsDir,
} from "../.pi/lib/session-media-blobs.mjs";

const indexes = new Map();
const pathCache = new Map();
const MAX_INDEXES = 8;
const MAX_PATH_CACHE = 128;
const LINK_RE =
  /!?\[[^\]\n]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|<(?:img|video|source)\b[^>]*?\bsrc=["']([^"']+)["']/gi;
const CODE_PATH_RE =
  /`([^`\n]{1,384}\.[\w]{1,10})`|(?:^|\n)(tmp\/research-pi-uploads\/[^\n]+)/g;

// Track byte offsets while scanning so opening an inline image only rereads
// its own JSONL entry. The cache holds references, never decoded images.
async function* lines(file, startOffset = 0) {
  let offset = startOffset,
    len = 0,
    parts = [];
  for await (const chunk of file.createReadStream({
    start: startOffset,
    autoClose: false,
  })) {
    let start = 0;
    for (
      let end = chunk.indexOf(10);
      end >= 0;
      end = chunk.indexOf(10, start)
    ) {
      const part = chunk.subarray(start, end);
      parts.push(part);
      len += part.length;
      const lineLen = len;
      const text =
        parts.length === 1
          ? parts[0].toString("utf8")
          : Buffer.concat(parts, lineLen).toString("utf8");
      yield {
        offset,
        length: lineLen,
        nextOffset: offset + lineLen + 1,
        terminated: true,
        text,
      };
      offset += lineLen + 1;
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
  if (len) {
    yield {
      offset,
      length: len,
      nextOffset: offset,
      terminated: false,
      text:
        parts.length === 1
          ? parts[0].toString("utf8")
          : Buffer.concat(parts, len).toString("utf8"),
    };
  }
}

async function resolveCandidates(base, entries, seenPaths) {
  const resolved = [];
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
        seenPaths?.add(item.path);
        return { ...item, label: basename(rel), kind };
      }),
    );
    resolved.push(...batch.filter(Boolean));
  }
  return resolved;
}

async function scanIncremental(path, cwd, sessionId, projectId, source, existing) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    const canResume =
      existing &&
      existing.headerOk &&
      existing.ino === info.ino &&
      (info.size > existing.offset ||
        (info.size === existing.offset && info.mtimeMs === existing.mtimeMs));
    const state = canResume
      ? existing
      : {
          ino: info.ino,
          mtimeMs: info.mtimeMs,
          offset: 0,
          headerOk: false,
          refs: [],
          images: new Map(),
          seenPaths: new Set(),
        };
    state.mtimeMs = info.mtimeMs;

    if (canResume && info.size === state.offset) {
      return { state, refs: state.refs, images: state.images };
    }

    const deltaPaths = new Map();
    const extraPaths = new Map();
    const extraRefs = [];
    const extraImages = new Map();
    const candidate = (raw, entryId, terminated) => {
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
      if (state.seenPaths.has(rel) || deltaPaths.has(rel)) return;
      if (terminated) deltaPaths.set(rel, { entryId, path: rel });
      else if (!extraPaths.has(rel)) extraPaths.set(rel, { entryId, path: rel });
    };

    for await (const { offset, length, nextOffset, terminated, text } of lines(
      file,
      state.offset,
    )) {
      let e;
      try {
        e = JSON.parse(text);
      } catch {
        if (!state.headerOk) throw Error("Session header is unavailable");
        if (terminated) state.offset = nextOffset;
        continue;
      }
      if (!state.headerOk) {
        if (
          e.type !== "session" ||
          e.id !== sessionId ||
          (await realpath(e.cwd)) !== cwd
        )
          throw Error("Session does not belong to this worktree");
        state.headerOk = true;
        if (terminated) state.offset = nextOffset;
        continue;
      }
      if (terminated) state.offset = nextOffset;
      if (
        !e.id ||
        (e.type !== "message" &&
          !(e.type === "custom_message" && e.display !== false))
      )
        continue;
      const m = e.message || e,
        blocks = Array.isArray(m.content) ? m.content : [{ text: m.content }];
      const targetRefs = terminated ? state.refs : extraRefs;
      const targetImages = terminated ? state.images : extraImages;
      for (const [index, b] of blocks.entries()) {
        if (
          b.type === "image" &&
          (typeof b.data === "string" || typeof b.blobRef === "string")
        ) {
          const key = e.id + "." + index;
          targetImages.set(key, {
            offset,
            length,
            index,
            id: e.id,
            blobRef: typeof b.blobRef === "string" ? b.blobRef : null,
            mimeType: typeof b.mimeType === "string" ? b.mimeType : null,
          });
          targetRefs.push({
            kind: "image",
            sessionImage: key,
            path: "",
            entryId: e.id,
            label: "Image · " + e.id.slice(-6) + " · " + (index + 1),
            url:
              "/api/projects/" +
              projectId +
              "/session-image?session=" +
              encodeURIComponent(sessionId) +
              source +
              "&image=" +
              encodeURIComponent(key),
          });
        }
        if (b.type === "toolCall") {
          for (const k of ["path", "filePath", "file_path"])
            candidate(b.arguments?.[k], e.id, terminated);
        }
        if (typeof b.text !== "string") continue;
        for (const hit of b.text.matchAll(LINK_RE))
          candidate(hit[1] || hit[2] || hit[3], e.id, terminated);
        for (const hit of b.text.matchAll(CODE_PATH_RE))
          candidate(hit[1] || hit[2], e.id, terminated);
      }
    }
    if (!state.headerOk) throw Error("Session header is unavailable");

    if (deltaPaths.size) {
      const resolved = await resolveCandidates(
        cwd,
        [...deltaPaths.values()],
        state.seenPaths,
      );
      state.refs.push(...resolved);
    }
    let refs = state.refs;
    let images = state.images;
    if (extraRefs.length || extraPaths.size || extraImages.size) {
      const extraResolved = extraPaths.size
        ? await resolveCandidates(cwd, [...extraPaths.values()], null)
        : [];
      refs = [...state.refs, ...extraRefs, ...extraResolved];
      images = extraImages.size
        ? new Map([...state.images, ...extraImages])
        : state.images;
    }
    return { state, refs, images };
  } finally {
    await file.close();
  }
}

async function resolveArtifactPath(directory, session) {
  const realDir = await realpath(directory);
  const cacheKey = realDir + "\0" + session;
  const cached = pathCache.get(cacheKey);
  if (cached) {
    try {
      await stat(cached);
      pathCache.delete(cacheKey);
      pathCache.set(cacheKey, cached);
      return cached;
    } catch {
      pathCache.delete(cacheKey);
    }
  }
  const files = (await readdir(realDir)).filter((n) =>
    n.endsWith("_" + session + ".jsonl"),
  );
  if (files.length !== 1) throw Error("Session history is unavailable");
  const path = resolve(realDir, files[0]);
  if ((await realpath(path)) !== path) throw Error("Invalid session path");
  pathCache.set(cacheKey, path);
  if (pathCache.size > MAX_PATH_CACHE) {
    pathCache.delete(pathCache.keys().next().value);
  }
  return path;
}

export async function sessionArtifacts(directory, project, params, res) {
  const session = params.get("session");
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(session || ""))
    throw Error("Invalid session");
  const path = await resolveArtifactPath(directory, session);
  const cwd = await realpath(project.cwd);
  const source =
    params.get("source") === "pi-actor" ? "&source=pi-actor" : "";
  const k = JSON.stringify([path, cwd, project.id, source]);
  let slot = indexes.get(k);
  if (slot) {
    indexes.delete(k);
    indexes.set(k, slot);
  } else {
    slot = { state: null, pending: null };
    indexes.set(k, slot);
    if (indexes.size > MAX_INDEXES) indexes.delete(indexes.keys().next().value);
  }

  if (!slot.pending) {
    slot.pending = scanIncremental(
      path,
      cwd,
      session,
      project.id,
      source,
      slot.state,
    )
      .then((result) => {
        slot.state = result.state;
        return result;
      })
      .catch((error) => {
        if (indexes.get(k) === slot && !slot.state) indexes.delete(k);
        throw error;
      })
      .finally(() => {
        slot.pending = null;
      });
  }
  const { refs, images } = await slot.pending;
  if (!res) return refs;
  const meta = images.get(params.get("image"));
  if (!meta) throw Error("Image entry not found");
  if (meta.blobRef) {
    const blobsDir = resolveMediaBlobsDir(path);
    const buffer = blobsDir
      ? await readImageBlob(blobsDir, meta.blobRef, meta.mimeType)
      : null;
    if (!buffer) throw Error("Media blob not found");
    const mime = imageType(buffer);
    if (!mime) throw Error("Unsupported image");
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": buffer.length,
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(buffer);
    return;
  }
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
      "Cache-Control": "private, max-age=3600, immutable",
    });
    res.end(buffer);
  } finally {
    await file.close();
  }
}
