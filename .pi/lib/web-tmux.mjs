import { join } from "node:path";
import { mkdir, chmod } from "node:fs/promises";
import { sha256 } from "./fs-atomic.mjs";

export async function residentControlDirectory(directory) {
	// macOS Unix socket paths have a short limit; state directories can be long.
	const root = join("/tmp", "rpi-web-" + (process.getuid?.() ?? "user"));
	const path = join(root, sha256(directory).slice(0, 24));
	await mkdir(path, { recursive: true, mode: 0o700 });
	await chmod(root, 0o700);
	await chmod(path, 0o700);
	return path;
}
