#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { resolveResearchPiPaths } from "./runtime-paths.mjs";
import {
	companionRoot,
	ensureTwinFiles,
	readTwinOverview,
	readTwinDoc,
	writeTwinDoc,
	patchTwinDoc,
	deleteTwinNote,
	captureTwinSignal,
	peekPendingSignals,
	listTwinActionCards,
	recordTwinActionCard,
	resolveTwinActionCard,
	dismissTwinBriefing,
	readTasteCalibrationSummary,
	listTwinGitLog,
	readTwinCommitDiff,
	revertTwinCommit,
	commitTwinWorkspaceIfDirty,
} from "./companion-twin.mjs";
import {
	isSpokeRole,
	readTwinSettings,
	writeTwinSettings,
	setProjectScopeMode,
	removeProjectScope,
	setTwinIncognito,
} from "./companion-settings.mjs";
import { callHubForward, flushSpokeToHub } from "./companion-federation.mjs";
import { searchTwinIndex, rebuildTwinIndex } from "./companion-index.mjs";
import {
	listTwinRoutines,
	upsertTwinRoutine,
	toggleTwinRoutine,
} from "./companion-routines.mjs";
import { readPortfolioPulse } from "./companion-portfolio.mjs";
import {
	inspectPortfolioProject,
	consultProjectLeader,
	proposeToProjectLeader,
} from "./companion-consult.mjs";

export const COMPANION_MCP_TOOL_DEFINITIONS = [
	{
		name: "twin_overview",
		description: "Read the V4 Digital Twin Vault overview: MIND.md, THREADS.md, SQLite-indexed notes & open cards/signals summary, routines, and settings summary.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "twin_search",
		description: "Search MIND.md, THREADS.md, and YAML+Markdown notes via local SQLite trigram FTS5 + motif/domain/origin-diversity ranking.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Keywords, structural motif, project name, or concept" },
				docTypes: { type: "array", items: { type: "string" }, description: "Filter by docType: mind, thread, note" },
				kinds: { type: "array", items: { type: "string" }, description: "Filter notes by kind: structural_motif, cross_project_transfer, failed_analogy, philosophy_principle, methodological_lesson, frontier_watch" },
				statuses: { type: "array", items: { type: "string" }, description: "Filter by status: active, tentative, validated, refuted, superseded" },
				projectKey: { type: "string" },
				projectName: { type: "string" },
				domain: { type: "string" },
				motif: { type: "string" },
				includeStale: { type: "boolean" },
				includeSuperseded: { type: "boolean" },
				limit: { type: "integer", minimum: 1, maximum: 50 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_read_doc",
		description: "Read a Twin vault Markdown file (MIND.md, THREADS.md, or notes/<slug>.md) with sha256 optimistic-lock digest and parsed YAML frontmatter.",
		inputSchema: {
			type: "object",
			required: ["path"],
			properties: {
				path: { type: "string", description: "MIND.md, THREADS.md, or notes/<slug>.md" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_patch_doc",
		description: "Apply structured optimistic-locked operations (patch_frontmatter, replace_section, append_evolution, upsert_thread, supersede_note) to THREADS.md, notes/<slug>.md, or user-approved MIND.md.",
		inputSchema: {
			type: "object",
			required: ["path", "ops"],
			properties: {
				path: { type: "string" },
				baseSha256: { type: "string", description: "Optional expected sha256 for optimistic locking" },
				ops: { type: "array", items: { type: "object" } },
				message: { type: "string" },
				authorRole: { type: "string", description: "Defaults to 'user' for direct MCP calls" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_write_doc",
		description: "Write or overwrite a Twin note (notes/<slug>.md), THREADS.md, or explicitly user-directed MIND.md. Rejects notes without YAML frontmatter or valid origin_refs/confidence.",
		inputSchema: {
			type: "object",
			required: ["path", "content"],
			properties: {
				path: { type: "string" },
				content: { type: "string" },
				message: { type: "string" },
				authorRole: { type: "string" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_delete_note",
		description: "Archive (status: superseded) or hard-delete a Twin note under notes/<slug>.md.",
		inputSchema: {
			type: "object",
			required: ["path"],
			properties: {
				path: { type: "string", description: "notes/<slug>.md or bare slug" },
				hard: { type: "boolean", description: "Defaults to policy (archive_only)" },
				supersededBy: { type: "string" },
				message: { type: "string" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_signal",
		description: "Capture an immediate high-tension research signal into the Twin queue (user_thought, taste, correction, hypothesis, failure, transfer, frontier, note).",
		inputSchema: {
			type: "object",
			required: ["text"],
			properties: {
				text: { type: "string" },
				kind: {
					type: "string",
					enum: ["user_thought", "taste", "correction", "hypothesis", "failure", "transfer", "frontier", "experiment", "note"],
				},
				proposer: { type: "string", enum: ["user", "leader", "model", "system"] },
				quote: { type: "string", description: "Verbatim user quote when recording user_thought/taste/correction" },
				project: { type: "string" },
				projectKey: { type: "string" },
				refs: { type: "array", items: { type: "string" } },
				pointer: { type: "string" },
				highTension: { type: "boolean" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_pending_signals",
		description: "Inspect unacknowledged signals waiting for Stage 1 Dreamer / Stage 2 Synthesis.",
		inputSchema: {
			type: "object",
			properties: {
				limit: { type: "integer", minimum: 1, maximum: 100 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_cards",
		description: "List, create, resolve (approve/edit_and_approve/always_allow_project/dismiss/discuss), or inspect taste calibration from Action Cards & Briefings.",
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["list", "create", "resolve", "dismiss", "taste_calibration"] },
				status: { type: "string" },
				kind: { type: "string" },
				projectKey: { type: "string" },
				includeResolved: { type: "boolean" },
				limit: { type: "integer", minimum: 1, maximum: 100 },
				id: { type: "string" },
				decision: { type: "string", enum: ["approve", "edit_and_approve", "always_allow_project", "dismiss", "discuss"] },
				reason: { type: "string" },
				category: { type: "string" },
				editedPayload: { type: "object" },
				title: { type: "string" },
				summary: { type: "string" },
				projects: { type: "array", items: { type: "string" } },
				relatedNotes: { type: "array", items: { type: "string" } },
				originRefs: { type: "array", items: { type: "string" } },
				suggestedDiagnostic: { type: "string" },
				actionPayload: { type: "object" },
				requiresApproval: { type: "boolean" },
				force: { type: "boolean" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_routines",
		description: "List, upsert, or toggle configurable Twin background routines (episodic-dream, cross-project-patrol, staleness-and-calibration, memory-defrag, taste-and-mind-review).",
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["list", "upsert", "toggle"] },
				id: { type: "string" },
				enabled: { type: "boolean" },
				spec: { type: "object" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_settings",
		description: "Read or update twin-settings.json (compute budgets, quiet hours, incognito pause, project scope mode: full | read_only | excluded, or rebuild SQLite index).",
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["get", "patch", "set_scope", "remove_scope", "incognito", "rebuild_index"] },
				patch: { type: "object" },
				workspacePath: { type: "string" },
				mode: { type: "string", enum: ["full", "read_only", "excluded"] },
				duration: { type: "string", description: "e.g. '2h', '24h', 'off'" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "twin_history",
		description: "Inspect Twin git history, view a commit diff, or revert a commit cleanly.",
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["log", "diff", "revert"] },
				limit: { type: "integer", minimum: 1, maximum: 50 },
				hash: { type: "string" },
			},
			additionalProperties: false,
		},
	},
	{
		name: "project_pulse",
		description: "Get structured snapshots of active and discoverable Research Pi projects (respecting excluded scope).",
		inputSchema: {
			type: "object",
			properties: {
				includeDiscovered: { type: "boolean" },
				maxProjects: { type: "integer", minimum: 1, maximum: 30 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "project_inspect",
		description: "Read-only inspection of one project's state, parameters, recent ledger experiments, memory hits, and git status (respects excluded scope).",
		inputSchema: {
			type: "object",
			required: ["project"],
			properties: {
				project: { type: "string" },
				branch: { type: "string" },
				memoryQuery: { type: "string" },
				experimentLimit: { type: "integer", minimum: 1, maximum: 20 },
			},
			additionalProperties: false,
		},
	},
	{
		name: "project_consult",
		description: "Ask a Project Leader a read-only question on a full-mode project (respects scope and budget limits).",
		inputSchema: {
			type: "object",
			required: ["project", "question"],
			properties: {
				project: { type: "string" },
				branch: { type: "string" },
				question: { type: "string" },
				timeoutSeconds: { type: "integer", minimum: 15, maximum: 300 },
			},
			additionalProperties: false,
		},
	},
];

export async function invokeCompanionMcpTool(name, args = {}, context = {}) {
	const workspaceRoot = context.workspaceRoot ?? process.cwd();
	const paths = context.paths ?? resolveResearchPiPaths({ harnessRoot: workspaceRoot, environment: process.env });
	const root = companionRoot(paths);
	ensureTwinFiles(root);
	const settings = readTwinSettings(root);

	if (context.fromPeer !== true && isSpokeRole(settings) && settings.federation?.hub?.enabled) {
		if (name === "twin_signal") {
			const sigRes = await captureTwinSignal(root, {
				kind: args.kind || "user_thought",
				proposer: args.proposer || "user",
				source: "mcp",
				text: args.text,
				quote: args.quote,
				projectName: args.project,
				projectKey: args.projectKey,
				refs: args.refs,
				pointer: args.pointer,
				highTension: args.highTension,
			});
			await flushSpokeToHub(root, paths, { includePulse: false, includeEpisodes: false }).catch(() => {});
			return sigRes;
		}
		if (name === "twin_settings" && ["set_scope", "remove_scope"].includes(args.action) && (!args.nodeId || args.nodeId === settings.federation.nodeId)) {
			const scopeRes = args.action === "set_scope"
				? setProjectScopeMode(root, args.workspacePath, args.mode)
				: removeProjectScope(root, args.workspacePath);
			await flushSpokeToHub(root, paths, { includePulse: true, includeEpisodes: false }).catch(() => {});
			return scopeRes;
		}
		try {
			return await callHubForward(root, { op: "mcp", name, args });
		} catch (err) {
			if (name === "twin_search") return { hits: searchTwinIndex(root, args ?? {}), hubOffline: true };
			if (name === "twin_read_doc") return { ...readTwinDoc(root, args.path), hubOffline: true };
			throw err;
		}
	}

	switch (name) {
		case "twin_overview":
			return readTwinOverview(root);

		case "twin_search":
			return { hits: searchTwinIndex(root, args ?? {}) };

		case "twin_read_doc":
			return readTwinDoc(root, args.path);

		case "twin_patch_doc": {
			const res = await patchTwinDoc(root, {
				path: args.path,
				baseSha256: args.baseSha256,
				ops: args.ops,
				message: args.message,
				author: "mcp-client",
				authorRole: args.authorRole || "user",
			});
			await commitTwinWorkspaceIfDirty(root, args.message || `Patch ${args.path} via MCP`);
			return res;
		}

		case "twin_write_doc": {
			const res = await writeTwinDoc(root, args.path, args.content, {
				message: args.message,
				author: "mcp-client",
				authorRole: args.authorRole || "user",
			});
			await commitTwinWorkspaceIfDirty(root, args.message || `Write ${args.path} via MCP`);
			return res;
		}

		case "twin_delete_note": {
			const res = await deleteTwinNote(root, args.path, {
				hard: args.hard,
				supersededBy: args.supersededBy ?? null,
				message: args.message,
				author: "mcp-client",
				authorRole: "user",
			});
			await commitTwinWorkspaceIfDirty(root, args.message || `Delete/archive ${args.path} via MCP`);
			return res;
		}

		case "twin_signal":
			return await captureTwinSignal(root, {
				kind: args.kind || "user_thought",
				proposer: args.proposer || "user",
				source: "mcp",
				text: args.text,
				quote: args.quote,
				projectName: args.project,
				projectKey: args.projectKey,
				refs: args.refs,
				pointer: args.pointer,
				highTension: args.highTension,
			});

		case "twin_pending_signals":
			return peekPendingSignals(root, { limit: args.limit });

		case "twin_cards": {
			const action = args.action || "list";
			if (action === "list") {
				return { cards: listTwinActionCards(root, args) };
			}
			if (action === "taste_calibration") {
				return { calibration: readTasteCalibrationSummary(root, { limit: args.limit ?? 15 }) };
			}
			if (action === "create") {
				return await recordTwinActionCard(root, {
					kind: args.kind || "insight",
					source: "mcp",
					title: args.title,
					summary: args.summary,
					reason: args.reason,
					suggestedDiagnostic: args.suggestedDiagnostic,
					projects: args.projects,
					relatedNotes: args.relatedNotes,
					originRefs: args.originRefs,
					actionPayload: args.actionPayload,
					requiresApproval: args.requiresApproval,
					force: args.force,
				});
			}
			if (action === "dismiss") {
				const res = await dismissTwinBriefing(root, args.id, {
					reason: args.reason,
					category: args.category,
				});
				await commitTwinWorkspaceIfDirty(root, `Dismiss card ${args.id} via MCP`);
				return res;
			}
			if (action === "resolve") {
				const res = await resolveTwinActionCard(root, {
					id: args.id,
					decision: args.decision || "approve",
					editedPayload: args.editedPayload,
					category: args.category,
					reason: args.reason,
					executeAction: async (payload, card) => {
						if (payload?.type === "deliver_leader_proposal") {
							const p = payload.params ?? {};
							return await proposeToProjectLeader(paths, {
								project: p.project,
								branch: p.branch,
								title: p.title || card?.title || "Cross-Project Twin Proposal",
								proposal: p.proposal || card?.summary || args.reason || "",
								suggestedDiagnostic: p.suggestedDiagnostic || card?.suggestedDiagnostic,
								abstractionId: p.abstractionId,
								fromProject: p.fromProject || "twin",
							});
						}
						return null;
					},
				});
				await commitTwinWorkspaceIfDirty(root, `Resolve card ${args.id} (${args.decision || "approve"}) via MCP`);
				return res;
			}
			throw new Error(`Unsupported twin_cards action: ${action}`);
		}

		case "twin_routines": {
			const action = args.action || "list";
			if (action === "list") return { routines: listTwinRoutines(root) };
			if (action === "upsert") {
				return { routine: upsertTwinRoutine(root, args.spec || { id: args.id, enabled: args.enabled }) };
			}
			if (action === "toggle") {
				return { routine: toggleTwinRoutine(root, args.id, args.enabled) };
			}
			throw new Error(`Unsupported twin_routines action: ${action}`);
		}

		case "twin_settings": {
			const action = args.action || "get";
			if (action === "get") return readTwinSettings(root);
			if (action === "patch") return writeTwinSettings(root, args.patch ?? {});
			if (action === "set_scope") {
				return setProjectScopeMode(root, args.workspacePath, args.mode);
			}
			if (action === "remove_scope") {
				return removeProjectScope(root, args.workspacePath);
			}
			if (action === "incognito") {
				return setTwinIncognito(root, args.duration ?? "2h");
			}
			if (action === "rebuild_index") {
				return rebuildTwinIndex(root);
			}
			throw new Error(`Unsupported twin_settings action: ${action}`);
		}

		case "twin_history": {
			const action = args.action || "log";
			if (action === "log") return { commits: listTwinGitLog(root, { limit: args.limit ?? 20 }) };
			if (action === "diff") return { diff: readTwinCommitDiff(root, args.hash) };
			if (action === "revert") return await revertTwinCommit(root, args.hash);
			throw new Error(`Unsupported twin_history action: ${action}`);
		}

		case "project_pulse":
			return await readPortfolioPulse(paths, {
				includeDiscovered: args.includeDiscovered !== false,
				maxProjects: args.maxProjects ?? 12,
			});

		case "project_inspect":
			return await inspectPortfolioProject(paths, {
				project: args.project,
				branch: args.branch,
				memoryQuery: args.memoryQuery,
				experimentLimit: args.experimentLimit ?? 6,
				fromPeerRpc: Boolean(context.fromPeerRpc),
			});

		case "project_consult":
			return await consultProjectLeader(paths, {
				project: args.project,
				branch: args.branch,
				question: args.question,
				timeoutSeconds: args.timeoutSeconds,
				fromPeerRpc: Boolean(context.fromPeerRpc),
			});

		default:
			throw new Error(`Unknown tool: ${name}`);
	}
}

export function createCompanionMcpServer(context = {}) {
	const server = new Server(
		{ name: "research-pi-twin", version: "4.0.0" },
		{ capabilities: { tools: {} } },
	);

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: COMPANION_MCP_TOOL_DEFINITIONS,
	}));

	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const name = request.params?.name;
		const args = request.params?.arguments ?? {};
		try {
			const result = await invokeCompanionMcpTool(name, args, context);
			return {
				content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return {
				isError: true,
				content: [{ type: "text", text: JSON.stringify({ error: message }) }],
			};
		}
	});

	return server;
}

export async function runCompanionMcpServer(context = {}) {
	const server = createCompanionMcpServer(context);
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
	runCompanionMcpServer().catch((error) => {
		process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
		process.exit(1);
	});
}
