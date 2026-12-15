import { spawn } from "node:child_process";
import { mkdir, readFile, open, unlink, readdir, rename, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { residentWebDirectory, findResidentWeb } from "./web-resident.mjs";
import { residentControlDirectory } from "./web-tmux.mjs";
import { residentRequest, attachResidentTerminal, isSocketAlive } from "./web-terminal.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
import { readNativeRecord } from "./native-runtime-record.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function directoryFor(stateRoot, cwd, analysis = false) {
  const legacy = await residentWebDirectory(stateRoot, cwd);
  return join(stateRoot, "native-hosts", legacy.split("/").at(-1) + (analysis ? "-analysis" : ""));
}

async function stopLegacyGateway(directory) {
  let gateway;
  try {
    gateway = await readNativeRecord(join(directory, "native-gateway.json"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  try {
    process.kill(gateway.pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    try {
      process.kill(gateway.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") break;
      throw error;
    }
    await sleep(50);
  }
  await unlink(join(directory, "native-gateway.json")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function findNativeRuntime(stateRoot, cwd, analysis = false) {
  const directory = await directoryFor(stateRoot, cwd, analysis);
  let record;
  try {
    record = await readNativeRecord(join(directory, "access.json"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const reply = await residentRequest(record);
    return { ...record, directory, state: reply.state };
  } catch (error) {
    try {
      process.kill(record.pid, 0);
    } catch (probe) {
      if (probe.code === "ESRCH") {
        await unlink(join(directory, "access.json")).catch(() => {});
        if (record?.terminalSocket && !(await isSocketAlive(record.terminalSocket))) {
          await unlink(record.terminalSocket).catch(() => {});
        }
        return null;
      }
      throw probe;
    }
    throw new Error("Native Host is alive but unavailable: " + error.message);
  }
}

export async function listNativeRuntimes(stateRoot) {
  const hostsDir = join(stateRoot, "native-hosts");
  let entries;
  try {
    entries = await readdir(hostsDir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const results = await Promise.all(
    entries.map(async (entry) => {
      const directory = join(hostsDir, entry);
      const accessPath = join(directory, "access.json");
      let record;
      try {
        record = await readNativeRecord(accessPath);
      } catch (error) {
        if (error.code === "ENOENT") return null;
        return null;
      }
      try {
        process.kill(record.pid, 0);
      } catch (probe) {
        if (probe.code === "ESRCH") {
          await unlink(accessPath).catch(() => {});
          if (record?.terminalSocket && !(await isSocketAlive(record.terminalSocket))) {
            await unlink(record.terminalSocket).catch(() => {});
          }
          return null;
        }
      }
      let state;
      try {
        const reply = await residentRequest(record, "status");
        state = reply?.state ?? { ready: false };
      } catch {
        state = { ready: false, unavailable: true };
      }
      return { ...record, id: entry, directory, state };
    }),
  );
  return results
    .filter(Boolean)
    .sort((a, b) => String(a.cwd).localeCompare(String(b.cwd)));
}

const HOST_LOG_MAX_BYTES = 5 * 1024 * 1024;

async function rotateHostLogIfNeeded(logPath) {
  try {
    const info = await stat(logPath);
    if (info.size <= HOST_LOG_MAX_BYTES) return;
    await rename(logPath, `${logPath}.1`).catch(async () => {
      await truncate(logPath, 0).catch(() => {});
    });
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // Proceed to open log even if stat failed transiently.
    }
  }
}

async function launch(script, options, directory, env) {
  const logPath = join(directory, "host.log");
  await rotateHostLogIfNeeded(logPath);
  const log = await open(logPath, "a", 0o600);
  let child;
  try {
    child = spawn(process.execPath, [join(options.packageRoot, ".pi/lib", script)], {
      cwd: options.cwd ?? options.record.cwd,
      env,
      detached: true,
      stdio: ["pipe", log.fd, log.fd],
    });
  } finally {
    await log.close();
  }
  let error;
  child.on("error", (e) => (error = e));
  child.stdin.on("error", (e) => (error = e));
  child.stdin.end(JSON.stringify(options));
  child.unref();
  return {
    child,
    check() {
      if (error) throw error;
      if (child.exitCode !== null || child.signalCode) {
        throw new Error("Native owner failed to start; see " + directory);
      }
    },
  };
}

export async function stopNativeRuntime(record) {
  await stopLegacyGateway(record.directory);
  await residentRequest(record, "stop");
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await sleep(50);
  }
  throw new Error("Native Runtime is still shutting down; no replacement was started");
}

export async function launchNativeRuntime(options) {
  const { stateRoot, cwd, analysis = false } = options;
  const directory = await directoryFor(stateRoot, cwd, analysis);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const record = await withOwnerFileLock(
    join(directory, "startup.lock"),
    async () => {
      const old = await findNativeRuntime(stateRoot, cwd, analysis);
      if (old) {
        if (options.hasSessionOptions) {
          throw new Error("Native Host already exists; use its original /model or /resume menus");
        }
        return old;
      }
      if (await findResidentWeb(stateRoot, cwd)) {
        throw new Error("Existing tmux resident must be stopped explicitly before migrating; it will not be replaced");
      }
      // Never silently create a second writer next to a live rolled-back experimental Host.
      const previous = join(stateRoot, "hosts", directory.split("/").at(-1), "runtime.json");
      try {
        const r = JSON.parse(await readFile(previous, "utf8"));
        try {
          process.kill(r.pid, 0);
          throw new Error("Previous experimental Host is still alive; migration requires explicit shutdown");
        } catch (e) {
          if (e.code !== "ESRCH") throw e;
        }
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const control = await residentControlDirectory(directory);
      const terminalSocket = join(control, "native.sock");
      if (!(await isSocketAlive(terminalSocket))) {
        await unlink(terminalSocket).catch(() => {});
      }
      const instance = randomUUID();
      const proc = await launch(
        "native-runtime-process.mjs",
        {
          ...options,
          directory,
          instance,
          terminalSocket,
          bridgeSocket: join(control, "web.sock"),
        },
        directory,
        options.env,
      );
      const end = Date.now() + 35000;
      while (Date.now() < end) {
        proc.check();
        const r = await findNativeRuntime(stateRoot, cwd, analysis);
        if (r) return r;
        await sleep(100);
      }
      throw new Error("Native Runtime startup timed out");
    },
    { attempts: 450, waitMs: 100 },
  );
  if (!options.background) await attachResidentTerminal(record);
  return record;
}
