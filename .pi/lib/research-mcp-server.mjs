import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { discoverSessionHeaders } from "./lazy-session-history.mjs";
import { readMcpAnalysisContext, queueCodexAnalysisHandoff, CODEX_ANALYSIS_HANDOFF_MAX_CHARS } from "./research-analysis-bridge.mjs";
import { selectResearchBranch } from "./research-branches.mjs";
import { extractSessionUnits } from "./research-memory.mjs";
import { readParameters, readResearchMemory, searchParameters, searchResearchMemory, sessionDir } from "./research-memory-service.mjs";
import { readRuntimeSnapshot, resolveResearchRuntime, runtimeSessionInheritancePolicy, RUNTIME_SESSION_POLICY_ENTRY_KIND, RESEARCH_LEADER_ACTOR_ID } from "./research-runtime.mjs";
import { redactSensitiveText } from "./sensitive-text.mjs";

// Headers have no role or research binding. Only parse the persisted custom
// entries needed for ownership, without materializing historical message objects.
async function sessionMarkers(path) {
	const markers = [];
	const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
	for await (const line of lines) {
		if (!line.includes('"research-runtime-branch"') && !line.includes(RUNTIME_SESSION_POLICY_ENTRY_KIND)) continue;
		let entry;
		try { entry = JSON.parse(line); } catch { continue; }
		if (entry.type === "custom" && ["research-runtime-branch", RUNTIME_SESSION_POLICY_ENTRY_KIND].includes(entry.customType)) markers.push(entry);
	}
	return markers;
}

async function leaderSessions(workspace, { branchId, sessionId, limit = 20 }) {
	let runtime = await resolveResearchRuntime(workspace);
	if (branchId && branchId !== runtime.branchId) runtime = await selectResearchBranch(runtime, branchId);
	const snapshot = await readRuntimeSnapshot(runtime);
	const current = snapshot.attachments.find(item => item.actorId === RESEARCH_LEADER_ACTOR_ID)?.sessionId;
	const candidates = discoverSessionHeaders(sessionDir)
		.filter(header => (!sessionId || header.id === sessionId) && typeof header.cwd === "string")
		.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
	const sessions = [];
	for (const header of candidates) {
		const cwd = resolve(header.cwd);
		if (cwd !== runtime.workspaceRoot && cwd !== runtime.cwd && !cwd.startsWith(runtime.workspaceRoot + "/") && cwd !== resolve(workspace)) continue;
		const markers = await sessionMarkers(header.path);
		if (runtimeSessionInheritancePolicy(markers, snapshot, header.id) === "analysis") continue;
		const binding = markers.findLast(entry => entry.customType === "research-runtime-branch")?.data;
		const migrated = snapshot.legacyMigration?.sessions?.some(item => item.id === header.id && item.path === header.path);
		if (binding?.projectKey && binding.projectKey !== runtime.projectKey) continue;
		if (binding?.workspaceKey && binding.workspaceKey !== runtime.workspaceKey) continue;
		if ((binding?.branchId ?? (migrated ? runtime.branchId : null)) !== runtime.branchId) continue;
		if (!binding && !migrated && cwd !== runtime.workspaceRoot && (await resolveResearchRuntime(cwd)).workspaceKey !== runtime.workspaceKey) continue;
		sessions.push({ path: header.path, sessionId: header.id, projectKey: runtime.projectKey, branchId: runtime.branchId,
			generation: binding?.generation ?? 0, timestamp: header.timestamp, updatedAt: new Date(header.mtime).toISOString(),
			fileName: basename(header.path), cwd: header.cwd, attached: header.id === current });
		if (sessions.length === limit) break;
	}
	return sessions;
}

async function sessionTail(workspace, args) {
	const [session] = await leaderSessions(workspace, { ...args, limit: 1 });
	if (!session) {
		if (args.sessionId) throw new Error("No matching Leader session in this workspace and branch");
		return { session: null, entries: [] };
	}
	const { path, ...metadata } = session;
	const { units, invalidLines } = extractSessionUnits(path);
	let remaining = args.maxChars ?? 12000;
	const entries = units.filter(unit => unit.activeBranch && unit.role).slice(-(args.limit ?? 20)).reverse().map(unit => {
		const entry = { entryId: unit.entryId, role: unit.role, timestamp: unit.timestamp, contentHash: unit.contentHash };
		if (unit.text.length > remaining) return { ...entry, omittedChars: unit.text.length };
		remaining -= unit.text.length;
		return { ...entry, text: unit.text };
	}).reverse();
	return { session: metadata, entries, invalidLines };
}

const workspace = Type.String({ minLength: 1, description: "Absolute path to the Research Pi project directory" });
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }));
const branchId = Type.Optional(Type.String({ minLength: 1 }));
function tool(name, description, fields, run, readOnlyHint = true) {
	return { name, description, inputSchema: Type.Object({ workspace, ...fields }, { additionalProperties: false }),
		annotations: { readOnlyHint, openWorldHint: false }, run };
}
const tools = [
	tool("research_memory_search", "Search indexed research history. Defaults to the current branch. MCP has no current session to exclude.", searchParameters.properties, searchResearchMemory),
	tool("research_memory_read", "Read complete indexed entries around an exact search hit, including provenance and oversized-entry notices.", readParameters.properties, readResearchMemory),
	tool("research_analysis_context", "Read the ProjectView, Git snapshot and recent experiment summary.", {}, readMcpAnalysisContext),
	tool("research_analysis_send", "Write to the Research Pi Leader mailbox. Call only when the user explicitly asks to deliver this synthesis.",
		{ message: Type.String({ minLength: 1, maxLength: CODEX_ANALYSIS_HANDOFF_MAX_CHARS }) },
		async (cwd, args) => ({ message: await queueCodexAnalysisHandoff(cwd, args.message, { source: "mcp" }) }), false),
	tool("research_leader_sessions", "List project Leader and historical sessions, newest activity first. Defaults to the current branch.", { branchId, limit },
		async (cwd, args) => ({ sessions: (await leaderSessions(cwd, args)).map(({ path, ...metadata }) => metadata) })),
	tool("research_leader_session_tail", "Read the latest active-path user/assistant messages. Defaults to the most recently modified matching session and 20 messages.",
		{ sessionId: Type.Optional(Type.String({ minLength: 1 })), branchId, limit, maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 40000 })) }, sessionTail),
];

export async function serveResearchMcp(version) {
	const server = new Server({ name: "research-pi", version }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(({ run, ...definition }) => definition) }));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
		try {
			const selected = tools.find(item => item.name === params.name);
			if (!selected) throw new Error("Unknown Research Pi tool");
			const args = params.arguments;
			if (!Check(selected.inputSchema, args)) throw new Error("Invalid arguments for " + selected.name + ". See the tool input schema.");
			if (!isAbsolute(args.workspace) || !(await stat(args.workspace)).isDirectory()) throw new Error("workspace must be an existing absolute directory");
			const result = await selected.run(args.workspace, args);
			const text = JSON.stringify(result, (_key, value) => typeof value === "string" ? redactSensitiveText(value) : value);
			return { content: [{ type: "text", text }], structuredContent: JSON.parse(text) };
		} catch (error) {
			return { isError: true, content: [{ type: "text", text: redactSensitiveText(error.message) }] };
		}
	});
	server.onerror = error => process.stderr.write(redactSensitiveText(error.message) + "\n");
	await server.connect(new StdioServerTransport());
}
