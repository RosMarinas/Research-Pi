import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerProjectAccessTools } from "../lib/project-access-tools.mjs";
import { Type } from "typebox";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { askResearchTwin, runFastDreamerTurn, runTwinSynthesis } from "../lib/companion-agent.mjs";
import { consultProjectLeader, inspectPortfolioProject, proposeToProjectLeader } from "../lib/companion-consult.mjs";
import { callHubForward, flushSpokeToHub } from "../lib/companion-federation.mjs";
import { rebuildTwinIndex, searchTwinIndex } from "../lib/companion-index.mjs";
import { readPortfolioPulse } from "../lib/companion-portfolio.mjs";
import { buildLeaderAmbientRecall } from "../lib/companion-recall.mjs";
import { listTwinRoutines, toggleTwinRoutine, upsertTwinRoutine } from "../lib/companion-routines.mjs";
import {
	isSpokeRole,
	readTwinSettings,
	removeProjectScope,
	resolveTwinProjectPolicy,
	setProjectScopeMode,
	setTwinIncognito,
	writeTwinSettings,
} from "../lib/companion-settings.mjs";
import { TWIN_SYNTHESIS_PROMPT } from "../lib/companion-prompts.mjs";
import {
	ackSignalBatch,
	captureTwinSignal,
	claimPendingSignals,
	commitTwinWorkspaceIfDirty,
	companionRoot,
	deleteTwinNote,
	dismissTwinBriefing,
	ensureTwinFiles,
	isCompanionWorkspace,
	listTwinActionCards,
	listTwinGitLog,
	patchTwinDoc,
	peekPendingSignals,
	readTasteCalibrationSummary,
	readTwinCommitDiff,
	readTwinDoc,
	readTwinOverview,
	recordTwinActionCard,
	resolveTwinActionCard,
	revertTwinCommit,
	writeTwinDoc,
} from "../lib/companion-twin.mjs";
import { resolveResearchRuntime } from "../lib/research-runtime.mjs";
import { resolveResearchPiPaths } from "../lib/runtime-paths.mjs";
import {
	formatSearchResults,
	readParameters,
	readResearchMemory,
	resolveProjectRoot,
	searchParameters,
	searchResearchMemory,
} from "../lib/research-memory-service.mjs";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function resolveMemoryPaths() {
	return resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT });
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

function projectMeta(cwd: string) {
	return resolveResearchRuntime(cwd)
		.then((rt) => ({
			projectKey: rt.projectKey as string | undefined,
			projectName: basename(rt.workspaceRoot || cwd) as string | undefined,
			branchName: (rt.branchName ?? undefined) as string | undefined,
			workspaceRoot: (rt.workspaceRoot || cwd) as string | undefined,
		}))
		.catch(() => ({
			projectKey: undefined,
			projectName: undefined,
			branchName: undefined,
			workspaceRoot: cwd,
		}));
}

export default function (pi: ExtensionAPI) {
	const inCompanionHost = isCompanionWorkspace(process.cwd());

	if (!inCompanionHost) {
		pi.registerTool({
			name: "ask_research_twin",
			label: "Ask Research Digital Twin",
			description: "Consult the researcher's cross-project digital twin as a read-only Advisor. Requires your own independent preliminaryHypothesis first; returns blind spots, cross-project/cross-domain analogies with crucial mismatches, research-philosophy tension checks, and a minimal discriminating test.",
			promptSnippet: "Challenge your preliminary hypothesis with the researcher's cross-project digital twin",
			promptGuidelines: [
				"Form your own independent preliminaryHypothesis BEFORE calling ask_research_twin.",
				"Call ask_research_twin only when cross-project analogies, failed analogies, or research-philosophy tensions could materially change your judgment.",
			],
			parameters: Type.Object({
				question: Type.String({ minLength: 1, maxLength: 2000 }),
				preliminaryHypothesis: Type.String({ minLength: 1, maxLength: 4000, description: "Your independent hypothesis formed before consulting twin memory" }),
				localContext: Type.Optional(Type.String({ maxLength: 6000 })),
				depth: Type.Optional(Type.Union([Type.Literal("quick"), Type.Literal("deep")])),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const policy = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: ctx.cwd });
				if (policy && policy.mode === "excluded") {
					return {
						content: [{ type: "text", text: "Digital Twin access is excluded for this project workspace by twin-settings.json scope policy." }],
						details: { excluded: true },
					};
				}
				const paths = resolveMemoryPaths();
				const result = await askResearchTwin(paths, {
					sharedOnly: true,
					callerCwd: ctx.cwd,
					question: params.question,
					preliminaryHypothesis: params.preliminaryHypothesis,
					localContext: params.localContext,
					depth: params.depth ?? "deep",
				});
				return {
					content: [{ type: "text", text: result.answer }],
					details: result,
				};
			},
		});

		pi.registerTool({
			name: "twin_signal",
			label: "Record Twin Signal",
			description: "Send a lightweight signal/pointer to the personal digital twin's signals.jsonl. Only use proposer='user' for the researcher's own verbatim taste, principles, analogies, or corrections.",
			promptSnippet: "Send a verbatim researcher thought, analogy, correction, or transfer outcome to the digital twin",
			promptGuidelines: [
				"Use twin_signal when the researcher personally states research taste, a cross-project analogy, a correction, or when a cross-project transfer succeeds/fails.",
				"Copy the researcher's exact words into quote when proposer='user'. Do NOT log routine task instructions or progress updates.",
			],
			parameters: Type.Object({
				text: Type.String({ minLength: 1, maxLength: 4000 }),
				kind: Type.Optional(Type.Union([
					Type.Literal("user_thought"),
					Type.Literal("taste"),
					Type.Literal("correction"),
					Type.Literal("hypothesis"),
					Type.Literal("failure"),
					Type.Literal("transfer"),
					Type.Literal("frontier"),
					Type.Literal("experiment"),
					Type.Literal("idea"),
					Type.Literal("cross_project"),
					Type.Literal("reading"),
					Type.Literal("note"),
				])),
				proposer: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("leader"), Type.Literal("model")])),
				quote: Type.Optional(Type.String({ maxLength: 2000 })),
				pointer: Type.Optional(Type.String({ maxLength: 500 })),
				highTension: Type.Optional(Type.Boolean()),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				const policy = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: ctx.cwd });
				if (policy && (policy.mode === "excluded" || policy.incognito)) {
					return {
						content: [{ type: "text", text: "Twin signal capture is paused (incognito or project excluded)." }],
						details: { captured: false, paused: true },
					};
				}
				const paths = resolveMemoryPaths();
				const root = companionRoot(paths);
				const meta = await projectMeta(ctx.cwd);
				const res = await captureTwinSignal(root, {
					kind: params.kind ?? (params.proposer === "user" ? "user_thought" : "note"),
					proposer: params.proposer ?? "leader",
					source: "leader",
					text: params.text,
					...(params.quote ? { quote: params.quote } : {}),
					...(params.pointer ? { pointer: params.pointer } : {}),
					...(typeof params.highTension === "boolean" ? { highTension: params.highTension } : {}),
					...meta,
				});
				if (res.captured && isSpokeRole(readTwinSettings(root))) {
					void flushSpokeToHub(root, paths, { includePulse: false, includeEpisodes: false }).catch(() => {});
				}
				return {
					content: [{ type: "text", text: res.captured ? `Recorded twin signal ${res.id}${res.proposer !== (params.proposer ?? "leader") ? " (downgraded: missing verbatim quote)" : ""}.` : "Signal skipped (duplicate or empty)." }],
					details: res,
				};
			},
		});
	}

	pi.registerCommand("twin", {
		description: "Interact with the V4 Personal Digital Twin (/twin [recall|cards|approve <id>|dismiss <id>|dream [--deep]|mute [2h|off]|scope <mode>|forget <slug>|<thought>])",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				try {
					const paths = resolveMemoryPaths();
					const recall = await buildLeaderAmbientRecall(paths, { cwd: ctx.cwd });
					ctx.ui.notify(recall || "Twin ambient recall is empty or disabled for this project.", "info");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
				}
				return;
			}
			const parts = trimmed.split(/\s+/);
			const sub = parts[0];
			const tail = parts.slice(1).join(" ").trim();
			try {
				const paths = resolveMemoryPaths();
				const root = companionRoot(paths);
				ensureTwinFiles(root);
				if (sub === "recall") {
					if (tail) {
						const hits = searchTwinIndex(root, { query: tail, limit: 6 });
						ctx.ui.notify(hits.length ? hits.map((h) => `${h.path} (${h.status}): ${h.title}`).join("\n") : "No Twin hits.", "info");
					} else {
						const recall = await buildLeaderAmbientRecall(paths, { cwd: ctx.cwd });
						ctx.ui.notify(recall || "Twin ambient recall is empty.", "info");
					}
					return;
				}
				if (sub === "cards") {
					const spoke = isSpokeRole(readTwinSettings(root));
					const cards = spoke
						? (await callHubForward(root, { op: "mcp", name: "twin_cards", args: { action: "list", includeResolved: false, limit: 10 } }))?.cards ?? []
						: listTwinActionCards(root, { includeResolved: false, limit: 10 });
					ctx.ui.notify(cards.length ? cards.map((c) => `[${c.id}] (${c.kind}/${c.status}) ${c.title}`).join("\n") : "No open Action Cards.", "info");
					return;
				}
				if (sub === "approve" || sub === "dismiss") {
					const id = parts[1];
					if (!id) {
						ctx.ui.notify(`Usage: /twin ${sub} <cardId>`, "warning");
						return;
					}
					const reason = parts.slice(2).join(" ").trim() || undefined;
					const decision = sub === "approve" ? "approve" : "dismiss";
					if (isSpokeRole(readTwinSettings(root))) {
						const res = await callHubForward(root, {
							op: "mcp",
							name: "twin_cards",
							args: { action: "resolve", id, decision, reason },
						});
						ctx.ui.notify(`Card ${id} -> ${res.status}`, "info");
						return;
					}
					const res = await resolveTwinActionCard(root, {
						id,
						decision,
						reason,
						executeAction: async (payload, card) => {
							if (payload?.type === "deliver_leader_proposal") {
								const p = payload.params ?? {};
								return await proposeToProjectLeader(paths, {
									project: p.project,
									branch: p.branch,
									title: p.title || card?.title || "Cross-Project Twin Proposal",
									proposal: p.proposal || card?.summary || "",
									suggestedDiagnostic: p.suggestedDiagnostic || card?.suggestedDiagnostic,
									abstractionId: p.abstractionId,
									fromProject: p.fromProject || "twin",
								});
							}
							return null;
						},
					});
					await commitTwinWorkspaceIfDirty(root, `Resolved card ${id} via /twin`);
					ctx.ui.notify(`Card ${id} -> ${res.status}`, "info");
					return;
				}
				if (sub === "dream") {
					const deep = parts.includes("--deep");
					ctx.ui.notify(deep ? "Running Stage 2 Deep Synthesis..." : "Running Stage 1 Fast Dreamer...", "info");
					const res = isSpokeRole(readTwinSettings(root))
						? await callHubForward(root, { op: deep ? "synthesize" : "dream" })
						: deep
							? await runTwinSynthesis(paths, { trigger: "slash-deep" })
							: await runFastDreamerTurn(paths, { trigger: "slash-dream" });
					ctx.ui.notify(JSON.stringify(res), "info");
					return;
				}
				if (sub === "mute") {
					const res = isSpokeRole(readTwinSettings(root))
						? await callHubForward(root, { op: "mcp", name: "twin_settings", args: { action: "incognito", duration: tail || "2h" } })
						: setTwinIncognito(root, tail || "2h");
					ctx.ui.notify(`Twin incognito: ${res.incognitoUntil || "off"}`, "info");
					return;
				}
				if (sub === "scope") {
					if (!["full", "read_only", "excluded"].includes(tail)) {
						ctx.ui.notify("Usage: /twin scope <full|read_only|excluded>", "warning");
						return;
					}
					setProjectScopeMode(root, ctx.cwd, tail);
					if (isSpokeRole(readTwinSettings(root))) {
						void flushSpokeToHub(root, paths, { includePulse: true, includeEpisodes: false }).catch(() => {});
					}
					ctx.ui.notify(`Project scope set to '${tail}' for ${ctx.cwd}.`, "info");
					return;
				}
				if (sub === "forget") {
					if (!tail) {
						ctx.ui.notify("Usage: /twin forget <note-slug>", "warning");
						return;
					}
					const res = isSpokeRole(readTwinSettings(root))
						? await callHubForward(root, { op: "mcp", name: "twin_delete_note", args: { path: tail } })
						: await deleteTwinNote(root, tail, { author: "slash-twin", authorRole: "user" });
					if (!isSpokeRole(readTwinSettings(root))) {
						await commitTwinWorkspaceIfDirty(root, `Archive ${tail} via /twin`);
					}
					ctx.ui.notify(JSON.stringify(res), "info");
					return;
				}
				const meta = await projectMeta(ctx.cwd);
				const res = await captureTwinSignal(root, {
					kind: "user_thought",
					proposer: "user",
					source: "leader-command",
					text: trimmed,
					quote: trimmed,
					highTension: true,
					...meta,
				});
				if (res.captured && isSpokeRole(readTwinSettings(root))) {
					void flushSpokeToHub(root, paths, { includePulse: false, includeEpisodes: false }).catch(() => {});
				}
				ctx.ui.notify(res.captured ? `Signal captured (${res.id}).` : "Already captured.", "info");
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
			name: "twin_overview",
			label: "Twin Overview",
			description: "Read MIND.md, THREADS.md, notes/*.md summaries, pending signal counts, unread briefings, patrol config, synthesis state, and Git HEAD.",
			promptSnippet: "Read MIND.md, THREADS.md, notes summaries, briefings, and pending signals",
			parameters: Type.Object({}),
			async execute() {
				const overview = readTwinOverview(twinRootForHost());
				return { content: [{ type: "text", text: JSON.stringify(overview, null, 2) }], details: overview };
			},
		});
		pi.registerTool({
			name: "twin_search",
			label: "Search Twin Vault",
			description: "Search MIND.md, THREADS.md, and YAML+Markdown notes via local SQLite trigram FTS5 + motif/domain/origin-diversity ranking.",
			promptSnippet: "Search existing Twin notes and abstractions before writing new ones",
			parameters: Type.Object({
				query: Type.Optional(Type.String({ maxLength: 500 })),
				docTypes: Type.Optional(Type.Array(Type.String(), { maxItems: 5 })),
				kinds: Type.Optional(Type.Array(Type.String(), { maxItems: 10 })),
				statuses: Type.Optional(Type.Array(Type.String(), { maxItems: 10 })),
				domain: Type.Optional(Type.String({ maxLength: 120 })),
				motif: Type.Optional(Type.String({ maxLength: 120 })),
				includeStale: Type.Optional(Type.Boolean()),
				includeSuperseded: Type.Optional(Type.Boolean()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
			}),
			async execute(_id, params) {
				const hits = searchTwinIndex(twinRootForHost(), params ?? {});
				return { content: [{ type: "text", text: JSON.stringify(hits, null, 2) }], details: { hits } };
			},
		});
		pi.registerTool({
			name: "twin_read_doc",
			label: "Read Twin Document",
			description: "Read MIND.md, THREADS.md, or notes/<slug>.md with sha256 digest and parsed YAML frontmatter.",
			promptSnippet: "Read a full twin Markdown document or note with sha256 digest",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
			}),
			async execute(_id, params) {
				const doc = readTwinDoc(twinRootForHost(), params.path);
				return { content: [{ type: "text", text: doc.exists ? doc.content : `(Document not found: ${doc.path})` }], details: doc };
			},
		});
		pi.registerTool({
			name: "twin_patch_doc",
			label: "Patch Twin Document",
			description: "Apply optimistic-locked patch operations (patch_frontmatter, replace_section, append_evolution, upsert_thread, supersede_note) to THREADS.md, notes/<slug>.md, or user-directed MIND.md.",
			promptSnippet: "Apply structured section/frontmatter/evolution patches to Twin docs",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
				baseSha256: Type.Optional(Type.String({ maxLength: 128 })),
				ops: Type.Array(Type.Record(Type.String(), Type.Any()), { minItems: 1, maxItems: 20 }),
				message: Type.Optional(Type.String({ maxLength: 200 })),
			}),
			async execute(_id, params) {
				const root = twinRootForHost();
				const res = await patchTwinDoc(root, {
					path: params.path,
					baseSha256: params.baseSha256,
					ops: params.ops,
					message: params.message,
					author: "companion-host",
					authorRole: "user-direct",
				});
				await commitTwinWorkspaceIfDirty(root, params.message || `Patch ${params.path} in Companion Host`);
				return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
			},
		});
		pi.registerTool({
			name: "twin_write_doc",
			label: "Write Twin Document",
			description: "Create or overwrite THREADS.md, notes/<slug>.md (YAML frontmatter + origin_refs required), or user-directed MIND.md. Auto-commits to Git.",
			promptSnippet: "Write or update THREADS.md, notes/<slug>.md, or user-directed MIND.md",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
				content: Type.String({ maxLength: 200_000 }),
				message: Type.Optional(Type.String({ maxLength: 200 })),
			}),
			async execute(_id, params) {
				const root = twinRootForHost();
				const res = await writeTwinDoc(root, params.path, params.content, {
					message: params.message,
					author: "companion-host",
					authorRole: "user-direct",
				});
				await commitTwinWorkspaceIfDirty(root, params.message || `Write ${params.path} in Companion Host`);
				return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
			},
		});
		pi.registerTool({
			name: "twin_delete_note",
			label: "Archive/Delete Twin Note",
			description: "Archive (status: superseded) or hard-delete a notes/<slug>.md file and commit to Git.",
			promptSnippet: "Archive or delete an obsolete note in notes/ with Git commit",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
				hard: Type.Optional(Type.Boolean()),
				supersededBy: Type.Optional(Type.String({ maxLength: 160 })),
				message: Type.Optional(Type.String({ maxLength: 200 })),
			}),
			async execute(_id, params) {
				const root = twinRootForHost();
				const res = await deleteTwinNote(root, params.path, {
					hard: params.hard,
					supersededBy: params.supersededBy ?? null,
					message: params.message,
					author: "companion-host",
					authorRole: "user-direct",
				});
				await commitTwinWorkspaceIfDirty(root, params.message || `Archive/delete ${params.path} in Companion Host`);
				return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
			},
		});
		pi.registerTool({
			name: "twin_signal",
			label: "Capture Twin Signal",
			description: "Append a lightweight signal/pointer to signals.jsonl. Use proposer='user' ONLY for the researcher's own statements/quotes; use proposer='model' for your own thoughts.",
			promptSnippet: "Record a lightweight signal with explicit user/model attribution",
			parameters: Type.Object({
				text: Type.String({ minLength: 1, maxLength: 8000 }),
				proposer: Type.Union([Type.Literal("user"), Type.Literal("model")]),
				kind: Type.Optional(Type.Union([
					Type.Literal("user_thought"),
					Type.Literal("taste"),
					Type.Literal("correction"),
					Type.Literal("hypothesis"),
					Type.Literal("failure"),
					Type.Literal("transfer"),
					Type.Literal("frontier"),
					Type.Literal("transition"),
					Type.Literal("experiment"),
					Type.Literal("validity_failure"),
					Type.Literal("note"),
					Type.Literal("idea"),
					Type.Literal("cross_project"),
					Type.Literal("reading"),
					Type.Literal("chat"),
				])),
				quote: Type.Optional(Type.String({ maxLength: 4000 })),
				pointer: Type.Optional(Type.String({ maxLength: 1000 })),
				relatedNote: Type.Optional(Type.String({ maxLength: 120 })),
				highTension: Type.Optional(Type.Boolean()),
				projects: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 12 })),
			}),
			async execute(_id, params) {
				const res = await captureTwinSignal(twinRootForHost(), {
					kind: params.kind ?? (params.proposer === "user" ? "user_thought" : "note"),
					proposer: params.proposer,
					source: "companion-host",
					text: params.text,
					...(params.quote ? { quote: params.quote } : {}),
					...(params.pointer ? { pointer: params.pointer } : {}),
					...(params.relatedNote ? { relatedNote: params.relatedNote } : {}),
					...(typeof params.highTension === "boolean" ? { highTension: params.highTension } : {}),
					...(params.projects?.length ? { projectName: params.projects.join(",") } : {}),
				});
				return { content: [{ type: "text", text: JSON.stringify(res) }], details: res };
			},
		});
		pi.registerTool({
			name: "twin_pending_signals",
			label: "Inspect/Claim Pending Signals",
			description: "Peek, claim, or acknowledge pending signals in signals.jsonl.",
			promptSnippet: "Peek, claim, or ack pending synthesis signals",
			parameters: Type.Object({
				peek: Type.Optional(Type.Boolean()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
				ackBatchId: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
			}),
			async execute(_id, params) {
				const paths = resolveMemoryPaths();
				const root = twinRootForHost();
				if (params.ackBatchId) {
					const acked = await ackSignalBatch(root, params.ackBatchId, { holder: "companion-host" });
					return { content: [{ type: "text", text: JSON.stringify(acked, null, 2) }], details: acked };
				}
				if (params.peek) {
					const peek = peekPendingSignals(root, { limit: params.limit });
					return { content: [{ type: "text", text: JSON.stringify(peek, null, 2) }], details: peek };
				}
				const claimed = await claimPendingSignals(root, { holder: "companion-host", limit: params.limit ?? 40 });
				const pulse = await readPortfolioPulse(paths);
				const payload = { ...claimed, overview: readTwinOverview(root), pulse, instructions: TWIN_SYNTHESIS_PROMPT };
				return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], details: payload };
			},
		});
		pi.registerTool({
			name: "twin_cards",
			label: "Manage Twin Action Cards",
			description: "List, create, resolve (approve/dismiss/discuss), or read taste calibration from Action Cards & Briefings.",
			promptSnippet: "Manage Action Cards (mind_proposal, leader_proposal, stale_warning, insight, briefing)",
			parameters: Type.Object({
				action: Type.Union([
					Type.Literal("list"),
					Type.Literal("create"),
					Type.Literal("resolve"),
					Type.Literal("dismiss"),
					Type.Literal("taste_calibration"),
				]),
				status: Type.Optional(Type.String({ maxLength: 40 })),
				includeResolved: Type.Optional(Type.Boolean()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
				id: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
				decision: Type.Optional(Type.Union([
					Type.Literal("approve"),
					Type.Literal("edit_and_approve"),
					Type.Literal("always_allow_project"),
					Type.Literal("dismiss"),
					Type.Literal("discuss"),
				])),
				title: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
				summary: Type.Optional(Type.String({ minLength: 1, maxLength: 2500 })),
				reason: Type.Optional(Type.String({ maxLength: 600 })),
				category: Type.Optional(Type.String({ maxLength: 80 })),
				suggestedDiagnostic: Type.Optional(Type.String({ maxLength: 1200 })),
				projects: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 12 })),
				relatedNotes: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 12 })),
				originRefs: Type.Optional(Type.Array(Type.String({ maxLength: 160 }), { maxItems: 16 })),
				kind: Type.Optional(Type.String({ maxLength: 60 })),
				actionPayload: Type.Optional(Type.Record(Type.String(), Type.Any())),
				requiresApproval: Type.Optional(Type.Boolean()),
				force: Type.Optional(Type.Boolean()),
			}),
			async execute(_id, params) {
				const paths = resolveMemoryPaths();
				const root = twinRootForHost();
				if (params.action === "list") {
					const list = listTwinActionCards(root, {
						status: params.status,
						includeResolved: params.includeResolved,
						limit: params.limit ?? 25,
					});
					return { content: [{ type: "text", text: JSON.stringify(list, null, 2) }], details: { cards: list } };
				}
				if (params.action === "taste_calibration") {
					const cal = readTasteCalibrationSummary(root, { limit: params.limit ?? 20 });
					return { content: [{ type: "text", text: JSON.stringify(cal, null, 2) }], details: { calibration: cal } };
				}
				if (params.action === "dismiss") {
					const res = await dismissTwinBriefing(root, params.id, { reason: params.reason, category: params.category });
					await commitTwinWorkspaceIfDirty(root, `Dismiss card ${params.id}`);
					return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
				}
				if (params.action === "resolve") {
					const res = await resolveTwinActionCard(root, {
						id: params.id,
						decision: params.decision || "approve",
						reason: params.reason,
						category: params.category,
						executeAction: async (payload, card) => {
							if (payload?.type === "deliver_leader_proposal") {
								const p = payload.params ?? {};
								return await proposeToProjectLeader(paths, {
									project: p.project,
									branch: p.branch,
									title: p.title || card?.title || "Cross-Project Twin Proposal",
									proposal: p.proposal || card?.summary || "",
									suggestedDiagnostic: p.suggestedDiagnostic || card?.suggestedDiagnostic,
									abstractionId: p.abstractionId,
									fromProject: p.fromProject || "twin",
								});
							}
							return null;
						},
					});
					await commitTwinWorkspaceIfDirty(root, `Resolve card ${params.id} (${params.decision || "approve"})`);
					return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
				}
				const card = await recordTwinActionCard(root, {
					title: params.title,
					summary: params.summary,
					reason: params.reason,
					suggestedDiagnostic: params.suggestedDiagnostic,
					projects: params.projects,
					relatedNotes: params.relatedNotes,
					originRefs: params.originRefs,
					kind: params.kind || "insight",
					actionPayload: params.actionPayload,
					requiresApproval: params.requiresApproval,
					force: params.force,
					source: "companion-host",
				});
				return { content: [{ type: "text", text: JSON.stringify(card, null, 2) }], details: card };
			},
		});
		pi.registerTool({
			name: "twin_history",
			label: "Twin Git History",
			description: "Inspect Git evolution history (log), view a commit diff (diff), or revert a commit (revert).",
			promptSnippet: "View twin Git log, diff, or revert a commit",
			parameters: Type.Object({
				action: Type.Union([Type.Literal("log"), Type.Literal("diff"), Type.Literal("revert")]),
				hash: Type.Optional(Type.String({ pattern: "^[0-9a-fA-F]{7,40}$" })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
			}),
			async execute(_id, params) {
				const root = twinRootForHost();
				if (params.action === "log") {
					const entries = listTwinGitLog(root, { limit: params.limit ?? 20 });
					return { content: [{ type: "text", text: JSON.stringify(entries, null, 2) }], details: { entries } };
				}
				if (params.action === "diff") {
					const res = readTwinCommitDiff(root, params.hash);
					return { content: [{ type: "text", text: res.diff }], details: res };
				}
				const res = await revertTwinCommit(root, params.hash);
				return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
			},
		});
		pi.registerTool({
			name: "twin_routines",
			label: "Twin Dream & Patrol Routines",
			description: "List, toggle, or configure background Twin routines (episodic-dream, cross-project-patrol, staleness-and-calibration, memory-defrag, taste-and-mind-review).",
			promptSnippet: "Read or tune configurable Twin Dream/Patrol routines",
			parameters: Type.Object({
				action: Type.Optional(Type.Union([Type.Literal("list"), Type.Literal("toggle"), Type.Literal("upsert")])),
				id: Type.Optional(Type.String({ maxLength: 80 })),
				enabled: Type.Optional(Type.Boolean()),
				spec: Type.Optional(Type.Record(Type.String(), Type.Any())),
			}),
			async execute(_id, params) {
				const root = twinRootForHost();
				const action = params.action || "list";
				if (action === "list") {
					const routines = listTwinRoutines(root);
					return { content: [{ type: "text", text: JSON.stringify(routines, null, 2) }], details: { routines } };
				}
				if (action === "toggle") {
					const routine = toggleTwinRoutine(root, params.id, params.enabled);
					return { content: [{ type: "text", text: JSON.stringify(routine, null, 2) }], details: { routine } };
				}
				const routine = upsertTwinRoutine(root, params.spec || { id: params.id, enabled: params.enabled });
				return { content: [{ type: "text", text: JSON.stringify(routine, null, 2) }], details: { routine } };
			},
		});
		pi.registerTool({
			name: "twin_settings",
			label: "Twin Settings & Scope",
			description: "Read or update twin-settings.json (compute budgets, quiet hours, incognito pause, project scope mode, or rebuild SQLite FTS5 index).",
			promptSnippet: "Read or update Twin settings, project scope, or SQLite index",
			parameters: Type.Object({
				action: Type.Optional(Type.Union([
					Type.Literal("get"),
					Type.Literal("patch"),
					Type.Literal("set_scope"),
					Type.Literal("remove_scope"),
					Type.Literal("incognito"),
					Type.Literal("rebuild_index"),
				])),
				patch: Type.Optional(Type.Record(Type.String(), Type.Any())),
				workspacePath: Type.Optional(Type.String({ maxLength: 400 })),
				mode: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("read_only"), Type.Literal("excluded")])),
				duration: Type.Optional(Type.String({ maxLength: 40 })),
			}),
			async execute(_id, params) {
				const root = twinRootForHost();
				const action = params.action || "get";
				let res;
				if (action === "get") res = readTwinSettings(root);
				else if (action === "patch") res = writeTwinSettings(root, params.patch ?? {});
				else if (action === "set_scope") res = setProjectScopeMode(root, params.workspacePath, params.mode);
				else if (action === "remove_scope") res = removeProjectScope(root, params.workspacePath);
				else if (action === "incognito") res = setTwinIncognito(root, params.duration ?? "2h");
				else res = rebuildTwinIndex(root);
				return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
			},
		});

		pi.registerTool({
			name: "project_inspect",
			label: "Inspect Project Workspace",
			description: "Read-only sandboxed inspection of any registered or discovered project workspace: list_dir, read_file, search_text, or recent_evidence.",
			promptSnippet: "Directly inspect a sibling project's files, search text, or read its recent evidence",
			parameters: Type.Object({
				project: Type.String({ minLength: 1, maxLength: 240 }),
				branch: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
				op: Type.Optional(Type.Union([
					Type.Literal("list_dir"),
					Type.Literal("read_file"),
					Type.Literal("search_text"),
					Type.Literal("recent_evidence"),
				])),
				path: Type.Optional(Type.String({ maxLength: 400 })),
				startLine: Type.Optional(Type.Integer({ minimum: 1 })),
				endLine: Type.Optional(Type.Integer({ minimum: 1 })),
				query: Type.Optional(Type.String({ maxLength: 300 })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
			}),
			async execute(_id, params) {
				const res = await inspectPortfolioProject(resolveMemoryPaths(), params);
				return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], details: res };
			},
		});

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
	} else {
		registerProjectAccessTools(pi, resolveMemoryPaths());
	}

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
		parameters: inCompanionHost ? searchParameters : Type.Object({
			...searchParameters.properties,
			scope: Type.Optional(Type.Union([Type.Literal("current_branch"), Type.Literal("current_project")])),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!inCompanionHost && params.scope === "all_projects") throw Error("Use research_portfolio_pulse and project_inspect with approval");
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
			const local = inCompanionHost ? null : await resolveResearchRuntime(ctx.cwd);
			if (local && params.projectKey && params.projectKey !== local.projectKey) throw Error("Use project_inspect for another project");
			const payload = await readResearchMemory(ctx.cwd, params);
			if (local && payload.result && (local.branchId ? payload.result.projectKey !== local.projectKey :
				payload.result.projectCwd !== local.workspaceRoot && payload.result.projectCwd !== ctx.cwd))
				throw Error("Use project_inspect for another project");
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
