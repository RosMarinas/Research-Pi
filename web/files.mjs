import { imageType, openUpload } from "../.pi/lib/workspace-uploads.mjs";
export { imageType };
import { readImageDimensions } from "./image-dimensions.js";
import { createWriteStream } from "node:fs";
import { open, mkdir, readdir, lstat, realpath, rm } from "node:fs/promises";
import { resolve, join, relative, isAbsolute, basename, sep, extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";

const UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
const UPLOAD_RETENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const UPLOAD_RETENTION_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const UPLOAD_RETENTION_MAX_ENTRIES = 500;
const UPLOAD_PRUNE_INTERVAL_MS = 30_000;
const lastPrunedAt = new Map();

export async function pruneUploads(
  uploadsDir,
  {
    keepId = null,
    maxAgeMs = UPLOAD_RETENTION_MAX_AGE_MS,
    maxTotalBytes = UPLOAD_RETENTION_MAX_TOTAL_BYTES,
    maxEntries = UPLOAD_RETENTION_MAX_ENTRIES,
    now = Date.now(),
  } = {},
) {
  const entries = await readdir(uploadsDir, { withFileTypes: true }).catch(() => []);
  const items = [];
  for (const dirent of entries) {
    if (!/^[0-9a-f-]{36}$/.test(dirent.name) || dirent.isSymbolicLink() || !dirent.isDirectory())
      continue;
    const subdir = join(uploadsDir, dirent.name);
    try {
      const dirStat = await lstat(subdir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const children = await readdir(subdir, { withFileTypes: true }).catch(() => []);
      let size = 0;
      let mtimeMs = dirStat.mtimeMs;
      for (const child of children) {
        try {
          const childStat = await lstat(join(subdir, child.name));
          if (childStat.isFile()) size += childStat.size;
          if (childStat.mtimeMs > mtimeMs) mtimeMs = childStat.mtimeMs;
        } catch {}
      }
      items.push({ id: dirent.name, subdir, size, mtimeMs });
    } catch {}
  }

  const kept = [];
  let totalBytes = 0;
  for (const item of items) {
    if (item.id !== keepId && maxAgeMs > 0 && now - item.mtimeMs > maxAgeMs) {
      await rm(item.subdir, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    kept.push(item);
    totalBytes += item.size;
  }

  if (totalBytes > maxTotalBytes || kept.length > maxEntries) {
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let remaining = kept.length;
    for (const item of kept) {
      if (totalBytes <= maxTotalBytes && remaining <= maxEntries) break;
      if (item.id === keepId) continue;
      await rm(item.subdir, { recursive: true, force: true }).catch(() => {});
      totalBytes -= item.size;
      remaining--;
    }
  }
}

function contained(base, file) {
  const rel = relative(base, file);
  return rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}
const mediaTypes = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
  [".ogv", "video/ogg"],
  [".mkv", "video/x-matroska"],
]);
export function mediaType(path) {
  return mediaTypes.get(extname(path).toLowerCase()) || null;
}
export function imageDimensions(bytes, mime = imageType(bytes)) {
  return readImageDimensions(bytes, mime);
}
export async function projectImage(cwd, path, res) {
  const base = await realpath(cwd),
    target = await realpath(resolve(base, path));
  if (!contained(base, target)) throw Error("Image is outside the current project");
  const file = await open(target, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024 * 1024)
      throw Error("Image cannot be previewed");
    const header = Buffer.alloc(12);
    await file.read(header, 0, 12, 0);
    const mime = imageType(header);
    if (!mime) throw Error("Image format is not supported");
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": info.size,
      "Content-Security-Policy": "default-src 'none'",
    });
    const stream = file.createReadStream({ start: 0, autoClose: false });
    await pipeline(stream, res);
  } finally {
    await file.close();
  }
}
export async function download(cwd, path, res) {
  const file = await openUpload(cwd, path);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw Error("Attachment is not a file");
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": info.size,
      "Content-Disposition":
        "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)),
    });
    await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}
export async function upload(cwd, name, req, retention = null) {
  if (
    !name ||
    name !== basename(name) ||
    name === "." ||
    name === ".." ||
    /[\x00-\x1f\\]/.test(name) ||
    Buffer.byteLength(name) > 240
  )
    throw Error("Invalid filename");
  const base = await realpath(cwd);
  let dir = base;
  for (const part of ["tmp", "research-pi-uploads"]) {
    dir = join(dir, part);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if ((await realpath(dir)) !== dir) throw Error("Attachment directory cannot be a symlink");
  }
  const id = randomUUID(),
    dest = join(dir, id);
  await mkdir(dest, { mode: 0o700 });
  const target = join(dest, name);
  let size = 0;
  let prefix = Buffer.alloc(0);
  async function* metered(source) {
    for await (const raw of source) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      size += chunk.length;
      if (size > UPLOAD_MAX_BYTES) throw Error("Each file is limited to 64 MiB");
      if (prefix.length < 12)
        prefix = Buffer.concat([
          prefix,
          chunk.subarray(0, 12 - prefix.length),
        ]);
      yield chunk;
    }
  }
  try {
    await pipeline(
      metered(req),
      createWriteStream(target, { flags: "wx", mode: 0o600 }),
    );
    const now = Date.now();
    const last = lastPrunedAt.get(dir) || 0;
    if (retention || now - last >= UPLOAD_PRUNE_INTERVAL_MS) {
      lastPrunedAt.set(dir, now);
      if (lastPrunedAt.size > 64) lastPrunedAt.delete(lastPrunedAt.keys().next().value);
      await pruneUploads(dir, { ...(retention || {}), keepId: id }).catch(() => {});
    }
    return {
      id,
      name,
      path: relative(base, target),
      size,
      mime: imageType(prefix),
    };
  } catch (e) {
    await rm(dest, { recursive: true, force: true });
    throw e;
  }
}
