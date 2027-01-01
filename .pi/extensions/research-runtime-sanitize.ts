import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { researchRolePrompt } from "../lib/research-prompts.mjs";
import { readCodexJob, supersedePendingCodexRequests } from "../lib/codex-jobs.mjs";
import { readResearchCompactionConfig, researchCompactionThresholds } from "../lib/research-compaction-policy.mjs";
import { getSubagentRuntimeAdapter } from "../lib/research-runtime-adapters.mjs";
import { DEFAULT_WORKSTREAM_ID } from "../lib/research-workstreams.mjs";
import { latestActionsByActor } from "../lib/runtime-projection.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RUNTIME_MESSAGE_KIND,
	initializeResearchRuntime,
	readRuntimeSnapshot,
	reconcileStaleRuntimeMailbox,
	runtimeActorBackend,
	runtimeActorRetired,
	runtimeActorTarget,
	unconsumedRuntimeMessages,
} from "../lib/research-runtime.mjs";

export type RuntimeContext = Awaited<ReturnType<typeof initializeResearchRuntime>>;
export type RuntimeSnapshot = Awaited<ReturnType<typeof readRuntimeSnapshot>>;
type RuntimeMessage = RuntimeSnapshot["messages"][number];
export type SessionInheritancePolicy = "project" | "clean" | "analysis";

const ACTIVE_ACTION_STATUSES = new Set(["starting", "running", "cancelling"]);
const RECOVERABLE_ACTION_STATUSES = new Set([...ACTIVE_ACTION_STATUSES, "input_required"]);
const CODEX_TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "outcome_unknown"]);
const TERMINAL_ASK_ACTION_STATES = new Set(["completed", "failed", "cancelled", "outcome_unknown"]);
const ANALYSIS_SAFE_TOOLS = new Set([
	"codemode",
	"bash",
	"read",
	"grep",
	"find",
	"ls",
	"research_memory_search",
	"research_memory_read",
	"ask_research_twin",
	"twin_signal",
	"twin_search",
	"research_branch_history",
	"web_search",
	"host_capability",
	"analysis_send_to_leader",
]);
const ANALYSIS_SUBAGENT_READ_ACTIONS = new Set(["status", "result", "missions", "messages"]);
const PROJECT_VIEW_MUTATING_TOOLS = new Set([
	"bash",
	"edit",
	"write",
	"record_experiment",
	"record_research_transition",
	"amend_project_state",
	"research_checkpoint",
	"import_research_evidence",
]);
const PROJECT_VIEW_READ_ONLY_SUBAGENT_ACTIONS = new Set(["status", "result", "missions", "messages"]);

export function projectViewToolMutates(
	toolName: string,
	input: Record<string, unknown> = {},
): boolean {
	if (toolName === "research_frontier") return input.action !== "view";
	if (toolName === "subagent") {
		return !PROJECT_VIEW_READ_ONLY_SUBAGENT_ACTIONS.has(String(input.action ?? ""));
	}
	return PROJECT_VIEW_MUTATING_TOOLS.has(toolName);
}

export function analysisSessionToolBlockReason(
	policy: SessionInheritancePolicy,
	toolName: string,
	input: Record<string, unknown> = {},
): string | null {
	if (policy !== "analysis") return null;
	if (toolName === "research_frontier" && input.action === "view") return null;
	if (ANALYSIS_SAFE_TOOLS.has(toolName)) return null;
	if (toolName === "subagent" && ANALYSIS_SUBAGENT_READ_ACTIONS.has(String(input.action ?? ""))) return null;
	if (toolName === "watch_run" && String(input.action ?? "") === "list") return null;
	return `Analysis Session cannot use ${toolName}: it may inspect local/remote evidence, including OS-sandboxed read-only project shell commands, but cannot modify code, run experiments, steer workers, or update Project State. Use analysis_send_to_leader, or /runtime promote <reason> to become the Leader Session.`;
}

export function buildLiveJobResolver(
	runtime: RuntimeContext,
	dependencies: {
		readJob?: typeof readCodexJob;
		supersedeRequests?: typeof supersedePendingCodexRequests;
		getAdapter?: typeof getSubagentRuntimeAdapter;
	} = {},
) {
	const readJob = dependencies.readJob ?? readCodexJob;
	const supersedeRequests = dependencies.supersedeRequests ?? supersedePendingCodexRequests;
	const getAdapter = dependencies.getAdapter ?? getSubagentRuntimeAdapter;
	return async ({ backend, jobId }: { backend: string | null; jobId: string; message: RuntimeMessage }) => {
		if (!jobId) return { checked: false as const };
		if (backend === "codex") {
			let job;
			try {
				job = await readJob(jobId, {
					expectedProjectKey: runtime.projectKey,
					expectedResearchBranchId: runtime.branchId,
					expectedLeaderActorId: RESEARCH_LEADER_ACTOR_ID,
				});
			} catch {
				// Missing, damaged, legacy, or cross-project jobs need explicit user review.
				return { checked: false as const };
			}
			if (CODEX_TERMINAL_STATUSES.has(job.status)) {
				await supersedeRequests(job.id, { terminalStatus: job.status }).catch(() => undefined);
			}
			return {
				checked: true as const,
				job,
				reason: CODEX_TERMINAL_STATUSES.has(job.status) ? "job_terminal" : undefined,
			};
		}
		if (backend === "pi" || backend === "antigravity") {
			const adapter = getAdapter(backend);
			if (!adapter || typeof adapter.status !== "function") return { checked: false as const };
			try {
				const job = await adapter.status({ jobId });
				if (!job) return { checked: true as const, live: false as const, reason: "session_closed" };
				if (job.retired || job.residency === "retired") {
					return { checked: true as const, live: false as const, reason: "actor_retired" };
				}
				return {
					checked: true as const,
					job,
					reason: job.status !== "input_required"
						? (CODEX_TERMINAL_STATUSES.has(job.status) ? "job_terminal" : "request_gone")
						: undefined,
				};
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				if (/Unknown subagent job/i.test(text)) {
					return { checked: true as const, live: false as const, reason: "session_closed" };
				}
				return { checked: false as const };
			}
		}
		return { checked: false as const };
	};
}

export async function reconcileStaleSubagentMailbox(
	runtime: RuntimeContext,
	snapshot: RuntimeSnapshot,
	dependencies: {
		readJob?: typeof readCodexJob;
		supersedeRequests?: typeof supersedePendingCodexRequests;
		getAdapter?: typeof getSubagentRuntimeAdapter;
		forSessionId?: string;
		forAttachmentEpoch?: string;
	} = {},
): Promise<RuntimeSnapshot> {
	const result = await reconcileStaleRuntimeMailbox(runtime, snapshot, {
		to: RESEARCH_LEADER_ACTOR_ID,
		forSessionId: dependencies.forSessionId,
		forAttachmentEpoch: dependencies.forAttachmentEpoch,
		resolveLiveJob: buildLiveJobResolver(runtime, dependencies),
	});
	return result.snapshot;
}

export const reconcileStaleCodexMailbox = reconcileStaleSubagentMailbox;

const STALE_ACTION_LINE_GLOBAL_RE = /^[ \t]*(?:Required action:|Then call subagent with action=respond|After configuration, send only a confirmation with subagent action=respond)[^\n]*$/gim;
const STALE_ACTION_LINE_SINGLE_RE = /^[ \t]*(?:Required action:|Then call subagent with action=respond|After configuration, send only a confirmation with subagent action=respond)[^\n]*$/im;
const DIGEST_SECTION_RE = /^(\d+\. \[([^\n\]]+)\] [^\n]+\n)((?:   [^\n]*(?:\n|$)|\n)*)/gm;
const DIGEST_IMPERATIVE_FOOTER = "No acknowledgement is required for results or notifications. Follow the exact required action on each open request or reconciliation card above.";

function staleAskReasonLabel(
	runtimeMessage: RuntimeMessage | undefined,
	actorById: Map<string, RuntimeSnapshot["actors"][number]>,
	actionById: Map<string, RuntimeSnapshot["actions"][number]>,
	latestActionByJobId: Map<string, RuntimeSnapshot["actions"][number]>,
	fallbackFrom?: string,
	fallbackJobId?: string,
): string | null {
	const tags: string[] = [];
	if (runtimeMessage?.status === "superseded") {
		tags.push("SUPERSEDED");
	}
	const from = String(runtimeMessage?.from ?? fallbackFrom ?? "").trim();
	if (from && actorById.get(from)?.retiredAt) {
		tags.push("ACTOR RETIRED");
	}
	const actionId = String(runtimeMessage?.metadata?.actionId ?? "").trim();
	const relatesTo = String(runtimeMessage?.relatesTo ?? "").trim();
	const jobId = String(runtimeMessage?.metadata?.jobId ?? fallbackJobId ?? "").trim();
	const matchedAction = (actionId ? actionById.get(actionId) : undefined)
		?? (relatesTo ? actionById.get(relatesTo) : undefined)
		?? (jobId ? (latestActionByJobId.get(jobId) ?? actionById.get(`action:${jobId}`)) : undefined);
	if (matchedAction && TERMINAL_ASK_ACTION_STATES.has(matchedAction.status)) {
		tags.push("JOB TERMINAL");
	}
	if (!tags.length) return null;
	return [...new Set(tags)].join(" / ");
}

function neutralizeSingleAskContent(text: string, reasonLabel: string): string {
	const stripped = text
		.replace(STALE_ACTION_LINE_GLOBAL_RE, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return `[EXPIRED / ${reasonLabel} — DO NOT RESPOND]\n${stripped}\n[Notice: This request is no longer active (${reasonLabel}). Do NOT call subagent action=respond.]`;
}

function neutralizeDigestContent(
	text: string,
	messageIds: string[],
	staleReasonById: Map<string, string>,
	hasRemainingLiveAskOrReconcile: boolean,
): string {
	let sectionIdx = 0;
	let matchedAnySection = false;
	let updated = text.replace(DIGEST_SECTION_RE, (full, headerLine: string, tags: string, body: string) => {
		matchedAnySection = true;
		const idx = sectionIdx;
		sectionIdx += 1;
		const idMatch = tags.match(/(?:^| \| )msg=([^|\s]+)/);
		const msgId = idMatch?.[1] ?? messageIds[idx] ?? "";
		const reasonLabel = staleReasonById.get(msgId);
		if (!reasonLabel) return full;
		const trimmedHeader = headerLine.replace(/\n$/, "");
		const cleanedBodyLines = body
			.split("\n")
			.filter((line) => !STALE_ACTION_LINE_SINGLE_RE.test(line.replace(/^   /, "")));
		while (cleanedBodyLines.length && cleanedBodyLines[cleanedBodyLines.length - 1] === "") {
			cleanedBodyLines.pop();
		}
		cleanedBodyLines.push(`   [EXPIRED / ${reasonLabel} — DO NOT RESPOND: Do not call subagent action=respond.]`);
		return `${trimmedHeader} [EXPIRED / ${reasonLabel} — DO NOT RESPOND]\n${cleanedBodyLines.join("\n")}\n`;
	});
	if (!matchedAnySection) {
		const reasons = [...new Set(staleReasonById.values())].join(" / ");
		return neutralizeSingleAskContent(text, reasons || "SUPERSEDED");
	}
	if (!hasRemainingLiveAskOrReconcile) {
		updated = updated.replace(
			DIGEST_IMPERATIVE_FOOTER,
			"All requests in this historical digest are expired/superseded — do not respond to them.",
		);
	} else {
		updated = updated.replace(
			DIGEST_IMPERATIVE_FOOTER,
			"No acknowledgement is required for results or notifications. Follow the exact required action only on active (non-expired) requests or reconciliation cards above.",
		);
	}
	return updated;
}

function mapCustomMessageText(message: any, transform: (text: string) => string): any {
	if (typeof message.content === "string") {
		const next = transform(message.content);
		return next === message.content ? message : { ...message, content: next };
	}
	if (Array.isArray(message.content)) {
		let changed = false;
		const nextContent = message.content.map((part: any) => {
			if (part?.type !== "text" || typeof part.text !== "string") return part;
			const nextText = transform(part.text);
			if (nextText === part.text) return part;
			changed = true;
			return { ...part, text: nextText };
		});
		return changed ? { ...message, content: nextContent } : message;
	}
	return message;
}

export function sanitizeRuntimeContextMessages(
	messages: any[],
	snapshot: RuntimeSnapshot,
	suppliedMessagesById?: Map<string, RuntimeMessage>,
): any[] {
	let runtimeMessagesById = suppliedMessagesById;
	if (!runtimeMessagesById) {
		const neededIds = new Set<string>();
		for (const message of messages) {
			if (message?.role !== "custom" || message.customType !== RUNTIME_MESSAGE_KIND) continue;
			if (message.details?.messageId) neededIds.add(String(message.details.messageId));
			if (Array.isArray(message.details?.messageIds)) {
				for (const id of message.details.messageIds) if (id) neededIds.add(String(id));
			}
		}
		if (!neededIds.size) return messages;
		runtimeMessagesById = new Map<string, RuntimeMessage>();
		for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
			const candidate = snapshot.messages[index];
			if (neededIds.has(candidate.id)) {
				runtimeMessagesById.set(candidate.id, candidate);
				if (runtimeMessagesById.size === neededIds.size) break;
			}
		}
	}

	let actorById: Map<string, RuntimeSnapshot["actors"][number]> | null = null;
	let actionById: Map<string, RuntimeSnapshot["actions"][number]> | null = null;
	let latestActionByJobId: Map<string, RuntimeSnapshot["actions"][number]> | null = null;
	const ensureIndexes = () => {
		if (!actorById) {
			actorById = new Map((snapshot.actors ?? []).map((actor) => [actor.id, actor]));
			actionById = new Map();
			latestActionByJobId = new Map();
			for (const action of snapshot.actions ?? []) {
				if (!action?.id) continue;
				actionById.set(action.id, action);
				const externalId = String(action.externalId ?? "").trim();
				if (externalId) latestActionByJobId.set(externalId, action);
			}
		}
	};

	let changed = false;
	const nextMessages = messages.map((message) => {
		if (message?.role !== "custom" || message.customType !== RUNTIME_MESSAGE_KIND) return message;
		const details = message.details ?? {};
		if (Array.isArray(details.messageIds) && details.messageIds.length > 0) {
			const messageIds = details.messageIds.map(String).filter(Boolean);
			const staleReasonById = new Map<string, string>();
			let hasRemainingLiveAskOrReconcile = false;
			for (const msgId of messageIds) {
				const rm = runtimeMessagesById!.get(msgId);
				if (!rm) continue;
				if (rm.type === "ask") {
					ensureIndexes();
					const reason = staleAskReasonLabel(rm, actorById!, actionById!, latestActionByJobId!);
					if (reason) staleReasonById.set(msgId, reason);
					else if (rm.status !== "consumed") hasRemainingLiveAskOrReconcile = true;
				} else if (rm.metadata?.status === "outcome_unknown") {
					ensureIndexes();
					const jobId = String(rm.metadata?.jobId ?? "").trim();
					const matchedAction = jobId ? (latestActionByJobId!.get(jobId) ?? actionById!.get(`action:${jobId}`)) : undefined;
					if (!matchedAction || matchedAction.status === "outcome_unknown") {
						hasRemainingLiveAskOrReconcile = true;
					}
				}
			}
			if (!staleReasonById.size) return message;
			const updated = mapCustomMessageText(message, (text) =>
				neutralizeDigestContent(text, messageIds, staleReasonById, hasRemainingLiveAskOrReconcile),
			);
			if (updated !== message) changed = true;
			return updated;
		}
		if (details.messageId) {
			const msgId = String(details.messageId);
			const rm = runtimeMessagesById!.get(msgId);
			const isAsk = rm ? rm.type === "ask" : details.type === "ask";
			if (!isAsk) return message;
			ensureIndexes();
			const reason = staleAskReasonLabel(
				rm,
				actorById!,
				actionById!,
				latestActionByJobId!,
				details.from ? String(details.from) : undefined,
				details.jobId ? String(details.jobId) : undefined,
			);
			if (!reason) return message;
			const updated = mapCustomMessageText(message, (text) => neutralizeSingleAskContent(text, reason));
			if (updated !== message) changed = true;
			return updated;
		}
		return message;
	});
	return changed ? nextMessages : messages;
}

export function sessionRoleContext(role: "analysis" | "leader", content: string): string {
	const rolePrompt = researchRolePrompt(role);
	return [`# Session role: ${role === "analysis" ? "Analysis" : "Leader"} Session`, rolePrompt, content]
		.filter(Boolean)
		.join("\n\n");
}

export function compact(text: string, limit = 160): string {
	const value = String(text ?? "").replace(/\s+/g, " ").trim();
	return value.length <= limit ? value : `${value.slice(0, limit - 3)}...`;
}

export function formatWorkstreamContextMessage(
	workstreamId: string,
	memory: {
		goal?: string;
		nextStep?: string;
		openQuestions?: string[];
		nextExperiment?: {
			question?: string;
			intervention?: string;
			distinguishingOutcomes?: string[];
			validityChecks?: string[];
		} | null;
		summary?: string;
	},
): string {
	const lines = [`[Research Workstream: ${workstreamId}]`];
	if (memory.goal) lines.push(`Goal: ${memory.goal}`);
	if (memory.nextStep) lines.push(`Next step: ${memory.nextStep}`);
	if (memory.summary) lines.push(`Summary: ${memory.summary}`);
	if (memory.openQuestions?.length) {
		lines.push("Open questions:");
		for (const question of memory.openQuestions) lines.push(`- ${question}`);
	}
	if (memory.nextExperiment) {
		const exp = memory.nextExperiment;
		const parts = [
			exp.question ? `question=${exp.question}` : "",
			exp.intervention ? `intervention=${exp.intervention}` : "",
			exp.distinguishingOutcomes?.length ? `outcomes=${exp.distinguishingOutcomes.join(" | ")}` : "",
			exp.validityChecks?.length ? `checks=${exp.validityChecks.join(" | ")}` : "",
		].filter(Boolean);
		if (parts.length) lines.push(`Next experiment: ${parts.join("; ")}`);
	}
	if (
		!memory.goal
		&& !memory.nextStep
		&& !memory.summary
		&& !memory.openQuestions?.length
		&& !memory.nextExperiment
	) {
		lines.push(
			workstreamId === DEFAULT_WORKSTREAM_ID
				? "Note: Active workstream is the default branch track (no goal recorded yet)."
				: "Note: Active workstream initialized with no stored memory or goal yet.",
		);
	}
	return lines.join("\n");
}

export function latestAssistantText(messages: any[]): string {
	for (const message of [...(messages ?? [])].reverse()) {
		if (message?.role !== "assistant") continue;
		const content = typeof message.content === "string"
			? message.content
			: Array.isArray(message.content)
				? message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
				: "";
		if (content.trim()) return content.trim();
	}
	return "";
}

export function handoffKind(toolNames: Set<string>): string {
	if (toolNames.has("record_research_transition")) return "research-route-change";
	if (toolNames.has("record_experiment")) return "research-evidence";
	if (toolNames.has("subagent")) return "delegated-project-work";
	return "leader-project-task";
}

function runtimeDisplayBody(content: string): string {
	const lines = String(content ?? "").replace(/\r\n/g, "\n").split("\n");
	if (/^\[Research Runtime\b/.test(lines[0] ?? "")) lines.shift();
	return lines.join("\n").trim();
}

export function codexRuntimeMessagePreview(content: string, limit = 360): string {
	const body = runtimeDisplayBody(content);
	const summary = body.match(/(?:^|\n)(?:Result|Summary|Question):\s*([^\n]+)/)?.[1]
		?? body.match(/(?:^|\n)Outcome:\s*([^\n]+)/)?.[1]
		?? body;
	return compact(summary, limit);
}

export function codexRuntimeMessageMarkdown(content: string): string {
	const body = runtimeDisplayBody(content);
	if (/^RUNTIME (?:RESULT|REQUEST|RECONCILIATION|STATUS|MESSAGE)/.test(body)) {
		return body
			.replace(/^(RUNTIME (?:RESULT|REQUEST|RECONCILIATION|STATUS|MESSAGE))$/m, "## $1")
			.replace(/^(Decision evidence|Material uncertainty|Remaining work|Options|Write scope|Known external runs|Content):\s*$/gm, "### $1")
			.replace(/^((?:Required|Next) action: .+)$/gm, "> $1")
			.replace(/^(To read (?:one|the complete)[^\n]+)$/gm, "> $1")
			.trim();
	}
	const summaryIndex = body.search(/(?:^|\n)Summary:/);
	const relevant = summaryIndex >= 0 ? body.slice(summaryIndex + (body[summaryIndex] === "\n" ? 1 : 0)) : body;
	return relevant
		.replace(/^Summary:\s*/m, "## Summary\n\n")
		.replace(/^(Evidence|Actions taken|Changed files|Checks|External effects|Uncertainties):\s*$/gm, "## $1")
		.replace(/^Recommended next step:\s*/m, "## Recommended next step\n\n")
		.replace(/^Error:\s*/m, "## Error\n\n")
		.replace(/^(Use subagent[^\n]*)$/gm, "> $1")
		.trim();
}

export function splitTargetAndBody(input: string): { target: string; body: string } {
	const match = input.trim().match(/^(@[^\s]+)\s+([\s\S]+)$/);
	if (!match) throw new Error("Expected @actor followed by a message");
	return { target: match[1], body: match[2].trim() };
}

function latestActionsForSnapshot(snapshot: RuntimeSnapshot) {
	return latestActionsByActor(snapshot.actions) as Map<string, RuntimeSnapshot["actions"][number]>;
}

export function runtimeActorSummary(snapshot: RuntimeSnapshot) {
	const latest = latestActionsForSnapshot(snapshot);
	let active = 0;
	let waiting = 0;
	for (const actor of snapshot.actors) {
		if (runtimeActorRetired(actor)) continue;
		const status = latest.get(actor.id)?.status;
		if (status === "input_required") waiting += 1;
		else if (ACTIVE_ACTION_STATUSES.has(status)) active += 1;
	}
	return { active, waiting, registered: snapshot.actors.filter((actor) => !runtimeActorRetired(actor)).length };
}

export function runtimeRotationReadiness(snapshot: RuntimeSnapshot) {
	const blockers: string[] = [];
	const revision = snapshot.revision ?? 0;
	const stateRevision = snapshot.projectState?.revision ?? 0;
	const unknown = snapshot.actions.filter((action) => action.status === "outcome_unknown");
	const untrackedActive = snapshot.actions.filter((action) =>
		RECOVERABLE_ACTION_STATUSES.has(action.status) && !action.externalId,
	);
	if (!snapshot.projectState) blockers.push("no structured Project State is available");
	else if (revision > stateRevision) blockers.push(`${revision - stateRevision} Project revision(s) have not reached structured state`);
	if (unknown.length) blockers.push(`${unknown.length} executor outcome(s) are unknown`);
	if (untrackedActive.length) blockers.push(`${untrackedActive.length} active Action(s) have no recoverable external identity`);
	return {
		ready: blockers.length === 0,
		blockers,
		projectRevision: revision,
		stateRevision,
		activeActionIds: snapshot.actions
			.filter((action) => RECOVERABLE_ACTION_STATUSES.has(action.status))
			.map((action) => action.id),
		openMessageIds: unconsumedRuntimeMessages(snapshot, { to: RESEARCH_LEADER_ACTOR_ID }).map((message) => message.id),
	};
}

export function formatRuntimeStatus(
	projectKey: string,
	snapshot: RuntimeSnapshot,
	inheritancePolicy: SessionInheritancePolicy = "project",
	workstreamOptions: { activeWorkstreamId?: string; deferredOtherWorkstreamCount?: number } = {},
): string {
	const { active, waiting } = runtimeActorSummary(snapshot);
	const open = unconsumedRuntimeMessages(snapshot).length;
	const wsId = workstreamOptions.activeWorkstreamId && workstreamOptions.activeWorkstreamId !== DEFAULT_WORKSTREAM_ID
		? workstreamOptions.activeWorkstreamId
		: "";
	const deferredOther = Number(workstreamOptions.deferredOtherWorkstreamCount ?? 0);
	const states = [
		wsId ? `ws:${wsId}` : "",
		active ? `${active} active` : "",
		waiting ? `${waiting} waiting` : "",
	].filter(Boolean);
	if (!states.length) states.push("idle");
	if (open) states.push(`${open} open`);
	if (deferredOther > 0) states.push(`${deferredOther} other-ws`);
	if (inheritancePolicy === "clean") states.push("clean context");
	if (inheritancePolicy === "analysis") states.push("analysis only");
	return `Runtime · ${states.join(" · ")}`;
}

export function runtimeHealth(
	snapshot: RuntimeSnapshot,
	usage: ReturnType<ExtensionContext["getContextUsage"]>,
	branchEntries: any[],
	inheritancePolicy: SessionInheritancePolicy = "project",
	model?: { id?: string; provider?: string; contextWindow?: number },
	compactConfig = readResearchCompactionConfig(),
) {
	const thresholds = researchCompactionThresholds(model, compactConfig);
	const actionSummary = runtimeActorSummary(snapshot);
	const unknown = snapshot.actions.filter((action) => action.status === "outcome_unknown").length;
	const compactions = branchEntries.filter((entry) => entry.type === "compaction").length;
	const memoryLag = Math.max(0, (snapshot.revision ?? 0) - (snapshot.projectState?.revision ?? 0));
	const tokens = usage?.tokens ?? null;
	const baseRotation = runtimeRotationReadiness(snapshot);
	const rotation = inheritancePolicy === "clean"
		? { ...baseRotation, ready: false, blockers: ["current Session intentionally has clean context; use /runtime inherit before a Project-aware handoff", ...baseRotation.blockers] }
		: inheritancePolicy === "analysis"
			? { ...baseRotation, ready: false, blockers: ["current Session is analysis-only; use /runtime promote before a Leader handoff", ...baseRotation.blockers] }
		: baseRotation;
	let recommendation = "continue";
	let reason = "No Runtime recovery issue or context-pressure threshold currently requires intervention.";
	if (unknown) {
		recommendation = "reconcile";
		reason = `${unknown} executor outcome(s) are unknown; inspect external state before further writes.`;
	} else if (memoryLag > 0) {
		recommendation = actionSummary.active || actionSummary.waiting ? "continue-then-compact" : "compact";
		reason = `${memoryLag} Project transition/evidence revision(s) are newer than structured state${actionSummary.active || actionSummary.waiting ? "; let active work settle, then refresh state" : "; compact can refresh state now"}.`;
	} else if (tokens !== null && tokens >= thresholds.hardTokens) {
		recommendation = "compact";
		reason = `Context is at or above the ${thresholds.hardTokens.toLocaleString()} hard research threshold.`;
	} else if (tokens !== null && tokens >= thresholds.softTokens) {
		recommendation = rotation.ready && compactions >= 2 && !actionSummary.active && !actionSummary.waiting ? "consider-rotation" : "compact";
		reason = recommendation === "consider-rotation"
			? "A structured project state exists, actions are settled, and context pressure is high; a fresh Session may now be cheaper than another long continuation."
			: "Context is above the soft research threshold; compact before evidence is displaced by overflow.";
	}
	return {
		tokens,
		contextWindow: usage?.contextWindow ?? null,
		percent: usage?.percent ?? null,
		compactions,
		unknown,
		memoryLag,
		memoryStatus: inheritancePolicy === "clean" ? "paused" : snapshot.projectState ? (memoryLag ? "stale" : "current") : "missing",
		inheritancePolicy,
		...actionSummary,
		...rotation,
		recommendation,
		reason,
	};
}

export function formatRuntimeHealth(health: ReturnType<typeof runtimeHealth>): string {
	return [
		`Context: ${health.tokens?.toLocaleString() ?? "unknown"}/${health.contextWindow?.toLocaleString() ?? "unknown"}${health.percent === null ? "" : ` (${health.percent.toFixed(1)}%)`}`,
		`Session: ${health.compactions} compaction(s)`,
		`Runtime: ${health.active} active · ${health.waiting} waiting · ${health.unknown} outcome_unknown`,
		`Project memory: ${health.memoryStatus === "paused" ? "paused for this clean Session" : health.memoryStatus === "missing" ? "missing (no structured Project State)" : health.memoryLag ? `${health.memoryLag} revision(s) pending synthesis` : "current"}`,
		`Rotation: ${health.ready ? "ready for /runtime rotate" : `blocked (${health.blockers.join("; ")})`}`,
		`Recommendation: ${health.recommendation}`,
		health.reason,
		"Lifecycle remains manual: Research Pi never rotates or reconciles automatically.",
	].join("\n");
}

export function actorLines(snapshot: RuntimeSnapshot, activeOnly = true): string {
	if (!snapshot.actors.length) return "No Runtime Actors are registered for this project.";
	const latest = latestActionsForSnapshot(snapshot);
	const summary = runtimeActorSummary(snapshot);
	const visibleActors = activeOnly
		? snapshot.actors.filter((actor) => {
			const status = latest.get(actor.id)?.status;
			return !runtimeActorRetired(actor) && (status === "input_required" || ACTIVE_ACTION_STATUSES.has(status));
		})
		: snapshot.actors;
	const stateSummary = [
		summary.active ? `${summary.active} active` : "",
		summary.waiting ? `${summary.waiting} waiting` : "",
	].filter(Boolean).join(" · ") || "idle";
	return [
		`Project ${snapshot.projectKey} · ${stateSummary} · ${summary.registered} registered`,
		...(visibleActors.length ? visibleActors.map((actor) => {
			const attachment = snapshot.attachments.find((candidate) => candidate.actorId === actor.id);
			const latestAction = latest.get(actor.id);
			const target = `@${runtimeActorTarget(actor)}`;
			let state;
			if (runtimeActorRetired(actor)) state = "retired";
			else if (actor.kind === "user") state = "present";
			else if (latestAction?.status === "input_required") state = "waiting for input";
			else if (ACTIVE_ACTION_STATUSES.has(latestAction?.status)) state = `active (${latestAction.status})`;
			else if (runtimeActorBackend(actor)) {
				state = actor.metadata?.backendSessionId || actor.metadata?.threadId
					? `suspended (${latestAction?.status ?? "resumable"})`
					: latestAction?.status ?? "registered";
			} else state = attachment ? `attached ${String(attachment.sessionId).slice(-8)}` : "detached";
			const backend = runtimeActorBackend(actor);
			const runner = backend
				? `${backend} · ${actor.role ?? actor.metadata?.role ?? actor.metadata?.mode ?? "general"} · ${actor.model ?? actor.metadata?.model ?? "inherit"} · thinking ${actor.thinking ?? actor.metadata?.thinking ?? "inherit"}`
				: actor.kind;
			return `- ${target} · ${actor.id === RESEARCH_LEADER_ACTOR_ID ? "Leader Session" : actor.label} · ${runner} · ${state}`;
		}) : ["No active Runtime Actor. Use /actors all to inspect registered and suspended Actors."]),
	].join("\n");
}

export function inboxLines(snapshot: Awaited<ReturnType<typeof readRuntimeSnapshot>>, includeSettled = false): string {
	const messages = snapshot.messages
		.filter((message) => includeSettled || message.status === "queued" || message.status === "delivered")
		.slice(-30)
		.reverse();
	if (!messages.length) return includeSettled ? "The project Runtime mailbox is empty." : "No open Runtime messages.";
	return messages
		.map((message) => `${message.status.padEnd(10)} ${message.type.padEnd(7)} ${message.id} · ${message.from} -> ${message.to}\n${compact(message.body, 240)}`)
		.join("\n\n");
}
