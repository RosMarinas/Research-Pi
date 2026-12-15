import { randomUUID } from "node:crypto";
import { open, readFile, stat, unlink } from "node:fs/promises";

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

function processIsAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

async function runWithLockHandle(lockPath, handle, operation) {
	const token = randomUUID();
	const handleInfo = await handle.stat({ bigint: true }).catch(() => null);
	let initialized = false;
	try {
		await handle.writeFile(`${JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() })}\n`, "utf8");
		initialized = true;
		return await operation();
	} finally {
		await handle.close().catch(() => undefined);
		const currentInfo = handleInfo ? await stat(lockPath, { bigint: true }).catch(() => null) : null;
		const sameInode = Boolean(handleInfo && currentInfo && currentInfo.dev === handleInfo.dev && currentInfo.ino === handleInfo.ino);
		const stillOwned = sameInode && (!initialized || await readFile(lockPath, "utf8")
			.then((text) => JSON.parse(text)?.token === token)
			.catch(() => false));
		if (stillOwned) await unlink(lockPath).catch(() => undefined);
	}
}

async function inspectStaleDeadLock(lockPath, staleMs) {
	let info;
	try {
		info = await stat(lockPath, { bigint: true });
	} catch {
		return null;
	}
	const age = Date.now() - Number(info.mtimeNs) / 1_000_000;
	if (!(age > staleMs)) return null;
	const owner = await readFile(lockPath, "utf8").then((text) => JSON.parse(text)).catch(() => null);
	if (processIsAlive(owner?.pid)) return null;
	return { dev: info.dev, ino: info.ino };
}

async function recoverStaleDeadLock(lockPath, staleMs) {
	const candidate = await inspectStaleDeadLock(lockPath, staleMs);
	if (!candidate) return false;
	const recoverPath = `${lockPath}.recover`;
	let recoverHandle;
	try {
		recoverHandle = await open(recoverPath, "wx", 0o600);
	} catch (error) {
		if (error?.code !== "EEXIST") return false;
		// Clean up an abandoned recovery lock if its holder died and is genuinely stale.
		const recoverStaleMs = Math.max(staleMs, 5_000);
		const deadRecover = await inspectStaleDeadLock(recoverPath, recoverStaleMs);
		if (deadRecover) {
			const currentRecover = await stat(recoverPath, { bigint: true }).catch(() => null);
			if (currentRecover && currentRecover.dev === deadRecover.dev && currentRecover.ino === deadRecover.ino) {
				await unlink(recoverPath).catch(() => undefined);
			}
		}
		return false;
	}
	const recoverInfo = await recoverHandle.stat({ bigint: true }).catch(() => null);
	try {
		await recoverHandle.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`, "utf8");
		const rechecked = await inspectStaleDeadLock(lockPath, staleMs);
		if (!rechecked || rechecked.dev !== candidate.dev || rechecked.ino !== candidate.ino) {
			return false;
		}
		await unlink(lockPath).catch(() => undefined);
		return true;
	} finally {
		await recoverHandle.close().catch(() => undefined);
		const currentRecover = recoverInfo ? await stat(recoverPath, { bigint: true }).catch(() => null) : null;
		if (currentRecover && currentRecover.dev === recoverInfo.dev && currentRecover.ino === recoverInfo.ino) {
			await unlink(recoverPath).catch(() => undefined);
		}
	}
}

export async function withOwnerFileLock(lockPath, operation, options = {}) {
	const attempts = options.attempts ?? 80;
	const waitMs = options.waitMs ?? 25;
	const staleMs = options.staleMs ?? 30_000;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		let handle;
		try {
			handle = await open(lockPath, "wx", 0o600);
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
			if (await recoverStaleDeadLock(lockPath, staleMs)) continue;
			await delay(waitMs);
			continue;
		}
		return await runWithLockHandle(lockPath, handle, operation);
	}
	throw new Error(options.timeoutMessage ?? `Timed out acquiring file lock: ${lockPath}`);
}

/** Acquire a lock without waiting; recovers a dead stale holder once before giving up. */
export async function tryWithOwnerFileLock(lockPath, operation, options = {}) {
	const staleMs = options.staleMs ?? 30_000;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		let handle;
		try {
			handle = await open(lockPath, "wx", 0o600);
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
			if (attempt === 0 && await recoverStaleDeadLock(lockPath, staleMs)) {
				continue;
			}
			return { acquired: false, value: undefined };
		}
		return { acquired: true, value: await runWithLockHandle(lockPath, handle, operation) };
	}
	return { acquired: false, value: undefined };
}
