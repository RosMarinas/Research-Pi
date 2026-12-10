import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { resolve, relative, join, sep, isAbsolute, extname } from "node:path";
import { mediaType } from "./files.mjs";
const run = promisify(execFile),
  indexes = new Map();
export async function frameTimes(cwd, path, here) {
  const base = await realpath(cwd),
    target = await realpath(resolve(base, path)),
    rel = relative(base, target);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(".." + sep) ||
    isAbsolute(rel) ||
    !mediaType(rel)
  )
    throw Error("Invalid worktree video");
  const s = await stat(target),
    key = JSON.stringify([target, s.ino, s.size, s.mtimeMs]);
  if (!indexes.has(key)) {
    const local = join(here, ".local", "metrics-python", "bin", "python");
    const python =
      process.env.RESEARCH_PI_MEDIA_PYTHON ||
      (existsSync(local) ? local : "python3");
    const promise = run(
      python,
      [
        "-I",
        "-B",
        join(here, "frame-times.py"),
        target,
        extname(rel).toLowerCase() === ".webm" ? "matroska" : "mov",
      ],
      { timeout: 90000, maxBuffer: 16 * 1024 * 1024 },
    )
      .then((x) => JSON.parse(x.stdout))
      .catch((e) => {
        indexes.delete(key);
        throw Error(
          e.stderr?.includes("ModuleNotFoundError")
            ? "Frame stepping requires PyAV"
            : "Frame timestamps unavailable",
        );
      });
    indexes.set(key, promise);
    if (indexes.size > 6) indexes.delete(indexes.keys().next().value);
  }
  return indexes.get(key);
}
