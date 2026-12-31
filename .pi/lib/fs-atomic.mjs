import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Compute a lowercase hex SHA-256 digest for string or Buffer input. */
export function sha256(value) {
	return createHash("sha256")
		.update(Buffer.isBuffer(value) || ArrayBuffer.isView(value) ? value : String(value ?? ""))
		.digest("hex");
}

/**
 * Atomically write `content` to `filePath` via a sibling temporary file and rename.
 * Preserves directory creation (0o700 by default) and file mode (`mode`, default 0o600).
 */
export function writeAtomicSync(filePath, content, mode = 0o600) {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		if (mode === undefined || mode === null) {
			writeFileSync(tmp, content);
		} else {
			writeFileSync(tmp, content, { mode });
		}
		renameSync(tmp, filePath);
	} catch (error) {
		try { unlinkSync(tmp); } catch {}
		throw error;
	}
}

/** Safely read and parse a UTF-8 JSON file, returning `fallback` if missing or invalid. */
export function readJsonSafeSync(filePath, fallback = null) {
	if (!existsSync(filePath)) return fallback;
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return fallback;
	}
}
