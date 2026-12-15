import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { existsSync } from "node:fs";

const run = promisify(execFile);
const CLOUD_TTL_MS = 45_000;
const SLURM_TTL_MS = 8_000;
const MAX_CACHE_ENTRIES = 64;
const cloudCache = new Map();
const slurmCache = new Map();

function createSemaphore(limit) {
  let active = 0;
  const queue = [];
  return async (fn) => {
    if (active >= limit) {
      await new Promise((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      if (queue.length) queue.shift()();
    }
  };
}

const withPythonWorker = createSemaphore(3);
const withSlurmWorker = createSemaphore(4);

let sweepTimer = null;
function ensureSweepTimer() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of cloudCache) {
      if (!entry.pending && now - entry.at >= CLOUD_TTL_MS) cloudCache.delete(k);
    }
    for (const [k, entry] of slurmCache) {
      if (!entry.pending && now - entry.at >= SLURM_TTL_MS) slurmCache.delete(k);
    }
    if (cloudCache.size === 0 && slurmCache.size === 0) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, 30_000);
  sweepTimer.unref();
}

function cachedLookup(cache, key, ttlMs, load) {
  const now = Date.now();
  const existing = cache.get(key);
  if (existing) {
    if (existing.pending) return existing.promise;
    if (now - existing.at < ttlMs) {
      cache.delete(key);
      cache.set(key, existing);
      return existing.promise;
    }
    cache.delete(key);
  }
  const entry = { at: now, pending: true, promise: null };
  entry.promise = Promise.resolve()
    .then(load)
    .then((value) => {
      if (cache.get(key) === entry) {
        entry.pending = false;
        entry.at = Date.now();
      }
      return value;
    })
    .catch((error) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
  cache.set(key, entry);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  ensureSweepTimer();
  return entry.promise;
}

export async function cloudSeries({ url, key }, here) {
  const parsed = new URL(url);
  const m = /^\/@?([\w.-]+)\/([\w.-]+)\/runs\/([\w.-]+)(?:\/|$)/.exec(
    parsed.pathname,
  );
  if (
    parsed.protocol !== "https:" ||
    !["wandb.ai", "swanlab.cn"].includes(parsed.host) ||
    !m ||
    !key ||
    typeof key !== "string" ||
    key.length > 160
  )
    throw Error("Invalid experiment URL or metric key");
  const runPath = m.slice(1).join("/");
  const cacheKey = `${parsed.host}/${runPath}\0${key}`;
  return cachedLookup(cloudCache, cacheKey, CLOUD_TTL_MS, () =>
    withPythonWorker(async () => {
      const local = join(here, ".local", "metrics-python", "bin", "python");
      const python =
        process.env.RESEARCH_PI_METRICS_PYTHON ||
        (existsSync(local) ? local : "python3");
      try {
        const { stdout } = await run(
          python,
          [
            "-I",
            "-B",
            join(here, "run-metrics.py"),
            parsed.host,
            runPath,
            key,
          ],
          {
            cwd: here,
            timeout: 18000,
            maxBuffer: 1024 * 1024,
            env: { ...process.env, WANDB_SILENT: "true" },
          },
        );
        return JSON.parse(stdout);
      } catch (e) {
        if (e.killed) throw Error("Metric lookup timed out");
        if (e.code === "ENOENT")
          throw Error("Metrics Python was not found. Set RESEARCH_PI_METRICS_PYTHON to the interpreter used by the Web Hub.");
        const missing = /ModuleNotFoundError: No module named '([\w.]+)'/.exec(e.stderr || "");
        if (missing) {
          const sdk = parsed.host === "wandb.ai" ? "wandb" : "swanlab";
          throw Error(`Missing Python module ${missing[1]}. Install ${sdk} in the Web Hub metrics environment (see Installation → Metric curves).`);
        }
        throw Error("Unable to load metric curve; check run access, SDK auth, and metric name");
      }
    }),
  );
}

export async function slurmJob(id) {
  if (!/^\d{1,15}$/.test(id)) throw Error("Invalid job ID");
  const jobId = String(id);
  return cachedLookup(slurmCache, jobId, SLURM_TTL_MS, () =>
    withSlurmWorker(async () => {
      try {
        const { stdout } = await run(
          "sacct",
          ["-X", "-n", "-P", "-j", jobId, "-o", "JobIDRaw,State,Elapsed"],
          { timeout: 3500, maxBuffer: 65536 },
        );
        const row = stdout
          .trim()
          .split("\n")
          .map((s) => s.split("|"))
          .find((r) => r[0] === jobId);
        return row ? row.slice(1, 3).join(" · ") : "No record for this job in local scheduler";
      } catch (e) {
        throw Error(
          e.code === "ENOENT"
            ? "Slurm is not configured locally; check recent scheduler logs in the chat"
            : "Unable to query local scheduler",
        );
      }
    }),
  );
}
