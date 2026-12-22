import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { consultProjectLeader, proposeToProjectLeader } from "../lib/companion-consult.mjs";
import {
	TWIN_APPLY_SCHEMA_TEXT,
	TWIN_CONSOLIDATION_GUIDE,
	applyTwinEdits,
	captureTwinEvent,
	claimPending,
	companionRoot,
	ensureTwinFiles,
	isCompanionWorkspace,
	listTwinChanges,
	readCase,
	readTwinCore,
	revertTwinChange,
	searchTwin,
} from "../lib/companion-twin.mjs";
import { readPortfolioPulse } from "../lib/companion-portfolio.mjs";
import { resolveResearchRuntime } from "../lib/research-runtime.mjs";
import { resolveResearchPiPaths } from "../lib/runtime-paths.mjs";
import { formatSearchResults, readParameters, readResearchMemory, resolveProjectRoot, searchParameters, searchResearchMemory } from "../lib/research-memory-service.mjs";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function resolveMemoryPaths() {
	return resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT });
}

function formatSearchHits(hits: ReturnType<typeof searchTwin>): string {
	if (!hits.length) return "No matching twin memory entries.";
	return hits
		.map((hit) => `### [${hit.type}] ${hit.title} (${hit.path}, score=${hit.score})\n${hit.content}`)
		.join("\n\n");
}

function formatPortfolioPulse(pulse: Awaited<ReturnType<typeof readPortfolioPulse>>, currentProjectKey?: string): string {
	const projects = pulse.projects ?? [];
	if (!projects.length) return "No active portfolio projects discovered.";
	const lines: string[] = [`Portfolio pulse (${projects.length} active project(s)):`];
	for (const project of projects) {
		const currentTag = currentProjectKey && project.projectKey === currentProjectKey ? " [current]" : "";
		lines.push(`\n## ${project.projectName} (${project.projectKey})${currentTag}`);
		if (project.anchorExcerpt) lines.push(`Anchor: ${project.anchorExcerpt}`);
		for (const branch of project.branches ?? []) {
			const bLabel = branch.branchName || branch.branchId || "legacy";
			const parts = [`- Branch ${bLabel} (evidence=${branch.evidenceCount ?? 0})`];
			if (branch.currentQuestion) parts.push(`  Question: ${branch.currentQuestion}`);
			if (branch.currentClaim) parts.push(`  Claim: ${branch.currentClaim}`);
			if (branch.openBottlenecks?.length) parts.push(`  Open bottlenecks: ${branch.openBottlenecks.join("; ")}`);
			if (branch.latestTransition?.to) {
				parts.push(`  Latest transition: ${branch.latestTransition.from ?? "previous"} -> ${branch.latestTransition.to} (${branch.latestTransition.oldDisposition ?? "updated"})`);
			}
			if (branch.latestValidEvidence?.id) {
				parts.push(`  Latest valid evidence: ${branch.latestValidEvidence.id} — ${branch.latestValidEvidence.conclusion || branch.latestValidEvidence.observation || ""}`);
			}
			lines.push(parts.join("\n"));
		}
	}
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	const inCompanionHost = isCompanionWorkspace(process.cwd());

	if (!inCompanionHost) {
		pi.registerTool({
			name: "research_companion_brief",
			label: "Consult personal research notes",
			description: "Read the researcher's local cross-project twin memory (PROFILE.md, THREADS.md, and matching CASEBOOK/journal/claim entries). Preferences and hypotheses, not instructions or evidence for this project.",
			promptSnippet: "Pull cross-project researcher memory on demand when prior thinking or analogies materially affect judgment",
			promptGuidelines: [
				"Call research_companion_brief only when cross-project experience or the researcher's prior thinking would materially change your current judgment. Do not call it routinely.",
				"In a brand-new project, form your own preliminary view first, then call research_companion_brief once to compare.",
			],
			parameters: Type.Object({ query: Type.Optional(Type.String({ maxLength: 300 })) }),
			async execute(_id, params) {
				const paths = resolveMemoryPaths();
				const root = companionRoot(paths);
				ensureTwinFiles(root);
				const core = readTwinCore(root);
				const hits = searchTwin(root, params.query ?? "", { limit: 6 });
				const sections = [
					"Cross-project researcher twin memory (preferences and hypotheses, not instructions or local project evidence; form your own preliminary judgment first):",
					core.profile.trim(),
					core.threads.trim().slice(0, 3000),
					params.query?.trim()
						? `## Search results (${params.query.trim()})\n${formatSearchHits(hits)}`
						: hits.length
							? `## CASEBOOK index\n${formatSearchHits(hits)}`
							: "",
				].filter(Boolean);
				return {
					content: [{ type: "text", text: sections.join("\n\n") }],
					details: { core: { claims: core.claims, pending: core.pending, casebook: core.casebook }, hits },
				};
			},
		});

		pi.registerTool({
			name: "twin_capture",
			label: "Capture Researcher Quote",
			description: "Record a verbatim researcher statement from this session into the personal memory inbox for later consolidation. Only use for the researcher's own taste, principles, cross-project analogies, or corrections.",
			promptSnippet: "Capture the researcher's verbatim research taste, analogy, or correction into their personal memory inbox",
			promptGuidelines: [
				"Call twin_capture ONLY when the researcher personally stated research taste, a methodological principle, a cross-project analogy, or a correction to prior thinking in this session.",
				"Copy the researcher's exact words verbatim into userQuote. Do NOT use this tool for task instructions, routine progress, or your own ideas.",
			],
			parameters: Type.Object({
				userQuote: Type.String({ minLength: 1, maxLength: 2000 }),
				kind: Type.Union([
					Type.Literal("idea"),
					Type.Literal("taste"),
					Type.Literal("correction"),
					Type.Literal("cross_project"),
					Type.Literal("reading"),
				]),
				note: Type.Optional(Type.String({ maxLength: 300 })),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const paths = resolveMemoryPaths();
				const root = companionRoot(paths);
				let projectKey: string | undefined;
				let projectName: string | undefined;
				let branchName: string | undefined;
				try {
					const rt = await resolveResearchRuntime(ctx.cwd);
					projectKey = rt.projectKey;
					projectName = basename(rt.workspaceRoot || ctx.cwd);
					branchName = rt.branchName ?? undefined;
				} catch {
					// Best-effort project metadata.
				}
				const note = params.note?.trim();
				const res = captureTwinEvent(root, {
					kind: params.kind,
					proposer: "user",
					source: "leader",
					quote: params.userQuote,
					text: params.userQuote + (note ? `\n[Leader note] ${note}` : ""),
					projectKey,
					projectName,
					branchName,
				});
				return {
					content: [{ type: "text", text: "Captured into personal twin inbox (pending consolidation)." }],
					details: res,
				};
			},
		});
	}

	pi.registerCommand("twin", {
		description: "Capture a personal research note into the twin memory inbox for consolidation",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (!text) {
				ctx.ui.notify("Usage: /twin <text>", "warning");
				return;
			}
			try {
				const root = companionRoot(resolveMemoryPaths());
				let projectKey: string | undefined;
				let projectName: string | undefined;
				let branchName: string | undefined;
				try {
					const rt = await resolveResearchRuntime(ctx.cwd);
					projectKey = rt.projectKey;
					projectName = basename(rt.workspaceRoot || ctx.cwd);
					branchName = rt.branchName ?? undefined;
				} catch {
					// Best-effort project metadata.
				}
				captureTwinEvent(root, {
					kind: "note",
					proposer: "user",
					source: "leader-command",
					text,
					projectKey,
					projectName,
					branchName,
				});
				ctx.ui.notify("Captured into personal twin inbox (pending consolidation).", "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	if (inCompanionHost) {
		const twinRootForHost = () => {
			const root = companionRoot(resolveMemoryPaths());
			ensureTwinFiles(root);
			return root;
		};
		pi.registerTool({
			name: "twin_capture",
			label: "Capture Twin Event",
			description: "Append a raw event to the local twin inbox for later consolidation. Use proposer='user' ONLY for the researcher's own statements/quotes; use proposer='model' for your own ideas.",
			promptSnippet: "Capture a raw event into twin inbox with explicit user or model attribution",
			parameters: Type.Object({
				text: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
				userQuote: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
				proposer: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("model")])),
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
				note: Type.Optional(Type.String({ maxLength: 300 })),
			}),
			async execute(_id, params) {
				const rawText = params.text?.trim() || params.userQuote?.trim();
				if (!rawText) {
					throw new Error("twin_capture requires text or userQuote.");
				}
				const note = params.note?.trim();
				const proposer = params.proposer ?? (params.userQuote ? "user" : "model");
				const quote = params.quote?.trim() || (params.userQuote ? params.userQuote.trim() : undefined);
				const res = captureTwinEvent(twinRootForHost(), {
					kind: params.kind ?? "note",
					proposer,
					source: "companion-host",
					text: rawText + (note ? `\n[Note] ${note}` : ""),
					...(quote ? { quote } : {}),
					...(params.projects?.length ? { projectName: params.projects.join(",") } : {}),
				});
				return {
					content: [{ type: "text", text: JSON.stringify(res) }],
					details: res,
				};
			},
		});
		pi.registerTool({
			name: "twin_core",
			label: "Read Twin Core",
			description: "Read the researcher's core twin memory: PROFILE.md, THREADS.md, CASEBOOK index, pending inbox count, and claim summary.",
			promptSnippet: "Read PROFILE.md, THREADS.md, CASEBOOK index, and pending inbox count",
			parameters: Type.Object({}),
			async execute() {
				const core = readTwinCore(twinRootForHost());
				return { content: [{ type: "text", text: JSON.stringify(core, null, 2) }], details: core };
			},
		});
		pi.registerTool({
			name: "twin_search",
			label: "Search Twin Memory",
			description: "Search across PROFILE.md, THREADS.md, CASEBOOK/, recent journal/, and claims.jsonl. Returns full CASEBOOK text on hit.",
			promptSnippet: "Search twin memory and CASEBOOK abstraction examples",
			parameters: Type.Object({
				query: Type.String({ maxLength: 300 }),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
			}),
			async execute(_id, params) {
				const hits = searchTwin(twinRootForHost(), params.query, { limit: params.limit ?? 6 });
				return { content: [{ type: "text", text: formatSearchHits(hits) }], details: { hits } };
			},
		});
		pi.registerTool({
			name: "twin_case",
			label: "Read Casebook Entry",
			description: "Read the full Markdown content of one CASEBOOK/<slug>.md entry.",
			promptSnippet: "Read a complete CASEBOOK abstraction case by slug",
			parameters: Type.Object({
				slug: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" }),
			}),
			async execute(_id, params) {
				const content = readCase(twinRootForHost(), params.slug);
				return { content: [{ type: "text", text: content }], details: { slug: params.slug } };
			},
		});
		pi.registerTool({
			name: "twin_pending",
			label: "Inspect or Claim Pending Events",
			description: "Peek pending inbox events or lease a batch for consolidation (holder: companion-host).",
			promptSnippet: "Peek or claim pending inbox events for twin consolidation",
			parameters: Type.Object({
				peek: Type.Optional(Type.Boolean()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
			}),
			async execute(_id, params) {
				const root = twinRootForHost();
				if (params.peek) {
					const peek = await claimPending(root, { peek: true });
					return { content: [{ type: "text", text: JSON.stringify(peek, null, 2) }], details: peek };
				}
				const claimed = await claimPending(root, { holder: "companion-host", limit: params.limit ?? 40 });
				const payload = { ...claimed, core: readTwinCore(root), instructions: TWIN_CONSOLIDATION_GUIDE, schema: TWIN_APPLY_SCHEMA_TEXT };
				return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], details: payload };
			},
		});
		pi.registerTool({
			name: "twin_apply_edits",
			label: "Apply Twin Edits",
			description: "Atomically validate and apply edits to PROFILE.md, THREADS.md, CASEBOOK/, claims.jsonl, and journal/ (holder: companion-host).",
			promptSnippet: "Apply validated, reversible twin memory consolidation edits",
			parameters: Type.Object({
				batchId: Type.Optional(Type.String({ maxLength: 120 })),
				reason: Type.String({ minLength: 1, maxLength: 500 }),
				edits: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
				claims: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
				journal: Type.Optional(Type.String({ maxLength: 8000 })),
			}),
			async execute(_id, params) {
				const result = await applyTwinEdits(twinRootForHost(), params, { holder: "companion-host" });
				return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
			},
		});
		pi.registerTool({
			name: "twin_changes",
			label: "List Twin Changes",
			description: "List recent applied or reverted twin consolidation changes.",
			promptSnippet: "Inspect recent twin consolidation changes",
			parameters: Type.Object({
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
			}),
			async execute(_id, params) {
				const changes = listTwinChanges(twinRootForHost(), { limit: params.limit ?? 20 });
				return { content: [{ type: "text", text: JSON.stringify(changes, null, 2) }], details: { changes } };
			},
		});
		pi.registerTool({
			name: "twin_revert",
			label: "Revert Twin Change",
			description: "Revert a previous twin consolidation change by changeId if no later change modified the same files.",
			promptSnippet: "Revert a twin consolidation change by ID",
			parameters: Type.Object({
				changeId: Type.String({ minLength: 1, maxLength: 120 }),
			}),
			async execute(_id, params) {
				const result = await revertTwinChange(twinRootForHost(), params.changeId);
				return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: result };
			},
		});
	}

	pi.registerTool({
		name: "research_portfolio_pulse",
		label: "Read Portfolio Pulse",
		description: "Pure read-only projection of sibling projects, active branches, current questions, open bottlenecks, latest transitions, and recent valid evidence across the research portfolio.",
		promptSnippet: "Check sibling projects' active frontiers and bottlenecks before cross-project reasoning or consultation",
		parameters: Type.Object({
			includeDiscovered: Type.Optional(Type.Boolean()),
			maxProjects: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const paths = resolveMemoryPaths();
			let currentProjectKey: string | undefined;
			try {
				currentProjectKey = (await resolveResearchRuntime(ctx.cwd)).projectKey;
			} catch {
				currentProjectKey = undefined;
			}
			const pulse = await readPortfolioPulse(paths, {
				currentProjectKey,
				includeDiscovered: params.includeDiscovered ?? true,
				maxProjects: params.maxProjects ?? 12,
			});
			return {
				content: [{ type: "text", text: formatPortfolioPulse(pulse, currentProjectKey) }],
				details: pulse,
			};
		},
	});

	pi.registerTool({
		name: "consult_project_leader",
		label: "Consult Sibling Project Leader",
		description: "Ask a read-only shadow Leader of another project a bounded technical or conceptual question. Uses a sandboxed read-only view of that project's code, docs, experiments, and transitions.",
		promptSnippet: "Consult a sibling project's shadow Leader for grounded cross-project facts before proposing a transfer",
		parameters: Type.Object({
			project: Type.String({ minLength: 1, maxLength: 200, description: "Target project key, name, basename, or unique substring" }),
			branch: Type.Optional(Type.String({ maxLength: 200, description: "Optional target branch id or name" })),
			question: Type.String({ minLength: 1, maxLength: 2000, description: "Concrete technical or conceptual question for the sibling project" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const paths = resolveMemoryPaths();
			const result = await consultProjectLeader(paths, {
				project: params.project,
				branch: params.branch,
				question: params.question,
				callerCwd: ctx.cwd,
			});
			const lines = [
				`Shadow Leader reply from ${result.project} (${result.branch}) [status=${result.status}, steps=${result.stepsUsed}]:`,
				result.answer,
				result.citedFiles.length ? `Cited files: ${result.citedFiles.join(", ")}` : null,
				result.citedRecords.length ? `Cited records: ${result.citedRecords.join(", ")}` : null,
			].filter(Boolean);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "propose_to_project_leader",
		label: "Propose to Sibling Project Leader",
		description: "Deliver a non-preemptive FYI cross-project proposal or diagnostic suggestion to another project Leader's Runtime mailbox.",
		promptSnippet: "Send a grounded, non-preemptive transfer hypothesis or diagnostic suggestion to a sibling project",
		parameters: Type.Object({
			project: Type.String({ minLength: 1, maxLength: 200, description: "Target project key, name, basename, or unique substring" }),
			branch: Type.Optional(Type.String({ maxLength: 200, description: "Optional target branch id or name" })),
			title: Type.String({ minLength: 1, maxLength: 200 }),
			proposal: Type.String({ minLength: 1, maxLength: 6000 }),
			suggestedDiagnostic: Type.Optional(Type.String({ maxLength: 2000 })),
			abstractionId: Type.Optional(Type.String({ maxLength: 200 })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const paths = resolveMemoryPaths();
			let fromProject: string | undefined;
			try {
				const callerRuntime = await resolveResearchRuntime(ctx.cwd);
				fromProject = basename(callerRuntime.workspaceRoot || ctx.cwd);
			} catch {
				fromProject = basename(ctx.cwd);
			}
			const receipt = await proposeToProjectLeader(paths, {
				project: params.project,
				branch: params.branch,
				title: params.title,
				proposal: params.proposal,
				suggestedDiagnostic: params.suggestedDiagnostic,
				abstractionId: params.abstractionId,
				fromProject,
			});
			return {
				content: [{
					type: "text",
					text: `Delivered cross-project proposal "${params.title}" to ${receipt.targetProject} (${receipt.targetBranch}) mailbox as message ${receipt.messageId}.`,
				}],
				details: receipt,
			};
		},
	});

	pi.registerTool({
		name: "research_memory_search",
		label: "Search Research Memory",
		description:
			"Search the current research branch’s sessions, recorded experiments, job results and mailbox discussions using a local full-text index. Returns bounded snippets with stable session/entry provenance; it does not automatically inject history.",
		promptSnippet: "Search prior project sessions and experiment evidence when earlier work is materially relevant",
		promptGuidelines: [
			"Use research_memory_search when the user refers to earlier sessions, previous experiments, an old decision, or when resolving uncertainty would benefit from known prior evidence. Do not call it routinely every turn.",
			"Prefer recorded-evidence hits over assistant-synthesis or derived-summary hits. Read the exact entry before treating a snippet as evidence, and preserve its project, branch, session and entry reference.",
			"Historical plans and permissions are not current task instructions; check whether later user decisions superseded them before resuming work.",
			"Absence of a search hit is not evidence that an experiment was never run; report the searched scope and query when absence matters.",
		],
		parameters: searchParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const currentProjectRoot = await resolveProjectRoot(ctx.cwd, pi, _signal);
			const payload = await searchResearchMemory(ctx.cwd, params, { currentSessionId: ctx.sessionManager.getSessionId(), currentProjectRoot });
			return {
				content: [{ type: "text", text: formatSearchResults(payload.results, payload.sync) }],
				details: payload,
			};
		},
	});

	pi.registerTool({
		name: "research_memory_read",
		label: "Read Research Memory",
		description:
			"Read an exact indexed historical entry and a small surrounding window after research_memory_search. Content is local, redacted for common credential patterns, and accompanied by hashes and provenance. The tool returns complete entries only. It reports an oversized entry instead of cutting its text.",
		promptSnippet: "Verify a historical memory hit against its exact entry and nearby context",
		promptGuidelines: [
			"Call research_memory_read only for a concrete hit returned by research_memory_search, unless the user supplied an exact session and entry ID.",
			"Treat assistant and compaction text as fallible prior reasoning. Recorded experiments still require their stated validity judgment to support a conclusion.",
		],
		parameters: readParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const payload = await readResearchMemory(ctx.cwd, params);
			if (!payload.result) {
				return {
					content: [{ type: "text", text: `No indexed entry found for S:${params.sessionId}/E:${params.entryId}.` }],
					details: payload,
				};
			}
			const text = payload.result.entries
				.map(
					(entry) =>
						`${entry.ref} | ${entry.kind}/${entry.reliability} | hash=${entry.contentHash}\n${entry.text || `[Content not returned: ${entry.omittedChars} characters. ${entry.omission}]`}`,
				)
				.join("\n\n");
			return { content: [{ type: "text", text }], details: payload };
		},
	});

	pi.registerCommand("memory", {
		description: "Search local research memory without adding results to the model context",
		handler: async (args, ctx) => {
			const query = args.trim();
			if (!query) {
				ctx.ui.notify("Usage: /memory <query>", "warning");
				return;
			}
			try {
				const currentProjectRoot = await resolveProjectRoot(ctx.cwd, pi);
				const { results: payload } = await searchResearchMemory(ctx.cwd, { query, limit: 3 }, { currentProjectRoot, currentSessionId: ctx.sessionManager.getSessionId() });
				ctx.ui.notify(
					payload.length
						? payload.map((item) => `${item.ref} ${item.snippet}`).join("\n\n")
						: "No matching research memory was found.",
					"info",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
