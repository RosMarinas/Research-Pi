import { open, realpath } from "node:fs/promises";
import { join } from "node:path";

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
  return typeof path === "string" && /^tmp\/research-pi-uploads\/[0-9a-f-]{36}\/[^/\\\x00-\x1f]+$/.test(path);
}
export async function openUpload(cwd, path) {
  if (!isUploadPath(path))
    throw Error("Invalid attachment path");
  const base = await realpath(cwd),
    target = join(base, path);
  if (target !== (await realpath(target))) throw Error("Attachment path changed");
  return open(target, "r");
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
      return {type:"image", mimeType, data:bytes.toString("base64")};
    } finally { await file.close(); }
  }));
}
