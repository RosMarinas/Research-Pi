import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { watchRunParameters } from "../lib/subagent-run-watch.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	createRuntimeMessage,
	readRuntimeSnapshot,
	resolveResearchRuntime,
	runtimeActorAttachment,
	runtimeActorRetired,
	runtimeResearchTrack,
	runtimeScopeOptions,
	runtimeSessionInheritancePolicy,
} from "../lib/research-runtime.mjs";
import { resolveSessionWorkstream } from "../lib/research-workstreams.mjs";
import { getRunSupervisor, pendingWatchDeliveries } from "../lib/run-supervisor.mjs";

export const RUN_SUPERVISOR_ACTOR_ID = "run-supervisor";

function formatSettledMessageBody(watch: any): string {
	if (watch.kind === "timer") {
		return `SCHEDULED TASK\nWatch: ${watch.id}\nScheduled for: ${watch.at}\nSummary: ${watch.label}`;
	}
	const lines = [
		"EXTERNAL RUN SETTLED",
		`Watch: ${watch.id} (${watch.kind})`,
		`Label: ${watch.label}`,
		watch.sshTarget ? `Slurm host: ${watch.sshTarget}` : null,
		`Status: ${watch.status}`,
		watch.workstreamId ? `Workstream: ${watch.workstreamId}` : null,
		`Summary: ${watch.summary ?? `${watch.label} settled as ${watch.status}.`}`,
	].filter(Boolean);
	return lines.join("\n");
}

async function recordWatchSettledMessage(watch: any, fallbackCwd?: string) {
	const targetCwd = watch.cwd ?? fallbackCwd;
	if (!targetCwd) return;
	const runtime = await resolveResearchRuntime(
		targetCwd,
		watch.projectKey
			? runtimeScopeOptions(watch)
			: (watch.runtimeRoot ? { runtimeRoot: watch.runtimeRoot } : {}),
	);
	if (watch.ownerActorId) {
		const { actors } = await readRuntimeSnapshot(runtime);
		if (runtimeActorRetired(actors.find(actor => actor.id === watch.ownerActorId))) return { retired: true };
	}
	await createRuntimeMessage(runtime, {
		id: watch.kind === "timer"
			? `msg-supervisor-${watch.id}-${Date.parse(watch.at)}`
			: `msg-supervisor-${watch.id}`,
		type: watch.ownerActorId ? "notify" : "result",
		from: RUN_SUPERVISOR_ACTOR_ID,
		to: watch.ownerActorId ?? RESEARCH_LEADER_ACTOR_ID,
		body: formatSettledMessageBody(watch) + (watch.ownerActorId ? "\nContinue your analysis in this conversation using the observed result." : ""),
		metadata: {
			watchId: watch.id,
			workspaceKey: watch.workspaceKey,
			...(watch.sshTarget ? { sshTarget: watch.sshTarget } : {}),
			...(watch.ownerActorId ? { jobId: watch.ownerJobId, watchThreadId: watch.ownerThreadId, afterTurn: true } : {}),
			kind: watch.kind,
			status: watch.status,
			label: watch.label ?? null,
			workstreamId: watch.workstreamId ?? null,
			summary: watch.summary ?? null,
		},
		trackRef: watch.researchTrackRef ?? undefined,
	});
}

function formatWatchSummaryLine(watch: any): string {
	let target;
	switch (watch.kind) {
		case "timer": target = `at=${watch.at}${watch.everyMs ? ` every=${watch.everyMs}ms` : ""}`; break;
		case "file": target = watch.path; break;
		case "pid": target = `pid=${watch.pid}`; break;
		default: target = `slurm=${watch.jobId} host=${watch.sshTarget || "local"}${watch.slurmState ? ` (${watch.slurmState})` : ""}`;
	}
	const workstream = watch.workstreamId ? ` workstream=${watch.workstreamId}` : "";
	const summary = watch.summary ? ` — ${watch.summary}` : "";
	const status = watch.deliveryState === "pending" ? (watch.lastError ? "delivery failed" : "pending delivery")
		: watch.lastError ? "probe failed" : watch.kind !== "timer" && !watch.lastCheckedAt && watch.status === "watching" ? "registered" : watch.status;
	return `- ${watch.id} [${status}] (${watch.kind}) ${watch.label} (${target}${workstream})${summary}${watch.lastError ? " — " + watch.lastError : ""}`;
}

export default function runSupervisorExtension(pi: ExtensionAPI) {
	const stateRoot = resolve(process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	let lastCwd: string | undefined;
	let notify: ((text: string) => void) | undefined;
	const registeredScopes = new Map<string, { projectKey: string; branchId: string | null; workspaceKey: string }>();
	const supervisor = getRunSupervisor({
		stateRoot,
		onSettled: (watch: any) => recordWatchSettledMessage(watch, lastCwd),
		onWarning: (watch: any, error: string) => notify?.(`Watch ${watch.id} (${watch.sshTarget || watch.kind}): ${error}`),
	});

	const trackScope = (scope: { projectKey: string; branchId: string | null; workspaceKey: string }, registerOnSupervisor = true) => {
		const key = `${scope.projectKey}:${scope.branchId ?? ""}:${scope.workspaceKey ?? ""}`;
		if (registeredScopes.has(key)) return false;
		registeredScopes.set(key, scope);
		if (registerOnSupervisor) supervisor.registerScope(scope);
		return true;
	};

	pi.on("session_start", async (_event, ctx) => {
		notify = ctx.hasUI ? text => ctx.ui.notify(text, "warning") : undefined;
		if (ctx?.cwd) {
			lastCwd = ctx.cwd;
			try {
				const runtime = await resolveResearchRuntime(ctx.cwd);
				const scope = {
					projectKey: runtime.projectKey,
					branchId: runtime.branchId ?? null,
					workspaceKey: runtime.workspaceKey,
				};
				const isNewScope = trackScope(scope, false);
				await supervisor.observeRegistrations(isNewScope ? scope : undefined);
				return;
			} catch {
				// Fall back to unscoped rehydrate if runtime cannot be resolved.
			}
		}
		await supervisor.rehydrate();
	});

	pi.on("session_shutdown", () => {
		notify = undefined;
		for (const scope of registeredScopes.values()) {
			supervisor.unregisterScope?.(scope);
		}
		registeredScopes.clear();
	});

	pi.registerTool({
		name: "watch_run",
		label: "Watch Run or Schedule Task",
		description:
			"Monitor a file, PID, or Slurm job, or schedule a task for the Leader by time. The Host delivers due tasks to the workstream mailbox.",
		promptSnippet: "Start, list, or cancel external watches and scheduled tasks",
		promptGuidelines: [
			"Use watch_run instead of sleeping or polling in bash for Slurm jobs, PIDs, or output files.",
			"For remote Slurm always set sshTarget to the cluster login alias. Omitting it runs locally. A label does not route probes. Check list for probe errors and undelivered notifications.",
			"For reminders and scheduled tasks, use kind=timer with the task in label. Set afterMs for a delay, at for a timestamp, or everyMs for a fixed interval. Missed intervals produce one catch-up when the Host resumes.",
			"start and cancel require the attached Leader Session; list is read-only and allowed from Analysis Sessions too.",
		],
		parameters: watchRunParameters,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (ctx?.cwd) lastCwd = ctx.cwd;
			const runtime = await resolveResearchRuntime(ctx.cwd);
			const sessionId = ctx.sessionManager.getSessionId();
			const snapshot = await readRuntimeSnapshot(runtime);

			if (params.action === "list") {
				const watches = params.allScopes
					? await supervisor.listAll({
						status: params.status,
						kind: params.kind,
						workstreamId: params.workstreamId,
						projectKey: runtime.projectKey,
					})
					: await supervisor.listAll({
						status: params.status,
						kind: params.kind,
						workstreamId: params.workstreamId,
						projectKey: runtime.projectKey,
						branchId: runtime.branchId ?? null,
					});
				const pending = pendingWatchDeliveries(snapshot, runtime).filter(item => !params.kind || params.kind === item.kind);
				let text = watches.length
					? `Watches (${watches.length}):\n${watches.map(formatWatchSummaryLine).join("\n")}`
					: "No matching watches.";
				if (pending.length) text += "\nPending deliveries: " + pending.length + "\n" + pending.map(item =>
					`- ${item.kind} → ${item.ownerActorId || "Leader"} since ${item.createdAt}: ${item.label}`).join("\n");
				return {
					content: [{ type: "text", text }],
					details: { action: "list", count: watches.length, watches, pending },
				};
			}

			const policy = runtimeSessionInheritancePolicy(ctx.sessionManager.getBranch?.() ?? [], snapshot, sessionId);
			if (policy === "analysis") {
				throw new Error(`Analysis Session cannot ${params.action} external run watches; use action='list' to inspect, or /runtime promote <reason> to become the Leader Session.`);
			}
			const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId);
			if (!attachment?.epoch) {
				const current = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID);
				const owner = current ? `attached to Session ${current.sessionId}` : "currently detached";
				throw new Error(`Project ${runtime.projectKey} is ${owner}; this Session does not hold its Leader attachment. Use /runtime takeover <reason> before calling watch_run with action='${params.action}'.`);
			}

			if (params.action === "cancel") {
				if (!params.id) throw new Error("watch_run action='cancel' requires id");
				const allWatches = await supervisor.listAll();
				const existing = allWatches.find((item: any) => item.id === params.id);
				if (!existing) throw new Error(`Unknown watch: ${params.id}`);
				if ((existing.projectKey ?? null) !== runtime.projectKey) {
					throw new Error(`Watch ${params.id} belongs to another project`);
				}
				if ((existing.branchId ?? null) !== (runtime.branchId ?? null)) {
					throw new Error(
						`Watch ${params.id} belongs to sibling branch ${existing.branchId ?? "default"} and cannot be cancelled from branch ${runtime.branchId ?? "default"}`,
					);
				}
				const scope = {
					projectKey: runtime.projectKey,
					branchId: runtime.branchId ?? null,
					workspaceKey: runtime.workspaceKey,
				};
				trackScope(scope);
				await supervisor.rehydrate();
				const cancelled = await supervisor.cancel(params.id);
				if (!cancelled) {
					throw new Error(`Watch ${params.id} is no longer active or was not found`);
				}
				if (cancelled.status !== "cancelled") {
					throw new Error(`Watch ${params.id} already settled with status ${cancelled.status} and cannot be cancelled`);
				}
				return {
					content: [{ type: "text", text: `Cancelled watch ${cancelled.id} (${cancelled.label}).` }],
					details: { action: "cancel", watch: cancelled },
				};
			}

			if (!params.kind) throw new Error("watch_run action='start' requires kind ('file' | 'pid' | 'slurm' | 'timer')");
			const targetCwd = runtime.workspaceRoot ?? ctx.cwd;
			const capabilitySessionId = process.env.RESEARCH_PI_CAPABILITY_SESSION_ID ?? sessionId;

			const explicitWorkstreamId = typeof params.workstreamId === "string" && params.workstreamId.trim()
				? params.workstreamId.trim()
				: null;
			const workstreamId = explicitWorkstreamId ?? resolveSessionWorkstream(ctx.sessionManager.getBranch?.() ?? []);
			const track = runtimeResearchTrack(snapshot);
			trackScope({
				projectKey: runtime.projectKey,
				branchId: runtime.branchId ?? null,
				workspaceKey: runtime.workspaceKey,
			});
			const watch = await supervisor.start({
				kind: params.kind,
				label: params.label,
				afterMs: params.afterMs,
				at: params.at,
				everyMs: params.everyMs,
				workstreamId,
				timeoutMs: params.timeoutMs,
				path: params.path,
				nonEmpty: params.nonEmpty,
				matchPattern: params.matchPattern,
				pid: params.pid,
				exitCodeFile: params.exitCodeFile,
				successFile: params.successFile,
				jobId: params.jobId,
				sshTarget: params.sshTarget,
				grantId: params.grantId,
				cwd: targetCwd,
				projectRoot: targetCwd,
				projectKey: runtime.projectKey,
				branchId: runtime.branchId ?? null,
				workspaceKey: runtime.workspaceKey,
				runtimeRoot: runtime.runtimeRoot,
				researchTrackRef: track.ref,
				capabilitySessionId,
			});
			return {
				content: [{ type: "text", text: ["timer","slurm"].includes(watch.kind) ? formatWatchSummaryLine(watch) : `Started watch ${watch.id} (${watch.kind}: ${watch.label}).` }],
				details: { action: "start", watch },
			};
		},
	});
}
