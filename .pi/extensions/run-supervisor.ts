import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { Type } from "typebox";
import {
	RESEARCH_LEADER_ACTOR_ID,
	createRuntimeMessage,
	readRuntimeSnapshot,
	resolveResearchRuntime,
	runtimeActorAttachment,
	runtimeResearchTrack,
	runtimeScopeOptions,
	runtimeSessionInheritancePolicy,
} from "../lib/research-runtime.mjs";
import { resolveSessionWorkstream } from "../lib/research-workstreams.mjs";
import { authorizeWatchReadPath, getRunSupervisor } from "../lib/run-supervisor.mjs";

export const RUN_SUPERVISOR_ACTOR_ID = "run-supervisor";

function formatSettledMessageBody(watch: any): string {
	if (watch.kind === "timer") {
		return `SCHEDULED TASK\nWatch: ${watch.id}\nScheduled for: ${watch.at}\nSummary: ${watch.label}`;
	}
	const lines = [
		"EXTERNAL RUN SETTLED",
		`Watch: ${watch.id} (${watch.kind})`,
		`Label: ${watch.label}`,
		`Status: ${watch.status}`,
		watch.workstreamId ? `Workstream: ${watch.workstreamId}` : null,
		`Summary: ${watch.summary ?? `${watch.label} settled as ${watch.status}.`}`,
	].filter(Boolean);
	return lines.join("\n");
}

async function recordWatchSettledMessage(watch: any, fallbackCwd?: string): Promise<void> {
	const targetCwd = watch.cwd ?? fallbackCwd;
	if (!targetCwd) return;
	const runtime = await resolveResearchRuntime(
		targetCwd,
		watch.projectKey
			? runtimeScopeOptions(watch)
			: (watch.runtimeRoot ? { runtimeRoot: watch.runtimeRoot } : {}),
	);
	await createRuntimeMessage(runtime, {
		id: watch.kind === "timer"
			? `msg-supervisor-${watch.id}-${Date.parse(watch.at)}`
			: `msg-supervisor-${watch.id}`,
		type: "result",
		from: RUN_SUPERVISOR_ACTOR_ID,
		to: RESEARCH_LEADER_ACTOR_ID,
		body: formatSettledMessageBody(watch),
		metadata: {
			watchId: watch.id,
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
		default: target = `slurm=${watch.jobId}${watch.slurmState ? ` (${watch.slurmState})` : ""}`;
	}
	const workstream = watch.workstreamId ? ` workstream=${watch.workstreamId}` : "";
	const summary = watch.summary ? ` — ${watch.summary}` : "";
	return `- ${watch.id} [${watch.status}] (${watch.kind}) ${watch.label} (${target}${workstream})${summary}`;
}

export default function runSupervisorExtension(pi: ExtensionAPI) {
	const stateRoot = resolve(process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	let lastCwd: string | undefined;
	const supervisor = getRunSupervisor({
		stateRoot,
		onSettled: async (watch: any) => {
			await recordWatchSettledMessage(watch, lastCwd);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		if (ctx?.cwd) {
			lastCwd = ctx.cwd;
			try {
				const runtime = await resolveResearchRuntime(ctx.cwd);
				await supervisor.rehydrate({
					projectKey: runtime.projectKey,
					branchId: runtime.branchId ?? null,
					workspaceKey: runtime.workspaceKey,
				});
				return;
			} catch {
				// Fall back to unscoped rehydrate if runtime cannot be resolved.
			}
		}
		await supervisor.rehydrate();
	});

	pi.registerTool({
		name: "watch_run",
		label: "Watch Run or Schedule Task",
		description:
			"Monitor a file, PID, or Slurm job, or schedule a task for the Leader by time. The Host delivers due tasks to the workstream mailbox.",
		promptSnippet: "Start, list, or cancel external watches and scheduled tasks",
		promptGuidelines: [
			"Use watch_run instead of sleeping or polling in bash for Slurm jobs, PIDs, or output files.",
			"For reminders and scheduled tasks, use kind=timer with the task in label. Set afterMs for a delay, at for a timestamp, or everyMs for a fixed interval. Missed intervals produce one catch-up when the Host resumes.",
			"start and cancel require the attached Leader Session; list is read-only and allowed from Analysis Sessions too.",
		],
		parameters: Type.Object({
			action: Type.Union([Type.Literal("start"), Type.Literal("list"), Type.Literal("cancel")]),
			kind: Type.Optional(Type.Union([Type.Literal("file"), Type.Literal("pid"), Type.Literal("slurm"), Type.Literal("timer")])),
			id: Type.Optional(Type.String({ maxLength: 120, description: "Watch ID for cancel" })),
			label: Type.Optional(Type.String({ maxLength: 200 })),
			afterMs: Type.Optional(Type.Integer({ minimum: 1, description: "Delay before the first timer firing in milliseconds" })),
			at: Type.Optional(Type.String({ description: "First firing as an ISO timestamp with a time zone, e.g. 2026-11-29T09:00:00+09:00" })),
			everyMs: Type.Optional(Type.Integer({ minimum: 1, description: "Repeat interval in milliseconds; defaults the first firing to one interval from now" })),
			workstreamId: Type.Optional(Type.String({ maxLength: 120 })),
			timeoutMs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
			path: Type.Optional(Type.String({ maxLength: 1000, description: "File path for kind='file'" })),
			nonEmpty: Type.Optional(Type.Boolean({ description: "Wait for non-empty file for kind='file'" })),
			matchPattern: Type.Optional(Type.String({ maxLength: 500, description: "Regex pattern for kind='file'" })),
			pid: Type.Optional(Type.Integer({ minimum: 1, description: "Process ID for kind='pid'" })),
			exitCodeFile: Type.Optional(Type.String({ maxLength: 1000, description: "Optional exit code file for kind='pid'" })),
			successFile: Type.Optional(Type.String({ maxLength: 1000, description: "Optional success marker file for kind='pid'" })),
			jobId: Type.Optional(Type.String({ maxLength: 120, description: "Slurm job ID for kind='slurm'" })),
			status: Type.Optional(Type.Union([
				Type.Literal("all"),
				Type.Literal("watching"),
				Type.Literal("completed"),
				Type.Literal("failed"),
				Type.Literal("timed_out"),
				Type.Literal("cancelled"),
			])),
			allScopes: Type.Optional(Type.Boolean({ description: "For list: include watches across all branches in stateRoot" })),
		}, { additionalProperties: false }),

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
				const text = watches.length
					? `Watches (${watches.length}):\n${watches.map(formatWatchSummaryLine).join("\n")}`
					: "No matching watches.";
				return {
					content: [{ type: "text", text }],
					details: { action: "list", count: watches.length, watches },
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
				await supervisor.rehydrate({
					projectKey: runtime.projectKey,
					branchId: runtime.branchId ?? null,
					workspaceKey: runtime.workspaceKey,
				});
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
			const pathsToAuthorize = params.kind === "file"
				? [params.path].filter((value): value is string => typeof value === "string" && value.trim().length > 0)
				: params.kind === "pid"
					? [params.exitCodeFile, params.successFile].filter((value): value is string => typeof value === "string" && value.trim().length > 0)
					: [];
			for (const targetPath of pathsToAuthorize) {
				const auth = await authorizeWatchReadPath(
					targetPath,
					{
						cwd: targetCwd,
						projectRoot: targetCwd,
						capabilitySessionId,
					},
					{ sessionId: capabilitySessionId },
				);
				if (!auth.allowed) {
					throw new Error(auth.reason ?? `Read authorization denied for path: ${targetPath}`);
				}
			}

			const explicitWorkstreamId = typeof params.workstreamId === "string" && params.workstreamId.trim()
				? params.workstreamId.trim()
				: null;
			const workstreamId = explicitWorkstreamId ?? resolveSessionWorkstream(ctx.sessionManager.getBranch?.() ?? []);
			const track = runtimeResearchTrack(snapshot);
			supervisor.registerScope({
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
				content: [{ type: "text", text: watch.kind === "timer" ? formatWatchSummaryLine(watch) : `Started watch ${watch.id} (${watch.kind}: ${watch.label}).` }],
				details: { action: "start", watch },
			};
		},
	});
}
