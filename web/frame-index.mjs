import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { resolve, relative, join, sep, isAbsolute, extname } from "node:path";
import { mediaType } from "./files.mjs";

const run = promisify(execFile);
const indexes = new Map();
const MAX_ENTRIES = 6;
const TTL_MS = 10 * 60 * 1000;
const MAX_WORKERS = 2;

let activeWorkers = 0;
const workerQueue = [];
async function withFrameWorker(fn) {
  if (activeWorkers >= MAX_WORKERS) {
    await new Promise((resolveWorker) => workerQueue.push(resolveWorker));
  }
  activeWorkers++;
  try {
    return await fn();
  } finally {
    activeWorkers--;
    if (workerQueue.length) workerQueue.shift()();
  }
}

let sweepTimer = null;
function ensureSweepTimer() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of indexes) {
      if (!entry.pending && now - entry.at >= TTL_MS) indexes.delete(k);
    }
    if (indexes.size === 0) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, 60_000);
  sweepTimer.unref();
}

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
  const now = Date.now();
  const existing = indexes.get(key);
  if (existing && (existing.pending || now - existing.at < TTL_MS)) {
    existing.at = now;
    indexes.delete(key);
    indexes.set(key, existing);
    return existing.promise;
  }
  if (existing) indexes.delete(key);

  const local = join(here, ".local", "metrics-python", "bin", "python");
  const python =
    process.env.RESEARCH_PI_MEDIA_PYTHON ||
    (existsSync(local) ? local : "python3");
  const entry = { at: now, pending: true, promise: null };
  entry.promise = withFrameWorker(async () => {
    const x = await run(
      python,
      [
        "-I",
        "-B",
        join(here, "frame-times.py"),
        target,
        extname(rel).toLowerCase() === ".webm" ? "matroska" : "mov",
      ],
      { timeout: 90000, maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(x.stdout);
  })
    .then((result) => {
      if (indexes.get(key) === entry) {
        entry.pending = false;
        entry.at = Date.now();
      }
      return result;
    })
    .catch((e) => {
      if (indexes.get(key) === entry) indexes.delete(key);
      throw Error(
        e.stderr?.includes("ModuleNotFoundError")
          ? "Frame stepping requires PyAV"
          : "Frame timestamps unavailable",
      );
    });
  indexes.set(key, entry);
  if (indexes.size > MAX_ENTRIES) indexes.delete(indexes.keys().next().value);
  ensureSweepTimer();
  return entry.promise;
}
