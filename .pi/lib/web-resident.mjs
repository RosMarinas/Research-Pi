import { createHash } from "node:crypto";
import { realpath, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { residentRequest } from "./web-terminal.mjs";

export async function residentWebDirectory(stateRoot, cwd) {
  const canonical = await realpath(cwd);
  const key = createHash("sha256").update(canonical).digest("hex").slice(0, 24);
  return join(stateRoot, "web", key);
}

export async function findResidentWeb(stateRoot, cwd) {
  const directory = await residentWebDirectory(stateRoot, cwd);
  let record;
  try {
    record = JSON.parse(await readFile(join(directory, "access.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const response = await residentRequest(record);
    if (response.instance !== record.instance) throw new Error("Resident instance changed");
    return { ...record, directory, state: response.state };
  } catch (error) {
    let alive = true;
    try {
      process.kill(record.pid, 0);
    } catch (probe) {
      if (probe.code === "ESRCH") alive = false;
    }
    if (alive) {
      throw new Error("A resident Pi is still running but its control socket is unavailable: " + error.message);
    }
    await unlink(join(directory, "access.json"));
    return null;
  }
}

export async function stopResidentWeb(record) {
  await residentRequest(record, "stop");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      await readFile(join(record.directory, "access.json"));
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Pi is still shutting down; check pi status before starting it again");
}
