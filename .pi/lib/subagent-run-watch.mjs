import { join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { createRunSupervisor } from "./run-supervisor.mjs";

export const watchRunParameters = Type.Object({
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
	sshTarget: Type.Optional(Type.String({ minLength: 1, maxLength: 255, description: "Slurm only: [user@]host[:port] where squeue and sacct run. Omit only for local Slurm. The label never selects a host." })),
	grantId: Type.Optional(Type.String({ description: "Optional existing session or project SSH target grant for sshTarget" })),
	status: Type.Optional(Type.Union([
		Type.Literal("all"),
		Type.Literal("watching"),
		Type.Literal("completed"),
		Type.Literal("failed"),
		Type.Literal("timed_out"),
		Type.Literal("cancelled"),
	])),
	allScopes: Type.Optional(Type.Boolean({ description: "For list: include watches across all branches in stateRoot" })),
}, { additionalProperties: false });

export const actorWatchTool = {
	type: "function", name: "watch_run",
	description: "Monitor a file, PID or Slurm job, or schedule a timer. For remote Slurm set sshTarget explicitly. The Host sends the result to this same conversation after the active turn. Use start, list or cancel for your own watches; finish the current turn instead of polling.",
	inputSchema: watchRunParameters,
};

// Worker processes write the durable registration. Only a resident supervisor
// probes targets and claims delivery, even if the registering process exits.
export async function executeActorWatch(stateRoot, owner, params) {
	if (!Check(watchRunParameters, params)) throw Error("Invalid watch_run arguments");
	const { actorId, projectKey, workspaceKey, cwd } = owner;
	const ownerJobId = owner.jobId ?? owner.id;
	if (!actorId || !ownerJobId || !projectKey || !workspaceKey || !cwd)
		throw Error("watch_run needs an attached project Actor");
	const branchId = owner.branchId ?? null;
	const workstreamId = owner.workstreamId ?? null;
	if (params.allScopes || (params.workstreamId && params.workstreamId !== workstreamId))
		throw Error("Use watch_run within this Actor's workstream");
	const supervisor = createRunSupervisor({ stateRoot, registrationOnly: true });
	try {
		if (params.action === "start") {
			const watch = await supervisor.start({
				...params, id: undefined, ownerActorId: actorId, ownerJobId, cwd, projectRoot: cwd,
				ownerThreadId: owner.threadId ?? null,
				ownerFullAccess: owner.role !== "advisor" && owner.fullAccess === true,
				projectKey, branchId, workspaceKey, workstreamId,
				runtimeRoot: owner.runtimeRoot ?? process.env.RESEARCH_PI_RUNTIME_DIR ?? join(stateRoot, "runtime", "projects"),
				researchTrackRef: owner.researchTrackRef ?? "project:initial",
				capabilitySessionId: owner.hostCapabilityContext?.sessionId ?? owner.leaderSessionId ?? ownerJobId,
			});
			return { action: "start", watch };
		}
		const filter = { projectKey, branchId, workspaceKey };
		if (params.action === "list") Object.assign(filter, { kind: params.kind, status: params.status });
		const watches = (await supervisor.listAll(filter)).filter(watch =>
			watch.ownerActorId === actorId && watch.researchTrackRef === (owner.researchTrackRef ?? "project:initial"));
		if (params.action === "list") return { action: "list", watches };
		if (!watches.some(w => w.id === params.id)) throw Error("No matching watch owned by this Actor");
		const watch = await supervisor.cancel(params.id);
		if (watch?.status !== "cancelled") throw Error("Watch is no longer active");
		return { action: "cancel", watch };
	} finally {
		await supervisor.dispose();
	}
}
