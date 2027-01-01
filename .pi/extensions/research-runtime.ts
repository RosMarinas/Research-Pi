import {
	buildFrontier,
	deepFocusHint,
	frontierDelta,
	frontierOpportunity,
	frontierWatchStamp,
	readScopedActiveWatches,
	unplannedProvisionalHint,
	visibleFrontierEvents,
} from "../lib/research-frontier.mjs";
import { isReadOnlySubagent } from "../lib/subagent-access.mjs";
import { leaderDelegationSystemPrompt } from "../lib/research-prompts.mjs";
import { createCodemodeExtension, getMarkdownTheme, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { unwatchFile, watchFile } from "node:fs";
import { basename, join } from "node:path";
import { Type } from "typebox";
import { projectDirectory } from "../lib/project-access.mjs";
import { buildCompanionStartupContext, buildLeaderAmbientRecall } from "../lib/companion-recall.mjs";
import { resolveTwinProjectPolicy } from "../lib/companion-settings.mjs";
import {
	captureFrontierChange,
	commitTwinWorkspaceIfDirty,
	evaluateTwinStaleness,
	isCompanionWorkspace,
	recordEpisodeTapWatermark,
} from "../lib/companion-twin.mjs";
import {
	getGitSnapshot,
	HARNESS_ROOT,
} from "../lib/codex-jobs.mjs";
import {
	readSiblingBranchSummaries,
} from "../lib/project-siblings.mjs";
import {
	PROJECT_VIEW_DELTA_KIND,
	PROJECT_VIEW_KIND,
	PROJECT_VIEW_VERSION,
	buildProjectView,
	commitProjectState,
	materializeProjectViewContext,
	migrateLatestProjectState,
	projectViewFingerprint,
	projectViewRefreshFingerprint,
	readProjectAnchor,
	readRecentExperiments,
	renderProjectView,
} from "../lib/project-view.mjs";
import {
	notifyLeaderAttachmentChanged,
	registerRuntimeUiAdapter,
} from "../lib/research-runtime-adapters.mjs";
import { buildRuntimeBoardModel } from "../lib/runtime-board.mjs";
import { RuntimeBoardOverlay } from "../lib/runtime-board-ui.mjs";
import {
	RuntimeDockComponent,
	runtimeDockVisible,
} from "../lib/runtime-dock-ui.mjs";
import { resolveResearchPiPaths } from "../lib/runtime-paths.mjs";
import { CODEX_ANALYSIS_HANDOFF_MAX_CHARS, normalizeCodexAnalysisHandoff } from "../lib/research-analysis-bridge.mjs";
import { runtimeCompactionReserved } from "../lib/runtime-compaction-gate.mjs";
import { webTree } from "../lib/web-tree.mjs";
import { createRuntimeMailboxWatcher } from "../lib/runtime-mailbox-watch.mjs";
import { deriveLeaderAttachmentReason, planLeaderMailboxBatch } from "../lib/runtime-mailbox-delivery.mjs";
import { projectResearchContextMessages } from "../lib/research-context.mjs";
import { deliverSubagentMessage, drainSubagentMailbox } from "../lib/runtime-subagents.mjs";
import {
	DEFAULT_WORKSTREAM_ID,
	WORKSTREAM_CONTEXT_KIND,
	normalizeWorkstreamId,
	resolveSessionWorkstream,
} from "../lib/research-workstreams.mjs";
import { openSubagentWatch } from "../lib/subagent-watch-ui.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RUNTIME_EVENT_ENTRY_KIND,
	RUNTIME_MESSAGE_KIND,
	RUNTIME_SESSION_POLICY_ENTRY_KIND,
	RuntimeAttachmentChangedError,
	analysisSessionActorId,
	appendRuntimeEvent,
	appendRuntimeEventAtRevision,
	claimRuntimeActorAttachment,
	commitWorkstreamMemory,
	createRuntimeMessage,
	consumeRuntimeMessagesForAttachment,
	detachRuntimeActor,
	ensureRuntimeActor,
	excerptRuntimeBlock,
	initializeResearchRuntime,
	resolveResearchRuntime,
	isRespondableRuntimeAsk,
	isRuntimeActorAttached,
	pendingRuntimeMessages,
	readRuntimeSnapshot,
	recordRuntimeHandoff,
	resolveRuntimeActor,
	runtimeActorBackend,
	runtimeActorAttachment,
	runtimeSessionInheritancePolicy,
	runtimeSessionProjectContext,
	settleRuntimeActorActivation,
	settleRuntimeMessages,
	settleRuntimeSessionRotation,
	settleRuntimeSessionInheritance,
	startRuntimeActorActivation,
	unconsumedRuntimeMessages,
} from "../lib/research-runtime.mjs";

import {
	analysisSessionToolBlockReason,
	codexRuntimeMessageMarkdown,
	codexRuntimeMessagePreview,
	compact,
	formatRuntimeStatus,
	handoffKind,
	latestAssistantText,
	projectViewToolMutates,
	reconcileStaleSubagentMailbox,
	runtimeActorSummary,
	runtimeHealth,
	sanitizeRuntimeContextMessages,
	sessionRoleContext,
} from "./research-runtime-sanitize.ts";
export {
	actorLines,
	analysisSessionToolBlockReason,
	codexRuntimeMessageMarkdown,
	codexRuntimeMessagePreview,
	formatRuntimeHealth,
	formatRuntimeStatus,
	projectViewToolMutates,
	reconcileStaleCodexMailbox,
	reconcileStaleSubagentMailbox,
	runtimeActorSummary,
	runtimeHealth,
	runtimeRotationReadiness,
	sanitizeRuntimeContextMessages,
} from "./research-runtime-sanitize.ts";
import { registerResearchRuntimeCommands } from "./research-runtime-commands.ts";

type RuntimeContext = Awaited<ReturnType<typeof initializeResearchRuntime>>;
type RuntimeMessage = ReturnType<typeof pendingRuntimeMessages>[number];
type RuntimeSnapshot = Awaited<ReturnType<typeof readRuntimeSnapshot>>;
type RuntimeActivation = RuntimeSnapshot["activations"][number];
type SessionInheritancePolicy = "project" | "clean" | "analysis";
type ProjectContextMode = "project" | "none";
type ProjectViewReceipt = {
	version: number;
	persistent: true;
	mode: "snapshot";
	content: string;
	briefRevision: number;
	frontierVersion?: number;
	fingerprint: string;
};

class RuntimeLeaderBusyError extends Error {
	readonly activation: RuntimeActivation | null;
	constructor(activation: RuntimeActivation | null, sessionId?: string) {
		super(`This research branch is owned by Leader Session ${String(activation?.sessionId ?? sessionId).slice(-8)}. Use /runtime takeover <reason> explicitly to change its Leader.`);
		this.name = "RuntimeLeaderBusyError";
		this.activation = activation;
	}
}

const ACTIVE_ACTION_STATUSES = new Set(["starting", "running", "cancelling"]);
const RUNTIME_DOCK_KEY = "research_runtime_dock";
const RUNTIME_MAILBOX_WATCH_INTERVAL_MS = 250;
const DEFAULT_POST_SETTLE_WAKE_DEBOUNCE_MS = 1200;

function postSettleWakeDebounceMs(): number {
	const raw = process.env.RESEARCH_PI_MAILBOX_WAKE_DEBOUNCE_MS;
	if (raw === undefined || raw === "") return DEFAULT_POST_SETTLE_WAKE_DEBOUNCE_MS;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_POST_SETTLE_WAKE_DEBOUNCE_MS;
}

function ctxHasPendingMessages(ctx: ExtensionContext): boolean {
	return typeof ctx.hasPendingMessages === "function" ? Boolean(ctx.hasPendingMessages()) : false;
}

function editorHasDraft(ctx: ExtensionContext): boolean {
	// A resident editor can retain text after the last TUI detaches. The Web
	// bridge is only an observer and has its own composer. Never erase either.
	if (webTree()?.hasInteractiveTerminal?.() === false) return false;
	return Boolean(ctx.hasUI && typeof ctx.ui?.getEditorText === "function" && ctx.ui.getEditorText()?.trim());
}
const UI_DENSITY = process.env.RESEARCH_PI_UI_DENSITY === "compact" ? "compact" : "balanced";
const UI_RUNTIME_STRIP = ["auto", "always", "off"].includes(process.env.RESEARCH_PI_UI_RUNTIME_STRIP ?? "")
	? process.env.RESEARCH_PI_UI_RUNTIME_STRIP as "auto" | "always" | "off"
	: "auto";

function latestProjectViewReceipt(entries: any[]): ProjectViewReceipt | undefined {
	let afterCompaction = 0;
	for (const [index, entry] of entries.entries()) {
		if (entry?.type === "compaction" || (entry?.type === "custom" && entry.customType === RUNTIME_SESSION_POLICY_ENTRY_KIND)) afterCompaction = index + 1;
	}
	for (let index = entries.length - 1; index >= afterCompaction; index -= 1) {
		const entry = entries[index];
		if (!["custom_message", "custom"].includes(entry?.type) || entry.customType !== PROJECT_VIEW_KIND) continue;
		const details = entry.type === "custom" ? entry.data : entry.details;
		if (details?.persistent !== true || details.version !== PROJECT_VIEW_VERSION || details.mode !== "snapshot") continue;
		return { ...details, content: entry.type === "custom" ? details.content : entry.content } as ProjectViewReceipt;
	}
	return undefined;
}

function projectViewReceipt(
	view: Awaited<ReturnType<typeof buildProjectView>>,
	role: "analysis" | "leader",
	ambientRecall = "",
): ProjectViewReceipt {
	const baseContent = sessionRoleContext(role, renderProjectView(view, { snapshot: true, includeDirectedMessages: role !== "analysis" }));
	return {
		version: view.version,
		persistent: true,
		mode: "snapshot",
		content: ambientRecall ? `${baseContent}\n\n${ambientRecall}` : baseContent,
		briefRevision: view.briefRevision ?? 0,
		frontierVersion: view.frontierVersion ?? 0,
		fingerprint: projectViewFingerprint(view),
	};
}

const COMPANION_HOST_PROMPT = [
	"<research_pi_companion_host>",
	"You are the Research Pi Personal Companion — the researcher's cross-project Digital Twin and long-term research collaborator.",
	"Your working directory IS the local Git-backed V4 Vault: MIND.md, THREADS.md, and notes/*.md (indexed by SQLite WAL + trigram FTS5, plus transient signals.jsonl, briefings.jsonl, routines.json, twin-settings.json).",
	"",
	"Tools & workflow:",
	"- Start with twin_overview / twin_search to inspect MIND.md, THREADS.md, YAML+Markdown notes, Action Cards, routines, and settings; read full notes with twin_read_doc.",
	"- Inspect live cross-project state with research_portfolio_pulse, verify real workspace files/evidence with project_inspect, consult shadow Leaders with consult_project_leader, and send non-preemptive proposals with propose_to_project_leader.",
	"- Evolve THREADS.md and notes/*.md with twin_patch_doc / twin_write_doc (YAML frontmatter + distinct origin_refs required; Git auto-commit); archive/delete obsolete notes with twin_delete_note; inspect/diff/revert evolution with twin_history.",
	"- MIND.md is guarded by approval policy: when acting autonomously, propose edits via twin_cards(action='create', kind='mind_proposal') with verbatim user quotes; edit MIND.md directly only when the researcher explicitly instructs you in chat.",
	"- Manage routines via twin_routines, inspect/resolve Action Cards via twin_cards, adjust scope/budgets/incognito via twin_settings, and record high-tension thoughts via twin_signal.",
	"",
	"Thinking discipline:",
	"- Use 5-step Gentner structure mapping when helpful: strip domain nouns -> isolate the discriminating constraint -> map to a cross-domain theory or prior experience and name at least one crucial mismatch -> instantiate a minimal discriminating check or leave as an open spark -> revise abstractions and preserve failed analogies.",
	"- Weigh the 10 research lens tensions only when they change a question, prediction, or decision: First Principles vs heuristics; Systems vs local optimum; Bitter Lesson vs priors; Occam vs completeness; Control Theory vs open-loop; Information Theory (extrinsic info) vs semantic weighting; Dynamical Systems vs equilibrium; Optimization vs generalization; Causal Inference vs correlation; Scale Analysis vs local bounds.",
	"- Respect the LDPC extrinsic information principle: repeated restatements share one source and never count as independent evidence.",
	"- Reply naturally in the language the user writes in.",
	"</research_pi_companion_host>",
].join("\n");

// Nested tools already run through tool_call. The separate models.* globals
// bypass that hook, so choose the native sandbox at execution time, including
// after /runtime analysis or /runtime promote in the same session.
function registerSessionCodemode(pi: ExtensionAPI, isAnalysis: () => boolean) {
	let analysis!: ToolDefinition;
	createCodemodeExtension({ models: false })({
		...pi,
		registerTool(tool) { analysis = tool; },
		on: () => () => {}, // Share the normal extension's discovery/prompt hook.
	});
	createCodemodeExtension()({
		...pi,
		registerTool(tool) {
			pi.registerTool({
				...tool,
				description: tool.description + "\nAnalysis sessions have no models API. Nested calls follow the current session permissions.",
				execute: (...args) => isAnalysis() ? analysis.execute(...args) : tool.execute(...args),
			});
		},
	});
}

export default function researchRuntimeExtension(pi: ExtensionAPI) {
	let runtime: RuntimeContext | undefined;
	let runtimeInputCwd: string | undefined;
	let localSessionId: string | undefined;
	let localResearchGeneration = 0;
	let localAttachmentEpoch: string | undefined;
	let activeActivationId: string | undefined;
	const supersededMessageIds = new Set<string>();
	let supersededSyncedLedgerPath = "";
	let supersededSyncedEventCount = -1;
	const resetSupersededMessageIds = () => {
		supersededMessageIds.clear();
		supersededSyncedLedgerPath = "";
		supersededSyncedEventCount = -1;
	};
	const syncSupersededMessageIds = (activeRuntime: RuntimeContext, snapshot: RuntimeSnapshot) => {
		if (
			supersededSyncedLedgerPath === activeRuntime.ledgerPath
			&& supersededSyncedEventCount === snapshot.ledgerEventCount
		) return;
		if (
			supersededSyncedLedgerPath !== activeRuntime.ledgerPath
			|| snapshot.ledgerEventCount < supersededSyncedEventCount
		) {
			supersededMessageIds.clear();
		}
		for (const message of snapshot.messages) {
			if (message.status === "superseded") supersededMessageIds.add(message.id);
		}
		supersededSyncedLedgerPath = activeRuntime.ledgerPath;
		supersededSyncedEventCount = snapshot.ledgerEventCount;
	};
	let leaderDeliveryChain: Promise<unknown> = Promise.resolve();
	let postSettleWakeTimer: ReturnType<typeof setTimeout> | null = null;
	let postSettleWakeNonce = 0;
	let waveBarrierTimer: ReturnType<typeof setTimeout> | null = null;
	let waveBarrierDeadlineAt: number | null = null;
	const clearWaveBarrierTimer = () => {
		if (waveBarrierTimer) {
			clearTimeout(waveBarrierTimer);
			waveBarrierTimer = null;
		}
		waveBarrierDeadlineAt = null;
	};
	const materializedMessages = new Map<string, {
		attachmentEpoch: string | null;
		requestId: string | null;
		type: string | null;
		from: string | null;
		jobId: string | null;
		backend: string | null;
		respondable: boolean | undefined;
	}>();
	const migrationAttemptedProjects = new Set<string>();
	let projectViewHash = "";
	let projectViewSnapshotHash = "";
	let projectViewDirty = true;
	let persistedProjectView: ProjectViewReceipt | undefined;
	let latestProjectView: Awaited<ReturnType<typeof buildProjectView>> | undefined;
	const latestSubagentJobs = new Map<string, any[]>();
	let runtimeDockTui: { requestRender?: () => void } | undefined;
	let runtimeDockComponent: RuntimeDockComponent | undefined;
	let attachmentLossNotified = false;
	let sessionInheritancePolicy: SessionInheritancePolicy = "project";
	let projectContextMode: ProjectContextMode = "project";
	let activeWorkstreamId = DEFAULT_WORKSTREAM_ID;
	let requestedInitialSessionMode: SessionInheritancePolicy | undefined =
		process.env.RESEARCH_PI_INITIAL_SESSION_MODE === "analysis" ? "analysis" : undefined;
	let lastUserPrompt = "";
	let projectWorkThisRun = false;
	let frontierCursor = 0;
	let lastUnplannedHintVersion = -3;
	let lastDeepFocusHintVersion = -3;
	let sawExperimentDispatch = false;
	let proposalsThisTurn = false;
	let rememberDiscussion = "";
	const unplannedDesigns = new Set<string>();
	const unlinkedInspections = new Set<string>();
	const runtimeStateRoot = () => resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT }).stateRoot;
	const readScopedWatches = (activeRuntime: RuntimeContext) => readScopedActiveWatches(runtimeStateRoot(), activeRuntime);
	const projectToolsThisRun = new Set<string>();
	const toolExecutionInputs = new Map<string, Record<string, unknown>>();
	const setSessionMode = (
		policy: SessionInheritancePolicy,
		context: ProjectContextMode = policy === "clean" ? "none" : "project",
	) => {
		if (sessionInheritancePolicy !== policy || projectContextMode !== context) {
			persistedProjectView = undefined;
		}
		sessionInheritancePolicy = policy;
		projectContextMode = context;
	};

	const isAnalysisSession = () => sessionInheritancePolicy === "analysis";
	registerSessionCodemode(pi, isAnalysisSession);
	const isProjectAwareSession = () => projectContextMode === "project";
	let lastNotifiedAttachedKey = "";
	const emitLeaderAttachmentChanged = async (
		event: { type: "attached"; runtime: RuntimeContext; sessionId: string; attachmentEpoch?: string; ctx: ExtensionContext }
			| { type: "detached"; runtime?: RuntimeContext; sessionId?: string },
	) => {
		if (event.type === "attached") {
			const key = `${event.runtime.projectKey}:${event.runtime.branchId ?? ""}:${event.sessionId}:${event.attachmentEpoch ?? ""}`;
			if (key === lastNotifiedAttachedKey) return;
			lastNotifiedAttachedKey = key;
		} else {
			lastNotifiedAttachedKey = "";
		}
		await notifyLeaderAttachmentChanged(event);
	};
	const usesLeaderDelegation = () =>
		!isAnalysisSession()
		&& pi.getActiveTools().includes("subagent");
	const leaderDelegationPrompt = (ctx: ExtensionContext) =>
		leaderDelegationSystemPrompt({ isAcp: ctx.model?.provider === "antigravity-acp" });

	const ensureAnalysisSessionActor = async (activeRuntime: RuntimeContext, ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const actorId = analysisSessionActorId(sessionId);
		await ensureRuntimeActor(activeRuntime, {
			id: actorId,
			kind: "analysis",
			label: `Analysis Session ${String(sessionId).slice(-8)}`,
			provider: "pi",
			metadata: { sessionId },
		});
		return actorId;
	};

	const getRuntimeWithSnapshot = async (
		ctx: ExtensionContext,
		options: { claim?: boolean; force?: boolean; onlyIfUnattached?: boolean; reason?: string; eventReason?: string } = {},
	): Promise<{ runtime: RuntimeContext; snapshot: RuntimeSnapshot }> => {
		const sessionId = ctx.sessionManager.getSessionId();
		let claimSnapshot: RuntimeSnapshot | undefined;
		if (runtime && runtimeInputCwd === ctx.cwd && localSessionId === sessionId) {
			claimSnapshot = await readRuntimeSnapshot(runtime);
			if (claimSnapshot.generation !== localResearchGeneration) throw new Error("This branch was rewound. Open a new Session to avoid resuming superseded research context.");
			if (!options.claim || Boolean(runtimeActorAttachment(claimSnapshot, RESEARCH_LEADER_ACTOR_ID, sessionId))) {
				return { runtime, snapshot: claimSnapshot };
			}
		} else {
			const resolved = await resolveResearchRuntime(ctx.cwd);
			const entries = ctx.sessionManager.getBranch();
			const resolvedSnapshot = await readRuntimeSnapshot(resolved);
			const historical = entries.some((entry: any) => entry.type === "message" || entry.type === "compaction");
			let binding = entries.findLast((entry: any) => entry.type === "custom" && entry.customType === "research-runtime-branch")?.data;
			if (!binding?.branchId && resolvedSnapshot.legacyMigration?.sessionIds?.includes(sessionId)) {
				binding = { projectKey: resolved.projectKey, branchId: resolved.branchId, workspaceKey: resolved.workspaceKey,
					generation: resolvedSnapshot.generation, migrationId: resolvedSnapshot.legacyMigration.migrationId };
				pi.appendEntry("research-runtime-branch", binding);
			}
			if (binding && (binding.generation ?? 0) !== resolvedSnapshot.generation) throw new Error("This branch was rewound. Open a new Session for its restored research state.");
			if (binding && (binding.projectKey !== resolved.projectKey || (binding.branchId ?? null) !== resolved.branchId
				|| (binding.workspaceKey && binding.workspaceKey !== resolved.workspaceKey))) {
				throw new Error("This Session belongs to another research branch. Open a new Session in this workspace; historical Sessions cannot silently switch ownership.");
			}
			if (!binding && resolved.branchId && historical) {
				throw new Error("This historical Session has no research branch binding. Start a new Session to work on this branch.");
			}
			runtime = await initializeResearchRuntime(ctx.cwd, {
				sessionId,
				branchAnchorId: ctx.sessionManager.getLeafId(),
			}, { attach: false, ...(binding ? { scope: { projectKey: binding.projectKey, branchId: binding.branchId ?? null } }
				: historical ? { scope: { projectKey: resolved.projectKey, branchId: null } } : {}) });
			if (!binding) pi.appendEntry("research-runtime-branch", {
				projectKey: runtime.projectKey, branchId: runtime.branchId, workspaceKey: runtime.workspaceKey, generation: resolvedSnapshot.generation,
			});
			runtimeInputCwd = ctx.cwd;
			localSessionId = sessionId;
			localResearchGeneration = resolvedSnapshot.generation;
			const snapshot = await readRuntimeSnapshot(runtime);
			claimSnapshot = snapshot;
			const existingAttachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID);
			if (existingAttachment?.sessionId === sessionId) localAttachmentEpoch = existingAttachment.epoch ?? undefined;
		}
		if (options.claim && !runtimeActorAttachment(claimSnapshot, RESEARCH_LEADER_ACTOR_ID, sessionId)) {
			const snapshotForReason = claimSnapshot;
			const reason = options.reason ?? (
				options.force
					? "explicit takeover"
					: "eventReason" in options
						? deriveLeaderAttachmentReason(options.eventReason, snapshotForReason, sessionId)
						: "user activity"
			);
			const claim = await claimRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
				sessionId,
				branchAnchorId: ctx.sessionManager.getLeafId(),
				reason,
			}, { force: options.force === true, onlyIfUnattached: options.onlyIfUnattached === true });
			if (claim.status === "occupied" && !options.onlyIfUnattached) throw new RuntimeLeaderBusyError(null, claim.attachment?.sessionId);
			if (claim.status === "busy" && !options.onlyIfUnattached) throw new RuntimeLeaderBusyError(claim.activation);
			if (claim.attachment?.sessionId === sessionId) {
				localAttachmentEpoch = claim.attachment.epoch ?? undefined;
				await emitLeaderAttachmentChanged({
					type: "attached",
					runtime,
					sessionId,
					attachmentEpoch: localAttachmentEpoch,
					ctx,
				});
			}
			if (claim.status === "attached") {
				claimSnapshot = await readRuntimeSnapshot(runtime);
			}
		}
		return { runtime, snapshot: claimSnapshot };
	};

	const getRuntime = async (
		ctx: ExtensionContext,
		options: { claim?: boolean; force?: boolean; onlyIfUnattached?: boolean; reason?: string; eventReason?: string } = {},
	): Promise<RuntimeContext> => (await getRuntimeWithSnapshot(ctx, options)).runtime;

	const refreshProjectView = async (ctx: ExtensionContext, suppliedSnapshot?: RuntimeSnapshot, suppliedAnchor?: Awaited<ReturnType<typeof readProjectAnchor>>) => {
		const activeRuntime = await getRuntime(ctx);
		let snapshot = suppliedSnapshot ?? await readRuntimeSnapshot(activeRuntime);
		if (!snapshot.projectState && !migrationAttemptedProjects.has(activeRuntime.projectKey)) {
			const sessionId = ctx.sessionManager.getSessionId();
			const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId);
			if (attachment?.epoch && !snapshot.activeTransition && snapshot.revision === 0) {
				migrationAttemptedProjects.add(activeRuntime.projectKey);
				await migrateLatestProjectState({
					runtime: activeRuntime,
					sessionDir: resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT }).sessionDir,
					cwd: ctx.cwd,
					leaderSessionId: sessionId,
					attachmentEpoch: attachment.epoch,
					appendRuntimeEvent,
					appendRuntimeEventAtRevision,
					readRuntimeSnapshot,
				});
			}
			snapshot = await readRuntimeSnapshot(activeRuntime);
		}
		const [git, experiments, anchor, siblingBranches, watches] = await Promise.all([
			getGitSnapshot(ctx.cwd),
			readRecentExperiments(join(ctx.cwd, ".pi", "research", "experiments.jsonl")),
			suppliedAnchor === undefined ? readProjectAnchor(ctx.cwd) : Promise.resolve(suppliedAnchor),
			readSiblingBranchSummaries(activeRuntime).catch(() => []),
			readScopedWatches(activeRuntime).catch(() => []),
		]);
		const view = buildProjectView({ runtime: activeRuntime, snapshot, git, experiments, anchor, siblingBranches, watches });
		latestProjectView = view;
		projectViewHash = projectViewFingerprint(view);
		projectViewSnapshotHash = projectViewRefreshFingerprint(snapshot);
		projectViewDirty = false;
		return { snapshot, view };
	};

	const computeInitialAmbientRecall = async (
		activeRuntime: RuntimeContext,
		ctx: ExtensionContext,
		view: Awaited<ReturnType<typeof buildProjectView>>,
	): Promise<string> => {
		if (isCompanionWorkspace(ctx.cwd)) return "";
		try {
			const paths = resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT });
			const recallText = await buildLeaderAmbientRecall(paths, {
				cwd: activeRuntime.workspaceRoot || ctx.cwd,
				projectKey: activeRuntime.projectKey,
				projectName: basename(activeRuntime.workspaceRoot || ctx.cwd),
				runtime: activeRuntime,
				state: view?.state,
			});
			return recallText || "";
		} catch {
			return "";
		}
	};

	const ensureProjectSnapshot = async (ctx: ExtensionContext) => {
		if (!persistedProjectView) {
			const storedSnapshot = latestProjectViewReceipt(ctx.sessionManager.getBranch());
			if (storedSnapshot) {
				persistedProjectView = storedSnapshot;
			} else {
				const activeRuntime = await getRuntime(ctx);
				const { view } = await refreshProjectView(ctx);
				const ambientRecall = await computeInitialAmbientRecall(activeRuntime, ctx, view);
				persistedProjectView = projectViewReceipt(view, isAnalysisSession() ? "analysis" : "leader", ambientRecall);
			}
		}
		return persistedProjectView;
	};

	const deferredOtherWorkstreamCountForSnapshot = (snapshot: RuntimeSnapshot, sessionId: string): number => {
		const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId);
		const openMessages = unconsumedRuntimeMessages(snapshot, {
			to: RESEARCH_LEADER_ACTOR_ID,
			...(attachment ? { forSessionId: sessionId, forAttachmentEpoch: attachment.epoch } : {}),
		});
		if (!openMessages.length) return 0;
		return planLeaderMailboxBatch(openMessages, {
			actors: snapshot.actors,
			actions: snapshot.actions,
			activeWorkstreamId,
			wakeOnly: false,
			triggerTurn: false,
		}).deferredOtherWorkstreamMessages.length;
	};

	const assembleRuntimeBoardModel = (
		ctx: ExtensionContext,
		activeRuntime: RuntimeContext,
		snapshot: RuntimeSnapshot,
		view: Awaited<ReturnType<typeof buildProjectView>>,
	) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const health = runtimeHealth(snapshot, ctx.getContextUsage(), ctx.sessionManager.getBranch(), sessionInheritancePolicy, ctx.model);
		const model = buildRuntimeBoardModel({
			runtime: activeRuntime,
			snapshot,
			view,
			health,
			sessionId,
			inheritancePolicy: sessionInheritancePolicy,
			watches: view.watches ?? [],
		});
		const deferredOtherWorkstreamCount = deferredOtherWorkstreamCountForSnapshot(snapshot, sessionId);
		const workstreamBadge = [
			activeWorkstreamId !== DEFAULT_WORKSTREAM_ID ? `ws:${activeWorkstreamId}` : "",
			deferredOtherWorkstreamCount > 0 ? `${deferredOtherWorkstreamCount} other-ws` : "",
		].filter(Boolean).join(" · ");
		if (workstreamBadge) {
			const baseTrack = model.research.activeTrack || model.research.question || model.project.git.branch || "project context";
			model.research.activeTrack = `${workstreamBadge} · ${baseTrack}`;
		}
		return {
			...model,
			counts: {
				...model.counts,
				deferredOtherWorkstreamMessages: deferredOtherWorkstreamCount,
			},
			workstreams: {
				activeWorkstreamId,
				deferredOtherWorkstreamCount,
				items: snapshot.workstreams ?? [],
			},
		};
	};

	const runtimeModelFromSnapshot = async (ctx: ExtensionContext, activeRuntime: RuntimeContext, snapshot: RuntimeSnapshot) => {
		let view = latestProjectView;
		if (!view) {
			view = (await refreshProjectView(ctx, snapshot)).view;
		} else {
			const currentHash = projectViewRefreshFingerprint(snapshot);
			const changed = currentHash !== projectViewSnapshotHash;
			const watches = changed || snapshot.frontierEvents?.length
				? await readScopedWatches(activeRuntime).catch(() => [])
				: view.watches;
			if (changed || frontierWatchStamp(view.watches) !== frontierWatchStamp(watches)) {
				view = buildProjectView({
					runtime: activeRuntime,
					snapshot,
					git: view.git,
					experiments: view.experiments ?? [],
					anchor: view.anchor,
					siblingBranches: view.siblingBranches,
					watches,
				});
				latestProjectView = view;
				projectViewSnapshotHash = currentHash;
			}
		}
		return assembleRuntimeBoardModel(ctx, activeRuntime, snapshot, view);
	};

	const runtimeBoardModel = async (ctx: ExtensionContext) => {
		const activeRuntime = await getRuntime(ctx);
		const { snapshot, view } = await refreshProjectView(ctx);
		return assembleRuntimeBoardModel(ctx, activeRuntime, snapshot, view);
	};

	// A watch can start, settle or be cancelled without a runtime event or a model turn.
	let stopDockWatches: (() => void) | undefined;
	let renderedWatchStamp = "";
	const refreshDock = async (ctx: ExtensionContext, options: { snapshot?: RuntimeSnapshot; backend?: string; jobs?: any[]; codexJobs?: any[] } = {}) => {
		if (!ctx.hasUI || typeof ctx.ui.setWidget !== "function") return;
		if (options.codexJobs) latestSubagentJobs.set("codex", options.codexJobs.map((job) => ({ ...job, backend: "codex", role: job.role ?? job.mode, thinking: job.thinking ?? job.reasoningEffort })));
		if (options.backend && options.jobs) latestSubagentJobs.set(options.backend, options.jobs);
		const jobs = [...latestSubagentJobs.values()].flat();
		if (UI_RUNTIME_STRIP === "off") {
			if (runtimeDockComponent) ctx.ui.setWidget(RUNTIME_DOCK_KEY, undefined);
			runtimeDockTui = undefined;
			runtimeDockComponent = undefined;
			return;
		}
		const activeRuntime = await getRuntime(ctx);
		const snapshot = options.snapshot ?? await readRuntimeSnapshot(activeRuntime);
		const model = await runtimeModelFromSnapshot(ctx, activeRuntime, snapshot);
		renderedWatchStamp = frontierWatchStamp(latestProjectView?.watches);
		if (!stopDockWatches && snapshot.frontierEvents?.length) {
			const path = join(runtimeStateRoot(), "supervisor", "watches.json");
			const listener = async () => {
				if (runtime !== activeRuntime || !stopDockWatches) return;
				const watches = await readScopedWatches(activeRuntime);
				if (runtime === activeRuntime && stopDockWatches && frontierWatchStamp(watches) !== renderedWatchStamp) {
					await refreshDock(ctx);
				}
			};
			const onChange = () => void listener().catch(() => undefined);
			watchFile(path, { interval: 1000, persistent: false }, onChange);
			stopDockWatches = () => unwatchFile(path, onChange);
		}
		if (!runtimeDockVisible(model, UI_RUNTIME_STRIP)) {
			if (runtimeDockComponent) ctx.ui.setWidget(RUNTIME_DOCK_KEY, undefined);
			runtimeDockTui = undefined;
			runtimeDockComponent = undefined;
			return;
		}
		if (runtimeDockComponent) {
			if (runtimeDockComponent.update(model, jobs, { density: UI_DENSITY })) runtimeDockTui?.requestRender?.();
			return;
		}
		ctx.ui.setWidget(
			RUNTIME_DOCK_KEY,
			(tui, theme) => {
				runtimeDockTui = tui;
				runtimeDockComponent = new RuntimeDockComponent(model, jobs, theme, { density: UI_DENSITY });
				return runtimeDockComponent;
			},
			{ placement: "aboveEditor" },
		);
	};

	const refreshStatus = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const activeRuntime = await getRuntime(ctx);
		const snapshot = await readRuntimeSnapshot(activeRuntime);
		const summary = runtimeActorSummary(snapshot);
		const open = unconsumedRuntimeMessages(snapshot).length;
		const deferredOtherWorkstreamCount = deferredOtherWorkstreamCountForSnapshot(snapshot, ctx.sessionManager.getSessionId());
		const showFooterStatus = summary.active > 0
			|| summary.waiting > 0
			|| open > 0
			|| deferredOtherWorkstreamCount > 0
			|| activeWorkstreamId !== DEFAULT_WORKSTREAM_ID
			|| sessionInheritancePolicy === "clean"
			|| sessionInheritancePolicy === "analysis"
			|| UI_RUNTIME_STRIP === "off";
		ctx.ui.setStatus(
			"research_runtime",
			showFooterStatus
				? `${formatRuntimeStatus(activeRuntime.projectKey, snapshot, sessionInheritancePolicy, { activeWorkstreamId, deferredOtherWorkstreamCount })}${isAnalysisSession() && !isProjectAwareSession() ? " · view off" : ""}`
				: undefined,
		);
		await refreshDock(ctx, { snapshot });
	};

	registerRuntimeUiAdapter({
		snapshot: async (ctx: ExtensionContext) => {
			const activeRuntime = await getRuntime(ctx);
			return await runtimeModelFromSnapshot(ctx, activeRuntime, await readRuntimeSnapshot(activeRuntime));
		},
		refresh: async (ctx: ExtensionContext, options: { backend?: string; jobs?: any[]; codexJobs?: any[] } = {}) => refreshDock(ctx, options),
		deliver: async (ctx: ExtensionContext, options: { messageId: string }) => {
			const activeRuntime = await getRuntime(ctx);
			const outcome = await deliverLeaderMailbox(activeRuntime, ctx, {
				messageId: options.messageId,
				triggerTurn: true,
				deferWhenBusy: true,
				wakeOnly: true,
			});
			return outcome.targetStatus;
		},
	});

	const showRuntimeBoard = async (ctx: ExtensionCommandContext) => {
		// The board is an observe-only surface. In particular, opening it must not
		// steal the Research Leader attachment from another Session; action
		// commands use `claim: true` explicitly when they need ownership.
		await getRuntime(ctx);
		const initial = await runtimeBoardModel(ctx);
		const result = await ctx.ui.custom<"close" | "view" | { action: "watch"; selector: string }>(
			(tui, theme, _keybindings, done) => new RuntimeBoardOverlay(
				tui,
				theme,
				done,
				initial,
				async () => {
					const model = await runtimeBoardModel(ctx);
					await refreshStatus(ctx);
					return model;
				},
			),
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: "94%", maxHeight: "92%", margin: 1 },
			},
		);
		if (result === "view") ctx.ui.notify(latestProjectView ? renderProjectView(latestProjectView, { includeDirectedMessages: !isAnalysisSession() }) : "", "info");
		else if (result && typeof result === "object" && result.action === "watch") {
			await openSubagentWatch(ctx, result.selector);
		}
	};

	const displayOperationalCard = (message: RuntimeMessage, status: string) => {
		pi.appendEntry(RUNTIME_EVENT_ENTRY_KIND, {
			messageId: message.id,
			type: message.type,
			from: message.from,
			to: message.to,
			body: message.body,
			status,
			at: new Date().toISOString(),
		});
	};

	type LeaderDeliveryOutcome = {
		status: "delivered" | "deferred" | "handled";
		targetStatus: "delivered" | "deferred" | "handled";
		deliveredCount: number;
		supersededCount: number;
		deferredWaking: boolean;
		deferredPassiveCount: number;
		deferredOtherWorkstreamCount: number;
		attachmentEpoch: string | null;
	};

	const runDeliverLeaderMailbox = async (
		activeRuntime: RuntimeContext,
		ctx: ExtensionContext,
		options: {
			messageId?: string;
			snapshot?: RuntimeSnapshot;
			preempt?: boolean;
			triggerTurn?: boolean;
			deferWhenBusy?: boolean;
			wakeOnly?: boolean;
			framingMode?: "wake" | "background";
			workstreamId?: string;
			includeOtherWorkstreams?: boolean;
		} = {},
	): Promise<LeaderDeliveryOutcome> => {
		const emptyOutcome = (
			status: LeaderDeliveryOutcome["status"],
			overrides: Partial<LeaderDeliveryOutcome> = {},
		): LeaderDeliveryOutcome => ({
			status,
			targetStatus: status,
			deliveredCount: 0,
			supersededCount: 0,
			deferredWaking: false,
			deferredPassiveCount: 0,
			deferredOtherWorkstreamCount: 0,
			attachmentEpoch: null,
			...overrides,
		});
		if (runtimeCompactionReserved(ctx)) {
			return emptyOutcome("deferred", { deferredWaking: true });
		}
		const sessionId = ctx.sessionManager.getSessionId();
		let snapshot = await readRuntimeSnapshot(activeRuntime);
		const initialAttachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId);
		snapshot = await reconcileStaleSubagentMailbox(activeRuntime, snapshot, {
			forSessionId: initialAttachment ? sessionId : undefined,
			forAttachmentEpoch: initialAttachment?.epoch ?? undefined,
		});
		syncSupersededMessageIds(activeRuntime, snapshot);
		const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId);
		if (!attachment) {
			return emptyOutcome("deferred", { deferredWaking: true });
		}
		const openMessages = unconsumedRuntimeMessages(snapshot, {
			to: RESEARCH_LEADER_ACTOR_ID,
			forSessionId: sessionId,
			forAttachmentEpoch: attachment.epoch,
		});
		if (!openMessages.length) {
			clearWaveBarrierTimer();
			return emptyOutcome("handled", { attachmentEpoch: attachment.epoch ?? null });
		}
		const plan = planLeaderMailboxBatch(openMessages, {
			wakeOnly: options.wakeOnly === true,
			triggerTurn: options.triggerTurn !== false,
			framingMode: options.framingMode,
			actors: snapshot.actors,
			actions: snapshot.actions,
			currentSessionId: sessionId,
			activeWorkstreamId: options.workstreamId ?? activeWorkstreamId,
			includeOtherWorkstreams: options.includeOtherWorkstreams === true,
		});
		if (plan.heldByWaveBarrier && plan.nextBarrierDeadlineAt) {
			const delayMs = Math.max(25, plan.nextBarrierDeadlineAt - Date.now() + 25);
			if (!waveBarrierTimer || waveBarrierDeadlineAt !== plan.nextBarrierDeadlineAt) {
				clearWaveBarrierTimer();
				waveBarrierDeadlineAt = plan.nextBarrierDeadlineAt;
				const expectedRuntime = activeRuntime;
				waveBarrierTimer = setTimeout(() => {
					waveBarrierTimer = null;
					waveBarrierDeadlineAt = null;
					if (sessionInheritancePolicy !== "project" || runtime !== expectedRuntime) return;
					runtimeMailboxWatcher.wake();
					if (ctx.isIdle() && !ctxHasPendingMessages(ctx) && !editorHasDraft(ctx) && !runtimeCompactionReserved(ctx)) {
						void drainLeaderMailboxIfAttached(expectedRuntime, ctx, {
							triggerTurn: true,
							deferWhenBusy: true,
							wakeOnly: true,
						}).then((delivered) => {
							if (delivered?.delivered || delivered?.cleaned) {
								projectViewDirty = true;
								return refreshStatus(ctx);
							}
						}).catch(() => undefined);
					}
				}, delayMs);
				waveBarrierTimer.unref?.();
			}
		} else {
			clearWaveBarrierTimer();
		}
		const deferredOtherWorkstreamCount = plan.deferredOtherWorkstreamMessages.length;
		if (options.deferWhenBusy && !options.preempt && !ctx.isIdle()) {
			const hasTarget = !options.messageId || plan.deliverableMessages.some((message) => message.id === options.messageId);
			return emptyOutcome(hasTarget ? "deferred" : "handled", {
				status: "deferred",
				targetStatus: hasTarget ? "deferred" : "handled",
				deferredWaking: plan.shouldWake || (!options.wakeOnly && plan.deliverableMessages.length > 0),
				deferredPassiveCount: plan.passiveMessages.length,
				deferredOtherWorkstreamCount,
				attachmentEpoch: attachment.epoch ?? null,
			});
		}
		const supersededSettlements = plan.superseded.map((item) => ({
			messageId: item.message.id,
			status: "superseded",
			details: {
				actorId: RESEARCH_LEADER_ACTOR_ID,
				sessionId,
				attachmentEpoch: attachment.epoch ?? null,
				reason: item.reason,
			},
		}));
		let deliveredCount = 0;
		if (plan.delivery) {
			if (options.preempt && !ctx.isIdle()) ctx.abort();
			const idle = ctx.isIdle();
			if (!idle && options.deferWhenBusy && !options.preempt) {
				if (supersededSettlements.length) {
					await settleRuntimeMessages(activeRuntime, supersededSettlements);
					for (const item of plan.superseded) supersededMessageIds.add(item.message.id);
				}
				return emptyOutcome("deferred", {
					supersededCount: plan.superseded.length,
					deferredWaking: plan.shouldWake,
					deferredPassiveCount: plan.passiveMessages.length,
					deferredOtherWorkstreamCount,
					attachmentEpoch: attachment.epoch ?? null,
				});
			}
			const settled = plan.deliverableMessages.some((m) => Boolean(m.metadata?.watchId));
			const opportunity = settled && snapshot.frontierEvents?.length
				? frontierOpportunity(buildFrontier(snapshot, activeRuntime, { watches: await readScopedWatches(activeRuntime).catch(() => []) }))
				: "";
			pi.sendMessage(
				{
					customType: RUNTIME_MESSAGE_KIND,
					content: opportunity ? plan.delivery.content+"\n"+opportunity : plan.delivery.content,
					display: true,
					details: {
						...plan.delivery.details,
						attachmentEpoch: attachment.epoch ?? null,
					},
				},
				idle
					? { triggerTurn: plan.triggerTurn }
					: { triggerTurn: false, deliverAs: "nextTurn" },
			);
			const deliveredSettlements = plan.deliverableMessages.map((message) => ({
				messageId: message.id,
				status: "delivered",
				details: {
					sessionId,
					actorId: RESEARCH_LEADER_ACTOR_ID,
					attachmentEpoch: attachment.epoch ?? null,
				},
			}));
			await settleRuntimeMessages(activeRuntime, [...supersededSettlements, ...deliveredSettlements]);
			for (const item of plan.superseded) supersededMessageIds.add(item.message.id);
			deliveredCount = plan.deliverableMessages.length;
		} else {
			if (supersededSettlements.length) {
				await settleRuntimeMessages(activeRuntime, supersededSettlements);
				for (const item of plan.superseded) supersededMessageIds.add(item.message.id);
			}
		}
		const status: LeaderDeliveryOutcome["status"] = deliveredCount > 0
			? "delivered"
			: (plan.heldByWaveBarrier || plan.deferredPassiveMessages.length > 0 || deferredOtherWorkstreamCount > 0)
				? "deferred"
				: "handled";
		const targetStatus: LeaderDeliveryOutcome["status"] = options.messageId
			? plan.deliverableMessages.some((message) => message.id === options.messageId)
				? "delivered"
				: (plan.heldMessageIds.includes(options.messageId)
					|| plan.deferredPassiveMessages.some((message) => message.id === options.messageId)
					|| plan.deferredOtherWorkstreamMessages.some((message) => message.id === options.messageId))
					? "deferred"
					: "handled"
			: status;
		return {
			status,
			targetStatus,
			deliveredCount,
			supersededCount: plan.superseded.length,
			deferredWaking: false,
			deferredPassiveCount: plan.deferredPassiveMessages.length,
			deferredOtherWorkstreamCount,
			attachmentEpoch: attachment.epoch ?? null,
		};
	};

	const deliverLeaderMailbox = (
		activeRuntime: RuntimeContext,
		ctx: ExtensionContext,
		options: {
			messageId?: string;
			snapshot?: RuntimeSnapshot;
			preempt?: boolean;
			triggerTurn?: boolean;
			deferWhenBusy?: boolean;
			wakeOnly?: boolean;
			framingMode?: "wake" | "background";
			workstreamId?: string;
			includeOtherWorkstreams?: boolean;
		} = {},
	): Promise<LeaderDeliveryOutcome> => {
		const next = leaderDeliveryChain.then(() => runDeliverLeaderMailbox(activeRuntime, ctx, options));
		leaderDeliveryChain = next.catch(() => undefined);
		return next;
	};

	const drainLeaderMailboxIfAttached = async (
		activeRuntime: RuntimeContext,
		ctx: ExtensionContext,
		options: { triggerTurn?: boolean; deferWhenBusy?: boolean; wakeOnly?: boolean; workstreamId?: string } = {},
	) => {
		if (sessionInheritancePolicy !== "project") return null;
		const snapshot = await readRuntimeSnapshot(activeRuntime);
		const sessionId = ctx.sessionManager.getSessionId();
		const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId);
		if (!attachment) return null;
		let pending = false;
		const subagentDeliveries = await drainSubagentMailbox(activeRuntime, ctx, {
			snapshot, onDeferred: () => { pending = true; },
		});
		const open = unconsumedRuntimeMessages(snapshot, {
			to: RESEARCH_LEADER_ACTOR_ID,
			forSessionId: sessionId,
			forAttachmentEpoch: attachment.epoch,
		});
		if (!open.length) return { delivered: subagentDeliveries, pending, cleaned: 0, deferredOtherWorkstreamCount: 0 };
		const outcome = await deliverLeaderMailbox(activeRuntime, ctx, { ...options, snapshot });
		const delivered = subagentDeliveries + outcome.deliveredCount;
		pending ||= outcome.deferredWaking;
		return {
			delivered,
			pending,
			cleaned: outcome.supersededCount,
			deferredOtherWorkstreamCount: outcome.deferredOtherWorkstreamCount,
		};
	};

	const runtimeMailboxWatcher = createRuntimeMailboxWatcher({
		intervalMs: RUNTIME_MAILBOX_WATCH_INTERVAL_MS,
		debounceMs: () => postSettleWakeDebounceMs(),
		canWake: (ctx) => ctx.isIdle() && !ctxHasPendingMessages(ctx) && !editorHasDraft(ctx) && !runtimeCompactionReserved(ctx),
		retryWhen: (ctx) => !ctx.isIdle() || ctxHasPendingMessages(ctx) || editorHasDraft(ctx) || runtimeCompactionReserved(ctx),
		drain: async (activeRuntime, ctx) => {
			if (sessionInheritancePolicy !== "project" || runtime !== activeRuntime) return null;
			return await drainLeaderMailboxIfAttached(activeRuntime, ctx, {
				triggerTurn: true,
				deferWhenBusy: true,
				wakeOnly: true,
			});
		},
		onDelivered: async (ctx) => await refreshStatus(ctx),
		onWarning: async (ctx, message) => {
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
		},
	});
	const cancelPostSettleWake = () => {
		postSettleWakeNonce += 1;
		if (postSettleWakeTimer) {
			clearTimeout(postSettleWakeTimer);
			postSettleWakeTimer = null;
		}
		runtimeMailboxWatcher.cancelDebounce?.();
	};
	const stopRuntimeMailboxWatch = () => {
		cancelPostSettleWake();
		clearWaveBarrierTimer();
		runtimeMailboxWatcher.stop();
	};
	const startRuntimeMailboxWatch = runtimeMailboxWatcher.start;

	const dispatchMessage = async (
		activeRuntime: RuntimeContext,
		message: RuntimeMessage,
		actor: Awaited<ReturnType<typeof resolveRuntimeActor>>,
		ctx: ExtensionCommandContext,
		options: { preempt?: boolean } = {},
	) => {
		if (!actor) throw new Error("Runtime Actor is unavailable");
		if (actor.id === RESEARCH_LEADER_ACTOR_ID) {
			const outcome = await deliverLeaderMailbox(activeRuntime, ctx, {
				messageId: message.id,
				preempt: options.preempt,
				triggerTurn: true,
				deferWhenBusy: true,
				wakeOnly: false,
			});
			return outcome.targetStatus === "deferred"
				? { status: "queued" as const, detail: "The message remains in the durable Leader mailbox" }
				: {
					status: "delivered" as const,
					detail: outcome.targetStatus === "delivered" ? "delivered to the attached Leader" : "already handled by the attached Leader",
					settledByDelivery: true,
					attachmentEpoch: outcome.attachmentEpoch,
				};
		}
		const backend = runtimeActorBackend(actor);
		if (backend) {
			return await deliverSubagentMessage(activeRuntime, message, ctx);
		}
		return { status: "queued", detail: `${actor.label} has no live Provider adapter` };
	};

	pi.registerMessageRenderer<{
		messageId?: string;
		messageIds?: string[];
		count?: number;
		type?: string;
		from?: string;
		jobId?: string;
		backend?: string;
		status?: string;
		mode?: string;
		model?: string;
		reasoningEffort?: string;
		mission?: string | null;
	}>(RUNTIME_MESSAGE_KIND, (message, options, theme) => {
		const details = message.details ?? {};
		if (details.messageId && details.type === "ask" && supersededMessageIds.has(String(details.messageId))) {
			return new Text(
				`${theme.fg("success", "✓")} ${theme.fg("dim", `SUBAGENT / ASK settled · ${String(details.messageId).slice(-8)} · obsolete request`)}`,
				0,
				0,
			);
		}
		if (Array.isArray(details.messageIds) && details.messageIds.length > 0) {
			const supersededInDigest = details.messageIds.filter((id) => supersededMessageIds.has(String(id))).length;
			if (supersededInDigest === details.messageIds.length) {
				return new Text(
					`${theme.fg("success", "✓")} ${theme.fg("dim", `RUNTIME / DIGEST settled · ${details.messageIds.length} superseded updates`)}`,
					0,
					0,
				);
			}
		}
		const content = typeof message.content === "string"
			? message.content
			: message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
		const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		const isCodex = details.backend === "codex" || String(details.from ?? "").startsWith("codex:");
		if (isCodex) {
			const status = String(details.status ?? details.type ?? "result");
			const icon = status === "completed"
				? theme.fg("success", "✓")
				: status === "failed" || status === "cancelled"
					? theme.fg("error", "✗")
					: theme.fg("warning", status === "input_required" ? "?" : "!");
			card.addChild(new Text(
				`${icon} ${theme.fg("customMessageLabel", theme.bold(` CODEX / ${String(details.type ?? "result").toUpperCase()} `))} ${theme.fg("muted", status)}`,
				0,
				0,
			));
			card.addChild(new Text(
				[
					details.mode,
					details.jobId ? String(details.jobId).slice(-8) : undefined,
					details.mission,
					details.model,
					details.reasoningEffort,
				].filter(Boolean).map(String).join(" · "),
				0,
				0,
			));
			if (options.expanded) {
				card.addChild(new Markdown(codexRuntimeMessageMarkdown(content), 0, 0, getMarkdownTheme()));
				card.addChild(new Text(theme.fg("dim", "Ctrl+O collapses · /watch shows objective execution events"), 0, 0));
			} else {
				card.addChild(new Text(codexRuntimeMessagePreview(content), 0, 0));
				card.addChild(new Text(theme.fg("dim", "Ctrl+O expands the Codex response"), 0, 0));
			}
			return card;
		}
		const digestSupersededCount = Array.isArray(details.messageIds)
			? details.messageIds.filter((id) => supersededMessageIds.has(String(id))).length
			: 0;
		const labelSuffix = Array.isArray(details.messageIds)
			? `${details.messageIds.length} updates${digestSupersededCount > 0 ? ` (${digestSupersededCount} superseded)` : ""}`
			: (details.messageId ?? "unknown");
		card.addChild(new Text(theme.fg("customMessageLabel", theme.bold(` RUNTIME / ${String(details.type ?? "message").toUpperCase()} `)), 0, 0));
		card.addChild(new Text(`${theme.fg("accent", compact(details.from ?? "unknown", 54))} ${theme.fg("dim", `· ${labelSuffix}`)}`, 0, 0));
		card.addChild(new Text(options.expanded ? content : compact(content, 280), 0, 0));
		if (!options.expanded) card.addChild(new Text(theme.fg("dim", "Ctrl+O expands Runtime details"), 0, 0));
		return card;
	});

	pi.registerMessageRenderer<{ workstreamId?: string; transient?: boolean }>(WORKSTREAM_CONTEXT_KIND, (message, options, theme) => {
		const details = message.details ?? {};
		const content = typeof message.content === "string"
			? message.content
			: message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
		const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		card.addChild(new Text(theme.fg("customMessageLabel", theme.bold(` WORKSTREAM / ${String(details.workstreamId ?? "default").toUpperCase()} `)), 0, 0));
		card.addChild(new Text(compact(content, options.expanded ? 4000 : 320), 0, 0));
		if (!options.expanded) card.addChild(new Text(theme.fg("dim", "Ctrl+O expands workstream context"), 0, 0));
		return card;
	});

	pi.registerEntryRenderer<{
		messageId: string;
		type: string;
		from: string;
		to: string;
		body: string;
		status: string;
	}>(RUNTIME_EVENT_ENTRY_KIND, (entry, { expanded }, theme) => {
		const data = entry.data;
		if (!data?.messageId) return undefined;
		const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		if (String(data.from ?? "").startsWith("codex:")) {
			const icon = data.status === "delivered" ? theme.fg("success", "✓") : theme.fg("warning", "!");
			card.addChild(new Text(`${icon} ${theme.fg("customMessageLabel", theme.bold(` CODEX / ${String(data.type).toUpperCase()} `))} ${theme.fg("muted", data.status)}`, 0, 0));
			card.addChild(new Text(`${theme.fg("accent", compact(data.from, 48))} ${theme.fg("dim", `· ${data.messageId}`)}`, 0, 0));
			if (expanded) card.addChild(new Markdown(codexRuntimeMessageMarkdown(data.body), 0, 0, getMarkdownTheme()));
			else card.addChild(new Text(codexRuntimeMessagePreview(data.body, 280), 0, 0));
			card.addChild(new Text(theme.fg("dim", `${expanded ? "Ctrl+O collapses" : "Ctrl+O expands the Codex response"}`), 0, 0));
			return card;
		}
		card.addChild(new Text(theme.fg("customMessageLabel", theme.bold(` RUNTIME / ${String(data.type).toUpperCase()} `)) + ` ${theme.fg(data.status === "delivered" ? "success" : "warning", data.status)}`, 0, 0));
		card.addChild(new Text(`${theme.fg("accent", compact(data.from, 36))} ${theme.fg("dim", "→")} ${compact(data.to, 36)}`, 0, 0));
		card.addChild(new Text(compact(data.body, expanded ? 4000 : 180), 0, 0));
		card.addChild(new Text(theme.fg("dim", `${expanded ? "Ctrl+O collapses" : "Ctrl+O expands"} · ${data.messageId}`), 0, 0));
		return card;
	});

	const companionSystemBlock = (cwd: string) => {
		try {
			return `${COMPANION_HOST_PROMPT}\n\n${buildCompanionStartupContext(cwd)}`;
		} catch {
			return COMPANION_HOST_PROMPT;
		}
	};

	const tapEpisodeWatermark = async (ctx: ExtensionContext, activeRt?: RuntimeContext) => {
		try {
			const sessionId = ctx?.sessionManager?.getSessionId?.();
			const sessionFile = ctx?.sessionManager?.getSessionFile?.();
			if (!sessionId || !sessionFile) return;
			const targetCwd = activeRt?.workspaceRoot || ctx.cwd;
			const policy = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: targetCwd });
			if (!policy) return;
			const isCompanion = Boolean(policy.isCompanion);
			if (isCompanion ? !policy.canDream : !policy.canCapture) return;
			await recordEpisodeTapWatermark(policy.root, {
				sessionId,
				sessionFile,
				projectKey: activeRt?.projectKey,
				projectName: basename(targetCwd),
				branchName: activeRt?.branchName ?? undefined,
				workspaceRoot: targetCwd,
				isCompanion,
			});
		} catch {
			// Episode watermark must never block agent lifecycle.
		}
	};

	pi.on("session_start", async (event, ctx) => {
		stopRuntimeMailboxWatch();
		lastUnplannedHintVersion = -3;
		lastDeepFocusHintVersion = -3;
		activeWorkstreamId = resolveSessionWorkstream(ctx.sessionManager.getBranch());
		const provisionalPolicy = runtimeSessionInheritancePolicy(
			ctx.sessionManager.getBranch(),
			null,
			null,
			requestedInitialSessionMode ?? "project",
		) as SessionInheritancePolicy;
		// Resolve the requested role before touching Runtime. An initialization
		// failure must never promote an Analysis Session through the default.
		setSessionMode(provisionalPolicy, runtimeSessionProjectContext(ctx.sessionManager.getBranch(), provisionalPolicy) as ProjectContextMode);
		const activeRuntime = await getRuntime(ctx, {
			claim: provisionalPolicy === "project",
			onlyIfUnattached: true,
			eventReason: event.reason,
		});
		let snapshot = await readRuntimeSnapshot(activeRuntime);
		if (requestedInitialSessionMode === "analysis") {
			pi.appendEntry(RUNTIME_SESSION_POLICY_ENTRY_KIND, {
				policy: "analysis",
				projectContext: "project",
				reason: "pi --analysis",
				projectKey: activeRuntime.projectKey,
			});
			setSessionMode("analysis");
			requestedInitialSessionMode = undefined;
		} else {
			const policy = runtimeSessionInheritancePolicy(
				ctx.sessionManager.getBranch(),
				snapshot,
				ctx.sessionManager.getSessionId(),
			) as SessionInheritancePolicy;
			setSessionMode(policy, runtimeSessionProjectContext(ctx.sessionManager.getBranch(), policy) as ProjectContextMode);
		}
		persistedProjectView = isProjectAwareSession()
			? latestProjectViewReceipt(ctx.sessionManager.getBranch())
			: undefined;
		let view: Awaited<ReturnType<typeof refreshProjectView>>["view"] | null = null;
		resetSupersededMessageIds();
		materializedMessages.clear();
		if (event.reason === "new") {
			const currentSessionId = ctx.sessionManager.getSessionId();
			const pendingInheritance = [...(snapshot.pendingInheritanceRequests ?? [])].reverse().find((request) => {
				if (event.previousSessionFile && request.fromSessionFile) return event.previousSessionFile === request.fromSessionFile;
				return !event.previousSessionFile && !request.fromSessionFile && request.fromSessionId !== currentSessionId;
			});
			if (pendingInheritance) {
				setSessionMode(pendingInheritance.policy as SessionInheritancePolicy);
				await settleRuntimeSessionInheritance(activeRuntime, pendingInheritance.id, "applied", {
					toSessionId: currentSessionId,
					toSessionFile: ctx.sessionManager.getSessionFile(),
				});
				snapshot = await readRuntimeSnapshot(activeRuntime);
			}
			if (isProjectAwareSession()) {
				const refreshed = await refreshProjectView(ctx, snapshot);
				snapshot = refreshed.snapshot;
				view = refreshed.view;
			} else {
				projectViewHash = "";
				projectViewSnapshotHash = projectViewRefreshFingerprint(snapshot);
				projectViewDirty = false;
			}
			const pendingRotation = [...(snapshot.pendingRotations ?? [])].reverse().find((rotation) => {
				if (rotation.fromSessionId === currentSessionId) return false;
				if (event.previousSessionFile && rotation.fromSessionFile) {
					return event.previousSessionFile === rotation.fromSessionFile;
				}
				return !event.previousSessionFile || !rotation.fromSessionFile;
			});
			if (pendingRotation && view) {
				await settleRuntimeSessionRotation(activeRuntime, pendingRotation.id, "completed", {
					toSessionId: currentSessionId,
					toSessionFile: ctx.sessionManager.getSessionFile(),
					projectRevision: snapshot.revision,
					projectViewFingerprint: projectViewHash,
					projectViewFreshness: view.freshness,
				});
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Runtime rotation ${pendingRotation.id} completed. ProjectView r${snapshot.revision} (${view.freshness}) is ready in the new Session.`,
						"info",
					);
				}
			}
		} else if (isProjectAwareSession()) {
			const refreshed = await refreshProjectView(ctx, snapshot);
			snapshot = refreshed.snapshot;
			view = refreshed.view;
		} else {
			projectViewHash = "";
			projectViewSnapshotHash = projectViewRefreshFingerprint(snapshot);
			projectViewDirty = false;
		}
		syncSupersededMessageIds(activeRuntime, snapshot);
		if (sessionInheritancePolicy === "analysis") {
			const sessionId = ctx.sessionManager.getSessionId();
			if (await isRuntimeActorAttached(activeRuntime, RESEARCH_LEADER_ACTOR_ID, sessionId)) {
				await detachRuntimeActor(activeRuntime, RESEARCH_LEADER_ACTOR_ID, sessionId, localAttachmentEpoch);
				localAttachmentEpoch = undefined;
			}
			await emitLeaderAttachmentChanged({ type: "detached", runtime: activeRuntime, sessionId });
			await ensureAnalysisSessionActor(activeRuntime, ctx);
		} else if (sessionInheritancePolicy === "project") {
			const sessionId = ctx.sessionManager.getSessionId();
			if (await isRuntimeActorAttached(activeRuntime, RESEARCH_LEADER_ACTOR_ID, sessionId)) {
				startRuntimeMailboxWatch(activeRuntime, ctx);
				// Discover public identities only after this Session owns the Leader role.
				const twin = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: ctx.cwd });
				if (twin?.canRecall && !twin.isCompanion && twin.settings.recall.includePortfolioRadar) {
					void projectDirectory(twin.paths).catch(() => {});
				}
				await emitLeaderAttachmentChanged({
					type: "attached",
					runtime: activeRuntime,
					sessionId,
					attachmentEpoch: localAttachmentEpoch,
					ctx,
				});
			}
			// Startup background injection marks a receipt delivered without a
			// model turn. Leave queued watch results for the first idle scan.
			const scheduledWake = snapshot.messages.some(message => message.status === "queued" &&
				message.to === RESEARCH_LEADER_ACTOR_ID && message.from === "run-supervisor" &&
				message.type === "result" && message.metadata?.watchId);
			if (!scheduledWake) {
				await deliverLeaderMailbox(activeRuntime, ctx, {
					snapshot,
					triggerTurn: false,
					deferWhenBusy: true,
					wakeOnly: false,
					framingMode: "background",
				});
			}
		} else {
			await emitLeaderAttachmentChanged({
				type: "detached",
				runtime: activeRuntime,
				sessionId: ctx.sessionManager.getSessionId(),
			});
			if (ctx.hasUI) {
				ctx.ui.notify("Clean Runtime Session: ProjectView and mailbox injection are paused. Use /runtime inherit to restore them.", "info");
			}
		}
		await refreshStatus(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		stopRuntimeMailboxWatch();
		stopDockWatches?.();
		stopDockWatches = undefined;
		runtimeDockTui = undefined;
		runtimeDockComponent = undefined;
		const shutdownRuntime = runtime;
		const shutdownSessionId = localSessionId ?? ctx?.sessionManager?.getSessionId?.();
		await tapEpisodeWatermark(ctx, shutdownRuntime);
		if (!shutdownRuntime || !shutdownSessionId) {
			if (shutdownSessionId) await emitLeaderAttachmentChanged({ type: "detached", runtime: shutdownRuntime, sessionId: shutdownSessionId });
			return;
		}
		if (activeActivationId) {
			await settleRuntimeActorActivation(shutdownRuntime, activeActivationId, { reason: "session shutdown" });
			activeActivationId = undefined;
		}
		await detachRuntimeActor(shutdownRuntime, RESEARCH_LEADER_ACTOR_ID, shutdownSessionId, localAttachmentEpoch);
		await emitLeaderAttachmentChanged({ type: "detached", runtime: shutdownRuntime, sessionId: shutdownSessionId });
		if (ctx.hasUI) {
			ctx.ui.setStatus("research_runtime", undefined);
			if (typeof ctx.ui.setWidget === "function") ctx.ui.setWidget(RUNTIME_DOCK_KEY, undefined);
		}
		runtime = undefined;
		runtimeInputCwd = undefined;
		localSessionId = undefined;
		localAttachmentEpoch = undefined;
		resetSupersededMessageIds();
		materializedMessages.clear();
		projectViewSnapshotHash = "";
		projectViewDirty = true;
		persistedProjectView = undefined;
		latestProjectView = undefined;
		latestSubagentJobs.clear();
		toolExecutionInputs.clear();
		lastUnplannedHintVersion = -3;
		lastDeepFocusHintVersion = -3;
		activeWorkstreamId = DEFAULT_WORKSTREAM_ID;
		setSessionMode("project");
	});

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return;
		cancelPostSettleWake();
		lastUserPrompt = event.text.trim();
		if (/^\/runtime\s+analysis(?:\s|$)/.test(event.text.trim())) return;
		try {
			const { runtime: activeRuntime, snapshot } = await getRuntimeWithSnapshot(ctx, { claim: sessionInheritancePolicy === "project" });
			attachmentLossNotified = false;
			if (isAnalysisSession()) {
				if (isProjectAwareSession()) {
					projectViewDirty = true;
				}
			} else if (sessionInheritancePolicy === "project") {
				startRuntimeMailboxWatch(activeRuntime, ctx);
				const delivery = await deliverLeaderMailbox(activeRuntime, ctx, {
					snapshot,
					triggerTurn: false,
					deferWhenBusy: true,
					wakeOnly: false,
					framingMode: "background",
				});
				if (delivery.deliveredCount > 0 || delivery.supersededCount > 0) {
					projectViewDirty = true;
				}
			}
		} catch (error) {
			if (!(error instanceof RuntimeLeaderBusyError)) throw error;
			if (ctx.hasUI) {
				ctx.ui.setEditorText(event.text);
				ctx.ui.notify(error.message, "warning");
			}
			return { action: "handled" as const };
		}
	});

	pi.on("session_before_switch", () => {
		cancelPostSettleWake();
	});

	pi.on("session_tree", (_event, ctx) => {
		cancelPostSettleWake();
		activeWorkstreamId = resolveSessionWorkstream(ctx.sessionManager.getBranch());
		persistedProjectView = isProjectAwareSession() ? latestProjectViewReceipt(ctx.sessionManager.getBranch()) : undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const isCompanion = isCompanionWorkspace(ctx.cwd);
		// Pi projects forced prompts after context_with_system. Keep delegation
		// guidance (or companion role prompt) when the project boundary supplies one.
		const forced = event.systemPromptOptions?.forceSystemPrompt;
		if (typeof forced === "string") {
			if (isCompanion) {
				event.systemPromptOptions.forceSystemPrompt = `${forced}\n\n${companionSystemBlock(ctx.cwd)}`;
			} else if (usesLeaderDelegation()) {
				event.systemPromptOptions.forceSystemPrompt = `${forced}\n\n${leaderDelegationPrompt(ctx)}`;
			}
		}
		if (isCompanion) return;
		if (!isProjectAwareSession()) return;
		const entries = ctx.sessionManager.getBranch();
		const storedSnapshot = latestProjectViewReceipt(entries);
		const lastReply = entries.findLast((e:any) => e.message?.role==="assistant" && Array.isArray(e.message.content) && e.message.content.some((b:any)=>b.type==="text"&&b.text.trim()));
		rememberDiscussion = lastReply ? `${ctx.sessionManager.getSessionId()}/${lastReply.id}` : "";
		if (storedSnapshot) {
			persistedProjectView = storedSnapshot;
			if(isAnalysisSession())return;
			const {runtime:scope,snapshot} = await getRuntimeWithSnapshot(ctx);
			const changes=visibleFrontierEvents(snapshot,scope);
			const cursor=entries.findLast((e:any)=>Number.isInteger(e.details?.frontierVersion ?? e.message?.details?.frontierVersion)) as any;
			frontierCursor=cursor?.details?.frontierVersion ?? cursor?.message?.details?.frontierVersion ?? storedSnapshot.frontierVersion ?? 0;
			if(changes.length>frontierCursor) {
				const watches = await readScopedWatches(scope).catch(() => []);
				const delta=frontierDelta(buildFrontier(snapshot,scope,{watches}),frontierCursor);
				frontierCursor=changes.length;
				if(delta)return {message:{customType:"research-frontier-update",display:false,content:"Research context only. No new authorization.\n"+delta,details:{frontierVersion:frontierCursor}}};
			}
			return;
		}
		const { snapshot } = await getRuntimeWithSnapshot(ctx);
		if (!isAnalysisSession() && !runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, ctx.sessionManager.getSessionId())) return;
		const anchor = await readProjectAnchor(ctx.cwd);
		if (
			projectViewDirty
			|| projectViewRefreshFingerprint(snapshot) !== projectViewSnapshotHash
			|| (anchor?.fingerprint ?? null) !== (latestProjectView?.anchor?.fingerprint ?? null)
		) {
			await refreshProjectView(ctx, snapshot, anchor);
		}
		const { content, ...details } = await ensureProjectSnapshot(ctx);
		frontierCursor=details.frontierVersion ?? 0;
		return {
			message: {
				customType: PROJECT_VIEW_KIND,
				content,
				display: false,
				details,
			},
		};
	});

	pi.on("agent_start", async (_event, ctx) => {
		cancelPostSettleWake();
		projectWorkThisRun = false;
		sawExperimentDispatch=false;
		proposalsThisTurn=false;
		unplannedDesigns.clear();
		unlinkedInspections.clear();
		projectToolsThisRun.clear();
		if (isAnalysisSession()) return;
		const activeRuntime = await getRuntime(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const attachment = runtimeActorAttachment(await readRuntimeSnapshot(activeRuntime), RESEARCH_LEADER_ACTOR_ID, sessionId);
		if (!attachment) {
			ctx.abort();
			if (ctx.hasUI) ctx.ui.notify("This is no longer the Leader Session; the agent run was stopped before further model work.", "warning");
			return;
		}
		try {
			const activation = await startRuntimeActorActivation(activeRuntime, RESEARCH_LEADER_ACTOR_ID, {
				sessionId,
				attachmentEpoch: attachment.epoch,
			});
			activeActivationId = activation.id;
		} catch (error) {
			if (!(error instanceof RuntimeAttachmentChangedError)) throw error;
			ctx.abort();
			if (ctx.hasUI) ctx.ui.notify("Leader Session ownership changed while this run was starting; no model work was allowed to begin.", "warning");
		}
	});

	const consumeMaterializedMessages = async (ctx: ExtensionContext) => {
		if (!materializedMessages.size) return false;
		const activeRuntime = await getRuntime(ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const consumableIds = [...materializedMessages].flatMap(([messageId, materialized]) => {
			// Only keep a blocking request unconsumed when its backend supports
			// subagent action=respond (Codex or explicitly respondable). Non-respondable
			// asks (Pi/Antigravity) are consumed after the Leader sees them so they never
			// linger immortal in delivered state across epochs.
			const respondableAsk = isRespondableRuntimeAsk({
				type: materialized.type,
				from: materialized.from,
				metadata: {
					requestId: materialized.requestId,
					jobId: materialized.jobId,
					backend: materialized.backend,
					...(materialized.respondable !== undefined ? { respondable: materialized.respondable } : {}),
				},
			});
			return respondableAsk ? [] : [messageId];
		});
		if (consumableIds.length) {
			await consumeRuntimeMessagesForAttachment(activeRuntime, consumableIds, {
				sessionId,
				actorId: RESEARCH_LEADER_ACTOR_ID,
			});
			projectViewDirty = true;
		}
		materializedMessages.clear();
		return consumableIds.length > 0;
	};

	pi.on("agent_end", async (event, ctx) => {
		try {
			await consumeMaterializedMessages(ctx);
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`Could not settle delivered mailbox messages: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
		if (!runtime || !activeActivationId) return;
		const activationId = activeActivationId;
		try {
			if (isCompanionWorkspace(ctx.cwd)) {
				await commitTwinWorkspaceIfDirty(ctx.cwd, "Update twin memory from Companion Host");
			} else if (!isAnalysisSession() && projectWorkThisRun) {
				const summary = latestAssistantText(event.messages);
				if (summary) {
					const sessionId = ctx.sessionManager.getSessionId();
					const kind = handoffKind(projectToolsThisRun);
					const sourceRef = {
						sessionId,
						leafId: ctx.sessionManager.getLeafId?.() ?? null,
					};
					try {
						await recordRuntimeHandoff(runtime, {
							id: activationId,
							kind,
							task: lastUserPrompt,
							summary,
							sessionId,
							actorId: RESEARCH_LEADER_ACTOR_ID,
							toolNames: [...projectToolsThisRun],
							git: await getGitSnapshot(ctx.cwd),
							workstreamId: activeWorkstreamId,
							sourceRef,
						}, { excerpt: true });
						projectViewDirty = true;
					} catch {
						await recordRuntimeHandoff(runtime, {
							id: activationId,
							kind,
							task: excerptRuntimeBlock(lastUserPrompt, 400, { block: false }).text,
							summary: excerptRuntimeBlock(summary, 800).text,
							sessionId,
							actorId: RESEARCH_LEADER_ACTOR_ID,
							toolNames: [],
							git: null,
							workstreamId: activeWorkstreamId,
						}, { excerpt: true });
						projectViewDirty = true;
					}
				}
			}
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`Could not record ProjectView task handoff (retry failed): ${error instanceof Error ? error.message : String(error)}`, "warning");
		} finally {
			await tapEpisodeWatermark(ctx, runtime);
			await settleRuntimeActorActivation(runtime, activationId, { reason: "agent end" });
			activeActivationId = undefined;
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (ctx?.cwd && isCompanionWorkspace(ctx.cwd) && (event.toolName === "write" || event.toolName === "edit")) {
			const inputObj = (event.input ?? {}) as Record<string, unknown>;
			const target = String(inputObj.path ?? inputObj.file_path ?? "");
			const clean = target.replace(/^\/+/, "");
			if (
				/^(MIND\.md|THREADS\.md|notes\/|twin-settings\.json|routines\.json|signals\.jsonl|briefings\.jsonl)/i.test(clean) ||
				/(?:^|\/)(MIND\.md|THREADS\.md|notes\/[^/]+\.md|twin-settings\.json|routines\.json|signals\.jsonl|briefings\.jsonl)$/i.test(target)
			) {
				return {
					block: true,
					reason: "Companion Host cannot edit Vault files via raw write/edit. Use twin_patch_doc, twin_write_doc, twin_delete_note, twin_cards, twin_routines, or twin_settings.",
					terminate: false,
				};
			}
		}
		const reason = analysisSessionToolBlockReason(
			sessionInheritancePolicy,
			event.toolName,
			(event.input ?? {}) as Record<string, unknown>,
		);
		return reason ? { block: true, reason, terminate: false } : undefined;
	});

	// Nested codemode tools may discard their own output. Attach a bounded
	// delta to the outer result, never launch a follow-up just for bookkeeping.
	pi.on("tool_result",async (event,ctx)=>{
		if(isAnalysisSession()||!isProjectAwareSession()||isCompanionWorkspace(ctx.cwd))return;
		const input = event.input as any;
		if (event.toolName === "research_frontier" && !event.isError && ["plan", "revise"].includes(input?.action)) proposalsThisTurn = true;
		if (event.toolName === "subagent" && !event.isError) {
			if (input?.experiment) sawExperimentDispatch = true;
			else if (input?.action === "start" && input.mission && isReadOnlySubagent(input)) {
				unlinkedInspections.add(input.mission.trim().toLowerCase());
			}
		}
		if(event.parentToolCallId || !["codemode","research_frontier","record_experiment","subagent"].includes(event.toolName))return;
		const {runtime:scope,snapshot}=await getRuntimeWithSnapshot(ctx);
		const changes=visibleFrontierEvents(snapshot,scope);
		// Two independent code inspections can precede any formal experiment.
		// Surface a question once, even on an empty graph. Never infer decisions from jobs.
		const inspectionHint = !proposalsThisTurn && !sawExperimentDispatch && unlinkedInspections.size >= 2;
		if (changes.length <= frontierCursor && !inspectionHint) return;
		if (ctx.hasUI && changes.length > frontierCursor) await refreshDock(ctx, { snapshot }).catch(() => undefined);
		const watches = await readScopedWatches(scope).catch(() => []);
		const graph=buildFrontier(snapshot,scope,{watches});
		const text=event.content.filter(x=>x.type==="text").map(x=>x.text).join("\n");
		const lines=frontierDelta(graph,frontierCursor).split("\n").filter(line=>line&&!text.includes(line.split(" ")[0]));
		const newEvents = changes.slice(frontierCursor);
		for(const e of newEvents)if(e.kind==="probe"&&!e.probe.ref)unplannedDesigns.add(e.probe.probeRef);
		if (inspectionHint) {
			lines.push("You opened several read-only investigations. If they reflect distinct research questions, preserve the alternatives and their conditions with research_frontier(plan or revise) before answering. Skip routine checks, existing decisions and requests for discussion without recording. Do not infer findings from dispatch.");
			proposalsThisTurn = true;
		} else if(sawExperimentDispatch && !proposalsThisTurn && unplannedDesigns.size>=2){
			lines.push("Independent experiments were delegated without a shared plan. Check the preceding proposal"+(rememberDiscussion?" ("+rememberDiscussion+")":"")+" for conditional directions that have no job. If useful, preserve them with research_frontier; do not duplicate existing designs.");
			proposalsThisTurn=true;
			lastUnplannedHintVersion = graph.version;
		} else if (graph.version - lastUnplannedHintVersion >= 3) {
			const provHint = unplannedProvisionalHint(graph);
			if (provHint) {
				lines.push(provHint);
				lastUnplannedHintVersion = graph.version;
			}
		}
		if (graph.version - lastDeepFocusHintVersion >= 3 && newEvents.some((e) => e.kind === "probe" || e.kind === "evidence")) {
			const lastTarget = [...newEvents].reverse().find((e) => e.kind === "probe" || e.kind === "evidence");
			const targetRef = lastTarget?.kind === "probe" ? lastTarget.probe?.probeRef : lastTarget?.ref;
			const focusHint = deepFocusHint(graph, targetRef);
			if (focusHint) {
				lines.push(focusHint);
				lastDeepFocusHintVersion = graph.version;
			}
		}
		frontierCursor=changes.length;
		return {content:lines.length?[...event.content,{type:"text" as const,text:lines.join("\n")}]:event.content,
			details:{...(event.details as any),frontierVersion:frontierCursor}};
	});

	pi.on("tool_execution_start", (event) => {
		if (event.toolName === "subagent" || event.toolName === "research_frontier") {
			toolExecutionInputs.set(event.toolCallId, (event.args ?? {}) as Record<string, unknown>);
		}
	});

	pi.on("tool_execution_end", (event) => {
		const input = toolExecutionInputs.get(event.toolCallId) ?? {};
		toolExecutionInputs.delete(event.toolCallId);
		// Refresh the inspectable live view; model-visible progress travels through
		// ordinary tool results without rewriting the fixed project snapshot.
		if (isAnalysisSession() && event.toolName === "bash") return;
		if (projectViewToolMutates(event.toolName, input)) {
			projectViewDirty = true;
			const codexStatus = event.toolName === "subagent" ? String(event.result?.details?.status ?? "") : "";
			const codexTurnSettled = !codexStatus || ["completed", "failed", "cancelled", "outcome_unknown"].includes(codexStatus);
			if (!event.isError && codexTurnSettled) {
				projectWorkThisRun = true;
				projectToolsThisRun.add(event.toolName);
			}
		}
	});

	pi.on("context", async (event, ctx) => {
		const { runtime: activeRuntime, snapshot } = await getRuntimeWithSnapshot(ctx);
		syncSupersededMessageIds(activeRuntime, snapshot);
		const sessionId = ctx.sessionManager.getSessionId();
		if (!isAnalysisSession() && !runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId)) {
			ctx.abort();
			if (ctx.hasUI && !attachmentLossNotified) {
				attachmentLossNotified = true;
				ctx.ui.notify("Leader Session ownership moved to another Session; this run stopped at the next model boundary.", "warning");
			}
			return { messages: event.messages };
		}
		if (!isProjectAwareSession()) {
			const cleanMessages = event.messages.filter((message) =>
				message.customType !== PROJECT_VIEW_KIND
				&& message.customType !== PROJECT_VIEW_DELTA_KIND
					&& message.customType !== "research-frontier-update"
				&& message.customType !== RUNTIME_MESSAGE_KIND,
			);
			return { messages: projectResearchContextMessages(cleanMessages) };
		}
		const hasRuntimeMessages = event.messages.some(
			(message) => message.role === "custom" && message.customType === RUNTIME_MESSAGE_KIND,
		);
		let messages = event.messages;
		if (hasRuntimeMessages) {
			if (isAnalysisSession()) {
				messages = event.messages.filter(
					(message) => !(message.role === "custom" && message.customType === RUNTIME_MESSAGE_KIND),
				);
			} else {
				const neededIds = new Set<string>();
				for (const message of event.messages) {
					if (message.role !== "custom" || message.customType !== RUNTIME_MESSAGE_KIND) continue;
					if (message.details?.messageId) neededIds.add(String(message.details.messageId));
					if (Array.isArray(message.details?.messageIds)) {
						for (const id of message.details.messageIds) if (id) neededIds.add(String(id));
					}
				}
				if (neededIds.size > 0) {
					const runtimeMessagesById = new Map<string, RuntimeMessage>();
					for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
						const candidate = snapshot.messages[index];
						if (neededIds.has(candidate.id)) {
							runtimeMessagesById.set(candidate.id, candidate);
							if (runtimeMessagesById.size === neededIds.size) break;
						}
					}
					for (const message of event.messages) {
						if (message.role !== "custom" || message.customType !== RUNTIME_MESSAGE_KIND) continue;
						const messageIds = [
							...(message.details?.messageId ? [String(message.details.messageId)] : []),
							...(Array.isArray(message.details?.messageIds) ? message.details.messageIds.map(String) : []),
						].filter(Boolean);
						if (!messageIds.length) continue;
						const attachmentEpoch = String(message.details?.attachmentEpoch ?? "") || null;
						for (const messageId of messageIds) {
							const runtimeMessage = runtimeMessagesById.get(messageId);
							if (runtimeMessage?.status === "queued" || runtimeMessage?.status === "delivered") {
								materializedMessages.set(messageId, {
									attachmentEpoch,
									requestId: String(runtimeMessage.metadata?.requestId ?? (messageIds.length === 1 ? message.details?.requestId : "") ?? "") || null,
									type: String(runtimeMessage.type ?? (messageIds.length === 1 ? message.details?.type : "") ?? "") || null,
									from: String(runtimeMessage.from ?? (messageIds.length === 1 ? message.details?.from : "") ?? "") || null,
									jobId: String(runtimeMessage.metadata?.jobId ?? (messageIds.length === 1 ? message.details?.jobId : "") ?? "") || null,
									backend: String(runtimeMessage.metadata?.backend ?? (messageIds.length === 1 ? message.details?.backend : "") ?? "") || null,
									respondable: typeof runtimeMessage.metadata?.respondable === "boolean"
										? runtimeMessage.metadata.respondable
										: (messageIds.length === 1 && typeof message.details?.respondable === "boolean" ? message.details.respondable : undefined),
								});
							}
						}
					}
					messages = sanitizeRuntimeContextMessages(event.messages, snapshot, runtimeMessagesById);
				}
			}
		}
		if (isCompanionWorkspace(ctx.cwd)) {
			return { messages: projectResearchContextMessages(messages) };
		}
		const snapshotContent = (await ensureProjectSnapshot(ctx)).content;
		return {
			messages: materializeProjectViewContext(
				projectResearchContextMessages(messages),
				snapshotContent,
			),
		};
	});

	pi.on("context_with_system", (event, ctx) => {
		const isCompanion = isCompanionWorkspace(ctx.cwd);
		if (!isCompanion && !usesLeaderDelegation()) return;
		const index = event.messages.findLastIndex((message) => message.role === "system");
		const message = event.messages[index];
		if (message?.role !== "system") return;
		if (isCompanion) {
			return {
				messages: event.messages.with(index, {
					...message,
					sections: { ...message.sections, researchPiCompanionHost: companionSystemBlock(ctx.cwd) },
				}),
			};
		}
		return {
			messages: event.messages.with(index, {
				...message,
				sections: { ...message.sections, researchPiLeaderDelegation: leaderDelegationPrompt(ctx) },
			}),
		};
	});

	pi.on("session_compact_failed", () => runtimeMailboxWatcher.wake());

	pi.on("session_compact", async (event, ctx) => {
		// Pi is still compacting here; watcher retries once it becomes idle.
		runtimeMailboxWatcher.wake();
		// A completed local compact is an intentional prefix boundary, even when
		// Analysis compaction cannot write the shared scientific Project State.
		persistedProjectView = undefined;
		if (sessionInheritancePolicy === "clean") {
			if (ctx.hasUI) ctx.ui.notify("Clean Session compaction remains session-local and did not replace Project State.", "info");
			return;
		}
		if (sessionInheritancePolicy === "analysis") {
			if (isProjectAwareSession()) {
				const activeRuntimeForRecall = await getRuntime(ctx);
				const { view } = await refreshProjectView(ctx);
				const ambientRecall = await computeInitialAmbientRecall(activeRuntimeForRecall, ctx, view);
				persistedProjectView = projectViewReceipt(view, "analysis", ambientRecall);
				pi.appendEntry(PROJECT_VIEW_KIND, persistedProjectView);
			}
			if (ctx.hasUI) ctx.ui.notify("Analysis Session compaction remains local and did not replace Project State.", "info");
			return;
		}
		const activeRuntime = await getRuntime(ctx, { claim: true });
		const sessionId = ctx.sessionManager.getSessionId();
		const attachment = runtimeActorAttachment(await readRuntimeSnapshot(activeRuntime), RESEARCH_LEADER_ACTOR_ID, sessionId);
		if (!attachment?.epoch) {
			if (ctx.hasUI) ctx.ui.notify("Research compact remained Session-local because Leader ownership changed before Project State commit.", "warning");
			return;
		}
		const targetWorkstreamId = normalizeWorkstreamId(event.compactionEntry?.details?.workstreamId ?? activeWorkstreamId);
		if (targetWorkstreamId !== DEFAULT_WORKSTREAM_ID) {
			try {
				const wsResult = await commitWorkstreamMemory(activeRuntime, {
					workstreamId: targetWorkstreamId,
					compactionEntry: event.compactionEntry,
					sessionId,
					attachmentEpoch: attachment.epoch,
					git: await getGitSnapshot(ctx.cwd),
				});
				if (wsResult?.status === "conflict" && ctx.hasUI) {
					ctx.ui.notify(
						`Workstream "${targetWorkstreamId}" compact preserved as Session history but conflicted with Project revision ${wsResult.revision}.`,
						"warning",
					);
				}
			} catch (error) {
				if (error instanceof RuntimeAttachmentChangedError) {
					if (ctx.hasUI) ctx.ui.notify("Workstream compact remained Session-local because Leader ownership changed during memory commit.", "warning");
				} else {
					throw error;
				}
			}
		} else {
			const result = await commitProjectState(activeRuntime, {
				compactionEntry: event.compactionEntry,
				sessionId,
				attachmentEpoch: attachment.epoch,
				appendRuntimeEvent,
				appendRuntimeEventAtRevision,
				readRuntimeSnapshot,
				git: await getGitSnapshot(ctx.cwd),
			});
			if (result?.status === "conflict" && ctx.hasUI) {
				ctx.ui.notify(
					`Research compact preserved as Session history but did not replace Project State: it was based on an older Project revision (${result.revision} is current).`,
					"warning",
				);
			}
			if (result?.status === "stale_attachment" && ctx.hasUI) {
				ctx.ui.notify("Research compact remained Session-local because Leader ownership changed during Project State commit.", "warning");
			}
		}
		const { view } = await refreshProjectView(ctx);
		const ambientRecall = await computeInitialAmbientRecall(activeRuntime, ctx, view);
		persistedProjectView = projectViewReceipt(view, "leader", ambientRecall);
		pi.appendEntry(PROJECT_VIEW_KIND, persistedProjectView);
		try {
			const policy = resolveTwinProjectPolicy(HARNESS_ROOT, { cwd: activeRuntime.workspaceRoot || ctx.cwd });
			if (policy?.canCapture) {
				await captureFrontierChange(policy.root, {
					projectKey: activeRuntime.projectKey,
					branchId: activeRuntime.branchId,
					projectName: basename(activeRuntime.workspaceRoot || ctx.cwd),
					branchName: activeRuntime.branchName ?? undefined,
					workspaceRoot: activeRuntime.workspaceRoot || ctx.cwd,
					state: view.state,
				});
				await evaluateTwinStaleness(policy.root, {
					eventKind: "frontier",
					projectKey: activeRuntime.projectKey,
					projectName: basename(activeRuntime.workspaceRoot || ctx.cwd),
					text: `${view.state?.researchQuestion ?? ""} ${view.state?.currentClaim ?? ""} ${(view.state?.openBottlenecks ?? []).join(" ")}`,
					ref: `frontier:${activeRuntime.projectKey}:${activeRuntime.branchId}`,
				});
			}
		} catch {
			// Twin capture must never break session compaction.
		}
		await refreshStatus(ctx);
	});

	pi.on("agent_settled", async (_event, ctx) => {
		let activeRuntime: RuntimeContext | undefined;
		let runtimeChanged = await consumeMaterializedMessages(ctx);
		let deferredOtherWorkstreamCount = 0;
		if (sessionInheritancePolicy === "project") {
			activeRuntime ??= await getRuntime(ctx);
			const debounceMs = postSettleWakeDebounceMs();
			if (debounceMs === 0) {
				const delivered = await drainLeaderMailboxIfAttached(activeRuntime, ctx, {
					triggerTurn: true,
					deferWhenBusy: true,
					wakeOnly: true,
				});
				if (delivered?.delivered || delivered?.cleaned) runtimeChanged = true;
				deferredOtherWorkstreamCount = delivered?.deferredOtherWorkstreamCount ?? 0;
			} else {
				const snapshot = await readRuntimeSnapshot(activeRuntime);
				deferredOtherWorkstreamCount = deferredOtherWorkstreamCountForSnapshot(snapshot, ctx.sessionManager.getSessionId());
				cancelPostSettleWake();
				const expectedNonce = postSettleWakeNonce;
				const expectedRuntime = activeRuntime;
				postSettleWakeTimer = setTimeout(() => {
					postSettleWakeTimer = null;
					void (async () => {
						if (expectedNonce !== postSettleWakeNonce) return;
						if (sessionInheritancePolicy !== "project" || runtime !== expectedRuntime) return;
						if (!ctx.isIdle() || ctxHasPendingMessages(ctx) || editorHasDraft(ctx) || runtimeCompactionReserved(ctx)) {
							runtimeMailboxWatcher.wake();
							return;
						}
						const delivered = await drainLeaderMailboxIfAttached(expectedRuntime, ctx, {
							triggerTurn: true,
							deferWhenBusy: true,
							wakeOnly: true,
						});
						if (expectedNonce !== postSettleWakeNonce) return;
						if (delivered?.delivered || delivered?.cleaned) {
							projectViewDirty = true;
							await refreshStatus(ctx);
						} else if ((delivered?.deferredOtherWorkstreamCount ?? 0) > 0) {
							await refreshStatus(ctx);
						}
					})().catch((error) => {
						if (ctx.hasUI) ctx.ui.notify(`Runtime mailbox wake failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
					});
				}, debounceMs);
				postSettleWakeTimer.unref?.();
			}
		}
		if (runtimeChanged) {
			projectViewDirty = true;
			await refreshStatus(ctx);
		} else if (deferredOtherWorkstreamCount > 0) {
			await refreshStatus(ctx);
		}
	});

	const queueAnalysisForLeader = async (body: string, ctx: ExtensionContext) => {
		if (!isAnalysisSession()) throw new Error("This command is available only in an Analysis Session.");
		const activeRuntime = await getRuntime(ctx);
		const actorId = await ensureAnalysisSessionActor(activeRuntime, ctx);
		const sessionId = ctx.sessionManager.getSessionId();
		const handoff = normalizeCodexAnalysisHandoff(body);
		const message = await createRuntimeMessage(activeRuntime, {
			type: "notify",
			from: actorId,
			to: RESEARCH_LEADER_ACTOR_ID,
			body: handoff,
			metadata: { kind: "analysis_handoff", sourceSessionId: sessionId },
		});
		await refreshStatus(ctx);
		return message;
	};

	pi.registerTool({
		name: "analysis_send_to_leader",
		label: "Send Analysis to Leader",
		description: "Send an analysis or recommendation from this read-only Analysis Session to the durable mailbox of the current Leader Session. This does not update Project State or count as evidence.",
		promptSnippet: "Send an analysis to the working Leader without changing Project State",
		promptGuidelines: [
			"Use only when the user wants the working Leader to receive a useful synthesis, competing explanation, question, or recommendation.",
			"Separate observations already present in ProjectView from your new interpretation. The message is a proposal, not experimental evidence.",
		],
		parameters: Type.Object({
			message: Type.String({
				minLength: 1,
				maxLength: CODEX_ANALYSIS_HANDOFF_MAX_CHARS,
				description: "Lead with the judgment. Include the evidence, reasoning, uncertainties and next steps in as much detail as the decision needs. Do not copy the discussion transcript.",
			}),
		}),
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const message = await queueAnalysisForLeader(params.message, ctx);
				return {
					content: [{ type: "text", text: `Queued ${message.id} for the Leader Session. It remains a proposal until the Leader or user promotes it into Project State.` }],
					details: { messageId: message.id, status: message.status },
				};
			} catch (error) {
				return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
			}
		},
	});


	registerResearchRuntimeCommands(pi, {
		state: {
			get activeWorkstreamId() { return activeWorkstreamId; },
			set activeWorkstreamId(v) { activeWorkstreamId = v; },
			get attachmentLossNotified() { return attachmentLossNotified; },
			set attachmentLossNotified(v) { attachmentLossNotified = v; },
			get latestProjectView() { return latestProjectView; },
			set latestProjectView(v) { latestProjectView = v; },
			get localAttachmentEpoch() { return localAttachmentEpoch; },
			set localAttachmentEpoch(v) { localAttachmentEpoch = v; },
			get persistedProjectView() { return persistedProjectView; },
			set persistedProjectView(v) { persistedProjectView = v; },
			get projectContextMode() { return projectContextMode; },
			set projectContextMode(v) { projectContextMode = v; },
			get projectViewHash() { return projectViewHash; },
			set projectViewHash(v) { projectViewHash = v; },
			get sessionInheritancePolicy() { return sessionInheritancePolicy; },
			set sessionInheritancePolicy(v) { sessionInheritancePolicy = v; },
		},
		deliverLeaderMailbox,
		dispatchMessage,
		displayOperationalCard,
		emitLeaderAttachmentChanged,
		ensureAnalysisSessionActor,
		getRuntime,
		isAnalysisSession,
		queueAnalysisForLeader,
		refreshDock,
		refreshProjectView,
		refreshStatus,
		setSessionMode,
		showRuntimeBoard,
		startRuntimeMailboxWatch,
		stopRuntimeMailboxWatch,
		syncSupersededMessageIds,
	});
}
