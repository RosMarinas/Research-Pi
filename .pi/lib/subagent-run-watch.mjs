import { isReadOnlySubagent } from "./subagent-access.mjs";
import { join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { createRunSupervisor } from "./run-supervisor.mjs";

export const watchRunParameters = Type.Object({
	action: Type.Union([Type.Literal("start"), Type.Literal("list"), Type.Literal("cancel")]),
	kind: Type.Optional(Type.Union([Type.Literal("timer"), Type.Literal("command"), Type.Literal("file"), Type.Literal("pid"), Type.Literal("slurm")], { description: "Start defaults to timer" })),
	id: Type.Optional(Type.String({ maxLength: 120, description: "Watch ID for cancel" })),
	label: Type.Optional(Type.String({ maxLength: 200, description: "Required timer task or optional watch name" })),
	afterMs: Type.Optional(Type.Integer({ minimum: 1, description: "Delay before the first timer firing in milliseconds" })),
	at: Type.Optional(Type.String({ description: "First firing, ISO timestamp with zone" })),
	everyMs: Type.Optional(Type.Integer({ minimum: 1, description: "Repeat interval in milliseconds; defaults the first firing to one interval from now" })),
	workstreamId: Type.Optional(Type.String({ maxLength: 120 })),
	ref: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Optional research_frontier question or design ID (Q... or P...) tracked by this watch" })),
	timeoutMs: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Overall probe deadline in ms" })),
	intervalMs: Type.Optional(Type.Integer({ minimum: 1, description: "Probe interval, required for command. Timers use everyMs." })),
	maxRuns: Type.Optional(Type.Integer({ minimum: 1, description: "Command attempt limit" })),
	command: Type.Optional(Type.Union([
		Type.String({ minLength: 1, maxLength: 32768 }),
		Type.Array(Type.String({ maxLength: 4096 }), { minItems: 1, maxItems: 128 }),
	], { description: 'Read-only probe (15s). SSH or full-access shell string, or local argv. Exit 0 and print running, completed, failed or changed, optionally as {"status":"running","summary":"..."}.' })),
	path: Type.Optional(Type.String({ maxLength: 1000, description: "File path for kind='file'" })),
	nonEmpty: Type.Optional(Type.Boolean({ description: "Wait for non-empty file for kind='file'" })),
	matchPattern: Type.Optional(Type.String({ maxLength: 500, description: "Regex pattern for kind='file'" })),
	pid: Type.Optional(Type.Integer({ minimum: 1, description: "Process ID for kind='pid'" })),
	exitCodeFile: Type.Optional(Type.String({ maxLength: 1000, description: "Optional exit code file for kind='pid'" })),
	successFile: Type.Optional(Type.String({ maxLength: 1000, description: "Optional success marker file for kind='pid'" })),
	jobId: Type.Optional(Type.String({ maxLength: 120, description: "Slurm job ID for kind='slurm'" })),
	sshTarget: Type.Optional(Type.String({ minLength: 1, maxLength: 255, description: "Remote command or Slurm: [user@]host[:port]. Defaults to local." })),
	grantId: Type.Optional(Type.String({ description: "Session or project SSH target or local command grant" })),
	status: Type.Optional(Type.Union([
		Type.Literal("all"),
		Type.Literal("watching"),
		Type.Literal("completed"),
		Type.Literal("changed"),
		Type.Literal("failed"),
		Type.Literal("timed_out"),
		Type.Literal("cancelled"),
	])),
	allScopes: Type.Optional(Type.Boolean({ description: "For list: include watches across all branches in stateRoot" })),
}, { additionalProperties: false });

export const actorWatchTool = {
	type: "function", name: "watch_run",
	description: "Start, list or cancel your watches. Choose the method and cadence. A timer wakes this conversation by default. Finish the turn while waiting.",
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
			const readOnly = isReadOnlySubagent(owner);
			if (readOnly && params.kind === "command") throw Error("Read-only workers can use timers or dedicated probes");
			const watch = await supervisor.start({
				...params, id: undefined, ownerActorId: actorId, ownerJobId, cwd, projectRoot: cwd,
				frontierRef: params.ref ? String(params.ref).trim() : null,
				ownerThreadId: owner.threadId ?? null,
				ownerFullAccess: !readOnly && owner.fullAccess === true,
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
