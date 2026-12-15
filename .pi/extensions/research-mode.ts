import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { chmod, copyFile, link, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mapProviderSystemPrompt } from "../lib/provider-system-prompt.mjs";
import { isWithinRoot, resolveBoundaryPath, resolveProjectRoot } from "../lib/project-boundary.mjs";
import {
	COMPRESS_MIN_BYTES,
	compressImageForSession,
	hydrateContextImages,
	installSessionMediaBlobExternalizer,
	resolveMediaBlobsDir,
} from "../lib/session-media-blobs.mjs";

const MAX_CODEMODE_CONTEXT_CHARS = 8_000;
const PARTIAL_CORE_TOOLS = new Set(["bash", "powershell", "read", "grep", "find", "ls"]);
const CONTEXT_ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CONTEXT_ARTIFACT_MAX_BYTES = 256 * 1024 * 1024;
const projectRootCache = new Map<string, string>();

async function cachedProjectRoot(cwd: string): Promise<string> {
	const cached = projectRootCache.get(cwd);
	if (cached) return cached;
	const root = await resolveProjectRoot(cwd);
	if (projectRootCache.size >= 64) {
		const oldest = projectRootCache.keys().next().value;
		if (oldest !== undefined) projectRootCache.delete(oldest);
	}
	projectRootCache.set(cwd, root);
	return root;
}

function sessionArtifactKey(sessionId: string): string {
	return /^[a-zA-Z0-9_-]+$/.test(sessionId) ? sessionId : createHash("sha256").update(sessionId).digest("hex");
}

async function pruneContextArtifacts(cwd: string, activeSessionId?: string) {
	const root = await cachedProjectRoot(cwd);
	const artifactsRoot = join(root, "tmp", "pi", "context-artifacts");
	const boundary = await resolveBoundaryPath(root, artifactsRoot, { rootIsCanonical: true });
	if (!boundary.inside || boundary.sensitive) return;
	let entries;
	try {
		entries = await readdir(boundary.resolvedPath, { withFileTypes: true });
	} catch (error: any) {
		if (error?.code === "ENOENT") return;
		throw error;
	}
	const activeKey = activeSessionId ? sessionArtifactKey(activeSessionId) : undefined;
	const now = Date.now();
	const candidates: Array<{ path: string; mtimeMs: number; bytes: number }> = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink() || entry.name === activeKey) continue;
		const entryPath = join(boundary.resolvedPath, entry.name);
		try {
			const entryStat = await stat(entryPath);
			let latestMtime = entryStat.mtimeMs;
			let totalBytes = entryStat.isFile() ? entryStat.size : 0;
			if (entry.isDirectory()) {
				const files = await readdir(entryPath, { withFileTypes: true }).catch(() => []);
				for (const file of files) {
					if (file.isSymbolicLink()) continue;
					const fileStat = await stat(join(entryPath, file.name)).catch(() => null);
					if (!fileStat) continue;
					totalBytes += fileStat.size;
					if (fileStat.mtimeMs > latestMtime) latestMtime = fileStat.mtimeMs;
				}
			}
			if (now - latestMtime > CONTEXT_ARTIFACT_TTL_MS) {
				await rm(entryPath, { recursive: true, force: true }).catch(() => {});
			} else {
				candidates.push({ path: entryPath, mtimeMs: latestMtime, bytes: totalBytes });
			}
		} catch {
			// Ignore races with concurrent cleanup.
		}
	}
	let remainingBytes = candidates.reduce((sum, item) => sum + item.bytes, 0);
	if (remainingBytes <= CONTEXT_ARTIFACT_MAX_BYTES) return;
	candidates.sort((left, right) => left.mtimeMs - right.mtimeMs);
	for (const item of candidates) {
		if (remainingBytes <= CONTEXT_ARTIFACT_MAX_BYTES) break;
		await rm(item.path, { recursive: true, force: true }).catch(() => {});
		remainingBytes -= item.bytes;
	}
}

const NATIVE_IDENTITY =
	"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";

const RESEARCH_IDENTITY =
	"You are a computational research agent operating inside Pi. Use code, experiments and discussion to answer research questions.";

function codemodeText(event: any): string {
	return (event?.content ?? [])
		.filter((item: any) => item?.type === "text")
		.map((item: any) => String(item.text ?? ""))
		.join("\n");
}

export function codemodeOutputNeedsArtifact(event: any, maxChars = MAX_CODEMODE_CONTEXT_CHARS): boolean {
	return Boolean(event?.details?.fullOutputPath) || codemodeText(event).length > maxChars;
}

export function codemodeOutputReceipt(event: any, artifactPath: string, artifactBytes: number): string {
	const calls = Array.isArray(event?.details?.calls) ? event.details.calls : [];
	const states = new Map<string, number>();
	for (const call of calls) states.set(String(call?.status ?? "unknown"), (states.get(String(call?.status ?? "unknown")) ?? 0) + 1);
	const stateText = [...states].map(([state, count]) => `${state}=${count}`).join(", ");
	return [
		"CODEMODE RESULT",
		`Call: ${event?.toolCallId ?? "unknown"}.`,
		`State: ${event?.isError ? "failed" : "completed"}.`,
		`Nested calls: ${calls.length}${stateText ? ` (${stateText})` : ""}.`,
		`Output: not inserted into model context. The complete output is ${artifactBytes.toLocaleString()} bytes.`,
		`Reference: ${artifactPath}.`,
		"Reason: The script output did not satisfy the compact result contract.",
		"If missing output affects the current judgment, read the needed section from the existing artifact. Truncation alone is not a reason to rerun operations; rerunning needs a separate task-specific reason.",
	].join("\n");
}

export function partialToolResultNeedsReceipt(event: any): boolean {
	if (!PARTIAL_CORE_TOOLS.has(String(event?.toolName ?? ""))) return false;
	const details = event?.details ?? {};
	return Boolean(
		details?.truncation?.truncated
		|| details?.fullOutputPath
		|| details?.matchLimitReached
		|| details?.resultLimitReached
		|| details?.entryLimitReached
		|| details?.linesTruncated,
	);
}

function partialToolTarget(event: any): string | null {
	const input = event?.input ?? {};
	if (event?.toolName === "read") return input.path ? `Target: ${input.path}.` : null;
	if (event?.toolName === "grep") return `Target: ${input.path ?? "."}. Pattern: ${input.pattern ?? "unknown"}.`;
	if (event?.toolName === "find") return `Target: ${input.path ?? "."}. Pattern: ${input.pattern ?? "unknown"}.`;
	if (event?.toolName === "ls") return `Target: ${input.path ?? "."}.`;
	return null;
}

export function partialToolResultReceipt(event: any, artifactPath?: string): string {
	const truncation = event?.details?.truncation ?? {};
	const reportedSize = [
		Number.isFinite(truncation.totalLines) ? `${truncation.totalLines} lines` : null,
		Number.isFinite(truncation.totalBytes) ? `${truncation.totalBytes.toLocaleString()} bytes` : null,
	].filter(Boolean).join(", ");
	return [
		"PARTIAL TOOL RESULT",
		`Call: ${event?.toolCallId ?? "unknown"}.`,
		`Tool: ${event?.toolName ?? "unknown"}.`,
		`State: ${event?.isError ? "error" : "completed"}.`,
		partialToolTarget(event),
		reportedSize ? `Reported size: ${reportedSize}.` : undefined,
		"Output: not inserted into model context because the tool reported a partial result.",
		artifactPath ? `Reference: ${artifactPath}.` : undefined,
		"Evidence rule: Do not treat a partial prefix, tail, or result set as complete evidence.",
		event?.toolName === "bash" || event?.toolName === "powershell"
			? "If missing output affects the judgment, read the needed section from the existing artifact. Rerun only with a separate reason; do not repeat an experiment because output was truncated."
			: "If missing output affects the judgment, narrow the query or read only the necessary range. Do not reconstruct all output merely for completeness.",
	].filter(Boolean).join("\n");
}

async function persistContextArtifact(event: any, ctx: any, prefix: string, sourcePath: string | null, text: string) {
	const sessionId = String(ctx.sessionManager.getSessionId());
	const callKey = createHash("sha256").update(String(event.toolCallId)).digest("hex").slice(0, 20);
	const sessionKey = sessionArtifactKey(sessionId);
	const root = await cachedProjectRoot(ctx.cwd);
	const runtimeTmp = join(root, "tmp", "pi");
	const artifactDir = join(runtimeTmp, "context-artifacts", sessionKey);
	const artifactPath = join(artifactDir, `${prefix}-${callKey}.txt`);
	const boundary = await resolveBoundaryPath(root, artifactPath, { rootIsCanonical: true });
	if (!boundary.inside || boundary.sensitive) throw new Error("Context artifact path crosses the project boundary");
	await mkdir(artifactDir, { recursive: true, mode: 0o700 });
	if (sourcePath) {
		let linked = false;
		if (isWithinRoot(runtimeTmp, sourcePath)) {
			try {
				await link(sourcePath, artifactPath);
				linked = true;
			} catch {
				// Fall back to copyFile across filesystems, existing targets, or restricted link environments.
			}
		}
		if (!linked) await copyFile(sourcePath, artifactPath);
		await chmod(artifactPath, 0o600);
	} else {
		await writeFile(artifactPath, text, { encoding: "utf8", mode: 0o600 });
	}
	return { path: artifactPath, bytes: (await stat(artifactPath)).size };
}

export function applyResearchIdentity(systemPrompt: string): string {
	if (!systemPrompt.startsWith(NATIVE_IDENTITY)) return systemPrompt;
	return `${RESEARCH_IDENTITY}${systemPrompt.slice(NATIVE_IDENTITY.length)}`;
}

async function compressLargeContentImages(content: any[]) {
	if (!Array.isArray(content)) return { content, changed: false };
	const needsWork = content.some(
		(item) =>
			item?.type === "image"
			&& typeof item.data === "string"
			&& item.mimeType !== "image/gif"
			&& Math.floor((item.data.length * 3) / 4) > COMPRESS_MIN_BYTES,
	);
	if (!needsWork) return { content, changed: false };
	let changed = false;
	const next: any[] = [];
	for (const item of content) {
		if (
			item?.type !== "image"
			|| typeof item.data !== "string"
			|| item.mimeType === "image/gif"
			|| Math.floor((item.data.length * 3) / 4) <= COMPRESS_MIN_BYTES
		) {
			next.push(item);
			continue;
		}
		const compressed = await compressImageForSession(Buffer.from(item.data, "base64"), item.mimeType);
		if (!compressed.wasResized) {
			next.push(item);
			continue;
		}
		changed = true;
		next.push({
			type: "image",
			mimeType: compressed.mimeType,
			data: compressed.bytes.toString("base64"),
		});
		if (compressed.note) {
			next.push({ type: "text", text: compressed.note });
		}
	}
	return { content: changed ? next : content, changed };
}

export default function (pi: ExtensionAPI) {
	installSessionMediaBlobExternalizer();
	pi.on("session_start", (_event, ctx) => {
		if (ctx?.cwd) void pruneContextArtifacts(ctx.cwd, ctx.sessionManager?.getSessionId?.()).catch(() => {});
	});
	pi.on("context", (event, ctx) => {
		const sessionFile = ctx?.sessionManager?.getSessionFile?.();
		const blobsDir = resolveMediaBlobsDir(sessionFile);
		if (!blobsDir) return;
		const hydrated = hydrateContextImages(event.messages, blobsDir);
		if (hydrated !== event.messages) return { messages: hydrated };
	});
	// An earlier extension (e.g. full-access boundary messaging) may force a
	// complete prompt, which Core applies after context hooks. Normalize it too.
	pi.on("before_agent_start", (event) => {
		const forced = event.systemPromptOptions.forceSystemPrompt;
		if (typeof forced === "string") event.systemPromptOptions.forceSystemPrompt = applyResearchIdentity(forced);
	});
	// Pi 1.0 exposes the full transcript before provider serialization. This
	// also covers mailbox wakes and preserves mid-conversation prompt sections
	// and tool changes, without patching each provider's HTTP payload.
	pi.on("context_with_system", (event) => ({
		messages: mapProviderSystemPrompt({ messages: event.messages }, applyResearchIdentity).messages.map((message: any) => {
			if (message.role !== "system" || !message.sections) return message;
			return { ...message, sections: Object.fromEntries(Object.entries(message.sections).map(([name, value]) =>
				[name, typeof value === "string" ? applyResearchIdentity(value) : value])) };
		}),
	}));
	pi.on("tool_result", async (event, ctx) => {
		if (event.parentToolCallId) return;
		if (event.toolName === "codemode" && codemodeOutputNeedsArtifact(event)) {
			const sourcePath = typeof (event.details as any)?.fullOutputPath === "string"
			? (event.details as any).fullOutputPath
			: null;
			const artifact = await persistContextArtifact(event, ctx, "codemode", sourcePath, codemodeText(event));
			const images = await compressLargeContentImages(event.content.filter((item: any) => item.type === "image"));
			return {
				content: [
					{ type: "text", text: codemodeOutputReceipt(event, artifact.path, artifact.bytes) },
					...images.content,
				],
				details: { ...((event.details as any) ?? {}), contextArtifactPath: artifact.path, modelOutputOmitted: true },
			};
		}
		if (partialToolResultNeedsReceipt(event)) {
			const sourcePath = typeof (event.details as any)?.fullOutputPath === "string"
				? (event.details as any).fullOutputPath
				: null;
			const artifact = sourcePath
				? await persistContextArtifact(event, ctx, String(event.toolName), sourcePath, "")
				: null;
			return {
				content: [{ type: "text", text: partialToolResultReceipt(event, artifact?.path) }],
				details: {
					...((event.details as any) ?? {}),
					...(artifact ? { contextArtifactPath: artifact.path } : {}),
					modelOutputOmitted: true,
				},
			};
		}
		const compressed = await compressLargeContentImages(event.content);
		if (compressed.changed) {
			return { content: compressed.content };
		}
	});
}
