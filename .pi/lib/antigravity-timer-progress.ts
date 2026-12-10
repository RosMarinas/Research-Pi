import { closeSync, constants, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";

const timerHeader = Buffer.from("Successfully scheduled one-shot timer.\nExpected to fire at: ");
const heartbeat = /^\[([^\]]+)\] (?:Still waiting\. Remaining time: [\dhms.]+|Timer fired\.)$/u;

// The native timer writes these records even when the ACP stream is silent.
// At the idle deadline inspect only the header and last line of recent task logs.
export function remainingTimerIdleMs(directory: string, sessionId: string, idleMs: number, now = Date.now()): number {
	if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(sessionId)) return 0;
	const tasks = join(directory, "brain", sessionId, ".system_generated", "tasks");
	let entries;
	try {
		entries = readdirSync(tasks, { withFileTypes: true });
	} catch {
		return 0;
	}
	const cutoff = now - idleMs;
	let latest = cutoff;
	for (const entry of entries) {
		if (!entry.isFile() || !/^task-\d+\.log$/u.test(entry.name)) continue;
		let fd;
		try {
			fd = openSync(join(tasks, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.mtimeMs <= latest || stat.size < timerHeader.length) continue;
			const header = Buffer.alloc(timerHeader.length);
			if (readSync(fd, header, 0, header.length, 0) !== header.length || !header.equals(timerHeader)) continue;
			const tail = Buffer.alloc(Math.min(256, stat.size));
			const count = readSync(fd, tail, 0, tail.length, stat.size - tail.length);
			const lastLine = tail.toString("utf8", 0, count).trimEnd().split("\n").at(-1) ?? "";
			const match = heartbeat.exec(lastLine);
			const stamp = match ? Date.parse(match[1]) : NaN;
			if (stamp > latest && stamp <= now) latest = stamp;
		} catch {
			// A task can disappear when the agent cancels or restores a session.
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}
	return latest - cutoff;
}
