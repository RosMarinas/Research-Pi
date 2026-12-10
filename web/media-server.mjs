import { open, realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { mediaType } from "./files.mjs";

function parseRange(value, size) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return false;
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return false;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    start >= size
  )
    return false;
  return { start, end: Math.min(end, size - 1) };
}

export async function projectMedia(cwd, path, req, res, typeOverride) {
  const base = await realpath(cwd);
  const target = await realpath(resolve(base, path));
  const rel = relative(base, target);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
    throw Error("Media is outside the current project");
  const type = typeOverride || mediaType(rel);
  if (!type) throw Error("Media format is not supported");
  const file = await open(target, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw Error("This path is a directory");
    const range = parseRange(req.headers.range, info.size);
    if (range === false) {
      res.writeHead(416, {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${info.size}`,
      });
      res.end();
      return;
    }
    const headers = {
      "Accept-Ranges": "bytes",
      "Content-Type": type,
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
    };
    if (range) {
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        ...headers,
        "Content-Length": length,
        "Content-Range": `bytes ${range.start}-${range.end}/${info.size}`,
      });
      if (req.method === "HEAD") return res.end();
      await pipeline(
        file.createReadStream({ ...range, autoClose: false }),
        res,
      );
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": info.size });
    if (req.method === "HEAD") return res.end();
    await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}
