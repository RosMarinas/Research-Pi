import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { existsSync } from "node:fs";
const run = promisify(execFile);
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
        m.slice(1).join("/"),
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
    if (e.code === "ENOENT" || e.stderr?.includes("ModuleNotFoundError"))
      throw Error("Python or metric SDK is missing in this environment");
    throw Error("Unable to load metric curve; check run access, SDK auth, and metric name");
  }
}
export async function slurmJob(id) {
  if (!/^\d{1,15}$/.test(id)) throw Error("Invalid job ID");
  try {
    const { stdout } = await run(
      "sacct",
      ["-X", "-n", "-P", "-j", String(id), "-o", "JobIDRaw,State,Elapsed"],
      { timeout: 3500, maxBuffer: 65536 },
    );
    const row = stdout
      .trim()
      .split("\n")
      .map((s) => s.split("|"))
      .find((r) => r[0] === id);
    return row ? row.slice(1, 3).join(" · ") : "No record for this job in local scheduler";
  } catch (e) {
    throw Error(
      e.code === "ENOENT"
        ? "Slurm is not configured locally; check recent scheduler logs in the chat"
        : "Unable to query local scheduler",
    );
  }
}
