import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { compressImageForSession } from "./session-media-blobs.mjs";

const UPLOAD_PATH_PATTERN =
  /^tmp\/research-pi-uploads\/([0-9a-f-]{36})\/([^/\\\x00-\x1f]+)$/;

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

export function isUploadPath(path) {
  if (typeof path !== "string") return false;
  const match = UPLOAD_PATH_PATTERN.exec(path);
  return Boolean(match && match[2] !== "." && match[2] !== "..");
}
export async function openUpload(cwd, path) {
  if (!isUploadPath(path))
    throw Error("Invalid attachment path");
  const base = await realpath(cwd),
    uploadsRoot = join(base, "tmp", "research-pi-uploads"),
    target = join(base, path),
    realTarget = await realpath(target);
  if (target !== realTarget) throw Error("Attachment path changed");
  const rel = relative(uploadsRoot, realTarget);
  const parts = rel.split(sep);
  if (
    !rel ||
    isAbsolute(rel) ||
    parts.length !== 2 ||
    !/^[0-9a-f-]{36}$/.test(parts[0]) ||
    !parts[1] ||
    parts[1] === "." ||
    parts[1] === ".."
  )
    throw Error("Invalid attachment path");
  return open(realTarget, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
}
export async function uploadedImages(cwd, paths) {
  if (!Array.isArray(paths) || paths.length > 4) throw Error("Invalid image attachments");
  return Promise.all(paths.map(async path => {
    const file = await openUpload(cwd, path);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 3750000) throw Error("Image preview is too large");
      const bytes = Buffer.alloc(info.size);
      const {bytesRead} = await file.read(bytes, 0, bytes.length, 0);
      const mimeType = imageType(bytes);
      if (!mimeType || bytesRead !== bytes.length) throw Error("Invalid image attachment");
      const compressed = await compressImageForSession(bytes, mimeType);
      return {
        type: "image",
        mimeType: compressed.mimeType,
        data: compressed.bytes.toString("base64"),
      };
    } finally { await file.close(); }
  }));
}
