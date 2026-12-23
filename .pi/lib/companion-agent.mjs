import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { prepareAntigravityAcpProvider } from "./antigravity-acp-provider.mjs";
import { consultProjectLeader, inspectPortfolioProject, proposeToProjectLeader } from "./companion-consult.mjs";
import { modelSettings, createCompletion } from "./companion-model.mjs";
import { computePortfolioFingerprint, readPortfolioPulse } from "./companion-portfolio.mjs";
import { buildTwinSystemPrompt } from "./companion-prompts.mjs";
import { buildCompanionStartupContext } from "./companion-recall.mjs";
import { readTwinSettings } from "./companion-settings.mjs";
import {
	ackSignalBatch,
	acquireSynthesisLease,
	advanceEpisodeCursors,
	claimPendingSignals,
	commitTwinWorkspaceIfDirty,
	companionRoot,
	deleteTwinNote,
	ensureTwinFiles,
	extractJsonObject,
	listTwinActionCards,
	patchTwinDoc,
	readTasteCalibrationSummary,
	readTwinDoc,
	readTwinOverview,
	readUntappedEpisodes,
	recordTwinActionCard,
	releaseSignalLease,
	releaseSynthesisLease,
	searchTwinIndex,
	writeSynthesisState,
	writeTwinDoc,
} from "./companion-twin.mjs";
import { loadResearchPiConfigReadOnly } from "./research-config.mjs";
import { providerExtensionPaths } from "./research-extensions.mjs";
import { redactConversationText } from "./sensitive-text.mjs";

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = resolve(LIB_DIR, "../..");
const MAX_EPISODE_READ_BYTES = 28 * 1024;

function textResult(data, text) {
	return {
		content: [{ type: "text", text: text ?? (typeof data === "string" ? data : JSON.stringify(data, null, 2)) }],
		details: data,
	};
}

function lookupModel(modelRuntime, spec) {
	if (!spec || typeof spec !== "string") return undefined;
	const clean = spec.trim();
	const split = clean.indexOf("/");
	if (split <= 0 || split === clean.length - 1) return undefined;
	return modelRuntime.getModel(clean.slice(0, split), clean.slice(split + 1));
}

function makeCounters() {
	return {
		toolCalls: {},
		docsWritten: [],
		docsPatched: [],
		notesDeleted: [],
		cardsRecorded: [],
		stepsUsed: 0,
		consultsUsed: 0,
	};
}

function extractEpisodeDeltaText(sessionFile, fromOffset, maxBytes = MAX_EPISODE_READ_BYTES) {
	if (!sessionFile || !existsSync(sessionFile)) return { text: "", endOffset: fromOffset };
	const fd = openSync(sessionFile, "r");
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(0, Math.min(fromOffset, size));
		if (size <= start) return { text: "", endOffset: size };
		const toRead = Math.min(size - start, 256 * 1024);
		const buf = Buffer.alloc(toRead);
		const n = readSync(fd, buf, 0, toRead, start);
		const raw = buf.subarray(0, n).toString("utf8");
		const lines = raw.split("\n");
		const snippets = [];
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line);
				if (entry?.type === "message" && entry?.message) {
					const role = entry.message.role;
					if (role !== "user" && role !== "assistant") continue;
					const content = typeof entry.message.content === "string"
						? entry.message.content
						: Array.isArray(entry.message.content)
							? entry.message.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
							: "";
					const clean = redactConversationText(content).trim();
					if (clean) snippets.push(`[${role}]: ${clean.slice(0, 1200)}`);
				} else if (entry?.type === "custom" && ["research-experiment", "research-transition"].includes(entry?.customType)) {
					snippets.push(`[${entry.customType}]: ${redactConversationText(JSON.stringify(entry.data ?? {})).slice(0, 800)}`);
				}
			} catch {
				// Ignore partial line at tail.
			}
		}
		let joined = snippets.join("\n");
		if (joined.length > maxBytes) joined = joined.slice(joined.length - maxBytes);
		return { text: joined, endOffset: start + n };
	} finally {
		closeSync(fd);
	}
}

export function createTwinCustomTools(
	root,
	paths,
	{
		readOnly = false,
		holder = "twin-agent",
		authorRole = "synthesis",
		counters = makeCounters(),
		budget = null,
	} = {},
) {
	const count = (name) => {
		counters.toolCalls[name] = (counters.toolCalls[name] ?? 0) + 1;
	};

	const wrapWithBudget = (tool, { isConsult = false, isReadOnlyTool = true } = {}) => ({
		...tool,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			counters.stepsUsed += 1;
			if (isConsult) counters.consultsUsed += 1;

			if (budget) {
				if (isReadOnlyTool && budget.maxSteps > 0 && counters.stepsUsed > budget.maxSteps) {
					return textResult(
						{ error: "step_budget_exhausted", stepsUsed: counters.stepsUsed, maxSteps: budget.maxSteps },
						`[BUDGET EXHAUSTED: step ${counters.stepsUsed}/${budget.maxSteps}. Stop inspecting immediately and return your final summary.]`,
					);
				}
				if (isConsult && budget.maxConsults > 0 && counters.consultsUsed > budget.maxConsults) {
					return textResult(
						{ error: "consult_budget_exhausted", consultsUsed: counters.consultsUsed, maxConsults: budget.maxConsults },
						`[CONSULT BUDGET EXHAUSTED (${budget.maxConsults}). Use already gathered evidence or project_inspect.]`,
					);
				}
			}

			const res = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
			if (budget) {
				const stepsLeft = Math.max(0, (budget.maxSteps || 20) - counters.stepsUsed);
				const msLeft = budget.deadlineMs ? Math.max(0, budget.deadlineMs - Date.now()) : Infinity;
				if (stepsLeft <= 2 || msLeft <= 75_000) {
					const notice = `\n\n[BUDGET NOTICE: ${stepsLeft} step(s) / ${Math.round(msLeft / 1000)}s remaining — stop expanding scope, commit any verified twin_patch_doc / twin_propose_card calls, and wrap up.]`;
					if (Array.isArray(res?.content) && res.content[0]?.type === "text") {
						res.content[0].text += notice;
					}
				}
			}
			return res;
		},
	});

	const readTools = [
		wrapWithBudget({
			name: "twin_overview",
			label: "Twin Overview",
			description: "Read MIND.md, THREADS.md, indexed notes/*.md metadata, pending signal counts, recent action cards, taste calibration, settings, and Git HEAD.",
			parameters: Type.Object({}, { additionalProperties: false }),
			async execute() {
				count("twin_overview");
				return textResult(readTwinOverview(root));
			},
		}),
		wrapWithBudget({
			name: "twin_search",
			label: "Search Twin Memory",
			description: "Fast SQLite trigram FTS5 + metadata search across MIND.md, THREADS.md, and notes/*.md by query, kind, status, project, domain, or structural motif.",
			parameters: Type.Object({
				query: Type.Optional(Type.String({ maxLength: 300 })),
				kinds: Type.Optional(Type.Array(Type.String({ maxLength: 60 }), { maxItems: 8 })),
				statuses: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 8 })),
				projectName: Type.Optional(Type.String({ maxLength: 160 })),
				domain: Type.Optional(Type.String({ maxLength: 120 })),
				motif: Type.Optional(Type.String({ maxLength: 120 })),
				includeStale: Type.Optional(Type.Boolean()),
				includeSuperseded: Type.Optional(Type.Boolean()),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("twin_search");
				return textResult(searchTwinIndex(root, params));
			},
		}),
		wrapWithBudget({
			name: "twin_read_doc",
			label: "Read Twin Document",
			description: "Read complete Markdown content, YAML frontmatter, and sha256 (for twin_patch_doc optimistic locking) of MIND.md, THREADS.md, or notes/<slug>.md.",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("twin_read_doc");
				const doc = readTwinDoc(root, params.path);
				return textResult(doc, doc.exists ? `sha256=${doc.sha256}\n\n${doc.content}` : `(Document not found: ${doc.path})`);
			},
		}),
		wrapWithBudget({
			name: "twin_list_cards",
			label: "List Action Cards",
			description: "Inspect recent unread, pending_approval, approved, or dismissed action cards / briefings and researcher dismissal reasons so duplicates are avoided.",
			parameters: Type.Object({
				includeResolved: Type.Optional(Type.Boolean()),
				kind: Type.Optional(Type.String({ maxLength: 60 })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("twin_list_cards");
				return textResult(listTwinActionCards(root, params));
			},
		}),
		wrapWithBudget({
			name: "project_pulse",
			label: "Portfolio Pulse",
			description: "Read live cross-project state across all non-excluded Research-Pi workspaces and worktree branches.",
			parameters: Type.Object({
				includeDiscovered: Type.Optional(Type.Boolean()),
				maxProjects: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("project_pulse");
				const pulse = await readPortfolioPulse(paths, {
					includeDiscovered: params.includeDiscovered ?? true,
					maxProjects: params.maxProjects ?? 20,
				});
				return textResult(pulse);
			},
		}),
		wrapWithBudget({
			name: "project_inspect",
			label: "Inspect Project Workspace",
			description: "Read-only sandboxed inspection of any non-excluded project workspace: list_dir, read_file, search_text, or recent_evidence.",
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
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("project_inspect");
				return textResult(await inspectPortfolioProject(paths, params));
			},
		}),
	];

	if (readOnly) return readTools;

	const writeTools = [
		wrapWithBudget({
			name: "twin_patch_doc",
			label: "Surgical Patch Twin Document",
			description: "Surgically update frontmatter, replace a ## section, append a dated evolution line under ## 后续演化, upsert a THREADS.md bullet, or supersede a note with optional baseSha256 optimistic lock.",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
				baseSha256: Type.Optional(Type.String({ maxLength: 128 })),
				ops: Type.Array(Type.Object({}, { additionalProperties: true }), { minItems: 1, maxItems: 12 }),
				message: Type.Optional(Type.String({ maxLength: 200 })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("twin_patch_doc");
				const res = await patchTwinDoc(root, { ...params, author: holder, authorRole });
				counters.docsPatched.push(res.path);
				return textResult(res);
			},
		}, { isReadOnlyTool: false }),
		wrapWithBudget({
			name: "twin_write_doc",
			label: "Write Twin Document",
			description: "Create a new notes/<slug>.md (with YAML frontmatter + structural_motifs + origin_refs + stale_when) or rewrite THREADS.md. MIND.md cannot be overwritten by background roles.",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
				content: Type.String({ maxLength: 200_000 }),
				message: Type.Optional(Type.String({ maxLength: 200 })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("twin_write_doc");
				const res = await writeTwinDoc(root, params.path, params.content, {
					message: params.message,
					author: holder,
					authorRole,
				});
				counters.docsWritten.push(res.path);
				return textResult(res);
			},
		}, { isReadOnlyTool: false }),
		wrapWithBudget({
			name: "twin_delete_note",
			label: "Archive or Delete Twin Note",
			description: "Archive (status=superseded by default policy) or hard-delete an obsolete notes/<slug>.md file and commit to Git.",
			parameters: Type.Object({
				path: Type.String({ minLength: 1, maxLength: 120 }),
				supersededBy: Type.Optional(Type.String({ maxLength: 120 })),
				message: Type.Optional(Type.String({ maxLength: 200 })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("twin_delete_note");
				const res = await deleteTwinNote(root, params.path, {
					supersededBy: params.supersededBy,
					message: params.message,
					author: holder,
					authorRole,
				});
				counters.notesDeleted.push(res.path);
				return textResult(res);
			},
		}, { isReadOnlyTool: false }),
		wrapWithBudget({
			name: "twin_propose_card",
			label: "Record or Propose Action Card",
			description: "Emit a typed high-signal Action Card (insight, confounder, stale_warning, mind_proposal, leader_proposal, routine_suggestion). mind_proposal/leader_proposal/routine_suggestion are gated by human approval unless auto-approved in settings.",
			parameters: Type.Object({
				kind: Type.Union([
					Type.Literal("insight"),
					Type.Literal("confounder"),
					Type.Literal("stale_warning"),
					Type.Literal("mind_proposal"),
					Type.Literal("leader_proposal"),
					Type.Literal("routine_suggestion"),
				]),
				title: Type.String({ minLength: 1, maxLength: 240 }),
				summary: Type.String({ minLength: 1, maxLength: 2500 }),
				reason: Type.Optional(Type.String({ maxLength: 600 })),
				suggestedDiagnostic: Type.Optional(Type.String({ maxLength: 1200 })),
				projects: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 12 })),
				relatedNotes: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 12 })),
				originRefs: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 16 })),
				actionPayload: Type.Optional(Type.Object({}, { additionalProperties: true })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("twin_propose_card");
				const card = await recordTwinActionCard(root, { ...params, source: holder });
				if (card.created) counters.cardsRecorded.push(card);
				return textResult(card);
			},
		}, { isReadOnlyTool: false }),
		wrapWithBudget({
			name: "project_consult",
			label: "Consult Project Shadow Leader",
			description: "Ask a read-only shadow Leader of a project a deeper question (bounded multi-step workspace inspection).",
			parameters: Type.Object({
				project: Type.String({ minLength: 1, maxLength: 240 }),
				branch: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
				question: Type.String({ minLength: 1, maxLength: 4000 }),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("project_consult");
				return textResult(await consultProjectLeader(paths, params));
			},
		}, { isConsult: true }),
		wrapWithBudget({
			name: "propose_to_project_leader",
			label: "Propose to Project Leader",
			description: "Deliver a non-preemptive cross-project proposal or diagnostic to a project Leader mailbox. When approvals.leaderProposals === 'always_ask', automatically stages an approval card instead of writing directly.",
			parameters: Type.Object({
				project: Type.String({ minLength: 1, maxLength: 240 }),
				branch: Type.Optional(Type.String({ maxLength: 160 })),
				title: Type.String({ minLength: 1, maxLength: 200 }),
				proposal: Type.String({ minLength: 1, maxLength: 6000 }),
				suggestedDiagnostic: Type.Optional(Type.String({ maxLength: 2000 })),
				abstractionId: Type.Optional(Type.String({ maxLength: 200 })),
			}, { additionalProperties: false }),
			async execute(_id, params) {
				count("propose_to_project_leader");
				const settings = readTwinSettings(root);
				if (settings.initiative.approvals.leaderProposals !== "always_allow") {
					const card = await recordTwinActionCard(root, {
						kind: "leader_proposal",
						source: holder,
						title: `[提案→${params.project}] ${params.title}`,
						summary: params.proposal,
						suggestedDiagnostic: params.suggestedDiagnostic,
						projects: [params.project],
						actionPayload: {
							type: "deliver_leader_proposal",
							params: { ...params, fromProject: "twin" },
						},
					});
					if (card.created) counters.cardsRecorded.push(card);
					return textResult({ stagedForApproval: true, card });
				}
				return textResult(await proposeToProjectLeader(paths, { ...params, fromProject: "twin" }));
			},
		}, { isReadOnlyTool: false }),
	];

	return [...readTools, ...writeTools];
}

async function resolveTargetSessionModel(services, settingsManager, { model, preferredModel }) {
	if (model) {
		const explicit = lookupModel(services.modelRuntime, model);
		if (!explicit) throw new Error(`Unknown model ${model}. Use provider/model.`);
		return explicit;
	}
	if (preferredModel) {
		const pref = lookupModel(services.modelRuntime, preferredModel);
		if (pref) return pref;
	}
	const defaultProvider = settingsManager.getDefaultProvider?.();
	const defaultModel = settingsManager.getDefaultModel?.();
	if (defaultProvider && defaultModel) {
		const def = services.modelRuntime.getModel(defaultProvider, defaultModel);
		if (def) return def;
	}
	const available = await services.modelRuntime.getAvailable();
	const first = available[0] ?? services.modelRuntime.getAll?.()[0];
	if (!first) throw new Error("No available model configured for Research Pi Twin.");
	return first;
}

async function initTwinSessionServices(paths, root, systemPrompt) {
	const {
		createAgentSessionServices,
		SettingsManager,
	} = await import("@earendil-works/pi-coding-agent");

	const configPath = paths.configPath ?? join(paths.harnessRoot ?? HARNESS_ROOT, ".pi", "config.json");
	let config = { resources: { providerExtensions: [] } };
	try {
		config = loadResearchPiConfigReadOnly(configPath);
	} catch {
		config = { resources: { providerExtensions: [] } };
	}

	const providerPaths = providerExtensionPaths(config);
	try {
		prepareAntigravityAcpProvider(join(paths.agentDir, "npm", "node_modules", "pi-antigravity-acp-provider"));
		for (const entry of providerPaths) {
			if (entry.endsWith("/pi-antigravity-acp-provider/extensions/index.ts")) {
				prepareAntigravityAcpProvider(dirname(dirname(entry)));
			}
		}
	} catch {}

	const settingsManager = SettingsManager.create(root, paths.agentDir, { projectTrusted: true });
	const services = await createAgentSessionServices({
		cwd: root,
		agentDir: paths.agentDir,
		settingsManager,
		resourceLoaderOptions: {
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noPromptTemplates: true,
			noContextFiles: true,
			additionalExtensionPaths: providerPaths,
			systemPrompt,
		},
	});
	return { services, settingsManager };
}

export async function runTwinAgentTurn(
	paths,
	{ systemPrompt, userMessage, customTools = [], model, preferredModel, thinking = "high", cwd, abortSignal } = {},
) {
	const root = cwd ?? companionRoot(paths);
	ensureTwinFiles(root);
	const { createAgentSessionFromServices, SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { services, settingsManager } = await initTwinSessionServices(paths, root, systemPrompt);
	const targetModel = await resolveTargetSessionModel(services, settingsManager, { model, preferredModel });
	const thinkingLevel = thinking || settingsManager.getDefaultThinkingLevel?.() || "high";

	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(root),
		model: targetModel,
		thinkingLevel,
		noTools: "builtin",
		tools: customTools.map((t) => t.name),
		customTools,
	});

	const startedTools = [];
	const unsub = session.subscribe((event) => {
		if (event?.type === "tool_execution_start" && event?.toolName) {
			startedTools.push(event.toolName);
		}
	});
	const onAbort = () => {
		try { void session.abort?.(); } catch {}
	};
	if (abortSignal) {
		if (abortSignal.aborted) onAbort();
		else abortSignal.addEventListener("abort", onAbort, { once: true });
	}

	try {
		await session.prompt(userMessage);
		const text = (session.getLastAssistantText?.() ?? "").trim();
		return {
			text,
			model: `${targetModel.provider}/${targetModel.id}`,
			toolsUsed: startedTools,
		};
	} finally {
		if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
		try { unsub?.(); } catch {}
		try { await session.dispose?.(); } catch {}
	}
}

export async function createPersistentTwinChatSession(paths, { fresh = false, model, preferredModel, thinking = "high" } = {}) {
	const root = companionRoot(paths);
	ensureTwinFiles(root);
	const { createAgentSessionFromServices, SessionManager } = await import("@earendil-works/pi-coding-agent");
	const systemPrompt = `${buildTwinSystemPrompt({ mode: "companion_host" })}\n\n${buildCompanionStartupContext(root)}`;
	const { services, settingsManager } = await initTwinSessionServices(paths, root, systemPrompt);
	const targetModel = await resolveTargetSessionModel(services, settingsManager, { model, preferredModel });
	const thinkingLevel = thinking || settingsManager.getDefaultThinkingLevel?.() || "high";

	const cliSessionDir = join(paths.sessionDir ?? join(paths.stateRoot, "sessions"), "companion-cli");
	const sessionManager = fresh
		? SessionManager.create(root, cliSessionDir)
		: SessionManager.continueRecent(root, cliSessionDir);

	const customTools = createTwinCustomTools(root, paths, {
		readOnly: false,
		holder: "companion-cli",
		authorRole: "user-direct",
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager,
		model: targetModel,
		thinkingLevel,
		noTools: "builtin",
		tools: customTools.map((t) => t.name),
		customTools,
	});

	return {
		model: `${targetModel.provider}/${targetModel.id}`,
		async send(message) {
			await session.prompt(String(message ?? ""));
			await commitTwinWorkspaceIfDirty(root, "Update twin memory from CLI chat");
			return (session.getLastAssistantText?.() ?? "").trim();
		},
		async dispose() {
			try { await session.dispose?.(); } catch {}
		},
	};
}

export async function runTwinChatTurn(
	paths,
	{ message, consult, branch, model, preferredModel, thinking = "high", runAgent } = {},
) {
	const cleanMessage = String(message ?? "").trim();
	if (!cleanMessage) throw new Error("Message is required.");

	const root = companionRoot(paths);
	ensureTwinFiles(root);
	const counters = makeCounters();
	const customTools = createTwinCustomTools(root, paths, {
		readOnly: false,
		holder: "twin-chat",
		authorRole: "user-direct",
		counters,
	});
	const userMessage = consult
		? `[请优先核查/会诊项目 "${consult}"${branch ? ` (branch "${branch}")` : ""}]\n\n${cleanMessage}`
		: cleanMessage;

	const execute = runAgent ?? ((opts) => runTwinAgentTurn(paths, opts));
	const result = await execute({
		systemPrompt: `${buildTwinSystemPrompt({ mode: "companion_host" })}\n\n${buildCompanionStartupContext(root)}`,
		userMessage,
		customTools,
		model,
		preferredModel,
		thinking,
		cwd: root,
	});
	await commitTwinWorkspaceIfDirty(root, "Update twin memory from chat turn");
	return {
		text: String(result?.text ?? "").trim(),
		model: result?.model ?? model ?? null,
		toolCalls: counters.toolCalls,
		docsWritten: counters.docsWritten,
	};
}

// --- Stage 1: Fast Dreamer (180s / 3m budget, low thinking, Grok 5-rule exclusion) ---

export async function runFastDreamerTurn(
	paths,
	{ trigger = "dreamer", forceAllEpisodes = false, model, preferredModel, thinking, complete, abortSignal } = {},
) {
	const root = companionRoot(paths);
	ensureTwinFiles(root);
	const settings = readTwinSettings(root);

	const claimed = await claimPendingSignals(root, { holder: "stage1-dreamer", limit: 40 });
	if (claimed.leased) {
		return { skipped: "signals_leased", holder: claimed.holder, expiresAt: claimed.expiresAt };
	}
	const signalBatchId = claimed.batchId ?? null;
	const signals = claimed.signals ?? [];

	const idleMin = forceAllEpisodes ? 0 : (settings.compute.budgets.idleDreamMinutes ?? 10);
	const episodes = readUntappedEpisodes(root, { idleMinutes: idleMin, forceAll: forceAllEpisodes });
	const episodePayloads = [];
	const cursorUpdates = [];
	for (const ep of episodes.slice(0, 6)) {
		const delta = extractEpisodeDeltaText(ep.sessionFile, ep.lastTappedByteOffset ?? 0);
		if (delta.text) {
			episodePayloads.push({
				sessionId: ep.sessionId,
				projectName: ep.projectName || (ep.isCompanion ? "Companion" : "Unknown"),
				branchName: ep.branchName ?? null,
				isCompanion: Boolean(ep.isCompanion),
				deltaText: delta.text,
			});
		}
		cursorUpdates.push({ sessionId: ep.sessionId, byteOffset: delta.endOffset });
	}

	if (!signals.length && !episodePayloads.length && trigger !== "manual") {
		if (signalBatchId) await releaseSignalLease(root, signalBatchId).catch(() => {});
		return { skipped: "nothing_new" };
	}

	const timeoutSec = settings.compute.budgets.stage1TimeoutSec ?? 180;
	const timeoutSignal = AbortSignal.timeout(timeoutSec * 1000);
	const combinedSignal = abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal;

	try {
		const runComplete = complete ?? createCompletion(paths);
		const modelOpt = model || settings.compute.dreamerModel || undefined;
		const prefOpt = preferredModel || settings.compute.synthesisModel || undefined;
		let resolvedSettings;
		try {
			resolvedSettings = modelSettings(paths, {
				...(modelOpt ? { model: modelOpt } : {}),
				...(prefOpt && !modelOpt ? { preferredModel: prefOpt } : {}),
				thinking: thinking || settings.compute.dreamerThinking || "low",
			});
		} catch (err) {
			if (typeof complete === "function") {
				resolvedSettings = { model: modelOpt || "mock/test", thinking: thinking || "low" };
			} else {
				throw err;
			}
		}

		const overview = readTwinOverview(root);
		const portfolioDelta = computePortfolioFingerprint(paths);
		const inputPayload = {
			trigger,
			now: new Date().toISOString(),
			signals,
			episodes: episodePayloads,
			existingThreads: overview.threads.slice(0, 3500),
			noteSummaries: overview.notes.slice(0, 20).map((n) => ({
				path: n.path,
				title: n.title,
				status: n.status,
				motifs: n.structuralMotifs,
				staleFlag: n.staleFlag,
			})),
			tasteSummary: readTasteCalibrationSummary(root, { limit: 10 }),
			portfolioCount: portfolioDelta.count,
		};

		const reply = await runComplete(
			{
				systemPrompt: buildTwinSystemPrompt({ mode: "stage1_dreamer" }),
				input: JSON.stringify(inputPayload),
			},
			{ ...resolvedSettings, signal: combinedSignal },
		);

		const parsed = extractJsonObject(reply.text);
		const patchedDocs = [];

		if (Array.isArray(parsed.threadUpserts) && parsed.threadUpserts.length) {
			const ops = parsed.threadUpserts
				.filter((t) => t?.text)
				.slice(0, 10)
				.map((t) => ({ op: "upsert_thread", ...t }));
			if (ops.length) {
				await patchTwinDoc(root, {
					path: "THREADS.md",
					ops,
					message: `Fast Dreamer: update ${ops.length} thread(s)`,
					author: "stage1-dreamer",
					authorRole: "dreamer",
				});
				patchedDocs.push("THREADS.md");
			}
		}

		if (Array.isArray(parsed.noteEvolutions)) {
			for (const evo of parsed.noteEvolutions.slice(0, 6)) {
				if (!evo?.path || !evo?.evolutionEntry) continue;
				const ops = [{ op: "append_evolution", entry: evo.evolutionEntry }];
				if (typeof evo.staleFlag === "boolean" && evo.staleFlag) {
					ops.push({ op: "patch_frontmatter", patch: { stale_flag: true, stale_reason: evo.staleReason || "Flagged by Stage 1 Dreamer" } });
				}
				try {
					await patchTwinDoc(root, {
						path: evo.path,
						ops,
						message: `Fast Dreamer: evolve ${evo.path}`,
						author: "stage1-dreamer",
						authorRole: "dreamer",
					});
					patchedDocs.push(evo.path);
				} catch {}
			}
		}

		let mindProposalsCreated = 0;
		if (Array.isArray(parsed.mindProposals)) {
			for (const mp of parsed.mindProposals.slice(0, 3)) {
				if (!mp?.title || !mp?.proposedMarkdown || !mp?.verbatimUserQuote) continue;
				const card = await recordTwinActionCard(root, {
					kind: "mind_proposal",
					source: "stage1-dreamer",
					title: mp.title,
					summary: `${mp.proposedMarkdown}\n\n研究者原话：「${mp.verbatimUserQuote}」`,
					originRefs: mp.originRef ? [mp.originRef] : [],
					actionPayload: {
						type: "patch_mind_doc",
						params: {
							section: mp.section || "核心研究品味与方法论原则",
							proposedMarkdown: mp.proposedMarkdown,
							originRef: mp.originRef,
							message: `Approve MIND update: ${mp.title}`,
						},
					},
				});
				if (card.created) mindProposalsCreated += 1;
			}
		}

		if (cursorUpdates.length) await advanceEpisodeCursors(root, cursorUpdates);
		if (signalBatchId && !parsed.wakeStage2) {
			await ackSignalBatch(root, signalBatchId, { holder: "stage1-dreamer" });
		} else if (signalBatchId && parsed.wakeStage2) {
			await releaseSignalLease(root, signalBatchId).catch(() => {});
		}

		const nowIso = new Date().toISOString();
		writeSynthesisState(root, {
			lastStage1At: nowIso,
			lastRunAt: nowIso,
			lastTrigger: trigger,
			lastStage: 1,
			lastStatus: "ok",
			lastSummary: String(parsed.summary ?? "").slice(0, 1000),
			lastSignalsCount: signals.length,
			lastError: null,
			consecutiveErrors: 0,
		});

		return {
			ok: true,
			stage: 1,
			model: reply.model,
			signalsProcessed: signals.length,
			episodesProcessed: episodePayloads.length,
			patchedDocs,
			mindProposalsCreated,
			wakeStage2: Boolean(parsed.wakeStage2),
			wakeReason: parsed.wakeReason ?? null,
			targetProjects: Array.isArray(parsed.targetProjects) ? parsed.targetProjects : [],
			summary: String(parsed.summary ?? "").trim(),
		};
	} catch (error) {
		if (signalBatchId) await releaseSignalLease(root, signalBatchId).catch(() => {});
		throw error;
	}
}

// --- Stage 2: Deep Synthesis & Routine Runner (600s / 10m budget, high thinking) ---

export async function runTwinSynthesis(
	paths,
	{
		trigger = "manual",
		routineId = "cross-project-patrol",
		skillPrompt = null,
		stage1Handoff = null,
		model,
		preferredModel,
		thinking,
		holder = "synthesis-agent",
		limit = 40,
		runAgent,
		abortSignal,
	} = {},
) {
	const root = companionRoot(paths);
	ensureTwinFiles(root);
	const settings = readTwinSettings(root);

	const synthLease = await acquireSynthesisLease(root, { holder, leaseMinutes: 15 });
	if (!synthLease.acquired) {
		return { skipped: "leased", holder: synthLease.holder, expiresAt: synthLease.expiresAt };
	}

	const timeBudgetSec = settings.compute.budgets.stage2TimeBudgetSec ?? 600;
	const maxSteps = settings.compute.budgets.stage2MaxSteps ?? 20;
	const maxConsults = settings.compute.budgets.stage2MaxConsults ?? 3;
	const timeoutController = new AbortController();
	const timer = setTimeout(() => timeoutController.abort(new Error(`Stage 2 time budget exceeded (${timeBudgetSec}s)`)), timeBudgetSec * 1000);
	timer.unref?.();
	const onExternalAbort = () => timeoutController.abort(abortSignal.reason ?? new Error("Cancelled"));
	if (abortSignal) {
		if (abortSignal.aborted) onExternalAbort();
		else abortSignal.addEventListener("abort", onExternalAbort, { once: true });
	}

	let signalBatchId = null;
	try {
		const claimed = await claimPendingSignals(root, { holder, limit });
		if (claimed.leased) {
			return { skipped: "signals_leased", holder: claimed.holder, expiresAt: claimed.expiresAt };
		}
		signalBatchId = claimed.batchId ?? null;
		const signals = claimed.signals ?? [];

		writeSynthesisState(root, {
			lastAttemptAt: new Date().toISOString(),
			lastTrigger: trigger,
			lastStage: 2,
			lastStatus: "running",
			lastError: null,
		});

		const counters = makeCounters();
		const deadlineMs = Date.now() + timeBudgetSec * 1000;
		const customTools = createTwinCustomTools(root, paths, {
			readOnly: false,
			holder,
			authorRole: "synthesis",
			counters,
			budget: { maxSteps, maxConsults, deadlineMs },
		});
		const resolvedThinking = thinking || settings.compute.synthesisThinking || "high";
		const resolvedModel = model || settings.compute.synthesisModel || undefined;
		const tasteSummary = readTasteCalibrationSummary(root, { limit: 12 });

		const systemPrompt = skillPrompt
			? `${buildTwinSystemPrompt({ mode: "stage2_synthesis" })}\n\n## 当前 Routine 专属技能指导 (${routineId})\n${skillPrompt}`
			: buildTwinSystemPrompt({ mode: "stage2_synthesis" });

		const userMessage = JSON.stringify({
			trigger,
			routineId,
			now: new Date().toISOString(),
			budgets: { maxSteps, maxConsults, timeBudgetSec },
			pendingSignalsCount: signals.length,
			signals,
			stage1Handoff,
			tasteCalibration: tasteSummary,
			instruction: signals.length || stage1Handoff
				? "请先调用 twin_overview / twin_list_cards 与 project_pulse，核查上述待处理线索与 Stage 1 交接，按需使用 project_inspect 实地读取项目源码与实验，再用 twin_patch_doc / twin_write_doc 演化记忆并按高门槛发出行动卡。"
				: "本次为主动深度巡检（0 条未处理信号）。请调用 twin_overview、twin_list_cards 与 project_pulse，检查是否有笔记前提失活、是否有跨项目深层同构或可迁移诊断，用 project_inspect 实查验证后再决定是否修改或发卡。",
		}, null, 2);

		const execute = runAgent ?? ((opts) => runTwinAgentTurn(paths, opts));
		const result = await execute({
			systemPrompt,
			userMessage,
			customTools,
			model: resolvedModel,
			preferredModel,
			thinking: resolvedThinking,
			cwd: root,
			abortSignal: timeoutController.signal,
		});

		const commitRes = await commitTwinWorkspaceIfDirty(root, `Stage 2 ${routineId} (${trigger}, ${signals.length} signal(s))`);
		if (signalBatchId) {
			await ackSignalBatch(root, signalBatchId, { holder });
			signalBatchId = null;
		}

		const nowIso = new Date().toISOString();
		const summary = String(result?.text ?? "").trim().slice(0, 2000);
		writeSynthesisState(root, {
			lastRunAt: nowIso,
			lastStage2At: nowIso,
			lastTrigger: trigger,
			lastStage: 2,
			lastStatus: "ok",
			lastSummary: summary,
			lastCommit: commitRes.commit ?? null,
			lastSignalsCount: signals.length,
			lastBriefingsCount: counters.cardsRecorded.length,
			lastError: null,
			consecutiveErrors: 0,
		});

		return {
			ok: true,
			stage: 2,
			trigger,
			routineId,
			model: result?.model ?? resolvedModel ?? null,
			signalsProcessed: signals.length,
			stepsUsed: counters.stepsUsed,
			docsWritten: counters.docsWritten,
			docsPatched: counters.docsPatched,
			notesDeleted: counters.notesDeleted,
			briefingsRecorded: counters.cardsRecorded.length,
			toolCalls: counters.toolCalls,
			committed: commitRes.committed,
			commit: commitRes.commit,
			summary,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (signalBatchId) {
			await releaseSignalLease(root, signalBatchId).catch(() => {});
		}
		const prev = writeSynthesisState(root, {
			lastStatus: "error",
			lastError: message.slice(0, 1000),
		});
		writeSynthesisState(root, { consecutiveErrors: (prev.consecutiveErrors ?? 0) + 1 });
		throw error;
	} finally {
		clearTimeout(timer);
		if (abortSignal) abortSignal.removeEventListener("abort", onExternalAbort);
		await releaseSynthesisLease(root, synthLease.batchId).catch(() => {});
	}
}

export async function askResearchTwin(
	paths,
	{ callerCwd, question, preliminaryHypothesis, localContext, depth = "deep", model, preferredModel, thinking, runAgent, complete } = {},
) {
	const cleanQuestion = String(question ?? "").trim();
	const cleanHypothesis = String(preliminaryHypothesis ?? "").trim();
	if (!cleanQuestion) throw new Error("askResearchTwin requires a non-empty question.");
	if (!cleanHypothesis) {
		throw new Error("askResearchTwin requires preliminaryHypothesis (form your own independent judgment before consulting the twin).");
	}

	const root = companionRoot(paths);
	ensureTwinFiles(root);
	const settings = readTwinSettings(root);

	if (depth === "quick") {
		const hits = searchTwinIndex(root, {
			query: `${cleanQuestion} ${cleanHypothesis}`,
			docTypes: ["note", "mind"],
			includeStale: true,
			limit: 5,
		});
		const runComplete = complete ?? createCompletion(paths);
		const modelOpt = model || settings.compute.advisorModel || settings.compute.dreamerModel || undefined;
		let resolvedSettings;
		try {
			resolvedSettings = modelSettings(paths, {
				...(modelOpt ? { model: modelOpt } : {}),
				thinking: thinking || "medium",
			});
		} catch (err) {
			if (typeof complete === "function") {
				resolvedSettings = { model: modelOpt || "mock/test", thinking: thinking || "medium" };
			} else {
				throw err;
			}
		}
		const reply = await runComplete(
			{
				systemPrompt: buildTwinSystemPrompt({ mode: "advisor" }),
				input: JSON.stringify({
					depth: "quick",
					callerCwd: callerCwd ?? null,
					question: cleanQuestion,
					preliminaryHypothesis: cleanHypothesis,
					localContext: localContext ? String(localContext).slice(0, 4000) : null,
					indexedTwinHits: hits,
				}),
			},
			{ ...resolvedSettings, signal: AbortSignal.timeout(60_000) },
		);
		return { answer: reply.text.trim(), depth: "quick", model: reply.model, toolCalls: { quick_fts5: hits.length } };
	}

	const counters = makeCounters();
	const customTools = createTwinCustomTools(root, paths, {
		readOnly: true,
		holder: "twin-advisor",
		authorRole: "advisor",
		counters,
		budget: { maxSteps: 10, maxConsults: 2, deadlineMs: Date.now() + 240_000 },
	});
	const userMessage = JSON.stringify({
		callerCwd: callerCwd ?? null,
		question: cleanQuestion,
		preliminaryHypothesis: cleanHypothesis,
		...(localContext ? { localContext: String(localContext).slice(0, 8000) } : {}),
	}, null, 2);

	const execute = runAgent ?? ((opts) => runTwinAgentTurn(paths, opts));
	const result = await execute({
		systemPrompt: buildTwinSystemPrompt({ mode: "advisor" }),
		userMessage,
		customTools,
		model: model || settings.compute.advisorModel || undefined,
		preferredModel,
		thinking: thinking || settings.compute.advisorThinking || "high",
		cwd: root,
		abortSignal: AbortSignal.timeout(240_000),
	});

	return {
		answer: String(result?.text ?? "").trim(),
		depth: "deep",
		model: result?.model ?? model ?? null,
		toolCalls: counters.toolCalls,
	};
}
