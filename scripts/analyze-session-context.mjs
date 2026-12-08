// Read-only, content-redacted Session census. No provider calls or raw-text output.
// Usage: node scripts/analyze-session-context.mjs /path/to/temp/js-tiktoken-install
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { buildSessionContext, parseSessionEntries } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js";

const tokenizerRoot = process.argv[2];
if (!tokenizerRoot) throw new Error("Supply a temporary directory with js-tiktoken installed; repository dependencies are not changed.");
const { getEncoding } = createRequire(join(resolve(tokenizerRoot), "package.json"))("js-tiktoken");
const tokenizer = getEncoding("cl100k_base");
const root = resolve(import.meta.dirname, "..");
const capturedAt = new Date().toISOString();
const tokenCache = new Map();
function tokens(text) {
	if (!tokenCache.has(text)) tokenCache.set(text, tokenizer.encode(text, [], []).length);
	return tokenCache.get(text);
}
function add(buckets, category, text) {
	if (typeof text !== "string" || !text.length) return;
	const b = buckets[category] ??= { chars: 0, bytes: 0, proxyTokens: 0 };
	b.chars += [...text].length;
	b.bytes += Buffer.byteLength(text);
	b.proxyTokens += tokens(text);
}
function textOf(content) {
	if (typeof content === "string") return content;
	return (content ?? []).filter(b => b.type === "text").map(b => b.text ?? "").join("\n");
}
function measure(messages) {
	const categories = {}, tools = {}, callTools = {};
	let images = 0, toolResults = 0;
	for (const m of messages) {
		images += Array.isArray(m.content) ? m.content.filter(b => b.type === "image").length : 0;
		if (m.role === "assistant") {
			for (const b of m.content ?? []) {
				if (b.type === "text") add(categories, "assistantText", b.text);
				if (b.type === "thinking") add(categories, "thinking", b.thinking);
				if (b.type === "toolCall") {
					const text = `${b.name}\n${JSON.stringify(b.arguments ?? {})}`;
					add(categories, "toolArguments", text);
					add(callTools, b.name, text);
				}
			}
		} else if (m.role === "toolResult") {
			toolResults++;
			add(categories, "toolResults", textOf(m.content));
			add(tools, m.toolName ?? "unknown", textOf(m.content));
		} else if (m.role === "user") add(categories, "user", textOf(m.content));
		else if (m.role === "custom") add(categories, m.customType?.startsWith("research-project-view") ? "projectView" : m.customType === "research-runtime-message" ? "mailbox" : "otherCustom", textOf(m.content));
		else if (m.role === "compactionSummary" || m.role === "branchSummary") add(categories, "summary", m.summary);
		else if (m.role === "bashExecution" && !m.excludeFromContext) add(categories, "userShell", `${m.command ?? ""}\n${m.output ?? ""}`);
	}
	const total = Object.values(categories).reduce((n, b) => n + b.proxyTokens, 0);
	for (const b of Object.values(categories)) b.percent = +(100 * b.proxyTokens / Math.max(1, total)).toFixed(2);
	return { totalProxyTokens: total, messageCount: messages.length, toolResults, imagesExcluded: images, categories, toolResultBreakdown: tools, toolArgumentBreakdown: callTools };
}
function promptUsage(m) {
	const u = m.usage;
	return u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : null;
}
const dir = join(root, ".pi/sessions");
const sessions = [];
for (const file of readdirSync(dir).filter(f => f.endsWith(".jsonl")).sort()) {
	const raw = readFileSync(join(dir, file), "utf8");
	const entries = parseSessionEntries(raw);
	const replies = entries.filter(e => e.type === "message" && e.message?.role === "assistant");
	if (replies.length < 10) continue;
	const last = replies.at(-1);
	// Reconstruct BEFORE the final response: do not count that response as its own input.
	const context = buildSessionContext(entries, last.parentId);
	const distribution = measure(context.messages);
	const observedUsage = replies.map(e => promptUsage(e.message)).filter(n => n > 0);
	sessions.push({ file, sessionBytes: Buffer.byteLength(raw), assistantCalls: replies.length,
		lastResponseEntry: last.id, lastResponseAt: last.timestamp,
		compactions: entries.filter(e => e.type === "compaction").length,
		lastModel: last.message.model, lastProvider: last.message.provider,
		lastApiPromptTokens: promptUsage(last.message), peakApiPromptTokens: Math.max(0, ...observedUsage),
		...distribution });
}
const sorted = [...sessions].sort((a, b) => a.totalProxyTokens - b.totalProxyTokens);
const medianSession = sorted[Math.floor((sorted.length - 1) / 2)];
const median = arr => {const s=[...arr].sort((a,b)=>a-b);return s.length%2?s[(s.length-1)/2]:(s[s.length/2-1]+s[s.length/2])/2;};
const traces = [];
const traceDir = join(root, ".pi/agent/traces");
for (const folder of readdirSync(traceDir)) {
	let events;
	try { events = parseSessionEntries(readFileSync(join(traceDir, folder, "events.jsonl"), "utf8")); } catch { continue; }
	for (const e of events.filter(e => e.type === "llm_request")) {
		const request = e.input;
		const buckets = {};
		if (request.tools?.length) add(buckets, "toolSchemas", JSON.stringify(request.tools));
		for (const m of request.messages ?? []) {
			add(buckets, m.role === "system" || m.role === "developer" ? "system" : m.role === "tool" ? "toolResults" : m.role === "assistant" ? "assistantText" : "userAndCustom", textOf(m.content));
			if (m.reasoning_content) add(buckets, "thinking", m.reasoning_content);
			if (m.tool_calls) for (const call of m.tool_calls) add(buckets, "toolArguments", `${call.function?.name}\n${call.function?.arguments ?? ""}`);
		}
		const total = Object.values(buckets).reduce((n, b) => n + b.proxyTokens, 0);
		for (const b of Object.values(buckets)) b.percent = +(b.proxyTokens / total * 100).toFixed(2);
		traces.push({ trace: folder, step: e.stepIndex, model: request.model, totalProxyTokens: total, categories: buckets });
	}
}
console.log(JSON.stringify({ capturedAt, method: "Historical Pi Core retained message text BEFORE each session's final response; cl100k_base is a cross-model proxy, NOT actual provider tokenization. Excludes message framing, system/tools (except trace rows), images, encrypted thinking, and historical extension/provider transformations. No raw content exported.",
	allFiles: readdirSync(dir).filter(f => f.endsWith(".jsonl")).length, eligibleSessions: sessions.length,
	medianToolResultShare: median(sessions.map(s => s.categories.toolResults?.percent ?? 0)),
	medianToolAndArgumentsShare: median(sessions.map(s => (s.categories.toolResults?.percent ?? 0) + (s.categories.toolArguments?.percent ?? 0))),
	medianByRetainedText: medianSession,
	sessions, traces }, null, 2));
