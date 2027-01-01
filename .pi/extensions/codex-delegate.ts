import { buildFrontier, frontierSummary } from "../lib/research-frontier.mjs";
import { stat } from "node:fs/promises";
import { readResearchPiConfig, projectRunnerConfig } from "../lib/research-config.mjs";
import { resolveResearchPiPaths } from "../lib/runtime-paths.mjs";
import { join } from "node:path";
import { subagentBelongsToWorkspace } from "../lib/runtime-subagents.mjs";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatCodexPeerMessages, readCodexPeerMessages } from "../lib/codex-collaboration.mjs";
import { releaseCodexResources, settleCodexExternalRun } from "../lib/codex-resources.mjs";
import { DEFAULT_CODEX_JOB_ROOT, HARNESS_ROOT } from "../lib/codex-jobs.mjs";
import {
	cancelCodexJob,
	isCodexJobOwnerError,
	listCodexJobs,
	listCodexMissions,
	maintainCodexJobRetention,
	publicJobView,
	readCodexJob,
	reconcileCodexJobOutcome,
	respondToCodexJob,
	resumeCodexJob,
	startCodexJob,
	steerCodexJob,
	waitForCodexJob,
} from "../lib/codex-jobs.mjs";
import {
	getSubagentRuntimeAdapter,
	getHostCapabilityUiAdapter,
	getRuntimeUiAdapter,
	registerSubagentRuntimeAdapter,
} from "../lib/research-runtime-adapters.mjs";
import {
	createRuntimeHeartbeatClock,
	formatRuntimeHeartbeat,
	runtimeHeartbeatNeeded,
} from "../lib/runtime-dock-ui.mjs";
import {
	runtimeActorRetired,
	RESEARCH_LEADER_ACTOR_ID,
	RUNTIME_MESSAGE_KIND,
	assertRuntimeActorAttachment,
	acknowledgeDirectSubagentTerminalResult,
	codexActorId,
	consumeRuntimeMessagesForAttachment,
	readRuntimeSnapshot,
	reconcileSubagentRuntimeAsks,
	recordCodexRuntimeEvent,
	registerCodexRuntimeJob,
	resolveResearchRuntime,
	runtimeResearchTrack,
	runtimeMessageText,
	runtimeActorAttachment,
	runtimeSessionInheritancePolicy,
	settleRuntimeMessage,
	settleRuntimeMessages,
} from "../lib/research-runtime.mjs";
import { formatSubagentSessionJob } from "../lib/subagent-sessions.mjs";
import {
	SUBAGENT_RESULT_SECTIONS,
	subagentModelCard,
	subagentResultSection,
} from "../lib/subagent-message.mjs";
import { listRuntimeMissions, retireRuntimeSubagent, dispatchRuntimeSubagent, queueSubagentMessage, deliverSubagentMessage } from "../lib/runtime-subagents.mjs";
import { resolveSessionWorkstream } from "../lib/research-workstreams.mjs";

// A mailbox jobId identifies the turn observed by the sender, not necessarily
// the current turn of a durable Actor. Only follow actual continuation links.
export function selectCodexMailboxJob(jobs: any[], jobId?: string, requestId?: string) {
	if (!jobId) return jobs.at(-1);
	const target = jobs.find((job) => job.id === jobId);
	if (!target || requestId) return target;
	const byId = new Map(jobs.map((job) => [job.id, job]));
	const descendsFrom = (candidate: any) => {
		const seen = new Set();
		while (candidate && !seen.has(candidate.id)) {
			if (candidate.id === target.id) return true;
			seen.add(candidate.id);
			candidate = byId.get(candidate.continuationOf);
		}
		return false;
	};
	return [...jobs].reverse().find((job) =>
		job.actorId === target.actorId
		&& (job.researchTrackRef ?? "project:initial") === (target.researchTrackRef ?? "project:initial")
		&& descendsFrom(job)) ?? target;
}

const SUBAGENT_ROLES = ["advisor", "executor", "systems-optimizer", "environment", "general"] as const;
const SUBAGENT_BACKENDS = ["codex", "antigravity", "pi"] as const;

const ActionSchema = Type.Union(
	[
		Type.Literal("start"),
		Type.Literal("status"),
		Type.Literal("result"),
		Type.Literal("cancel"),
		Type.Literal("retire"),
		Type.Literal("resume"),
		Type.Literal("respond"),
		Type.Literal("steer"),
		Type.Literal("reconcile"),
		Type.Literal("missions"),
		Type.Literal("messages"),
		Type.Literal("settle_run"),
		Type.Literal("release_resources"),
	],
	{ description: "Start or manage one Runtime subagent Action. retire permanently ends a settled Actor participation while preserving history; cancel only stops a running turn" },
);

const BackendSchema = Type.Union(SUBAGENT_BACKENDS.map((backend) => Type.Literal(backend)), {
	description: "Runner integration. Omit to use the configured default for the selected role.",
});

const RoleSchema = Type.Union(SUBAGENT_ROLES.map((role) => Type.Literal(role)), {
	description: "advisor, executor, and systems-optimizer are Codex-first; environment is Antigravity-first; general is Pi-first",
});

const EffortSchema = Type.Union(
	[
		Type.Literal("none"),
		Type.Literal("minimal"),
		Type.Literal("low"),
		Type.Literal("medium"),
		Type.Literal("high"),
		Type.Literal("xhigh"),
		Type.Literal("max"),
		Type.Literal("ultra"),
	],
	{ description: "Runner thinking/reasoning effort; omit to use the selected role default" },
);

const ReuseSchema = Type.Union([Type.Literal("auto"), Type.Literal("never")], {
	description: "auto continues a named mission in its current workspace, role and research route; never starts a fresh Actor/context. The Leader decides whether tasks belong together.",
});

const ResultSectionSchema = Type.Union(
	SUBAGENT_RESULT_SECTIONS.map((section) => Type.Literal(section)),
	{ description: "One result section to return. Omit it for the concise result card. Request only the section needed for the current decision." },
);

const ParamsSchema = Type.Object({
	action: ActionSchema,
	backend: Type.Optional(BackendSchema),
	role: Type.Optional(RoleSchema),
	task: Type.Optional(
		Type.String({
			description: "Bounded task for a new delegation. State the objective, scope, and decision criteria. Do not copy the main transcript. Required for action=start.",
			minLength: 1,
			maxLength: 6_000,
		}),
	),
	successCriteria: Type.Optional(
		Type.Array(Type.String({ maxLength: 600 }), {
			description: "Observable conditions Codex should satisfy before returning",
			maxItems: 12,
		}),
	),
	writeScope: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1_000 }), {
		minItems: 0,
		maxItems: 64,
		description: "Executor-owned literal files/directories relative to the workspace root, e.g. ['src/model', 'tests/model.test.ts']. Use [] (or readOnly:true) for a read-only probe with no write lock. Disjoint scopes allow concurrent executors; omission owns the entire workspace exclusively. No globs. This coordinates ownership, not OS permissions. Resume inherits the previous scope unless supplied.",
	})),
	readOnly: Type.Optional(Type.Boolean({
		description: "Run read-only with no workspace write lock (writeScope=[]). Access is fixed per worker. Resume inherits it. To switch access, start a new task.",
	})),
	waveId: Type.Optional(Type.String({
		maxLength: 80,
		description: "Optional comparison group. A label alone never delays results. Use a fresh ID per comparison.",
	})),
	waitForWave: Type.Optional(Type.Integer({
		minimum: 2,
		description: "Explicitly wait for N results. Only for a joint decision, use the same fresh waveId and total N on every background member. Normally omit for asynchronous delivery.",
	})),
	resourceClaims: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 240 }), {
		maxItems: 16,
		description: "Optional exclusive shared resource keys, e.g. ['gpu:server-a:0', 'run:server-a:/runs/ablation']. All dispatchers using this Research Pi state store must use the same exact keys. Conflicts return immediately. Resume inherits these; use [] for a monitoring-only continuation while an earlier external run still holds them. Not an OS or cluster lock.",
	})),
	experiment: Type.Optional(Type.Union([Type.Object({
		ref: Type.String({description:"Existing research_frontier question ID. Inherits question, test and constraints."}),
		budgetAndStop: Type.Optional(Type.String({maxLength:600})),
		distinguishingOutcomes: Type.Optional(Type.Array(Type.String({maxLength:600}), {maxItems:6})),
		validityChecks: Type.Optional(Type.Array(Type.String({maxLength:600}), {maxItems:6})),
	},{additionalProperties:false}), Type.Object({
		question: Type.String({ maxLength: 600 }),
		distinguishingOutcomes: Type.Array(Type.String({ maxLength: 600 }), { maxItems: 6 }),
		validityChecks: Type.Array(Type.String({ maxLength: 600 }), { maxItems: 6 }),
		budgetAndStop: Type.Optional(Type.String({ maxLength: 600 })),
	}, { description: "Only for an actual research experiment: a concise question, discriminating observations, minimum checks, and optional budget/stop condition. Guidance for the worker, not automatic external process cancellation; omit for ordinary code tasks." })])),
	runId: Type.Optional(Type.String({ description: "Research Pi run ID from a job's externalRuns; required for settle_run" })),
	context: Type.Optional(
		Type.String({
			description: "Only the research context needed for this task; do not copy the full Pi transcript",
			maxLength: 4_000,
		}),
	),
	mission: Type.Optional(
		Type.String({
			description: "Stable research subtask label used for deterministic Actor/thread reuse across Pi sessions in this exact workspace",
			minLength: 1,
			maxLength: 160,
		}),
	),
	reuse: Type.Optional(ReuseSchema),
	model: Type.Optional(
		Type.String({
			description: "Optional backend model override; omit to use the configured default for the selected role",
			minLength: 1,
		}),
	),
	thinking: Type.Optional(EffortSchema),
	serviceTier: Type.Optional(Type.Union([Type.Literal("inherit"), Type.Literal("standard"), Type.Literal("fast")], {
		description: "Optional speed override. Fast uses extra quota; enable only at the user's request. Omit to preserve the configured or resumed job's tier.",
	})),
	background: Type.Optional(
		Type.Boolean({
			description: "Return a job id without waiting for completion. Defaults to true for every role and backend, including resume. Set false only when this call should wait for the result.",
		}),
	),
	timeoutMinutes: Type.Optional(
		Type.Union([Type.Integer({ minimum: 1 }), Type.Null()], {
			description: "Optional wall-clock timeout. Omit or null for no harness timeout.",
		}),
	),
	jobId: Type.Optional(
		Type.String({
			description: "Existing job id for status, result, cancel, retire, resume, respond, steer, or reconcile",
		}),
	),
	resultSection: Type.Optional(ResultSectionSchema),
	followUp: Type.Optional(
		Type.String({
			description: "One follow-up instruction for action=resume. State only changed facts and the required action; the backend already has its earlier context.",
			minLength: 1,
			maxLength: 3_000,
		}),
	),
	requestId: Type.Optional(
		Type.String({ description: "Pending request id for action=respond", minLength: 1 }),
	),
	response: Type.Optional(
		Type.String({ description: "Concise plain-text answer for action=respond. State the decision and necessary reason. Never put credentials or secrets here.", minLength: 1, maxLength: 2_000 }),
	),
	answers: Type.Optional(
		// ACP's MCP bridge rejects patternProperties and otherwise omits this entire tool.
		Type.Unsafe<Record<string, string[]>>(Type.Object({}, {
			additionalProperties: Type.Array(Type.String({ maxLength: 1_000 }), { maxItems: 8 }),
			description: "Optional request_user_input answers keyed by question id",
		})),
	),
	message: Type.Optional(
		Type.String({ description: "One concise participant instruction for action=steer. State the changed fact or required action; do not copy context already owned by the job.", minLength: 1, maxLength: 2_000 }),
	),
	outcome: Type.Optional(
		Type.Union([Type.Literal("completed"), Type.Literal("failed"), Type.Literal("cancelled")], {
			description: "Observed terminal outcome for action=reconcile",
		}),
	),
	note: Type.Optional(
		Type.String({ description: "Evidence from inspecting Git and external run state; required for action=reconcile", minLength: 1, maxLength: 8000 }),
	),
});

function requireText(value: string | undefined, label: string): string {
	if (!value?.trim()) throw new Error(`${label} is required`);
	return value.trim();
}

type RunnerConfig = ReturnType<typeof readResearchPiConfig>;

// Read on dispatch: a sibling worktree may have changed the shared defaults
// since this Host started. Never export project overrides to process.env.
function dispatchConfig(projectDir: string) {
	const { configPath } = resolveResearchPiPaths({ harnessRoot: HARNESS_ROOT });
	return projectRunnerConfig(readResearchPiConfig(configPath), projectDir).config;
}

function configuredRunner(role: typeof SUBAGENT_ROLES[number], config?: RunnerConfig) {
	if (config) {
		const runner = config.subagents[role];
		return { ...runner, speed: runner.speed ?? "inherit" };
	}
	const prefix = `RESEARCH_PI_SUBAGENT_${role.toUpperCase().replaceAll("-", "_")}`;
	return {
		backend: String(process.env[`${prefix}_BACKEND`] ?? (role === "advisor" || role === "executor" || role === "systems-optimizer" ? "codex" : role === "environment" ? "antigravity" : "pi")),
		model: String(process.env[`${prefix}_MODEL`] ?? "inherit"),
		thinking: String(process.env[`${prefix}_THINKING`] ?? "inherit"),
		speed: String(process.env[`${prefix}_SPEED`] ?? "inherit"),
	};
}

export function resolveSubagentRunnerDefaults(role: typeof SUBAGENT_ROLES[number], backend: string, config?: RunnerConfig) {
	const configured = configuredRunner(role, config);
	if (configured.backend === backend) return configured;
	const canonicalRole = backend === "codex" ? (role === "advisor" ? "advisor" : "executor") : backend === "antigravity" ? "environment" : "general";
	const canonical = configuredRunner(canonicalRole, config);
	if (canonical.backend === backend) return canonical;
	if (backend === "codex") return { backend, model: "gpt-6.1-sol", thinking: "high", speed: "inherit" };
	if (backend === "antigravity") return { backend, model: "gemini-3.1-pro-high", thinking: "high", speed: "inherit" };
	return { backend: "pi", model: "inherit", thinking: "inherit", speed: "inherit" };
}

function inferBackend(jobId: string | undefined, requested: string | undefined, role: typeof SUBAGENT_ROLES[number], config?: RunnerConfig): string {
	if (requested) return requested;
	if (jobId?.startsWith("antigravity-")) return "antigravity";
	if (jobId?.startsWith("pi-")) return "pi";
	if (jobId?.startsWith("codex-")) return "codex";
	return configuredRunner(role, config).backend;
}

const ACTIVE_JOB_STATUSES = new Set(["starting", "running", "cancelling"]);

function jobActivityText(job: any): string {
	if (ACTIVE_JOB_STATUSES.has(job.status) && job.workerResponsive === false) return "worker heartbeat delayed; retaining the existing job";
	if (job.currentActivity?.summary) return `now: ${boundedProgress(job.currentActivity.summary)}`;
	if (job.lastActivity?.summary) return `last: ${boundedProgress(job.lastActivity.summary)}`;
	const progress = boundedProgress(job.progress);
	const completedLeaf = ACTIVE_JOB_STATUSES.has(job.status) && (
		/\s·\s(?:completed|failed)$/i.test(progress)
		|| /^(?:command|file changes)\s+(?:completed|failed):/i.test(progress)
	);
	return `${completedLeaf ? "last" : "phase"}: ${progress}`;
}

function externalRunSummary(job: ReturnType<typeof publicJobView>): string {
	const runs = job.externalRuns ?? [];
	if (!runs.length) return "";
	return `External runs (independent of worker completion; not scientific validity):\n${runs.map((run) => `- ${run.id} [${run.status}] ${run.target} external=${run.externalId} resources=${JSON.stringify(run.resources)}`).join("\n")}`;
}

export function formatCodexJob(job: ReturnType<typeof publicJobView>, resultSection?: string): string {
	return resultSection ? subagentResultSection(job, resultSection) : subagentModelCard(job);
}

export function codexRuntimeDeliveryDecision({ messageStatus, isIdle, editorHasDraft }: {
	messageStatus: string;
	isIdle: boolean;
	editorHasDraft: boolean;
}): "deliver" | "defer" | "handled" {
	if (messageStatus !== "queued") return "handled";
	return isIdle && !editorHasDraft ? "deliver" : "defer";
}

function inlineCode(value: unknown): string {
	return `\`${String(value ?? "").replaceAll("`", "'")}\``;
}

function resultList(value: unknown): string[] {
	return Array.isArray(value) ? value.map((item) => String(item ?? "").trim()).filter(Boolean) : [];
}

export function codexResultPreview(result: any, limit = 420): string {
	const text = String(result?.summary ?? result?.working_synthesis ?? result?.shared_understanding ?? "Codex returned no summary.").replace(/\s+/g, " ").trim();
	return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}

export function codexResultMarkdown(result: any): string {
	if (!result || typeof result !== "object") return "Codex returned no structured result.";
	const sections: string[] = [];
	const outcome = String(result.outcome ?? "").trim();
	if (outcome) sections.push(`## Result\n\n${outcome}`);
	const summary = String(result.summary ?? "").trim();
	if (summary) sections.push(`## Summary\n\n${summary}`);
	const sharedUnderstanding = String(result.shared_understanding ?? "").trim();
	if (sharedUnderstanding) sections.push(`## Shared understanding\n\n${sharedUnderstanding}`);

	const appendList = (title: string, values: unknown) => {
		const items = resultList(values);
		if (items.length) sections.push(`## ${title}\n\n${items.map((item) => `- ${item}`).join("\n")}`);
	};
	appendList("Points of agreement", result.points_of_agreement);
	appendList("Candidate explanations", result.candidate_explanations);
	appendList("Evidence", result.evidence);
	appendList("Questions to resolve", result.questions_to_resolve);
	appendList("Actions taken", result.actions_taken);

	const changedFiles = resultList(result.changed_files);
	if (changedFiles.length) sections.push(`## Changed files\n\n${changedFiles.map((path) => `- ${inlineCode(path)}`).join("\n")}`);

	if (Array.isArray(result.checks) && result.checks.length) {
		sections.push([
			"## Checks",
			"",
			...result.checks.map((check: any) => `- ${inlineCode(check?.command)} — ${String(check?.result ?? "").trim()}`),
		].join("\n"));
	}

	if (Array.isArray(result.external_effects) && result.external_effects.length) {
		sections.push([
			"## External effects",
			"",
			...result.external_effects.map((effect: any) => {
				const identity = [effect?.kind, effect?.target, effect?.identifier].filter(Boolean).join(" · ");
				const detail = String(effect?.detail ?? "").trim();
				return `- **${identity || "effect"}**${detail ? ` — ${detail}` : ""}`;
			}),
		].join("\n"));
	}

	appendList("Notes", [...new Set([...resultList(result.uncertainties), ...resultList(result.unverified_edge_cases_and_warnings)])]);
	appendList("Remaining delegated work", result.remaining_work);
	const workingSynthesis = String(result.working_synthesis ?? "").trim();
	if (workingSynthesis) sections.push(`## Working synthesis\n\n${workingSynthesis}`);
	const next = String(result.recommended_next_step ?? "").trim();
	if (next) sections.push(`## Recommended next step\n\n${next}`);
	const nextExchange = String(result.suggested_next_exchange ?? "").trim();
	if (nextExchange) sections.push(`## Suggested next exchange\n\n${nextExchange}`);
	return sections.join("\n\n") || "Codex returned an empty structured result.";
}

function codexResultCounts(result: any): string {
	return [
		resultList(result?.evidence).length ? `${result.evidence.length} evidence` : "",
		resultList(result?.candidate_explanations).length ? `${result.candidate_explanations.length} candidates` : "",
		resultList(result?.questions_to_resolve).length ? `${result.questions_to_resolve.length} questions` : "",
		Array.isArray(result?.checks) && result.checks.length ? `${result.checks.length} checks` : "",
		resultList(result?.changed_files).length ? `${result.changed_files.length} files` : "",
		resultList(result?.uncertainties).length ? `${result.uncertainties.length} uncertainties` : "",
		resultList(result?.remaining_work).length ? `${result.remaining_work.length} remaining` : "",
	].filter(Boolean).join(" · ");
}

function formatMissions(missions: Array<Record<string, any>>): string {
	if (missions.length === 0) return "No subagent missions exist in the current project workspace.";
	return [
		"Subagent Actor missions in the current project workspace:",
		...missions.map((mission) => {
			const label = mission.mission ?? "(unlabelled standalone jobs)";
			const backend = mission.backend ?? "codex";
			return `- ${label} · ${backend}/${mission.role ?? mission.mode} · ${mission.status} · track=${mission.researchTrackRef} · ${mission.latestJobId} · ${mission.jobCount} job${mission.jobCount === 1 ? "" : "s"}${mission.reusable ? " · resumable" : ""}`;
		}),
	].join("\n");
}

type CodexJobView = ReturnType<typeof publicJobView>;

const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled", "outcome_unknown"]);

type CodexRecoveryScope = {
	projectKey: string;
	branchId?: string | null;
	leaderActorId: string;
	leaderSessionId: string;
	branchEntryIds: Set<string>;
};

export function codexJobVisibleForRecovery(job: CodexJobView, scope: CodexRecoveryScope): boolean {
	if (job.leaderActorId) {
		return job.projectKey === scope.projectKey && (job.branchId ?? null) === (scope.branchId ?? null) && job.leaderActorId === scope.leaderActorId;
	}
	return job.leaderSessionId === scope.leaderSessionId
		&& Boolean(job.leaderBranchAnchorId && scope.branchEntryIds.has(job.leaderBranchAnchorId));
}

export function planCodexJobRecovery(job: CodexJobView, snapshot: any): { register: boolean; monitor: boolean } {
	const actorId = job.actorId ?? codexActorId(job);
	const actionId = job.actionId ?? `action:${job.id}`;
	const actor = (snapshot?.actors ?? []).find((candidate: any) => candidate.id === actorId);
	const action = (snapshot?.actions ?? []).find((candidate: any) =>
		candidate.id === actionId || candidate.externalId === job.id,
	);
	const terminalEventRecorded = TERMINAL_JOB_STATUSES.has(job.status) && (snapshot?.messages ?? []).some((message: any) =>
		message.type === "result"
		&& message.metadata?.jobId === job.id
		&& message.metadata?.status === job.status,
	);
	const register = !actor || !action || action.status !== job.status;
	const monitor = !TERMINAL_JOB_STATUSES.has(job.status)
		|| job.status === "outcome_unknown"
		|| (job.autoNotify !== false && !terminalEventRecorded);
	return { register, monitor };
}

function shortJobId(jobId: string): string {
	return jobId.slice(-8);
}

function boundedProgress(progress: string | null | undefined): string {
	const compact = String(progress ?? "waiting for progress").replace(/\s+/g, " ").trim();
	return compact.length <= 72 ? compact : `${compact.slice(0, 69)}...`;
}

async function leaderScope(ctx: ExtensionContext, options: { requireAttached?: boolean } = {}) {
	const runtime = await resolveResearchRuntime(ctx.cwd);
	const snapshot = await readRuntimeSnapshot(runtime);
	const track = runtimeResearchTrack(snapshot);
	const leaderSessionId = ctx.sessionManager.getSessionId();
	const branchEntries = ctx.sessionManager.getBranch?.() ?? [];
	const workstreamId = resolveSessionWorkstream(branchEntries);
	const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, leaderSessionId);
	if (options.requireAttached && !attachment) {
		throw new Error("This Pi Session is no longer the Leader Session; stop this run or explicitly take over before changing Codex work.");
	}
	return {
		runtime,
		snapshot,
		projectKey: runtime.projectKey,
		branchId: runtime.branchId,
		projectRevision: snapshot.revision,
		researchTrackRef: track.ref,
		researchTrackLabel: track.label,
		workstreamId,
		leaderActorId: RESEARCH_LEADER_ACTOR_ID,
		leaderSessionId,
		attachmentEpoch: attachment?.epoch ?? null,
		leaderBranchAnchorId: ctx.sessionManager.getLeafId(),
		branchEntryIds: new Set(branchEntries.map((entry) => entry.id)),
		inheritancePolicy: runtimeSessionInheritancePolicy(branchEntries, snapshot, leaderSessionId),
	};
}

async function withCurrentLeader<T>(
	scope: Awaited<ReturnType<typeof leaderScope>>,
	operation: () => Promise<T>,
): Promise<T> {
	await assertRuntimeActorAttachment(scope.runtime, RESEARCH_LEADER_ACTOR_ID, {
		sessionId: scope.leaderSessionId,
		attachmentEpoch: scope.attachmentEpoch,
	});
	return await operation();
}

function projectJobManagementScope(ctx: ExtensionContext, scope: Awaited<ReturnType<typeof leaderScope>>) {
	return {
		expectedCwd: ctx.cwd,
		expectedProjectKey: scope.projectKey,
		expectedResearchBranchId: scope.branchId,
		expectedLeaderActorId: scope.leaderActorId,
	};
}

async function jobManagementScope(ctx: ExtensionContext, jobId: string) {
	const scope = await leaderScope(ctx);
	const job = await readCodexJob(jobId, { expectedCwd: ctx.cwd, expectedResearchBranchId: scope.branchId, reconcile: false, includeResult: false });
	if (job.leaderActorId) return projectJobManagementScope(ctx, scope);
	return {
		expectedCwd: ctx.cwd,
		expectedLeaderSessionId: scope.leaderSessionId,
		expectedBranchEntryIds: scope.branchEntryIds,
	};
}

async function listOwnedCodexJobs(ctx: ExtensionContext) {
	const scope = await leaderScope(ctx);
	return await listCodexJobs({
		cwd: ctx.cwd,
		projectKey: scope.projectKey,
		branchId: scope.branchId,
		leaderActorId: scope.leaderActorId,
		includeLegacySession: {
			leaderSessionId: scope.leaderSessionId,
			branchEntryIds: scope.branchEntryIds,
		},
		includeResult: false,
	});
}

async function listRestorableCodexJobs(ctx: ExtensionContext) {
	const scope = await leaderScope(ctx);
	// Startup recovery indexes all project and legacy jobs owned by this Pi Session
	// in a single pass. Branch visibility is applied after reading so tree navigation
	// can switch legacy live monitors from memory without another directory scan.
	const jobs = await listCodexJobs({
		cwd: ctx.cwd,
		projectKey: scope.projectKey,
		branchId: scope.branchId,
		leaderActorId: scope.leaderActorId,
		includeLegacySession: {
			leaderSessionId: scope.leaderSessionId,
		},
	});
	return { scope, jobs };
}

async function listOwnedCodexMissions(ctx: ExtensionContext, existingScope?: Awaited<ReturnType<typeof leaderScope>>) {
	const scope = existingScope ?? await leaderScope(ctx);
	return await listCodexMissions({
		cwd: ctx.cwd,
		projectKey: scope.projectKey,
		branchId: scope.branchId,
		leaderActorId: scope.leaderActorId,
		includeLegacySession: {
			leaderSessionId: scope.leaderSessionId,
			branchEntryIds: scope.branchEntryIds,
		},
	});
}

async function listAllOwnedMissions(ctx: ExtensionContext, backendFilter?: string | null) {
	const scope = await leaderScope(ctx);
	const codexMissions = await listOwnedCodexMissions(ctx, scope);
	const processJobs = ["pi", "antigravity"].flatMap((candidate) => getSubagentRuntimeAdapter(candidate)?.list?.() ?? []);
	return listRuntimeMissions({
		runtime: scope.runtime,
		snapshot: scope.snapshot,
		codexMissions,
		processJobs,
		backend: backendFilter ?? null,
	});
}

export function formatCodexStatus(job: CodexJobView, activeCount = 1): string {
	const outcome = job.status === "completed" ? String(job.result?.outcome ?? "") : "";
	const semanticIncomplete = Boolean(outcome && outcome !== "succeeded");
	const icon = job.status === "completed" ? semanticIncomplete ? "!" : "✓" : job.status === "outcome_unknown" ? "!" : job.status === "failed" || job.status === "cancelled" ? "✗" : job.status === "input_required" ? "?" : "⚙";
	const count = activeCount > 1 && !TERMINAL_JOB_STATUSES.has(job.status) ? `${activeCount} running · ` : "";
	const mission = job.mission ? ` · ${boundedProgress(job.mission).slice(0, 36)}` : "";
	const parallel = Number(job.activeActivityCount ?? job.activeActivities?.length ?? 0);
	const activity = parallel > 1 ? `${parallel} parallel activities · /watch` : jobActivityText(job);
	return `${icon} Codex ${count}${(job as any).role ?? job.mode} ${shortJobId(job.id)}${mission} · ${job.model ?? "inherit"}/${(job as any).thinking ?? job.reasoningEffort ?? "inherit"} · ${job.status}${outcome ? `/${outcome}` : ""} · ${activity}`;
}

function stableCodexJobs(jobs: CodexJobView[]): CodexJobView[] {
	return [...jobs].sort((left, right) => {
		const leftStarted = String(left.startedAt ?? left.createdAt ?? "");
		const rightStarted = String(right.startedAt ?? right.createdAt ?? "");
		return leftStarted.localeCompare(rightStarted) || String(left.id).localeCompare(String(right.id));
	});
}

export function formatCodexJobsStatus(jobs: CodexJobView[]): string | undefined {
	const active = stableCodexJobs(jobs.filter((job) => !TERMINAL_JOB_STATUSES.has(job.status)));
	if (!active.length) return undefined;
	const waiting = active.filter((job) => job.status === "input_required").length;
	const cancelling = active.filter((job) => job.status === "cancelling").length;
	const detail = [waiting ? `${waiting} waiting` : "", cancelling ? `${cancelling} cancelling` : ""].filter(Boolean).join(" · ");
	return `workers ${active.length}${detail ? ` · ${detail}` : ""}`;
}

export function formatSubagentFooterStatus(jobs: CodexJobView[], latestTerminal?: CodexJobView): string {
	const active = formatCodexJobsStatus(jobs);
	if (active) return active;
	const outcome = latestTerminal?.status === "completed" ? latestTerminal.result?.outcome : undefined;
	const attention = latestTerminal?.status === "failed" ? "failed"
		: latestTerminal?.status === "outcome_unknown" ? "unknown"
		: outcome && outcome !== "succeeded" ? outcome : undefined;
	return `workers 0${attention ? ` · last ${attention}` : ""}`;
}

function codexUiProjection(jobs: CodexJobView[]): string {
	return JSON.stringify({
		jobs: stableCodexJobs(jobs).map((job) => ({
			id: job.id,
			backend: (job as any).backend ?? "codex",
			status: job.status,
			role: (job as any).role ?? job.mode,
			mode: job.mode,
			model: job.model,
			thinking: (job as any).thinking ?? job.reasoningEffort,
			mission: job.mission,
			progress: job.progress,
			currentActivity: job.currentActivity,
			activeActivities: job.activeActivities,
			activeActivityCount: job.activeActivityCount,
			lastActivity: job.lastActivity,
			pendingRequest: job.pendingRequest?.id ?? null,
		})),
	});
}

export async function acknowledgeDirectCodexTerminalResult({
	runtime,
	job,
	sessionId,
	attachmentEpoch,
}: {
	runtime: Awaited<ReturnType<typeof resolveResearchRuntime>>;
	job: CodexJobView;
	sessionId: string;
	attachmentEpoch: string;
}) {
	return await acknowledgeDirectSubagentTerminalResult({ runtime, job: { ...job, backend: "codex" }, sessionId, attachmentEpoch });
}

export default function codexDelegateExtension(pi: ExtensionAPI) {
	const EVENT_KIND = "codex-delegation-event";
	const activeJobs = new Map<string, CodexJobView>();
	const suspendedLegacyJobs = new Map<string, CodexJobView>();
	const monitorTimers = new Map<string, NodeJS.Timeout>();
	const jobMonitorGenerations = new Map<string, number>();
	const deliveredEvents = new Set<string>();
	const deliveringEvents = new Set<string>();
	const codexReadsUntilExternalEvent = new Set<string>();
	const codexReadToolCalls = new Map<string, { jobId: string; userAuthorized: boolean }>();
	const capabilityApprovalRequests = new Map<string, Promise<boolean>>();
	const capabilityApprovalControllers = new Map<string, { jobId: string; controller: AbortController }>();
	let capabilityApprovalQueue: Promise<unknown> = Promise.resolve();
	let monitorGeneration = 0;
	let latestTerminal: CodexJobView | undefined;
	let shuttingDown = false;
	let genuineUserRunActive = false;
	let lastFooterText: string | undefined;
	let lastDockProjection: string | undefined;
	let heartbeatFrame = 0;
	let heartbeatNow = Date.now();
	let heartbeatContext: ExtensionContext | undefined;
	const heartbeatClock = createRuntimeHeartbeatClock(() => {
		if (shuttingDown || !heartbeatContext) return;
		heartbeatFrame += 1;
		heartbeatNow = Date.now();
		refreshFooter(heartbeatContext);
	});

	const releaseCodexReadFuse = (jobId?: string) => {
		if (!jobId) {
			codexReadsUntilExternalEvent.clear();
			codexReadToolCalls.clear();
			return;
		}
		codexReadsUntilExternalEvent.delete(jobId);
		for (const [toolCallId, pending] of codexReadToolCalls) {
			if (pending.jobId === jobId) codexReadToolCalls.delete(toolCallId);
		}
	};

	const refreshFooter = (ctx: ExtensionContext) => {
		if (shuttingDown) return;
		if (!ctx.hasUI) return;
		const active = stableCodexJobs([...activeJobs.values()]);
		if (runtimeHeartbeatNeeded(active)) {
			heartbeatContext = ctx;
			heartbeatClock.setActive(true);
		} else {
			heartbeatClock.stop();
			heartbeatContext = undefined;
			heartbeatFrame = 0;
			heartbeatNow = Date.now();
		}
		const status = formatSubagentFooterStatus(active, latestTerminal);
		const heartbeat = formatRuntimeHeartbeat(active, { frame: heartbeatFrame, currentTime: heartbeatNow });
		const text = [heartbeat, status].filter(Boolean).join(" · ") || undefined;
		if (text === lastFooterText) return;
		lastFooterText = text;
		ctx.ui.setStatus("subagent", text);
	};

	const refreshDock = (ctx: ExtensionContext, force = false) => {
		if (shuttingDown) return;
		const jobs = stableCodexJobs([...activeJobs.values()]);
		const projection = codexUiProjection(jobs);
		if (!force && projection === lastDockProjection) return;
		lastDockProjection = projection;
		void getRuntimeUiAdapter()?.refresh(ctx, { codexJobs: jobs }).catch(() => undefined);
	};

	const abortCapabilityApprovals = (jobId?: string, keepRequestId?: string) => {
		for (const [requestId, entry] of capabilityApprovalControllers) {
			if (jobId && entry.jobId !== jobId) continue;
			if (keepRequestId && requestId === keepRequestId) continue;
			capabilityApprovalControllers.delete(requestId);
			entry.controller.abort();
		}
	};

	const rememberJob = (job: CodexJobView, ctx: ExtensionContext) => {
		if (shuttingDown) return;
		if (TERMINAL_JOB_STATUSES.has(job.status)) {
			activeJobs.delete(job.id);
			latestTerminal = job;
			abortCapabilityApprovals(job.id);
		} else {
			activeJobs.set(job.id, job);
			abortCapabilityApprovals(job.id, job.pendingRequest?.id ?? undefined);
		}
		refreshFooter(ctx);
		refreshDock(ctx);
	};

	const eventId = (job: CodexJobView): string | undefined => {
		if (job.status === "input_required" && job.pendingRequest?.id) return `${job.id}:request:${job.pendingRequest.id}`;
		if (TERMINAL_JOB_STATUSES.has(job.status)) return `${job.id}:terminal:${job.status}`;
		return undefined;
	};

	const consumeCodexRequestMessages = async (
		runtime: Awaited<ReturnType<typeof resolveResearchRuntime>>,
		requestId: string,
		ctx: ExtensionContext,
		attachmentEpoch?: string | null,
	) => {
		const snapshot = await readRuntimeSnapshot(runtime);
		const messageIds = snapshot.messages
			.filter((message) =>
				message.type === "ask"
				&& message.relatesTo === requestId
				&& (message.status === "queued" || message.status === "delivered"),
			)
			.map((message) => message.id);
		if (messageIds.length) {
			await consumeRuntimeMessagesForAttachment(runtime, messageIds, {
				sessionId: ctx.sessionManager.getSessionId(),
				actorId: RESEARCH_LEADER_ACTOR_ID,
				attachmentEpoch,
			});
		}
	};

	const resolveHostCapabilityRequest = async (
		job: CodexJobView,
		message: Awaited<ReturnType<typeof recordCodexRuntimeEvent>>,
		runtime: Awaited<ReturnType<typeof resolveResearchRuntime>>,
		attachment: NonNullable<ReturnType<typeof runtimeActorAttachment>>,
		ctx: ExtensionContext,
	): Promise<boolean> => {
		const pending = job.pendingRequest;
		if (!pending?.id || pending.kind !== "host_capability") return false;
		const existing = capabilityApprovalRequests.get(pending.id);
		if (existing) return await existing;

		const controller = new AbortController();
		capabilityApprovalControllers.set(pending.id, { jobId: job.id, controller });

		const run = async () => {
			if (shuttingDown || controller.signal.aborted) return false;
			const adapter = getHostCapabilityUiAdapter();
			if (!adapter?.review || !ctx.hasUI) return false;
			let decision;
			try {
				decision = await adapter.review({ job, pendingRequest: pending, ctx, signal: controller.signal });
			} catch (error) {
				if (controller.signal.aborted || shuttingDown) return false;
				if (ctx.hasUI) {
					ctx.ui.notify(`Could not open Codex host approval: ${error instanceof Error ? error.message : String(error)}`, "warning");
				}
				return false;
			}
			if (decision?.status === "unsupported" || decision?.status === "unavailable") return false;
			if (shuttingDown || controller.signal.aborted) return false;
			const approved = decision?.status === "approved";
			const grantId = approved ? decision.grant?.id : undefined;
			const ownerCheck = await jobManagementScope(ctx, job.id);
			await assertRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
				sessionId: ctx.sessionManager.getSessionId(),
				attachmentEpoch: attachment.epoch,
			});
			await respondToCodexJob(job.id, {
				requestId: pending.id,
				response: approved
					? `Research Pi user approved host capability ${grantId}. Continue the same tool call.`
					: "Research Pi user denied the requested host capability. Do not retry or bypass it.",
				...ownerCheck,
			});
			if (message?.status === "queued") {
				await settleRuntimeMessage(runtime, message.id, "delivered", {
					sessionId: ctx.sessionManager.getSessionId(),
					actorId: RESEARCH_LEADER_ACTOR_ID,
					attachmentEpoch: attachment.epoch,
				});
			}
			await consumeCodexRequestMessages(runtime, pending.id, ctx, attachment.epoch);
			if (!shuttingDown && ctx.hasUI) {
				ctx.ui.notify(
					approved
						? `Approved ${grantId}; Codex ${shortJobId(job.id)} is resuming automatically.`
						: `Denied host capability request from Codex ${shortJobId(job.id)}; the same turn will receive the denial.`,
					approved ? "warning" : "info",
				);
			}
			return true;
		};

		const queued = capabilityApprovalQueue.then(run, run);
		capabilityApprovalQueue = queued.catch(() => undefined);
		capabilityApprovalRequests.set(pending.id, queued);
		try {
			return await queued;
		} finally {
			if (capabilityApprovalRequests.get(pending.id) === queued) capabilityApprovalRequests.delete(pending.id);
			if (capabilityApprovalControllers.get(pending.id)?.controller === controller) capabilityApprovalControllers.delete(pending.id);
		}
	};

	const supersedeStaleRespondAsk = async (
		runtime: Awaited<ReturnType<typeof resolveResearchRuntime>>,
		snapshot: Awaited<ReturnType<typeof readRuntimeSnapshot>>,
		options: { jobId?: string; actorId?: string; requestId?: string; reason: string },
	) => {
		const jobId = String(options.jobId ?? "").trim();
		const requestId = String(options.requestId ?? "").trim();
		const actorId = options.actorId
			?? snapshot.actions.find((item) => jobId && item.externalId === jobId)?.actorId
			?? snapshot.actors.find((item) => jobId && item.metadata?.latestJobId === jobId)?.id
			?? null;
		const reconciled = jobId
			? await reconcileSubagentRuntimeAsks(
				runtime,
				{ id: jobId, actorId, status: "cancelled", pendingRequest: null },
				{ snapshot, matchActorId: Boolean(actorId), reason: options.reason },
			)
			: [];
		if (!requestId) return reconciled;
		const already = new Set(reconciled ?? []);
		const extra = snapshot.messages.filter((message) =>
			!already.has(message.id)
			&& message.type === "ask"
			&& (message.status === "queued" || message.status === "delivered")
			&& (String(message.metadata?.requestId ?? "") === requestId || String(message.relatesTo ?? "") === requestId),
		);
		if (extra.length) {
			await settleRuntimeMessages(
				runtime,
				extra.map((message) => ({
					messageId: message.id,
					status: "superseded",
					details: {
						jobId: jobId || message.metadata?.jobId || null,
						requestId,
						reason: options.reason,
					},
				})),
			);
			return [...(reconciled ?? []), ...extra.map((message) => message.id)];
		}
		return reconciled ?? [];
	};

	const deliverJobEvent = async (job: CodexJobView, ctx: ExtensionContext): Promise<"handled" | "deferred"> => {
		if (shuttingDown) return "handled";
		const id = eventId(job);
		if (!id || deliveredEvents.has(id)) return "handled";
		if (deliveringEvents.has(id)) return "deferred";
		deliveringEvents.add(id);
		try {
			const runtime = await resolveResearchRuntime(ctx.cwd);
			if (shuttingDown) return "handled";
			await reconcileSubagentRuntimeAsks(runtime, job);
			const message = await recordCodexRuntimeEvent(runtime, job);
			if (shuttingDown) return "handled";
			if (!message) {
				deliveredEvents.add(id);
				return "handled";
			}
			const snapshot = await readRuntimeSnapshot(runtime);
			if (shuttingDown) return "handled";
			if (runtimeSessionInheritancePolicy(ctx.sessionManager.getBranch(), snapshot, ctx.sessionManager.getSessionId()) === "clean") {
				// The durable Runtime mailbox now owns delivery. Mark the watcher event
				// handled so a clean Session does not repeatedly re-project the same job.
				deliveredEvents.add(id);
				return "handled";
			}
			const attachment = runtimeActorAttachment(
				snapshot,
				RESEARCH_LEADER_ACTOR_ID,
				ctx.sessionManager.getSessionId(),
			);
			if (!attachment) return "handled";
			if (await resolveHostCapabilityRequest(job, message, runtime, attachment, ctx)) {
				deliveredEvents.add(id);
				return "handled";
			}
			const editorHasDraft = ctx.hasUI && Boolean(ctx.ui.getEditorText?.().trim());
			const decision = codexRuntimeDeliveryDecision({
				messageStatus: message.status,
				isIdle: ctx.isIdle(),
				editorHasDraft,
			});
			if (decision === "handled") {
				deliveredEvents.add(id);
				return "handled";
			}
			// Keep the durable mailbox entry queued while the Leader is running or
			// editing. Re-read it before delivery so an ask answered through an
			// explicit result/respond path cannot arrive later as a stale follow-up.
			if (decision === "defer") return "deferred";
			try {
				const adapter = getRuntimeUiAdapter();
				if (!adapter?.deliver) return "deferred";
				const delivered = await adapter.deliver(ctx, { messageId: message.id });
				if (delivered === "deferred") return "deferred";
				if (delivered === "delivered") {
					// A genuinely new mailbox event is the boundary that permits one
					// fresh status/result read for this job.
					releaseCodexReadFuse(job.id);
				}
			} catch (error) {
				if (!shuttingDown && ctx.hasUI) ctx.ui.notify(`Could not deliver Codex event: ${error instanceof Error ? error.message : String(error)}`, "warning");
				return "deferred";
			}
			if (shuttingDown) return "handled";
			deliveredEvents.add(id);
			return "handled";
		} finally {
			deliveringEvents.delete(id);
		}
	};

	const jobDiskStatSignature = async (jobId: string): Promise<string | null> => {
		const jobDir = join(DEFAULT_CODEX_JOB_ROOT, jobId);
		const [jobStat, leaseStat] = await Promise.all([
			stat(join(jobDir, "job.json")).catch(() => null),
			stat(join(jobDir, "worker-lease.json")).catch(() => null),
		]);
		if (!jobStat) return null;
		const jobPart = `${jobStat.ino}:${jobStat.size}:${jobStat.mtimeMs}`;
		const leasePart = leaseStat ? `${leaseStat.ino}:${leaseStat.size}:${leaseStat.mtimeMs}` : "none";
		return `${jobPart}|${leasePart}`;
	};

	const monitorJob = (initial: CodexJobView, ctx: ExtensionContext) => {
		if (shuttingDown) return;
		const sessionGen = monitorGeneration;
		rememberJob(initial, ctx);
		void deliverJobEvent(initial, ctx).then((disposition) => {
			if (disposition !== "deferred" || shuttingDown || sessionGen !== monitorGeneration || monitorTimers.has(initial.id)) return;
			const timer = setTimeout(() => {
				if (shuttingDown || sessionGen !== monitorGeneration) return;
				monitorTimers.delete(initial.id);
				monitorJob(initial, ctx);
			}, 750);
			timer.unref();
			monitorTimers.set(initial.id, timer);
		}).catch((error) => {
			if (!shuttingDown && sessionGen === monitorGeneration && ctx.hasUI) {
				ctx.ui.notify(`Could not persist Codex Runtime event: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		});
		if (TERMINAL_JOB_STATUSES.has(initial.status) || monitorTimers.has(initial.id)) return;

		const jobGen = (jobMonitorGenerations.get(initial.id) ?? 0) + 1;
		jobMonitorGenerations.set(initial.id, jobGen);
		const isStale = () => shuttingDown || sessionGen !== monitorGeneration || jobMonitorGenerations.get(initial.id) !== jobGen;
		let cachedOwnerCheck: Awaited<ReturnType<typeof jobManagementScope>> | null = null;
		let lastStatSig: string | null = null;
		let lastReadAt = 0;
		let lastObserved: CodexJobView = initial;
		let lastDelivery: "handled" | "deferred" = "handled";

		const poll = async () => {
			if (isStale()) return;
			try {
				const statSig = await jobDiskStatSignature(initial.id);
				if (isStale()) return;
				if (
					statSig
					&& statSig === lastStatSig
					&& Date.now() - lastReadAt < 5_000
					&& !TERMINAL_JOB_STATUSES.has(lastObserved.status)
				) {
					if (lastDelivery === "deferred") {
						lastDelivery = await deliverJobEvent(lastObserved, ctx);
						if (isStale()) return;
					}
				} else {
					if (!cachedOwnerCheck) {
						cachedOwnerCheck = await jobManagementScope(ctx, initial.id);
						if (isStale()) return;
					}
					const current = publicJobView(await readCodexJob(initial.id, cachedOwnerCheck));
					if (isStale()) {
						monitorTimers.delete(initial.id);
						return;
					}
					lastStatSig = statSig;
					lastReadAt = Date.now();
					lastObserved = current;
					rememberJob(current, ctx);
					const delivery = await deliverJobEvent(current, ctx);
					lastDelivery = delivery;
					if (isStale()) {
						monitorTimers.delete(initial.id);
						return;
					}
					if (TERMINAL_JOB_STATUSES.has(current.status) && delivery === "handled") {
						monitorTimers.delete(current.id);
						return;
					}
				}
			} catch (error) {
				if (isStale()) {
					monitorTimers.delete(initial.id);
					return;
				}
				if (isCodexJobOwnerError(error)) {
					monitorTimers.delete(initial.id);
					activeJobs.delete(initial.id);
					refreshFooter(ctx);
					refreshDock(ctx);
					return;
				}
				lastStatSig = null;
				cachedOwnerCheck = null;
				const previous = activeJobs.get(initial.id) ?? initial;
				rememberJob(
					{
						...previous,
						progress: `status monitor retry: ${error instanceof Error ? error.message : String(error)}`,
					},
					ctx,
				);
			}

			if (isStale()) {
				monitorTimers.delete(initial.id);
				return;
			}
			const timer = setTimeout(poll, 750);
			timer.unref();
			monitorTimers.set(initial.id, timer);
		};

		const timer = setTimeout(poll, 250);
		timer.unref();
		monitorTimers.set(initial.id, timer);
	};

	const resetMonitors = (ctx: ExtensionContext, options: { refreshRuntime?: boolean } = {}) => {
		monitorGeneration += 1;
		jobMonitorGenerations.clear();
		abortCapabilityApprovals();
		heartbeatClock.stop();
		heartbeatContext = undefined;
		heartbeatFrame = 0;
		for (const timer of monitorTimers.values()) clearTimeout(timer);
		monitorTimers.clear();
		activeJobs.clear();
		suspendedLegacyJobs.clear();
		latestTerminal = undefined;
		lastFooterText = undefined;
		lastDockProjection = undefined;
		if (ctx.hasUI) ctx.ui.setStatus("subagent", undefined);
		if (options.refreshRuntime !== false) {
			void getRuntimeUiAdapter()?.refresh(ctx, { codexJobs: [] }).catch(() => undefined);
		}
	};

	const refreshDeliveredEvents = (ctx: ExtensionContext) => {
		deliveredEvents.clear();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom_message" && [EVENT_KIND, RUNTIME_MESSAGE_KIND].includes(entry.customType) && entry.details?.eventId) {
				deliveredEvents.add(String(entry.details.eventId));
			}
		}
	};

	const reattachBranchJobs = async (ctx: ExtensionContext): Promise<boolean> => {
		resetMonitors(ctx);
		const gen = monitorGeneration;
		refreshDeliveredEvents(ctx);
		try {
			const { jobs, scope } = await listRestorableCodexJobs(ctx);
			if (shuttingDown || gen !== monitorGeneration) return false;
			const { runtime, snapshot } = scope;
			for (const job of jobs) {
				if (shuttingDown || gen !== monitorGeneration) return false;
				const view = publicJobView(job);
				const recovery = planCodexJobRecovery(view, snapshot);
				if (!codexJobVisibleForRecovery(view, scope)) {
					if (recovery.monitor && !view.leaderActorId) suspendedLegacyJobs.set(view.id, view);
					continue;
				}
				if (recovery.register) await registerCodexRuntimeJob(runtime, view);
				if (shuttingDown || gen !== monitorGeneration) return false;
				if (recovery.monitor) monitorJob(view, ctx);
			}
			return true;
		} catch (error) {
			if (!shuttingDown && ctx.hasUI) ctx.ui.notify(`Could not reattach Codex jobs: ${error instanceof Error ? error.message : String(error)}`, "warning");
			return false;
		}
	};

	const refreshTreeJobs = (ctx: ExtensionContext) => {
		refreshDeliveredEvents(ctx);
		latestTerminal = undefined;
		lastFooterText = undefined;
		lastDockProjection = undefined;
		const branchEntryIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
		const legacyScope: CodexRecoveryScope = {
			projectKey: "",
			leaderActorId: "",
			leaderSessionId: ctx.sessionManager.getSessionId(),
			branchEntryIds,
		};
		const legacyVisible = (job: CodexJobView) => codexJobVisibleForRecovery(job, legacyScope);

		// Project-owned jobs belong to the Project Actor and keep their existing
		// monitor. Legacy jobs are the only branch-owned jobs; suspend or resume
		// those from the one-time startup index without touching disk or Runtime.
		for (const [jobId, job] of activeJobs) {
			if (job.leaderActorId || legacyVisible(job)) continue;
			jobMonitorGenerations.set(jobId, (jobMonitorGenerations.get(jobId) ?? 0) + 1);
			abortCapabilityApprovals(jobId);
			const timer = monitorTimers.get(jobId);
			if (timer) clearTimeout(timer);
			monitorTimers.delete(jobId);
			activeJobs.delete(jobId);
			suspendedLegacyJobs.set(jobId, job);
		}
		for (const [jobId, job] of suspendedLegacyJobs) {
			if (!legacyVisible(job)) continue;
			suspendedLegacyJobs.delete(jobId);
			monitorJob(job, ctx);
		}
		refreshFooter(ctx);
		refreshDock(ctx, true);
	};

	registerSubagentRuntimeAdapter("codex", {
		cancel: async ({ jobId, ctx }) => {
			abortCapabilityApprovals(jobId);
			const owner = await leaderScope(ctx, { requireAttached:true });
			const check = await jobManagementScope(ctx, jobId);
			const job = publicJobView(await withCurrentLeader(owner, () => cancelCodexJob(jobId, check)));
			await registerCodexRuntimeJob(owner.runtime, job);
			rememberJob(job, ctx);
			return job;
		},
		list: async ({ ctx }) => {
			const owner = await leaderScope(ctx);
			return await listCodexJobs({
				cwd: ctx.cwd,
				projectKey: owner.projectKey,
				branchId: owner.branchId,
				leaderActorId: owner.leaderActorId,
				includeResult: false,
			});
		},
		status: async ({ jobId, ctx }) => publicJobView(await readCodexJob(jobId, await jobManagementScope(ctx, jobId))),
		start: async (input) => {
			const owner = await leaderScope(input.ctx, { requireAttached: true });
			return publicJobView(await withCurrentLeader(owner, () => startCodexJob({ ...input,
				workstreamId: input.workstreamId ?? owner.workstreamId,
				mode: input.role === "advisor" ? "advisor" : "executor", reasoningEffort: input.thinking,
				subagent: input.defaults?.internal,
			})));
		},
		resume: async (input) => {
			const owner = await leaderScope(input.ctx, { requireAttached: true });
			const scope = await jobManagementScope(input.ctx, input.jobId);
			return publicJobView(await withCurrentLeader(owner, () => resumeCodexJob(input.jobId, { ...input, ...scope,
				workstreamId: input.workstreamId ?? owner.workstreamId,
				reasoningEffort: input.thinking,
			})));
		},
		dispatch: async ({ runtime, actor, message, preempt, ctx, jobId, snapshot }) => {
			const owner = await leaderScope(ctx, { requireAttached: true });
			const ownerCheck = projectJobManagementScope(ctx, owner);
			const readDirect = async (id?: string | null) => {
				if (!id) return null;
				try {
					return await readCodexJob(id, { ...ownerCheck, includeResult: false });
				} catch (error: any) {
					if (error?.code === "ENOENT" || isCodexJobOwnerError(error)) return null;
					throw error;
				}
			};
			const scanActorJobs = () => listCodexJobs({
				cwd: ctx.cwd,
				projectKey: owner.projectKey,
				branchId: owner.branchId,
				leaderActorId: owner.leaderActorId,
				actorId: actor.id,
				includeResult: false,
			});
			const actorLatestJobId = actor?.metadata?.latestJobId ?? null;
			let latest: any = null;
			if (message.metadata?.watchId && message.metadata.watchThreadId && jobId) {
				// The registering turn may already be archived. Never move a watch
				// to another thread, even if that thread has inherited the mission.
				const originalThread = message.metadata.watchThreadId;
				const latestCandidate = await readDirect(actorLatestJobId);
				if (
					latestCandidate
					&& latestCandidate.actorId === actor.id
					&& latestCandidate.threadId === originalThread
					&& latestCandidate.researchTrackRef === message.trackRef
				) {
					latest = latestCandidate;
				} else {
					const directWatchJob = actorLatestJobId === jobId ? latestCandidate : await readDirect(jobId);
					if (
						directWatchJob
						&& actorLatestJobId === jobId
						&& directWatchJob.actorId === actor.id
						&& directWatchJob.threadId === originalThread
						&& directWatchJob.researchTrackRef === message.trackRef
					) {
						latest = directWatchJob;
					} else {
						const jobs = await scanActorJobs();
						latest = jobs.findLast((job) => job.threadId === originalThread && job.researchTrackRef === message.trackRef)
							?? directWatchJob
							?? await readCodexJob(jobId, { ...ownerCheck, includeResult: false });
					}
				}
				if (latest.actorId !== actor.id || latest.threadId !== originalThread || latest.researchTrackRef !== message.trackRef) {
					return { status: "superseded", detail: "Original Codex watch conversation is unavailable" };
				}
			} else if (jobId) {
				const direct = await readDirect(jobId);
				if (direct && direct.actorId === actor.id) {
					if (
						message.metadata?.requestId
						|| !TERMINAL_JOB_STATUSES.has(direct.status)
						|| !actorLatestJobId
						|| actorLatestJobId === jobId
					) {
						latest = direct;
					} else {
						const head = await readDirect(actorLatestJobId);
						if (
							head
							&& head.actorId === actor.id
							&& (head.researchTrackRef ?? "project:initial") === (direct.researchTrackRef ?? "project:initial")
							&& head.continuationOf === direct.id
						) {
							latest = head;
						} else {
							latest = selectCodexMailboxJob(await scanActorJobs(), jobId, message.metadata?.requestId);
						}
					}
				} else {
					latest = selectCodexMailboxJob(await scanActorJobs(), jobId, message.metadata?.requestId);
				}
			} else if (actorLatestJobId) {
				const direct = await readDirect(actorLatestJobId);
				if (direct && direct.actorId === actor.id) latest = direct;
				else latest = selectCodexMailboxJob(await scanActorJobs(), jobId, message.metadata?.requestId);
			} else {
				latest = selectCodexMailboxJob(await scanActorJobs(), jobId, message.metadata?.requestId);
			}
			if (!latest) return { status: "queued", detail: `${actor.label} has no resumable Codex thread yet` };
			if (latest.status === "outcome_unknown") return { status: "queued", detail: "Worker outcome needs reconciliation; message retained without resuming" };
			if (!TERMINAL_JOB_STATUSES.has(latest.status) && latest.workerResponsive === false) return { status: "queued", detail: "Worker heartbeat is temporarily unavailable; message retained for recovery" };
			const live = !TERMINAL_JOB_STATUSES.has(latest.status);
			if (live && message.metadata?.afterTurn) return { status: "queued", detail: "Waiting for the current Codex turn" };
			const currentSnapshot = snapshot ?? owner.snapshot ?? await readRuntimeSnapshot(runtime);
			const instruction = runtimeMessageText(message, currentSnapshot.actors);
			let nextJob = latest;
			if (message.metadata?.requestId && (!live || message.metadata.requestId !== latest.pendingRequest?.id)) {
				return { status: "superseded", detail: "The Codex question is no longer pending; the late reply was not injected into another turn" };
			}

			if (message.type === "reply" && live && latest.pendingRequest?.id) {
				const requestId = message.metadata?.requestId ?? latest.pendingRequest.id;
				const queued = await withCurrentLeader(owner, () => respondToCodexJob(latest.id, {
					requestId,
					response: message.body,
					answers: message.metadata?.answers,
					...ownerCheck,
				}));
				nextJob = queued.job;
				await consumeCodexRequestMessages(owner.runtime, requestId, ctx, owner.attachmentEpoch);
			} else if (live && !preempt) {
				const queued = await withCurrentLeader(owner, () => steerCodexJob(latest.id, { message: instruction, imagePaths:message.metadata?.imagePaths, ...ownerCheck }));
				nextJob = queued.job;
			} else {
				try {
					nextJob = await withCurrentLeader(owner, async () => {
						if (live) await cancelCodexJob(latest.id, ownerCheck);
						if (!latest.threadId) return null;
						return await resumeCodexJob(latest.id, {
							followUp: instruction,
							imagePaths:message.metadata?.imagePaths,
							leaderSessionId: owner.leaderSessionId,
							leaderBranchAnchorId: owner.leaderBranchAnchorId,
							leaderActorId: owner.leaderActorId,
							actorId: actor.id,
							projectRevision: owner.projectRevision,
							researchTrackRef: message.metadata?.watchId ? latest.researchTrackRef : owner.researchTrackRef,
							researchTrackLabel: message.metadata?.watchId ? latest.researchTrackLabel : owner.researchTrackLabel,
							workstreamId: message.metadata?.watchId ? message.metadata.workstreamId : latest.workstreamId ?? owner.workstreamId,
							background: true,
							...ownerCheck,
						});
					});
				} catch (error) {
					if (error?.code !== "CODEX_MISSION_BUSY") {
						const current = await readCodexJob(latest.id, ownerCheck);
						if (current.status === "outcome_unknown") return { status: "queued", detail: "Worker outcome changed during delivery; reconcile before resuming" };
						throw error;
					}
					return { status: "queued", detail: "A Codex continuation became active during delivery; retry against the current Actor turn" };
				}
				if (!nextJob) return { status: "queued", detail: `${actor.label} has no resumable Codex thread` };
			}

			const view = publicJobView(nextJob);
			await registerCodexRuntimeJob(runtime, view);
			monitorJob(view, ctx);
			return {
				status: "delivered",
				detail: preempt && live
					? `interrupted ${shortJobId(latest.id)} and resumed ${shortJobId(view.id)}`
					: live
						? `delivered to active Codex job ${shortJobId(view.id)}`
						: `resumed Codex job ${shortJobId(view.id)}`,
			};
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		shuttingDown = false;
		releaseCodexReadFuse();
		const retention = await maintainCodexJobRetention().catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
		if ("error" in retention) ctx.ui.notify(`Codex retention check failed without affecting active jobs: ${retention.error}`, "warning");
		else if (retention.archived.length) ctx.ui.notify(`Archived ${retention.archived.length} old terminal Codex job(s) into ${retention.archivePath}.`, "info");
		await reattachBranchJobs(ctx);
	});


	pi.on("input", (event) => {
		if (event.source === "extension") return;
		genuineUserRunActive = true;
		releaseCodexReadFuse();
	});

	pi.on("tool_call", (event) => {
		if (event.toolName !== "subagent") return;
		const action = String(event.input?.action ?? "");
		if (!["status", "result", "messages"].includes(action)) return;
		const jobId = String(event.input?.jobId ?? "");
		if (!jobId) return;
		const role = SUBAGENT_ROLES.includes(event.input?.role as any) ? event.input.role as typeof SUBAGENT_ROLES[number] : "executor";
		if (inferBackend(jobId, event.input?.backend as string | undefined, role) !== "codex") return;
		const userAuthorized = genuineUserRunActive;
		if (!userAuthorized && (
			codexReadsUntilExternalEvent.has(jobId)
			|| [...codexReadToolCalls.values()].some((pending) => pending.jobId === jobId)
		)) {
			return {
				block: true,
				reason: `Automatic Codex polling suppressed for ${jobId}. Its Runtime mailbox notification is already armed. A genuine user request may inspect it immediately; otherwise wait for the next blocking or terminal event.`,
				terminate: true,
			};
		}
		codexReadToolCalls.set(event.toolCallId, { jobId, userAuthorized });
	});

	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const role = SUBAGENT_ROLES.includes(event.input?.role as any) ? event.input.role as typeof SUBAGENT_ROLES[number] : "executor";
		if (inferBackend(String((event.details as CodexJobView | undefined)?.id ?? event.input?.jobId ?? ""), event.input?.backend as string | undefined, role) !== "codex") return;
		codexReadToolCalls.delete(event.toolCallId);
		if (event.isError) return;
		const details = event.details as CodexJobView | undefined;
		const action = String(event.input?.action ?? "");
		if (action === "messages" && event.input?.jobId) codexReadsUntilExternalEvent.add(String(event.input.jobId));
		if (
			details?.id
			&& (details.autoNotify !== false || action === "respond")
			&& !TERMINAL_JOB_STATUSES.has(details.status)
		) {
			codexReadsUntilExternalEvent.add(details.id);
		}
	});

	pi.on("agent_settled", () => {
		genuineUserRunActive = false;
	});

	pi.on("session_tree", (_event, ctx) => {
		refreshTreeJobs(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		shuttingDown = true;
		resetMonitors(ctx, { refreshRuntime: false });
	});

	pi.registerCommand("subagents", {
		description: "Inspect configured subagent runners and project Actor missions",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const action = args.trim() || "list";
			if (action !== "missions" && action !== "list") {
				ctx.ui.notify("Usage: /subagents [list|missions]", "warning");
				return;
			}
			try {
				if (action === "missions") {
					ctx.ui.notify(formatMissions(await listAllOwnedMissions(ctx)), "info");
					return;
				}
				const config = dispatchConfig((await resolveResearchRuntime(ctx.cwd)).projectDir);
				const configured = SUBAGENT_ROLES.map((role) => {
					const runner = configuredRunner(role, config);
					return `- ${role}: ${runner.backend} · ${runner.model}/${runner.thinking}${runner.speed !== "inherit" ? ` · speed ${runner.speed}` : ""}`;
				});
				const processJobs = ["pi", "antigravity"].flatMap((backend) => getSubagentRuntimeAdapter(backend)?.list?.() ?? []);
				const codexJobs = (await listOwnedCodexJobs(ctx)).map(publicJobView);
				const allJobs = [...codexJobs, ...processJobs].sort((left: any, right: any) => String(right.createdAt ?? "").localeCompare(String(left.createdAt ?? "")));
				const live = allJobs.slice(0, 20);
				ctx.ui.notify([
					"Configured subagent runners:",
					...configured,
					"",
					live.length ? `Known Actions${allJobs.length > live.length ? ` (newest ${live.length}/${allJobs.length})` : ""}:\n${live.map((job: any) => `- ${job.backend ?? "codex"}/${job.role ?? job.mode} · ${job.id} · ${job.status} · ${job.model ?? "inherit"}/${job.thinking ?? job.reasoningEffort ?? "inherit"}`).join("\n")}` : "No subagent Action is available. Use /actors all for durable Runtime history.",
				].join("\n"), "info");
			} catch (error) {
				ctx.ui.notify(`Could not list subagents: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Start or manage a context-isolated Runtime subagent through the Codex, Antigravity, or Pi backend.",
			"Choose a role and normally omit backend/model/thinking to use the user's configured runner; explicit values override only this Action.",
			"All Actors expose backend, role, model and thinking in Runtime, and user messages can reach them directly without passing through the Leader.",
			"Use executor or systems-optimizer for code, experiments, and verification; draft or closely edit paper prose, narrative framing, and user-facing writing in the Leader (or pair with advisor/general under explicit conciseness constraints) rather than delegating prose directly to an executor.",
			"Subagents belong to the Project rather than a single Session and survive session switches.",
		].join(" "),
		promptSnippet: "Delegate isolated design, implementation, systems optimization, environment, or alternate-model work to a Runtime subagent",
		promptGuidelines: [
			"Role routing: advisor (read-only design), executor (implementation/experiments), systems-optimizer (experiment performance; optimization skill supplied automatically), environment (Antigravity toolchains/SDKs/containers), general (alternate Pi model). Omit backend, model, and thinking unless a concrete task reason requires overriding the user's configured runner.",
			"Parallel isolation & supervision: use subagent for context isolation or independent parallel work; parallel executors across any backend need distinct missions and disjoint writeScope paths (omitted writeScope reserves the workspace).",
			"Continuation & conciseness: continue an Actor/mission when its context helps, or start a fresh mission / reuse=never for independent work. Keep results concise in Runtime instead of creating handoff artifacts.",
			"Execution & boundary: let executors finish in-project work without command-by-command approval; external access must use the structured host bridge (never manufacture grants or transmit secrets).",
			"Result inspection: the default result is a concise decision card; request only needed sections via resultSection, and reconcile outcome_unknown from external state.",
			"Requests & direct user /watch: answer input_required via respond on the exact jobId/requestId when Pi can decide, ask the user only for user-owned choices/secrets, and do not duplicate direct user /watch messages.",
		],
		parameters: ParamsSchema,
		executionMode: "sequential",
		renderCall(args, theme) {
			const role = args.role ?? "executor";
			const backend = args.backend ?? args.jobId?.split("-")[0] ?? "default";
			const target = args.jobId ? shortJobId(args.jobId) : args.mission ?? role;
			const task = args.task ?? args.followUp ?? args.message ?? "";
			const preview = task ? codexResultPreview({ summary: task }, 100) : "";
			return new Text([
				`${theme.fg("toolTitle", theme.bold("Subagent"))} ${theme.fg("accent", args.action)} ${theme.fg("muted", `· ${backend}/${role} · ${target}`)}`,
				preview ? theme.fg("dim", `  ${preview}`) : "",
			].filter(Boolean).join("\n"), 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as CodexJobView | { missions?: unknown[] } | undefined;
			if (!details || !("id" in details) || "retiredAt" in details) {
				const content = result.content.find((item) => item.type === "text");
				return new Text(content?.type === "text" ? content.text : "Subagent returned no result.", 0, 0);
			}

			const job = details as CodexJobView;
			const container = new Container();
			const terminal = TERMINAL_JOB_STATUSES.has(job.status);
			const outcome = job.status === "completed" ? String(job.result?.outcome ?? "") : "";
			const semanticIncomplete = Boolean(outcome && outcome !== "succeeded");
			const icon = job.status === "completed"
				? theme.fg(semanticIncomplete ? "warning" : "success", semanticIncomplete ? "!" : "✓")
				: job.status === "input_required" || job.status === "outcome_unknown"
					? theme.fg("warning", job.status === "input_required" ? "?" : "!")
					: job.status === "failed" || job.status === "cancelled"
						? theme.fg("error", "✗")
						: theme.fg("accent", "●");
			container.addChild(new Text(
				`${icon} ${theme.fg("toolTitle", theme.bold(`${(job as any).backend ?? "codex"} ${(job as any).role ?? job.mode}`))} ${theme.fg("accent", shortJobId(job.id))} ${theme.fg(terminal ? "muted" : "warning", `· ${job.status}${outcome ? `/${outcome}` : ""}`)}`,
				0,
				0,
			));
			container.addChild(new Text(
				theme.fg("dim", [job.mission, job.model, (job as any).thinking ?? job.reasoningEffort].filter(Boolean).join(" · ")),
				0,
				0,
			));
			if (job.externalRuns?.length) container.addChild(new Text(externalRunSummary(job), 0, 0));
			if (job.heldResources?.length) container.addChild(new Text(theme.fg("warning", `Held resources: ${job.heldResources.join(", ")}`), 0, 0));

			if (job.result) {
				container.addChild(new Spacer(1));
				if (expanded) {
					container.addChild(new Markdown(codexResultMarkdown(job.result), 0, 0, getMarkdownTheme()));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("dim", "Ctrl+O collapses · /watch for objective subagent events"), 0, 0));
				} else {
					container.addChild(new Text(codexResultPreview(job.result), 0, 0));
					const counts = codexResultCounts(job.result);
					if (counts) container.addChild(new Text(theme.fg("muted", counts), 0, 0));
					container.addChild(new Text(theme.fg("dim", "Ctrl+O expands the subagent response"), 0, 0));
				}
				return container;
			}

			const message = job.status === "failed" || job.status === "cancelled"
				? job.error ?? job.progress
				: job.status === "outcome_unknown"
					? "Side effects may have occurred; inspect external state before reconciliation."
					: job.status === "input_required" && job.pendingRequest
						? job.pendingRequest.question
						: jobActivityText(job);
			container.addChild(new Text(theme.fg(job.status === "failed" ? "error" : "muted", String(message ?? "waiting")), 0, 0));
			if (isPartial) container.addChild(new Text(theme.fg("dim", "Subagent is still running..."), 0, 0));
			return container;
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const startRole = (params.role ?? "executor") as typeof SUBAGENT_ROLES[number];
			const mutatesSubagent = !["status", "result", "missions", "messages"].includes(params.action);
			const owner = await leaderScope(ctx, { requireAttached: mutatesSubagent });
			const config = params.action === "start" ? dispatchConfig(owner.runtime.projectDir) : undefined;
			const backend = inferBackend(params.jobId, params.backend, startRole, config);
			const internal = config?.codex.internalSubagent;
			const configured = {
				...resolveSubagentRunnerDefaults(startRole, backend, config),
				internal: internal && { model: internal.model, reasoningEffort: internal.thinking },
			};
			const projectOwnerCheck = projectJobManagementScope(ctx, owner);
			let ownerCheck = projectOwnerCheck;
			const effectiveBackground = params.background ?? true;
			if (params.jobId && mutatesSubagent && params.action !== "retire") {
				const snapshot = owner.snapshot;
				const action = snapshot.actions.find((item) => item.externalId === params.jobId);
				const actor = snapshot.actors.find((item) => item.id === action?.actorId || item.metadata?.latestJobId === params.jobId);
				if (runtimeActorRetired(actor)) {
					if (params.action === "respond") {
						await supersedeStaleRespondAsk(owner.runtime, snapshot, {
							jobId: params.jobId,
							actorId: actor?.id,
							requestId: params.requestId,
							reason: "actor_retired",
						});
					}
					throw new Error("Actor is retired; only history and result reads remain available");
				}
			}
			let job;
			let commandReceipt: string | undefined;
			const designReceipt = async (job: any) => {
				if (owner.inheritancePolicy==="clean" || !job?.experiment?.probeRef || !["start","resume","result"].includes(params.action)) return "";
				const ref=job.experiment.probeRef;
				const graph=buildFrontier(await readRuntimeSnapshot(owner.runtime),owner.runtime);
				if(!graph.nodes.some(n=>n.probes.some(p=>p.probeRef===ref))) return "";
				return `Design ${ref} · use record_experiment(question:{ref:"${ref}",detail:"…"}) for its results.\n${frontierSummary(graph,{ref,limit:5})}`;
			};
			const dispatchTask = async () => {
				const waveId = params.waveId?.trim();
				if (params.waitForWave !== undefined && (!waveId || !effectiveBackground || !Number.isInteger(params.waitForWave) || params.waitForWave < 2)) {
					throw Error("waitForWave requires a waveId, background execution and an integer member count of at least 2");
				}
				return dispatchRuntimeSubagent({
					cleanSession: owner.inheritancePolicy === "clean",
					...params, runtime: owner.runtime, backend, cwd: ctx.cwd, ctx, defaults: configured,
					role: params.action === "start" ? startRole : params.role,
					task: params.action === "start" ? requireText(params.task, "task") : undefined,
					followUp: params.action === "resume" ? requireText(params.followUp, "followUp") : undefined,
					jobId: params.action === "resume" ? requireText(params.jobId, "jobId") : undefined,
					reuse: owner.inheritancePolicy === "clean" ? "never" : params.reuse,
					waveId: waveId || undefined, waveStartedAt: params.waitForWave ? Date.now() : undefined,
					projectKey: owner.projectKey, workspaceKey: owner.runtime.workspaceKey,
					projectRevision: owner.projectRevision, researchTrackRef: owner.researchTrackRef, researchTrackLabel: owner.researchTrackLabel,
					workstreamId: owner.workstreamId,
					leaderSessionId: owner.leaderSessionId, leaderActorId: owner.leaderActorId, leaderBranchAnchorId: owner.leaderBranchAnchorId,
					background: effectiveBackground,
				});
			};
			if (ctx.hasUI && (params.action === "start" || params.action === "resume")) {
				ctx.ui.setWorkingMessage(params.action === "start" ? `Starting ${backend} subagent...` : `Resuming ${backend} subagent...`);
				ctx.ui.setStatus("subagent", `⚙ ${backend}/${startRole} · ${params.action === "start" ? "starting" : "resuming"}`);
			}

			try {
				if (params.action === "retire") {
					const actor = await retireRuntimeSubagent({ runtime: owner.runtime, jobId: requireText(params.jobId, "jobId"), leaderSessionId: owner.leaderSessionId, ctx });
					await getRuntimeUiAdapter()?.refresh(ctx);
					return { content: [{ type: "text", text: `Retired ${actor.id}. History and results remain available; start a new Actor for future work.` }], details: actor };
				}
				if (params.action === "missions") {
					const missions = await listAllOwnedMissions(ctx, params.backend ?? null);
					return {
						content: [{ type: "text", text: formatMissions(missions) }],
						details: { missions },
					};
				}
				if (backend !== "codex") {
					const adapter = getSubagentRuntimeAdapter(backend);
					if (!adapter) {
						if (params.action === "respond") {
							await supersedeStaleRespondAsk(owner.runtime, owner.snapshot, {
								jobId: params.jobId,
								requestId: params.requestId,
								reason: "non_codex_respond_unsupported",
							});
						}
						throw new Error(`${backend} subagent adapter is not loaded`);
					}
					let existingJob: any = null;
					if (params.jobId) {
						try {
							existingJob = await adapter.status({ jobId: params.jobId });
						} catch (error) {
							if (params.action === "respond") {
								await supersedeStaleRespondAsk(owner.runtime, owner.snapshot, {
									jobId: params.jobId,
									requestId: params.requestId,
									reason: "non_codex_respond_unsupported",
								});
								throw new Error(`${params.action} is specific to the Codex backend; ${backend} supports start, status, result, resume, steer, cancel, missions, and retire`);
							}
							throw error;
						}
						if (!subagentBelongsToWorkspace(existingJob, owner.runtime)) {
							throw new Error("This subagent belongs to another research branch or workspace");
						}
					}
					if (params.action === "start" || params.action === "resume") {
						const dispatched = await dispatchTask();
						job = dispatched.job;
						commandReceipt = dispatched.receipt;
						if (ctx.hasUI) ctx.ui.setStatus("subagent", `⚙ ${backend}/${job.role ?? startRole} · ${job.status}`);
						if (!effectiveBackground) {
							if (ctx.hasUI) {
								ctx.ui.setWorkingMessage(`Waiting for ${backend}/${job.role ?? startRole} to finish...`);
								ctx.ui.setStatus("subagent", `⚙ ${backend}/${job.role ?? startRole} · waiting for result`);
							}
							job = await adapter.wait({ jobId: job.id, signal });
						}
					} else if (params.action === "status" || params.action === "result") {
						job = await adapter[params.action]({ jobId: requireText(params.jobId, "jobId") });
					} else if (params.action === "cancel") {
						job = await adapter.cancel({ jobId: requireText(params.jobId, "jobId") });
					} else if (params.action === "steer") {
						const jobId = requireText(params.jobId, "jobId");
						job = await adapter.status({ jobId });
						const message = await queueSubagentMessage(owner.runtime, { actorId: job.actorId, jobId,
							workstreamId: job.workstreamId ?? owner.workstreamId,
							from: RESEARCH_LEADER_ACTOR_ID, type: "steer", body: requireText(params.message, "message") });
						const receipt = await deliverSubagentMessage(owner.runtime, message, ctx);
						job = await adapter.status({ jobId });
						commandReceipt = receipt.detail;
					} else {
						if (params.action === "respond") {
							await supersedeStaleRespondAsk(owner.runtime, owner.snapshot, {
								jobId: params.jobId,
								actorId: existingJob?.actorId,
								requestId: params.requestId,
								reason: "non_codex_respond_unsupported",
							});
						}
						throw new Error(`${params.action} is specific to the Codex backend; ${backend} supports start, status, result, resume, steer, cancel, missions, and retire`);
					}
					if (owner.attachmentEpoch) {
						await acknowledgeDirectSubagentTerminalResult({ runtime: owner.runtime, job,
							sessionId: owner.leaderSessionId, attachmentEpoch: owner.attachmentEpoch });
					}
					return {
						content: [{
							type: "text",
							text: [
								commandReceipt, await designReceipt(job),
								params.action === "result" && params.resultSection
									? subagentResultSection(job, params.resultSection)
									: formatSubagentSessionJob(job),
							].filter(Boolean).join("\n"),
						}],
						details: job,
					};
				}
				switch (params.action) {
					case "start":
					case "resume": {
						const dispatched = await dispatchTask();
						job = dispatched.job;
						commandReceipt = dispatched.receipt;
						break;
					}
					case "respond": {
						const jobId = requireText(params.jobId, "jobId");
						const requestId = requireText(params.requestId, "requestId");
						ownerCheck = await jobManagementScope(ctx, jobId);
						job = await readCodexJob(jobId, ownerCheck);
						if (job.pendingRequest?.id !== requestId) {
							await reconcileSubagentRuntimeAsks(owner.runtime, publicJobView(job));
							throw new Error("The Codex question is no longer pending; inspect the job before replying");
						}
						const actorId = await registerCodexRuntimeJob(owner.runtime, publicJobView(job));
						const message = await queueSubagentMessage(owner.runtime, { actorId, jobId, requestId,
							workstreamId: job.workstreamId ?? owner.workstreamId,
							from: RESEARCH_LEADER_ACTOR_ID, type: "reply", answers: params.answers,
							body: requireText(params.response ?? (params.answers ? JSON.stringify(params.answers) : null), "response or answers") });
						const receipt = await deliverSubagentMessage(owner.runtime, message, ctx);
						job = await readCodexJob(jobId, ownerCheck);
						commandReceipt = receipt.detail;
						break;
					}
					case "steer": {
						const jobId = requireText(params.jobId, "jobId");
						ownerCheck = await jobManagementScope(ctx, jobId);
						job = await readCodexJob(jobId, ownerCheck);
						const actorId = await registerCodexRuntimeJob(owner.runtime, publicJobView(job));
						const message = await queueSubagentMessage(owner.runtime, { actorId, jobId,
							workstreamId: job.workstreamId ?? owner.workstreamId,
							from: RESEARCH_LEADER_ACTOR_ID, type: "steer", body: requireText(params.message, "message") });
						const receipt = await deliverSubagentMessage(owner.runtime, message, ctx);
						job = await readCodexJob(jobId, ownerCheck);
						commandReceipt = receipt.detail;
						break;
					}
					case "status":
					case "result": {
						const jobId = requireText(params.jobId, "jobId");
						ownerCheck = await jobManagementScope(ctx, jobId);
						job = await readCodexJob(jobId, ownerCheck);
						const terminalView = publicJobView(job);
						if (TERMINAL_JOB_STATUSES.has(terminalView.status) && owner.attachmentEpoch) {
							await acknowledgeDirectCodexTerminalResult({
								runtime: owner.runtime,
								job: terminalView,
								sessionId: owner.leaderSessionId,
								attachmentEpoch: owner.attachmentEpoch,
							});
							const id = eventId(terminalView);
							if (id) deliveredEvents.add(id);
						}
						break;
					}
					case "cancel": {
						const jobId = requireText(params.jobId, "jobId");
						abortCapabilityApprovals(jobId);
						ownerCheck = await jobManagementScope(ctx, jobId);
						job = await withCurrentLeader(owner, () => cancelCodexJob(jobId, ownerCheck));
						if (TERMINAL_JOB_STATUSES.has(job.status)) {
							await reconcileSubagentRuntimeAsks(owner.runtime, publicJobView(job));
						}
						break;
					}
					case "reconcile": {
						const jobId = requireText(params.jobId, "jobId");
						ownerCheck = await jobManagementScope(ctx, jobId);
						job = await withCurrentLeader(owner, () => reconcileCodexJobOutcome(jobId, {
							outcome: params.outcome,
							note: requireText(params.note, "note"),
							...ownerCheck,
						}));
						await reconcileSubagentRuntimeAsks(owner.runtime, publicJobView(job));
						commandReceipt = `Reconciled Codex job ${job.id} as ${job.status}.`;
						break;
					}
					case "messages": {
						const jobId = requireText(params.jobId, "jobId");
						ownerCheck = await jobManagementScope(ctx, jobId);
						const messages = await readCodexPeerMessages(jobId, ownerCheck);
						return { content: [{ type: "text", text: formatCodexPeerMessages(jobId, messages) }], details: { messages } };
					}
					case "settle_run": {
						const jobId = requireText(params.jobId, "jobId");
						ownerCheck = await jobManagementScope(ctx, jobId);
						await readCodexJob(jobId, ownerCheck);
						const run = await withCurrentLeader(owner, () => settleCodexExternalRun(DEFAULT_CODEX_JOB_ROOT, jobId, requireText(params.runId, "runId"), {
							status: params.outcome, note: requireText(params.note, "note"),
						}));
						await registerCodexRuntimeJob(owner.runtime, publicJobView(await readCodexJob(jobId, ownerCheck)));
						return { content: [{ type: "text", text: `External run ${run.id} recorded as ${run.status}; no process was stopped and no scientific validity judgment was inferred.` }], details: { run } };
					}
					case "release_resources": {
						const jobId = requireText(params.jobId, "jobId");
						ownerCheck = await jobManagementScope(ctx, jobId);
						await readCodexJob(jobId, ownerCheck);
						await withCurrentLeader(owner, () => releaseCodexResources(DEFAULT_CODEX_JOB_ROOT, jobId, { note: requireText(params.note, "note") }));
						return { content: [{ type: "text", text: `Released settled job ${jobId}'s resources based on the supplied inspection evidence; no process was stopped.` }], details: {} };
					}
					default:
						throw new Error(`Unsupported Codex action: ${params.action}`);
				}

				let view = publicJobView(job);
				await registerCodexRuntimeJob(owner.runtime, view);
				rememberJob(view, ctx);
				if ((params.action === "start" || params.action === "resume") && !effectiveBackground) {
					job = await waitForCodexJob(job.id, {
						signal,
						...ownerCheck,
						returnOnInputRequired: (current) => current.pendingRequest?.kind !== "host_capability" || !ctx.hasUI,
						onObserved: (current) => rememberJob(publicJobView(current), ctx),
						onUpdate: (current) => {
							const currentView = publicJobView(current);
							rememberJob(currentView, ctx);
							if (currentView.status === "input_required" && currentView.pendingRequest?.kind === "host_capability") {
								void deliverJobEvent(currentView, ctx).catch((error) => {
									if (!shuttingDown && ctx.hasUI) ctx.ui.notify(`Could not deliver Codex request: ${error instanceof Error ? error.message : String(error)}`, "warning");
								});
							}
							if (ctx.hasUI) ctx.ui.setWorkingMessage(formatCodexStatus(currentView));
							onUpdate?.({
								content: [{ type: "text", text: `Codex ${current.status}: ${current.progress}` }],
								details: currentView,
							});
						},
					});
					view = publicJobView(job);
					await registerCodexRuntimeJob(owner.runtime, view);
					rememberJob(view, ctx);
					if (view.status === "input_required") {
						await deliverJobEvent(view, ctx);
						monitorJob(view, ctx);
					}
				} else if (!TERMINAL_JOB_STATUSES.has(view.status)) {
					monitorJob(view, ctx);
				}

				return {
					content: [{
						type: "text",
						text: [
							commandReceipt, await designReceipt(view),
							params.action === "result" && params.resultSection
								? subagentResultSection(view, params.resultSection)
								: formatCodexJob(view),
						].filter(Boolean).join("\n"),
					}],
					details: view,
				};
			} catch (error) {
				if (ctx.hasUI) {
					ctx.ui.setStatus("subagent", `✗ ${backend}/${startRole} · call failed`);
				}
				throw error;
			} finally {
				if (ctx.hasUI) ctx.ui.setWorkingMessage();
			}
		},
	});
}
