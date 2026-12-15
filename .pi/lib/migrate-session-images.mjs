#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { open, readdir, stat, unlink, rename, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import {
	blobFilePath,
	EXTERNALIZE_MIN_BYTES,
	MIME_TO_EXT,
	resolveMediaBlobsDir,
	writeImageBlobSync,
} from "./session-media-blobs.mjs";

const DEFAULT_ACTIVE_GRACE_MS = 15 * 60 * 1000;

function estimateBase64Bytes(data) {
	if (typeof data !== "string" || !data.length) return 0;
	let padding = 0;
	if (data.endsWith("==")) padding = 2;
	else if (data.endsWith("=")) padding = 1;
	return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

async function* iterateJsonlLines(filePath) {
	const stream = createReadStream(filePath);
	const decoder = new StringDecoder("utf8");
	let carry = "";
	for await (const chunk of stream) {
		const text = carry + decoder.write(chunk);
		let start = 0;
		for (let nl = text.indexOf("\n", start); nl !== -1; nl = text.indexOf("\n", start)) {
			const line = nl > start && text.charCodeAt(nl - 1) === 13
				? text.slice(start, nl - 1)
				: text.slice(start, nl);
			yield { line, terminated: true };
			start = nl + 1;
		}
		carry = text.slice(start);
	}
	const tail = carry + decoder.end();
	if (tail.length > 0) {
		yield { line: tail, terminated: false };
	}
}

function dryRunInspectEntry(entry, blobsDir, minBytes, drySeenRefs) {
	if (!entry || typeof entry !== "object") return { nextEntry: entry, changed: false, extracted: 0, created: 0, deduplicated: 0, blobBytesWritten: 0 };
	const content = entry.type === "message"
		? entry.message?.content
		: entry.type === "custom_message"
			? entry.content
			: null;
	if (!Array.isArray(content)) {
		return { nextEntry: entry, changed: false, extracted: 0, created: 0, deduplicated: 0, blobBytesWritten: 0 };
	}
	let changed = false;
	let extracted = 0;
	let created = 0;
	let deduplicated = 0;
	let blobBytesWritten = 0;
	const nextContent = content.map((item) => {
		if (
			item?.type !== "image"
			|| typeof item.data !== "string"
			|| !MIME_TO_EXT[item.mimeType]
			|| estimateBase64Bytes(item.data) < minBytes
		) {
			return item;
		}
		const bytes = Buffer.from(item.data, "base64");
		if (!bytes.length) return item;
		const blobRef = createHash("sha256").update(bytes).digest("hex");
		const target = blobFilePath(blobsDir, blobRef, item.mimeType);
		const alreadyExists = existsSync(target) || drySeenRefs.has(blobRef);
		changed = true;
		extracted += 1;
		if (alreadyExists) {
			deduplicated += 1;
		} else {
			drySeenRefs.add(blobRef);
			created += 1;
			blobBytesWritten += bytes.length;
		}
		return {
			type: "image",
			mimeType: item.mimeType,
			blobRef,
			bytes: bytes.length,
			...(Number.isFinite(item.width) ? { width: item.width } : {}),
			...(Number.isFinite(item.height) ? { height: item.height } : {}),
		};
	});
	if (!changed) {
		return { nextEntry: entry, changed: false, extracted: 0, created: 0, deduplicated: 0, blobBytesWritten: 0 };
	}
	const nextEntry = entry.type === "message"
		? { ...entry, message: { ...entry.message, content: nextContent } }
		: { ...entry, content: nextContent };
	return { nextEntry, changed: true, extracted, created, deduplicated, blobBytesWritten };
}

function liveExternalizeEntry(entry, blobsDir, minBytes) {
	if (!entry || typeof entry !== "object") return { nextEntry: entry, changed: false, extracted: 0, created: 0, deduplicated: 0, blobBytesWritten: 0 };
	const content = entry.type === "message"
		? entry.message?.content
		: entry.type === "custom_message"
			? entry.content
			: null;
	if (!Array.isArray(content)) {
		return { nextEntry: entry, changed: false, extracted: 0, created: 0, deduplicated: 0, blobBytesWritten: 0 };
	}
	let changed = false;
	let extracted = 0;
	let created = 0;
	let deduplicated = 0;
	let blobBytesWritten = 0;
	const nextContent = content.map((item) => {
		if (
			item?.type !== "image"
			|| typeof item.data !== "string"
			|| !MIME_TO_EXT[item.mimeType]
			|| estimateBase64Bytes(item.data) < minBytes
		) {
			return item;
		}
		const res = writeImageBlobSync(blobsDir, item.data, item.mimeType);
		changed = true;
		extracted += 1;
		if (res.created) {
			created += 1;
			blobBytesWritten += res.bytes;
		} else {
			deduplicated += 1;
		}
		return {
			type: "image",
			mimeType: item.mimeType,
			blobRef: res.blobRef,
			bytes: res.bytes,
			...(Number.isFinite(item.width) ? { width: item.width } : {}),
			...(Number.isFinite(item.height) ? { height: item.height } : {}),
		};
	});
	if (!changed) {
		return { nextEntry: entry, changed: false, extracted: 0, created: 0, deduplicated: 0, blobBytesWritten: 0 };
	}
	const nextEntry = entry.type === "message"
		? { ...entry, message: { ...entry.message, content: nextContent } }
		: { ...entry, content: nextContent };
	return { nextEntry, changed: true, extracted, created, deduplicated, blobBytesWritten };
}

/**
 * Losslessly extract inline base64 images >= minBytes from a single session `.jsonl` file into `blobsDir`.
 * Skips files modified within `activeGraceMs` unless `includeActive: true`, and validates file invariants
 * before atomically swapping the rewritten JSONL.
 */
export async function migrateSessionFile(filePath, blobsDir, options = {}) {
	const resolvedPath = resolve(filePath);
	const dryRun = options.dryRun === true;
	const includeActive = options.includeActive === true;
	const activeGraceMs = Number.isFinite(options.activeGraceMs) ? options.activeGraceMs : DEFAULT_ACTIVE_GRACE_MS;
	const minBytes = Number.isFinite(options.minBytes) ? options.minBytes : EXTERNALIZE_MIN_BYTES;
	const now = Number.isFinite(options.now) ? options.now : Date.now();
	const drySeenRefs = options.drySeenRefs ?? new Set();

	const initialStat = await stat(resolvedPath);
	if (!initialStat.isFile()) {
		return {
			filePath: resolvedPath,
			migrated: false,
			skippedActive: false,
			imagesExtracted: 0,
			uniqueBlobsCreated: 0,
			deduplicatedImages: 0,
			bytesBefore: 0,
			bytesAfter: 0,
			blobBytesWritten: 0,
		};
	}
	if (!includeActive && (now - initialStat.mtimeMs) < activeGraceMs) {
		return {
			filePath: resolvedPath,
			migrated: false,
			skippedActive: true,
			imagesExtracted: 0,
			uniqueBlobsCreated: 0,
			deduplicatedImages: 0,
			bytesBefore: initialStat.size,
			bytesAfter: initialStat.size,
			blobBytesWritten: 0,
		};
	}

	const tmpPath = dryRun ? null : `${resolvedPath}.migrate.${process.pid}.${randomUUID()}.tmp`;
	let handle = null;
	let fileChanged = false;
	let imagesExtracted = 0;
	let uniqueBlobsCreated = 0;
	let deduplicatedImages = 0;
	let blobBytesWritten = 0;
	let bytesAfter = 0;

	try {
		if (!dryRun) {
			handle = await open(tmpPath, "w", 0o600);
		}
		for await (const { line, terminated } of iterateJsonlLines(resolvedPath)) {
			let outLine = line;
			if (line.includes('"image"')) {
				try {
					const parsed = JSON.parse(line);
					const res = dryRun
						? dryRunInspectEntry(parsed, blobsDir, minBytes, drySeenRefs)
						: liveExternalizeEntry(parsed, blobsDir, minBytes);
					if (res.changed) {
						fileChanged = true;
						imagesExtracted += res.extracted;
						uniqueBlobsCreated += res.created;
						deduplicatedImages += res.deduplicated;
						blobBytesWritten += res.blobBytesWritten;
						outLine = JSON.stringify(res.nextEntry);
					}
				} catch {
					// Preserve unparseable lines verbatim
				}
			}
			const chunk = terminated ? `${outLine}\n` : outLine;
			bytesAfter += Buffer.byteLength(chunk, "utf8");
			if (handle) {
				await handle.writeFile(chunk, "utf8");
			}
		}

		if (!fileChanged) {
			if (handle) {
				await handle.close();
				handle = null;
				await unlink(tmpPath).catch(() => {});
			}
			return {
				filePath: resolvedPath,
				migrated: false,
				skippedActive: false,
				imagesExtracted: 0,
				uniqueBlobsCreated: 0,
				deduplicatedImages: 0,
				bytesBefore: initialStat.size,
				bytesAfter: initialStat.size,
				blobBytesWritten: 0,
			};
		}

		if (!dryRun && handle) {
			await handle.sync();
			await handle.close();
			handle = null;
			const currentStat = await stat(resolvedPath);
			if (
				currentStat.ino !== initialStat.ino
				|| currentStat.size !== initialStat.size
				|| currentStat.mtimeMs !== initialStat.mtimeMs
			) {
				await unlink(tmpPath).catch(() => {});
				return {
					filePath: resolvedPath,
					migrated: false,
					skippedActive: true,
					imagesExtracted: 0,
					uniqueBlobsCreated: 0,
					deduplicatedImages: 0,
					bytesBefore: initialStat.size,
					bytesAfter: initialStat.size,
					blobBytesWritten: 0,
				};
			}
			await rename(tmpPath, resolvedPath);
			await utimes(resolvedPath, initialStat.atime, initialStat.mtime).catch(() => {});
		}

		return {
			filePath: resolvedPath,
			migrated: true,
			skippedActive: false,
			imagesExtracted,
			uniqueBlobsCreated,
			deduplicatedImages,
			bytesBefore: initialStat.size,
			bytesAfter,
			blobBytesWritten,
		};
	} catch (error) {
		if (handle) {
			await handle.close().catch(() => {});
		}
		if (tmpPath) {
			await unlink(tmpPath).catch(() => {});
		}
		throw error;
	}
}

/** Migrate all `.jsonl` session files in the given directories into `blobsDir`. */
export async function migrateSessionDirectories(dirs, blobsDir, options = {}) {
	const dirList = Array.isArray(dirs) ? dirs : [dirs];
	const drySeenRefs = new Set();
	const summary = {
		filesScanned: 0,
		filesMigrated: 0,
		filesSkippedActive: 0,
		imagesExtracted: 0,
		uniqueBlobsCreated: 0,
		deduplicatedImages: 0,
		bytesBefore: 0,
		bytesAfter: 0,
		blobBytesWritten: 0,
		netBytesSaved: 0,
	};
	for (const rawDir of dirList) {
		const dir = resolve(rawDir);
		let names = [];
		try {
			names = (await readdir(dir)).filter((name) => name.endsWith(".jsonl")).sort();
		} catch (error) {
			if (error?.code === "ENOENT") continue;
			throw error;
		}
		for (const name of names) {
			const res = await migrateSessionFile(join(dir, name), blobsDir, { ...options, drySeenRefs });
			summary.filesScanned += 1;
			if (res.migrated) summary.filesMigrated += 1;
			if (res.skippedActive) summary.filesSkippedActive += 1;
			summary.imagesExtracted += res.imagesExtracted;
			summary.uniqueBlobsCreated += res.uniqueBlobsCreated;
			summary.deduplicatedImages += res.deduplicatedImages;
			summary.bytesBefore += res.bytesBefore;
			summary.bytesAfter += res.bytesAfter;
			summary.blobBytesWritten += res.blobBytesWritten;
		}
	}
	summary.netBytesSaved = summary.bytesBefore - summary.bytesAfter - summary.blobBytesWritten;
	return summary;
}

function parseCliArgs(argv) {
	const args = {
		apply: false,
		dryRun: false,
		includeActive: false,
		activeGraceMs: DEFAULT_ACTIVE_GRACE_MS,
		minBytes: EXTERNALIZE_MIN_BYTES,
		dirs: [],
		blobsDir: null,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--apply") args.apply = true;
		else if (arg === "--dry-run") args.dryRun = true;
		else if (arg === "--include-active") args.includeActive = true;
		else if (arg === "--active-grace-ms") args.activeGraceMs = Number(argv[++i]);
		else if (arg === "--min-bytes") args.minBytes = Number(argv[++i]);
		else if (arg === "--blobs-dir") args.blobsDir = argv[++i];
		else if (arg === "--dir") args.dirs.push(argv[++i]);
		else args.dirs.push(arg);
	}
	if (!args.apply && !args.dryRun) args.dryRun = true;
	return args;
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
	const args = parseCliArgs(process.argv.slice(2));
	const dirs = args.dirs.length
		? args.dirs
		: [join(process.cwd(), ".pi", "sessions"), join(process.cwd(), ".pi", "subagents", "pi-sessions")];
	const blobsDir = args.blobsDir ? resolve(args.blobsDir) : resolveMediaBlobsDir(dirs[0]);
	const result = await migrateSessionDirectories(dirs, blobsDir, {
		dryRun: !args.apply,
		includeActive: args.includeActive,
		activeGraceMs: args.activeGraceMs,
		minBytes: args.minBytes,
	});
	process.stdout.write(`${JSON.stringify({ mode: args.apply ? "apply" : "dry-run", blobsDir, ...result }, null, 2)}\n`);
}
