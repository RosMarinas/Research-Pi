import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const EXTERNALIZE_SYMBOL = Symbol.for("research-pi.externalize-session-entry");
export const BLOB_REF_RE = /^[a-f0-9]{64}$/;
export const MIME_TO_EXT = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};
// Every supported, nonempty image has one content identity, including small
// images repeated across messages, forks and subagent sessions.
export const EXTERNALIZE_MIN_BYTES = 1;
export const COMPRESS_MIN_BYTES = 256 * 1024;
export const DEFAULT_MAX_HYDRATED_IMAGES = 24;

const FALLBACK_EXTS = ["png", "jpg", "webp", "gif", "bin"];

let codingAgentPromise;
function loadCodingAgent() {
	codingAgentPromise ??= import("@earendil-works/pi-coding-agent").catch(() => null);
	return codingAgentPromise;
}

/** Resolve the content-addressable `.pi/media-blobs` directory for a session file or directory. */
export function resolveMediaBlobsDir(sessionFileOrDir, env = process.env) {
	if (env?.RESEARCH_PI_MEDIA_BLOBS_DIR) {
		return resolve(env.RESEARCH_PI_MEDIA_BLOBS_DIR);
	}
	const raw = typeof sessionFileOrDir === "string" ? sessionFileOrDir.trim() : "";
	if (!raw) {
		return env?.RESEARCH_PI_STATE_DIR ? join(resolve(env.RESEARCH_PI_STATE_DIR), "media-blobs") : null;
	}
	const dir = raw.endsWith(".jsonl") ? dirname(raw) : raw;
	const base = basename(dir);
	if (base === "sessions") {
		return join(dirname(dir), "media-blobs");
	}
	if (base === "pi-sessions" && basename(dirname(dir)) === "subagents") {
		return join(dirname(dirname(dir)), "media-blobs");
	}
	if (env?.RESEARCH_PI_STATE_DIR) {
		return join(resolve(env.RESEARCH_PI_STATE_DIR), "media-blobs");
	}
	return join(dir, "media-blobs");
}

/** Compute the sharded blob file path under `blobsDir` for a validated SHA-256 reference. */
export function blobFilePath(blobsDir, blobRef, mimeType) {
	const dir = typeof blobsDir === "string" ? blobsDir.trim() : "";
	const ref = typeof blobRef === "string" ? blobRef.trim() : "";
	if (!dir || !BLOB_REF_RE.test(ref)) {
		throw new Error("Invalid media blob reference");
	}
	const ext = MIME_TO_EXT[mimeType] ?? "bin";
	return join(dir, ref.slice(0, 2), `${ref}.${ext}`);
}

/** The extension is a lookup hint, not part of the image identity. */
function imageBlob(blobsDir, base64Data, mimeType, drySeenRefs) {
	if (typeof base64Data !== "string" || !base64Data) {
		throw new Error("Invalid base64 image payload");
	}
	const bytes = Buffer.from(base64Data, "base64");
	if (!bytes.length) {
		throw new Error("Empty image payload");
	}
	const blobRef = createHash("sha256").update(bytes).digest("hex");
	const existing = candidateBlobPaths(blobsDir, blobRef, mimeType).find(existsSync);
	const target = existing ?? blobFilePath(blobsDir, blobRef, mimeType);
	let created = false;
	if (drySeenRefs) {
		created = !existing && !drySeenRefs.has(blobRef);
		drySeenRefs.add(blobRef);
	} else if (!existing) {
		mkdirSync(dirname(target), { recursive: true });
		const tmpPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmpPath, bytes, { mode: 0o600 });
			renameSync(tmpPath, target);
			created = true;
		} catch (error) {
			try {
				unlinkSync(tmpPath);
			} catch {}
			if (!existsSync(target)) throw error;
		}
	}
	return { blobRef, bytes: bytes.length, mimeType, path: target, created };
}

/** Store the original decoded bytes, without resizing or transcoding. */
export function writeImageBlobSync(blobsDir, base64Data, mimeType) {
	return imageBlob(blobsDir, base64Data, mimeType);
}

function candidateBlobPaths(blobsDir, blobRef, mimeType) {
	const dir = typeof blobsDir === "string" ? blobsDir.trim() : "";
	const ref = typeof blobRef === "string" ? blobRef.trim() : "";
	if (!dir || !BLOB_REF_RE.test(ref)) return [];
	const preferred = MIME_TO_EXT[mimeType];
	const exts = preferred
		? [preferred, ...FALLBACK_EXTS.filter((ext) => ext !== preferred)]
		: FALLBACK_EXTS;
	return exts.map((ext) => join(dir, ref.slice(0, 2), `${ref}.${ext}`));
}

/** Read raw image bytes synchronously from `blobsDir`, returning `null` if missing or invalid. */
export function readImageBlobSync(blobsDir, blobRef, mimeType) {
	for (const candidate of candidateBlobPaths(blobsDir, blobRef, mimeType)) {
		try {
			return readFileSync(candidate);
		} catch (error) {
			if (error?.code === "ENOENT") continue;
			throw error;
		}
	}
	return null;
}

/** Read raw image bytes asynchronously from `blobsDir`, returning `null` if missing or invalid. */
export async function readImageBlob(blobsDir, blobRef, mimeType) {
	for (const candidate of candidateBlobPaths(blobsDir, blobRef, mimeType)) {
		try {
			return await readFile(candidate);
		} catch (error) {
			if (error?.code === "ENOENT") continue;
			throw error;
		}
	}
	return null;
}

function estimateBase64Bytes(data) {
	if (typeof data !== "string" || !data.length) return 0;
	let padding = 0;
	if (data.endsWith("==")) padding = 2;
	else if (data.endsWith("=")) padding = 1;
	return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** Replace inline base64 image blocks >= minBytes in a content array with content-addressed blob references. */
export function externalizeContentBlocksSync(blocks, blobsDir, options = {}) {
	if (!Array.isArray(blocks) || !blobsDir) {
		return { blocks, changed: false, extracted: 0, created: 0, deduplicated: 0, blobBytesWritten: 0 };
	}
	const minBytes = Number.isFinite(options.minBytes) ? options.minBytes : EXTERNALIZE_MIN_BYTES;
	let next;
	let extracted = 0;
	let created = 0;
	let deduplicated = 0;
	let blobBytesWritten = 0;
	for (const [index, item] of blocks.entries()) {
		if (
			item?.type !== "image"
			|| typeof item.data !== "string" || !item.data
			|| !Object.hasOwn(MIME_TO_EXT, item.mimeType)
			|| estimateBase64Bytes(item.data) < minBytes
		) continue;
		const { data, ...metadata } = item;
		const res = imageBlob(blobsDir, data, item.mimeType, options.drySeenRefs);
		next ??= blocks.slice();
		next[index] = { ...metadata, blobRef: res.blobRef, bytes: res.bytes };
		extracted += 1;
		if (res.created) {
			created += 1;
			blobBytesWritten += res.bytes;
		} else {
			deduplicated += 1;
		}
	}
	return { blocks: next ?? blocks, changed: !!next, extracted, created, deduplicated, blobBytesWritten };
}

/**
 * Externalize inline base64 images inside a session JSONL entry without mutating the caller's object.
 * Returns the original `entry` reference when nothing was externalized.
 */
export function externalizeSessionEntrySync(entry, blobsDir, options = {}) {
	if (!entry || typeof entry !== "object" || !blobsDir) return entry;
	if (entry.type === "message" && Array.isArray(entry.message?.content)) {
		const res = externalizeContentBlocksSync(entry.message.content, blobsDir, options);
		if (!res.changed) return entry;
		return {
			...entry,
			message: {
				...entry.message,
				content: res.blocks,
			},
		};
	}
	if (entry.type === "custom_message" && Array.isArray(entry.content)) {
		const res = externalizeContentBlocksSync(entry.content, blobsDir, options);
		if (!res.changed) return entry;
		return {
			...entry,
			content: res.blocks,
		};
	}
	return entry;
}

/** Register the global SessionManager persistence hook so images externalize cleanly on write. */
export function installSessionMediaBlobExternalizer(options = {}) {
	const handler = (entry, sessionFile) => {
		try {
			const blobsDir = resolveMediaBlobsDir(sessionFile, options.env);
			if (!blobsDir) return entry;
			return externalizeSessionEntrySync(entry, blobsDir, options);
		} catch {
			return entry;
		}
	};
	globalThis[EXTERNALIZE_SYMBOL] = handler;
	return handler;
}

/**
 * Re-hydrate recent `blobRef` image blocks in provider context messages back to base64,
 * degrading older blocks beyond `maxImages` (or missing blobs) to lightweight text notes.
 */
export function hydrateContextImages(messages, blobsDir, options = {}) {
	if (!Array.isArray(messages) || !messages.length) return messages;
	const positions = [];
	for (let msgIdx = 0; msgIdx < messages.length; msgIdx += 1) {
		const content = messages[msgIdx]?.content;
		if (!Array.isArray(content)) continue;
		for (let blockIdx = 0; blockIdx < content.length; blockIdx += 1) {
			const block = content[blockIdx];
			if (block?.type === "image" && typeof block.blobRef === "string" && !block.data) {
				positions.push({ msgIdx, blockIdx });
			}
		}
	}
	if (!positions.length) return messages;

	const maxImages = Number.isFinite(options.maxImages)
		? Math.max(0, Math.floor(options.maxImages))
		: DEFAULT_MAX_HYDRATED_IMAGES;
	const hydrateFrom = Math.max(0, positions.length - maxImages);
	const hydrateByCoord = new Map();
	for (let i = 0; i < positions.length; i += 1) {
		const { msgIdx, blockIdx } = positions[i];
		let coords = hydrateByCoord.get(msgIdx);
		if (!coords) {
			coords = new Map();
			hydrateByCoord.set(msgIdx, coords);
		}
		coords.set(blockIdx, i >= hydrateFrom);
	}

	const nextMessages = messages.slice();
	const payloads = new Map();
	for (const [msgIdx, coords] of hydrateByCoord.entries()) {
		const msg = messages[msgIdx];
		const nextContent = msg.content.slice();
		for (const [blockIdx, shouldHydrate] of coords.entries()) {
			const block = nextContent[blockIdx];
			const shortRef = block.blobRef.slice(0, 12);
			if (!shouldHydrate) {
				const kb = Number.isFinite(block.bytes) ? Math.max(1, Math.round(block.bytes / 1024)) : "?";
				nextContent[blockIdx] = {
					type: "text",
					text: `[Image omitted (blobRef=${shortRef}, ${kb} KiB)]`,
				};
				continue;
			}
			const { blobRef, bytes, ...metadata } = block;
			if (!payloads.has(blobRef)) {
				try {
					payloads.set(blobRef, readImageBlobSync(blobsDir, blobRef, block.mimeType)?.toString("base64"));
				} catch {
					payloads.set(blobRef, null);
				}
			}
			const data = payloads.get(blobRef);
			if (!data) {
				nextContent[blockIdx] = {
					type: "text",
					text: `[Image unavailable: blobRef=${shortRef}]`,
				};
				continue;
			}
			nextContent[blockIdx] = { ...metadata, data };
		}
		nextMessages[msgIdx] = { ...msg, content: nextContent };
	}
	return nextMessages;
}

/**
 * Downscale/recompress large images (>256 KiB, excluding GIF) before entering session history,
 * always falling back cleanly to the original buffer if unavailable or not smaller.
 */
export async function compressImageForSession(bytes, mimeType, options = {}) {
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	const minBytes = Number.isFinite(options.minBytes) ? options.minBytes : COMPRESS_MIN_BYTES;
	if (!buf.length || mimeType === "image/gif" || buf.byteLength <= minBytes) {
		return { bytes: buf, mimeType, wasResized: false };
	}
	try {
		const mod = await loadCodingAgent();
		const resizeImage = mod?.resizeImage;
		if (typeof resizeImage !== "function") {
			return { bytes: buf, mimeType, wasResized: false };
		}
		const result = await resizeImage(buf, mimeType, {
			maxWidth: 1568,
			maxHeight: 1568,
			maxBytes: 512 * 1024,
			jpegQuality: 82,
			...options.resizeOptions,
		});
		if (!result || typeof result.data !== "string") {
			return { bytes: buf, mimeType, wasResized: false };
		}
		const resizedBuf = Buffer.from(result.data, "base64");
		if (!resizedBuf.length || resizedBuf.length >= buf.byteLength) {
			return { bytes: buf, mimeType, wasResized: false };
		}
		return {
			bytes: resizedBuf,
			mimeType: result.mimeType || mimeType,
			wasResized: true,
			note: typeof mod.formatDimensionNote === "function" ? mod.formatDimensionNote(result) : undefined,
		};
	} catch {
		return { bytes: buf, mimeType, wasResized: false };
	}
}
