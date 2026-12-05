import { readImageDimensions } from "./image-dimensions.js";
import { open, mkdir, realpath, rm } from "node:fs/promises";
import { resolve, join, relative, isAbsolute, basename, sep, extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";

function contained(base, file) {
  const rel = relative(base, file);
  return rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}
const mediaTypes = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
]);
export function mediaType(path) {
  return mediaTypes.get(extname(path).toLowerCase()) || null;
}
export function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (/^GIF8[79]a/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return null;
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
  if (!/^tmp\/research-pi-uploads\/[0-9a-f-]{36}\/[^/\\\x00-\x1f]+$/.test(path))
    throw Error("Invalid attachment path");
  const base = await realpath(cwd),
    target = join(base, path);
  if (target !== (await realpath(target))) throw Error("Attachment path changed");
  const file = await open(target, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw Error("Attachment is not a file");
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": info.size,
      "Content-Disposition":
        "attachment; filename*=UTF-8''" + encodeURIComponent(basename(target)),
    });
    await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}
export async function upload(cwd, name, req) {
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
  try {
    const handle = await open(target, "wx", 0o600);
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) throw Error("Each file is limited to 64 MiB");
        if (prefix.length < 12)
          prefix = Buffer.concat([
            prefix,
            chunk.subarray(0, 12 - prefix.length),
          ]);
        await handle.writeFile(chunk);
      }
    } finally {
      await handle.close();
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
