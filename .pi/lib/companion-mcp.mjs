import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { dirname } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { consultProjectLeader } from "./companion-consult.mjs";
import { readPortfolioPulse, readRecentPortfolioEvidence } from "./companion-portfolio.mjs";
import {
	TWIN_APPLY_SCHEMA_TEXT,
	TWIN_CONSOLIDATION_GUIDE,
	applyTwinEdits,
	captureTwinEvent,
	claimPending,
	ensureTwinFiles,
	listTwinChanges,
	readCase,
	readTwinCore,
	revertTwinChange,
	searchTwin,
} from "./companion-twin.mjs";

export function companionTools(root, paths) {
	const resolvedPaths = paths ?? {
		memoryDir: dirname(root),
		stateRoot: dirname(dirname(root)),
	};
	return [
		{
			name: "twin_core",
			description: "Read the researcher's core twin memory: PROFILE.md, THREADS.md, CASEBOOK index, pending inbox count, and claim summary.",
			inputSchema: Type.Object({}, { additionalProperties: false }),
			run() {
				ensureTwinFiles(root);
				return readTwinCore(root);
			},
		},
		{
			name: "twin_search",
			description: "Search across PROFILE.md, THREADS.md, CASEBOOK/, recent journal/, and claims. Returns full CASEBOOK text when matched.",
			inputSchema: Type.Object({
				query: Type.String({ maxLength: 300 }),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
			}, { additionalProperties: false }),
			run: params => searchTwin(root, params.query, { limit: params.limit ?? 6 }),
		},
		{
			name: "twin_case",
			description: "Read the complete Markdown content of one CASEBOOK abstraction & transfer case by slug.",
			inputSchema: Type.Object({
				slug: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" }),
			}, { additionalProperties: false }),
			run: params => ({ slug: params.slug, content: readCase(root, params.slug) }),
		},
		{
			name: "twin_capture",
			description: "Append a raw event to the local twin inbox for later consolidation. Use proposer='user' ONLY for the researcher's own statements/quotes; use proposer='model' for dots' own ideas.",
			inputSchema: Type.Object({
				text: Type.String({ minLength: 1, maxLength: 8000 }),
				proposer: Type.Union([Type.Literal("user"), Type.Literal("model")]),
				kind: Type.Optional(Type.Union([
					Type.Literal("idea"),
					Type.Literal("taste"),
					Type.Literal("correction"),
					Type.Literal("cross_project"),
					Type.Literal("reading"),
					Type.Literal("note"),
					Type.Literal("chat"),
				])),
				quote: Type.Optional(Type.String({ maxLength: 4000 })),
				projects: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 12 })),
			}, { additionalProperties: false }),
			write: true,
			run: params => captureTwinEvent(root, {
				kind: params.kind ?? "note",
				proposer: params.proposer,
				source: "mcp",
				text: params.text,
				...(params.quote ? { quote: params.quote } : {}),
				...(params.projects?.length ? { projectName: params.projects.join(",") } : {}),
			}),
		},
		{
			name: "twin_pending",
			description: "Inspect or claim pending inbox events for consolidation. When peek=false, leases a batch to dots and returns core memory, consolidation instructions, and apply schema.",
			inputSchema: Type.Object({
				peek: Type.Optional(Type.Boolean()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
			}, { additionalProperties: false }),
			run: async params => {
				ensureTwinFiles(root);
				if (params.peek) {
					return await claimPending(root, { peek: true });
				}
				const claimed = await claimPending(root, { holder: "dots", limit: params.limit ?? 40 });
				return {
					...claimed,
					core: readTwinCore(root),
					instructions: TWIN_CONSOLIDATION_GUIDE,
					schema: TWIN_APPLY_SCHEMA_TEXT,
				};
			},
		},
		{
			name: "twin_apply_edits",
			description: "Atomically validate and apply a consolidated batch of edits to PROFILE.md, THREADS.md, CASEBOOK/, claims.jsonl, and journal/. All rules are enforced before any file is written.",
			inputSchema: Type.Object({
				batchId: Type.Optional(Type.String({ maxLength: 120 })),
				reason: Type.String({ minLength: 1, maxLength: 500 }),
				edits: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
				claims: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
				journal: Type.Optional(Type.String({ maxLength: 8000 })),
			}, { additionalProperties: false }),
			write: true,
			run: params => applyTwinEdits(root, params, { holder: "dots" }),
		},
		{
			name: "twin_changes",
			description: "List recent applied (or reverted) consolidation changes with changeId and touched files.",
			inputSchema: Type.Object({
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
			}, { additionalProperties: false }),
			run: params => listTwinChanges(root, { limit: params.limit ?? 20 }),
		},
		{
			name: "twin_revert",
			description: "Revert a previous twin consolidation change by changeId if no later un-reverted change modified the same files.",
			inputSchema: Type.Object({
				changeId: Type.String({ minLength: 1, maxLength: 120 }),
			}, { additionalProperties: false }),
			write: true,
			run: params => revertTwinChange(root, params.changeId),
		},
		{
			name: "project_pulse",
			description: "Read a live cross-project portfolio pulse across registered and discovered Research-Pi workspaces.",
			inputSchema: Type.Object({}, { additionalProperties: false }),
			run: () => readPortfolioPulse(resolvedPaths),
		},
		{
			name: "project_recent",
			description: "Review registered workspaces' most recent experiment evidence, grouped by project.",
			inputSchema: Type.Object({}, { additionalProperties: false }),
			run: () => readRecentPortfolioEvidence(resolvedPaths),
		},
		{
			name: "project_consult",
			description: "Run a read-only shadow Leader consultation against a registered or discovered project workspace.",
			inputSchema: Type.Object({
				project: Type.String({ minLength: 1, maxLength: 240 }),
				branch: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
				question: Type.String({ minLength: 1, maxLength: 8000 }),
			}, { additionalProperties: false }),
			run: params => consultProjectLeader(resolvedPaths, { ...params }),
		},
	];
}

// A personal connection, deliberately separate from the workspace/project MCP server.
export async function serveCompanion(root, paths) {
	const tools = companionTools(root, paths);
	const server = new Server({ name: "research-pi-companion", version: "2.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: tools.map(({ run, write, ...spec }) => ({
			...spec,
			annotations: { readOnlyHint: !write, openWorldHint: false },
		})),
	}));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
		const tool = tools.find(t => t.name === params.name);
		const args = params.arguments ?? {};
		if (!tool || !Check(tool.inputSchema, args)) throw new Error("Invalid companion tool or arguments");
		const data = await tool.run(args);
		return {
			content: [{ type: "text", text: JSON.stringify(data) }],
			...(data && typeof data === "object" && !Array.isArray(data) ? { structuredContent: data } : {}),
		};
	});
	await server.connect(new StdioServerTransport());
}
