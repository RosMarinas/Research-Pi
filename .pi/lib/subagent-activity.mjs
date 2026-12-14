import { runtimePerformance } from "./runtime-performance.mjs";
import { appendFile, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { hasSensitiveCodexText } from "./codex-activity.mjs";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

const DEFAULT_MAX_JOURNAL_BYTES = 8 * 1024 * 1024;

export function publicSubagentText(value, limit = 16000) {
	const text = stripTerminalSequences(String(value ?? ""));
	if (!text) return "";
	if (hasSensitiveCodexText(text)) return "[protected content]";
	return text.length <= limit ? text : text.slice(0, limit);
}

// Directed conversation text often discusses token budgets and credentials.
// Mask credential values in place, keeping the research instructions readable.
export function directedMessageText(value, secret = false) {
	if (secret) return "[protected content]";
	return stripTerminalSequences(String(value ?? ""))
		.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[redacted key]")
		.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
		.replace(/(\b[\w-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|credential)s?["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, "$1[redacted]")
		.replace(/\b(?:(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|AKIA[A-Z0-9]{12,})/g, "[redacted]")
		.slice(0, 16000);
}

// A display journal, not a second task/mailbox protocol. Stream fragments are
// batched into one append; they never become canonical Runtime progress events.
export function createSubagentActivityWriter(path, { batchBytes = 512 * 1024, maxFileBytes = DEFAULT_MAX_JOURNAL_BYTES } = {}) {
	let buffer = [], timer, writes = Promise.resolve(), directoryReady = false, sizeChecked = false, bufferedBytes = 0;
	let writtenBytes = 0, capped = false, writeErrors = 0;
	const partials = new Map();
	const flush = () => {
		clearTimeout(timer); timer = undefined;
		if (!buffer.length) return writes;
		partials.clear();
		const entries = buffer.splice(0);
		bufferedBytes = 0;
		if (capped) return writes;
		const lines = entries.map((entry) => entry.line ?? JSON.stringify(entry.record));
		const runWrite = async () => {
			try {
				if (capped) return;
				if (!directoryReady) { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); directoryReady = true; }
				if (!sizeChecked) {
					sizeChecked = true;
					try {
						writtenBytes = (await stat(path)).size;
					} catch (error) {
						if (error?.code !== "ENOENT") throw error;
					}
				}
				if (writtenBytes >= maxFileBytes) {
					capped = true;
					return;
				}
				let payload = "";
				let payloadBytes = 0;
				const remaining = maxFileBytes - writtenBytes;
				for (const line of lines) {
					const row = `${line}\n`;
					const rowBytes = Buffer.byteLength(row);
					if (payloadBytes + rowBytes > remaining) {
						capped = true;
						break;
					}
					payload += row;
					payloadBytes += rowBytes;
				}
				if (!payload) return;
				await appendFile(path, payload, { encoding: "utf8", mode: 0o600 });
				writtenBytes += payloadBytes;
				runtimePerformance.count("journalWrites");
				if (runtimePerformance.enabled) runtimePerformance.count("journalBytes", payloadBytes);
			} catch {
				writeErrors += 1;
			}
		};
		writes = writes.then(runWrite, runWrite);
		return writes;
	};
	const append = (job, event) => {
		if (!event || capped) return;
		const delta = event.raw?.step_type === "agent_response" ? event.raw.text_delta : null;
		const category = ["assistant_delta", "thinking_delta"].includes(event.type) ? event.type : delta ? "assistant_delta" : event.type === "assistant" || event.type === "done" ? "assistant"
			: event.type === "message" ? "message" : event.tool ? "tool" : "lifecycle";
		const text = category === "message" && !event.messageId && event.source === "research-leader"
			? directedMessageText(event.text) : publicSubagentText(delta ?? event.text ?? (event.type === "done" ? job.result?.summary : null) ?? event.summary);
		if (!text) return;
		const previous = buffer.at(-1);
		if (["assistant_delta", "thinking_delta"].includes(category) && previous?.record?.category === category && previous.record.turn === job.turn && previous.record.text.length + text.length <= 16000) {
			previous.record.text += text;
			previous.line = null;
			const addedBytes = Buffer.byteLength(text);
			previous.bytes += addedBytes;
			bufferedBytes += addedBytes;
		}
		else {
			const record = { timestamp: event.at ?? new Date().toISOString(), category, text,
				summary: publicSubagentText(event.summary, 600), source: event.source, messageId: event.messageId, turn: job.turn,
				tool: event.tool, toolCallId: event.toolCallId, phase: event.phase, isError: event.isError,
				...(event.args ? { args: sanitizeDisplayValue(event.args) } : {}),
				...(event.result ? { result: sanitizeDisplayValue(event.result) } : {}) };
			const key = event.toolCallId ? `${job.turn}:${event.toolCallId}` : null;
			if (key && event.result && partials.has(key)) {
				const existing = partials.get(key);
				bufferedBytes -= existing.bytes;
				Object.assign(existing.record, record);
				existing.line = JSON.stringify(existing.record);
				existing.bytes = Buffer.byteLength(existing.line);
				bufferedBytes += existing.bytes;
				runtimePerformance.count("toolSnapshotsCoalesced");
			} else if (["assistant_delta", "thinking_delta"].includes(category)) {
				const bytes = Buffer.byteLength(text) + 128;
				buffer.push({ record, line: null, bytes });
				bufferedBytes += bytes;
			} else {
				const line = JSON.stringify(record);
				const bytes = Buffer.byteLength(line);
				const entry = { record, line, bytes };
				buffer.push(entry);
				bufferedBytes += bytes;
				if (key && event.result) partials.set(key, entry);
			}
		}
		if (bufferedBytes >= batchBytes) return flush();
		if (!timer) { timer = setTimeout(() => { void flush().catch(() => undefined); }, 400); timer.unref(); }
	};
	return { append, flush, stats: () => ({ bufferedBytes, records: buffer.length, writtenBytes, capped, writeErrors }) };
}

function sanitizeDisplayValue(value, budget = { bytes: 64 * 1024 }, depth = 0) {
	if (budget.bytes <= 0 || depth > 8) return "[display truncated; full output remains in Session]";
	budget.bytes -= 32;
	if (typeof value === "string") {
		const text = publicSubagentText(value, Math.min(16000, Math.max(0, Math.floor(budget.bytes / 4))));
		budget.bytes -= Buffer.byteLength(text); return text;
	}
	if (Array.isArray(value)) {
		const result = [];
		for (const item of value) { if (result.length >= 128 || budget.bytes <= 0) break; if (item?.type !== "image") result.push(sanitizeDisplayValue(item, budget, depth + 1)); }
		if (result.length < value.length) result.push("[display truncated; full output remains in Session]");
		return result;
	}
	if (value && typeof value === "object") {
		const pairs = [];
		for (const [key, item] of Object.entries(value)) { if (pairs.length >= 128 || budget.bytes <= 0) break; budget.bytes -= Buffer.byteLength(key); pairs.push([key, sanitizeDisplayValue(item, budget, depth + 1)]); }
		return Object.fromEntries(pairs);
	}
	return value;
}
