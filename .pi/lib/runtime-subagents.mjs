import { isReadOnlySubagent, resumeReadOnly } from "./subagent-access.mjs";
import { buildFrontier, resolveDesign } from "./research-frontier.mjs";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { codexWriteScopesOverlap, normalizeCodexWriteScope } from "./codex-jobs.mjs";
import { withOwnerFileLock } from "./owner-file-lock.mjs";
import { getSubagentRuntimeAdapter } from "./research-runtime-adapters.mjs";
import { DEFAULT_WORKSTREAM_ID, normalizeWorkstreamId } from "./research-workstreams.mjs";
import { formatSubagentScopeConstraints } from "./subagent-message.mjs";
import {
	appendRuntimeEvent, RUNTIME_MESSAGE_MAX_CHARS, isRespondableRuntimeAsk, runtimeActorRetired, RESEARCH_LEADER_ACTOR_ID, USER_ACTOR_ID, assertRuntimeActorAttachment, createRuntimeMessage, readRuntimeSnapshot, reconcileSubagentRuntimeAsks, registerSubagentRuntimeJob,
	resolveRuntimeActor, runtimeActorBackend, settleRuntimeMessage, settleRuntimeMessages, subagentActorId, upsertRuntimeAction,
} from "./research-runtime.mjs";

const LIVE = new Set(["starting", "running", "input_required", "cancelling"]);
const ALL_BACKENDS = ["codex", "pi", "antigravity"];
const missionKey = (value) => String(value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const normalizeWs = (value) => {
	if (value === null || value === undefined) return null;
	const raw = String(value).trim();
	return raw ? normalizeWorkstreamId(raw, null) : null;
};

export function subagentBelongsToWorkspace(job, runtime) {
	if (job.projectKey && job.projectKey !== runtime.projectKey) return false;
	if ((job.branchId ?? null) !== (runtime.branchId ?? null)) return false;
	if (job.workspaceKey) return job.workspaceKey === runtime.workspaceKey;
	return Boolean(job.cwd && resolve(job.cwd) === resolve(runtime.cwd ?? runtime.workspaceRoot));
}

export { isReadOnlySubagent };

export function selectRuntimeSubagent(jobs, input) {
	if (input.reuse === "never" || !missionKey(input.mission)) return null;
	return [...jobs].reverse().find((job) =>
		(job.backend ?? "codex") === input.backend
		&& (job.role ?? job.mode ?? "general") === input.role
		&& missionKey(job.mission) === missionKey(input.mission)
		&& isReadOnlySubagent(job) === isReadOnlySubagent(input)
		&& !(input.experiment?.ref && job.experiment?.ref && input.experiment.ref !== job.experiment.ref)
		&& subagentBelongsToWorkspace(job, input.runtime)
		&& (job.researchTrackRef ?? "project:initial") === (input.researchTrackRef ?? "project:initial")
		&& (job.workstreamId ?? DEFAULT_WORKSTREAM_ID) === (normalizeWs(input.workstreamId) ?? DEFAULT_WORKSTREAM_ID)
		&& !(input.waitForWave && LIVE.has(job.status))
		&& job.reusable !== false
		&& (input.backend !== "codex" || LIVE.has(job.status) || job.threadId || job.status === "outcome_unknown")
	) ?? null;
}

export function subagentTaskText(input) {
	const scopeText = formatSubagentScopeConstraints({
		role: input.role ?? "executor",
		writeScope: input.writeScope,
		readOnly: isReadOnlySubagent({ role: input.role, writeScope: input.writeScope, readOnly: input.readOnly }),
		experiment: input.experiment,
		resourceClaims: input.resourceClaims,
	});
	return [
		input.task ?? input.followUp,
		input.context ? `Context:\n${input.context}` : null,
		input.successCriteria?.length ? `Success criteria:\n${input.successCriteria.map((item) => `- ${item}`).join("\n")}` : null,
		scopeText || null,
	].filter(Boolean).join("\n\n");
}

export async function assertCrossBackendWriteScope({
	runtime,
	snapshot,
	role,
	cwd,
	writeScope,
	readOnly = false,
	excludeActorId = null,
	excludeJobId = null,
	listInput = {},
	prefetchedLists = null,
}) {
	if (isReadOnlySubagent({ role, writeScope, readOnly })) return [];
	const normalizedScope = await normalizeCodexWriteScope(cwd, writeScope ?? ["."]);
	const actorsById = new Map((snapshot?.actors ?? []).map((actor) => [actor.id, actor]));
	const liveJobs = new Map();
	const seenAdapterIds = new Set();
	for (const candidateBackend of ALL_BACKENDS) {
		let items;
		if (prefetchedLists instanceof Map && prefetchedLists.has(candidateBackend)) {
			items = prefetchedLists.get(candidateBackend);
		} else if (prefetchedLists && Object.hasOwn(prefetchedLists, candidateBackend)) {
			items = prefetchedLists[candidateBackend];
		} else {
			const candidateAdapter = getSubagentRuntimeAdapter(candidateBackend);
			if (!candidateAdapter?.list) continue;
			items = await Promise.resolve(candidateAdapter.list({ ...listInput, runtime, cwd })).catch(() => []);
		}
		for (const item of items ?? []) {
			if (!item?.id) continue;
			seenAdapterIds.add(item.id);
			if (item.residency === "retired" || (item.actorId && runtimeActorRetired(actorsById.get(item.actorId)))) continue;
			if (!subagentBelongsToWorkspace(item, runtime)) continue;
			if (!LIVE.has(item.status) && item.status !== "outcome_unknown") continue;
			const itemRole = String(item.role ?? item.mode ?? "executor").toLowerCase();
			if (isReadOnlySubagent({ role: itemRole, writeScope: item.writeScope, readOnly: item.readOnly })) continue;
			liveJobs.set(item.id, {
				id: item.id,
				actorId: item.actorId ?? null,
				backend: String(item.backend ?? candidateBackend).toLowerCase(),
				role: itemRole,
				status: item.status,
				writeScope: Array.isArray(item.writeScope) && item.writeScope.length > 0 ? item.writeScope : ["."],
			});
		}
	}
	for (const action of snapshot?.actions ?? []) {
		if (action.kind !== "subagent" || !action.externalId) continue;
		if (seenAdapterIds.has(action.externalId)) continue;
		if (!LIVE.has(action.status) && action.status !== "outcome_unknown") continue;
		const actor = actorsById.get(action.actorId);
		const actionWorkspaceKey = action.metadata?.workspaceKey ?? actor?.metadata?.workspaceKey ?? null;
		const actionCwd = action.metadata?.cwd ?? actor?.metadata?.cwd ?? null;
		if (!subagentBelongsToWorkspace({
			projectKey: runtime.projectKey,
			branchId: action.metadata?.branchId ?? actor?.metadata?.branchId ?? null,
			workspaceKey: actionWorkspaceKey,
			cwd: actionCwd,
		}, runtime)) continue;
		const itemRole = String(action.metadata?.role ?? action.metadata?.mode ?? actor?.role ?? "executor").toLowerCase();
		const actionWriteScope = Array.isArray(action.metadata?.writeScope)
			? action.metadata.writeScope
			: Array.isArray(actor?.metadata?.writeScope)
				? actor.metadata.writeScope
				: undefined;
		const actionReadOnly = action.metadata?.readOnly === true || actor?.metadata?.readOnly === true;
		if (isReadOnlySubagent({ role: itemRole, writeScope: actionWriteScope, readOnly: actionReadOnly })) continue;
		liveJobs.set(action.externalId, {
			id: action.externalId,
			actorId: action.actorId ?? null,
			backend: String(action.metadata?.backend ?? actor?.backend ?? "codex").toLowerCase(),
			role: itemRole,
			status: action.status,
			writeScope: Array.isArray(actionWriteScope) && actionWriteScope.length > 0 ? actionWriteScope : ["."],
		});
	}
	for (const active of liveJobs.values()) {
		if (excludeJobId && active.id === excludeJobId) continue;
		if (excludeActorId && active.actorId === excludeActorId) continue;
		if (!codexWriteScopesOverlap(normalizedScope, active.writeScope)) continue;
		if (active.status === "outcome_unknown") {
			throw new Error(`Subagent ${active.backend}/${active.role} (${active.id}) may have changed an overlapping scope in ${cwd}, but its outcome is unknown. Inspect Git and external run state, then reconcile before reusing that scope.`);
		}
		throw new Error(`Subagent ${active.backend}/${active.role} (${active.id}) is already writing an overlapping scope in ${cwd}: ${JSON.stringify(active.writeScope)}. Assign disjoint writeScope paths or wait for that job.`);
	}
	return normalizedScope;
}

export function listRuntimeMissions({
	runtime,
	snapshot = null,
	codexMissions = [],
	processJobs = [],
	backend = null,
} = {}) {
	const filterBackend = backend ? String(backend).toLowerCase() : null;
	const grouped = new Map();
	const upsert = (entry) => {
		const entryBackend = String(entry.backend ?? "codex").toLowerCase();
		if (filterBackend && entryBackend !== filterBackend) return;
		const role = String(entry.role ?? entry.mode ?? "executor").toLowerCase();
		const label = entry.mission ?? null;
		const trackRef = entry.researchTrackRef ?? "project:initial";
		const key = `${entryBackend}|${role}|${trackRef}|${label ? missionKey(label) : `__standalone__:${entry.latestJobId}`}`;
		const existing = grouped.get(key);
		if (!existing) {
			grouped.set(key, {
				backend: entryBackend,
				mission: label,
				role,
				mode: entry.mode ?? role,
				status: entry.status ?? "unknown",
				researchTrackRef: trackRef,
				latestJobId: entry.latestJobId,
				actorId: entry.actorId ?? null,
				jobCount: entry.jobCount ?? 1,
				reusable: Boolean(entry.reusable),
				writeScope: Array.isArray(entry.writeScope) ? entry.writeScope : null,
				updatedAt: entry.updatedAt ?? "",
				seenJobIds: new Set(entry.latestJobId ? [entry.latestJobId] : []),
			});
			return;
		}
		if (entry.latestJobId && !existing.seenJobIds.has(entry.latestJobId)) {
			existing.seenJobIds.add(entry.latestJobId);
			existing.jobCount = Math.max(existing.jobCount + 1, entry.jobCount ?? 1);
		}
		if (String(entry.updatedAt ?? "") >= String(existing.updatedAt ?? "")) {
			existing.status = entry.status ?? existing.status;
			existing.latestJobId = entry.latestJobId ?? existing.latestJobId;
			existing.actorId = entry.actorId ?? existing.actorId;
			existing.reusable = Boolean(entry.reusable);
			existing.writeScope = Array.isArray(entry.writeScope) ? entry.writeScope : existing.writeScope;
			existing.updatedAt = entry.updatedAt ?? existing.updatedAt;
		}
	};

	for (const mission of codexMissions ?? []) {
		upsert({
			backend: "codex",
			mission: mission.mission ?? null,
			role: mission.role ?? mission.mode ?? "executor",
			mode: mission.mode ?? mission.role ?? "executor",
			status: mission.status,
			researchTrackRef: mission.researchTrackRef ?? "project:initial",
			latestJobId: mission.latestJobId,
			actorId: mission.actorId ?? null,
			jobCount: mission.jobCount ?? 1,
			reusable: Boolean(mission.reusable),
			writeScope: mission.writeScope ?? null,
			updatedAt: mission.updatedAt ?? mission.createdAt ?? "",
		});
	}

	const liveJobIds = new Set();
	for (const job of processJobs ?? []) {
		if (!job?.id) continue;
		if (runtime && !subagentBelongsToWorkspace(job, runtime)) continue;
		liveJobIds.add(job.id);
		upsert({
			backend: job.backend ?? "pi",
			mission: job.mission ?? null,
			role: job.role ?? job.mode ?? "general",
			mode: job.mode ?? job.role ?? "general",
			status: job.status,
			researchTrackRef: job.researchTrackRef ?? "project:initial",
			latestJobId: job.id,
			actorId: job.actorId ?? null,
			jobCount: 1,
			reusable: job.reusable !== false,
			writeScope: job.writeScope ?? null,
			updatedAt: job.finishedAt ?? job.startedAt ?? job.createdAt ?? "",
		});
	}

	const actorsById = new Map((snapshot?.actors ?? []).map((actor) => [actor.id, actor]));
	for (const action of snapshot?.actions ?? []) {
		if (action.kind !== "subagent" || !action.externalId || liveJobIds.has(action.externalId)) continue;
		const actor = actorsById.get(action.actorId);
		const entryBackend = String(action.metadata?.backend ?? actor?.backend ?? "codex").toLowerCase();
		if (entryBackend === "codex") continue;
		if (runtime && !subagentBelongsToWorkspace({
			projectKey: runtime.projectKey,
			branchId: action.metadata?.branchId ?? actor?.metadata?.branchId ?? null,
			workspaceKey: action.metadata?.workspaceKey ?? actor?.metadata?.workspaceKey ?? null,
			cwd: action.metadata?.cwd ?? actor?.metadata?.cwd ?? null,
		}, runtime)) continue;
		upsert({
			backend: entryBackend,
			mission: actor?.metadata?.mission ?? null,
			role: action.metadata?.role ?? actor?.role ?? "general",
			mode: action.metadata?.mode ?? actor?.role ?? "general",
			status: action.status,
			researchTrackRef: action.trackRef ?? actor?.metadata?.researchTrackRef ?? "project:initial",
			latestJobId: action.externalId,
			actorId: action.actorId ?? null,
			jobCount: 1,
			reusable: !runtimeActorRetired(actor) && ["warm", "cold"].includes(String(action.metadata?.residency ?? actor?.metadata?.residency ?? "")),
			writeScope: action.metadata?.writeScope ?? actor?.metadata?.writeScope ?? null,
			updatedAt: action.updatedAt ?? action.createdAt ?? "",
		});
	}

	return [...grouped.values()]
		.sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
		.map(({ seenJobIds: _seen, ...mission }) => mission);
}

function hasActiveTurn(backend, status) {
	// Antigravity reports WAITING as a final result and exits that turn.
	return LIVE.has(status) && !(backend === "antigravity" && status === "input_required");
}

export async function queueSubagentMessage(runtime, input) {
	const snapshot = await readRuntimeSnapshot(runtime);
	const actor = resolveRuntimeActor(snapshot, input.actorId);
	if (!runtimeActorBackend(actor)) throw new Error("Select a subagent Actor");
	if (actor.metadata?.workspaceKey && actor.metadata.workspaceKey !== runtime.workspaceKey) {
		throw new Error("This subagent belongs to another workspace");
	}
	if (input.type === "steer" && runtimeActorBackend(actor) === "antigravity" &&
		hasActiveTurn("antigravity", snapshot.actions.findLast(action => action.actorId === actor.id)?.status))
		throw new Error("Antigravity cannot steer an active task. Use /squeue to send after it finishes.");
	const matchingAction = (input.jobId && snapshot.actions.find((action) => action.externalId === input.jobId))
		?? [...snapshot.actions].reverse().find((action) => action.actorId === actor.id && action.workstreamId);
	const workstreamId = normalizeWs(input.workstreamId ?? actor.metadata?.workstreamId ?? matchingAction?.workstreamId ?? null);
	return await createRuntimeMessage(runtime, {
		from: input.from ?? USER_ACTOR_ID, to: actor.id, type: input.type ?? "notify", body: input.body,
		...(workstreamId ? { workstreamId } : {}),
		metadata: { ...(input.imagePaths?.length ? {imagePaths:input.imagePaths} : {}), ...(input.behavior === "followUp" ? {afterTurn:true} : {}), workspaceKey: runtime.workspaceKey, jobId: input.jobId ?? null, requestId: input.requestId ?? null,
			...(workstreamId ? { workstreamId } : {}),
			...(input.answers ? { answers: input.answers } : {}), preempt: input.preempt === true },
	});
}

export function queuedUserTurnId(message, runtime) {
	return message.status === "queued" && message.type === "notify" && message.from === USER_ACTOR_ID &&
		message.metadata?.afterTurn && !message.metadata.secret && message.metadata.workspaceKey === runtime.workspaceKey
		? message.queueVersion ?? message.id : null;
}

export async function changeQueuedSubagentTurn(runtime, ctx, { actorId, id, action, text }) {
	const snapshot = await readRuntimeSnapshot(runtime);
	const actor = resolveRuntimeActor(snapshot, actorId);
	const target = id && snapshot.messages.find(m => m.to === actor.id && queuedUserTurnId(m, runtime) === id);
	if (!target || !runtimeActorBackend(actor) || runtimeActorRetired(actor)) throw Error("Queued message no longer available");
	// Lock the same receipt as delivery and re-read after acquiring it.
	return withOwnerFileLock(join(runtime.scopeDir ?? runtime.projectDir, target.id + ".delivery.lock"), async () => {
		await assertRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: ctx.sessionManager.getSessionId() });
		const latest = await readRuntimeSnapshot(runtime);
		const message = latest.messages.find(m => m.id === target.id);
		if (!message || queuedUserTurnId(message, runtime) !== id) throw Error("Queued message changed or was delivered");
		if (action === "read") {
			const { directedMessageText } = await import("./subagent-activity.mjs");
			if (directedMessageText(message.body) !== message.body) throw Error("Cannot edit a redacted message");
			return { text: message.body };
		}
		if (action === "delete") {
			await settleRuntimeMessage(runtime, message.id, "superseded", { reason: "user_cancelled_queue" });
		} else {
			if (action === "steer") {
				if (!["pi","codex"].includes(runtimeActorBackend(actor))) throw Error("This backend cannot steer an active turn");
			} else if (action !== "edit" || typeof text !== "string" || !text.trim() || text.length > RUNTIME_MESSAGE_MAX_CHARS) {
				throw Error("Enter a message (1–16,000 characters)");
			}
			await appendRuntimeEvent(runtime, "message.revised", { messageId: message.id,
				...(action === "steer" ? { steer: true } : { body: text.trim() }) });
		}
		return { action };
	});
}

// Slash commands, model tools, and independent terminals use the same receipt
// and adapter path. A per-message lock prevents two observers delivering twice.
export async function deliverSubagentMessage(runtime, message, ctx) {
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withOwnerFileLock(join(runtime.scopeDir ?? runtime.projectDir, `${message.id}.delivery.lock`), async () => {
		await assertRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: ctx.sessionManager.getSessionId() });
		const snapshot = await readRuntimeSnapshot(runtime);
		const current = snapshot.messages.find((item) => item.id === message.id);
		if (!current || current.status !== "queued") return { status: current?.status ?? "missing", detail: "already handled" };
		const actor = resolveRuntimeActor(snapshot, current.to);
		if (runtimeActorRetired(actor)) {
			await settleRuntimeMessage(runtime, current.id, "superseded", { reason: "actor_retired" });
			return { status: "superseded", detail: "Actor retired", settledByDelivery: true };
		}
		if ((current.metadata?.workspaceKey && current.metadata.workspaceKey !== runtime.workspaceKey)
			|| (actor.metadata?.workspaceKey && actor.metadata.workspaceKey !== runtime.workspaceKey)) {
			return { status: "queued", detail: "waiting for the owning workspace" };
		}
		const adapter = getSubagentRuntimeAdapter(runtimeActorBackend(actor));
		if (!adapter?.dispatch) return { status: "queued", detail: "waiting for the subagent backend" };
		// Different messages for one Actor must not both resume the same terminal
		// turn. Keep per-message receipts, and serialize backend turn decisions.
		const actorLock = `${Buffer.from(actor.id).toString("hex")}.actor-delivery.lock`;
		const receipt = await withOwnerFileLock(join(runtime.scopeDir ?? runtime.projectDir, actorLock), async () => {
			await assertRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: ctx.sessionManager.getSessionId() });
			const latest = await readRuntimeSnapshot(runtime);
			if (runtimeActorRetired(latest.actors.find((item) => item.id === actor.id))) return { status: "superseded", detail: "Actor retired" };
			if (current.metadata?.afterTurn && hasActiveTurn(runtimeActorBackend(actor), latest.actions.findLast(a => a.actorId === actor.id)?.status))
				return { status:"queued", detail:"Waiting for the current Actor turn" };
			return await adapter.dispatch({ runtime, actor, message: current, ctx, snapshot: latest,
				jobId: current.metadata?.jobId ?? undefined, preempt: current.metadata?.preempt === true });
		});
		if (receipt.status === "delivered" || receipt.status === "superseded") {
			await settleRuntimeMessage(runtime, current.id, receipt.status, { actorId: actor.id, ...(receipt.status === "superseded" ? { reason: receipt.detail } : {}) });
		}
		return { ...receipt, settledByDelivery: true };
	});
}

export async function drainSubagentMailbox(runtime, ctx, options = {}) {
	const snapshot = options.snapshot ?? await readRuntimeSnapshot(runtime);
	const actors = new Map(snapshot.actors.map((actor) => [actor.id, actor]));
	let delivered = 0;
	for (const message of snapshot.messages) {
		if (message.status !== "queued" || !runtimeActorBackend(actors.get(message.to))) continue;
		if (message.metadata?.transport === "codex_peer") continue; // The owning worker records the native delivery receipt.
		if (message.metadata?.workspaceKey && message.metadata.workspaceKey !== runtime.workspaceKey) continue;
		const result = await deliverSubagentMessage(runtime, message, ctx);
		if (result.status === "delivered") delivered++;
		else if (result.status === "queued") options.onDeferred?.(message);
	}
	return delivered;
}

// The Leader chooses whether work is related. Runtime only implements that
// choice: a named mission continues by default, and reuse=never starts fresh.
export async function dispatchRuntimeSubagent(input) {
	const { runtime, backend, ctx } = input;
	const adapter = getSubagentRuntimeAdapter(backend);
	if (!adapter?.start) throw new Error(`${backend} subagent adapter is not loaded`);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withOwnerFileLock(join(runtime.scopeDir ?? runtime.projectDir, "subagent-dispatch.lock"), async () => {
		if (input.leaderSessionId) await assertRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: input.leaderSessionId });
		const snapshot = await readRuntimeSnapshot(runtime);
		const retired = new Set(snapshot.actors.filter(runtimeActorRetired).map((actor) => actor.id));
		if (input.experiment && !input.cleanSession) {
			input = resolveDesign(input, buildFrontier(snapshot,runtime), input.researchTrackRef ?? "project:initial");
		}
		if (input.cleanSession && input.experiment?.ref) throw Error("Inherit project context before dispatch by reference.");
		const backendJobs = input.jobId ? null : await adapter.list(input);
		const previous = input.jobId
			? await adapter.status({ ...input, jobId: input.jobId })
			: selectRuntimeSubagent((backendJobs ?? []).filter((job) => !retired.has(job.actorId)), input);
		const prefetchedLists = backendJobs ? { [backend]: backendJobs } : null;
		if (previous && retired.has(previous.actorId)) throw new Error("Actor is retired; start a new Actor");
		if (previous && !subagentBelongsToWorkspace(previous, runtime)) throw new Error("The subagent belongs to another workspace");
		if (previous && input.role && input.role !== (previous.role ?? previous.mode)) throw new Error("Choose a new subagent to change its role");
		if (previous?.status === "outcome_unknown") throw new Error("Reconcile the previous subagent outcome before continuing");
		if (previous?.status === "cancelling") throw new Error("Wait for cancellation to settle before continuing this subagent");
		const previousAccess = previous ? resumeReadOnly(previous, input) : undefined;
		if (previous && LIVE.has(previous.status)) {
			if (input.waitForWave) throw Error("A running action cannot join a new wave. Start a separate task with reuse=never.");
			if ((input.model && input.model !== previous.model) || (input.thinking && input.thinking !== (previous.thinking ?? previous.reasoningEffort))) {
				throw new Error("The subagent is running; keep its settings or start a fresh context with reuse=never");
			}
			const workstreamId = normalizeWs(previous.workstreamId ?? input.workstreamId);
			await registerSubagentRuntimeJob(runtime, workstreamId && !previous.workstreamId ? { ...previous, workstreamId } : previous);
			const message = await queueSubagentMessage(runtime, {
				actorId: previous.actorId, jobId: previous.id, from: RESEARCH_LEADER_ACTOR_ID,
				type: "notify", body: subagentTaskText(input),
				...(workstreamId ? { workstreamId } : {}),
			});
			const receipt = await deliverSubagentMessage(runtime, message, ctx);
			return { job: await adapter.status({ ...input, jobId: previous.id }), reused: true, receipt: receipt.detail };
		}
		if (previous) {
			const previousRole = previous.role ?? previous.mode ?? input.role ?? "executor";
			const effectiveReadOnly = previousAccess;
			const effectiveWriteScope = await assertCrossBackendWriteScope({
				runtime,
				snapshot,
				role: previousRole,
				cwd: input.cwd,
				writeScope: effectiveReadOnly ? [] : (input.writeScope ?? previous.writeScope),
				readOnly: effectiveReadOnly,
				excludeActorId: previous.actorId,
				excludeJobId: previous.id,
				listInput: input,
				prefetchedLists,
			});
			const workstreamId = normalizeWs(previous.workstreamId ?? input.workstreamId);
			const job = await adapter.resume({
				...input,
				readOnly: effectiveReadOnly,
				writeScope: effectiveWriteScope,
				jobId: previous.id,
				previous,
				followUp: input.followUp ?? input.task,
				...(workstreamId ? { workstreamId } : {}),
			});
			await registerSubagentRuntimeJob(runtime, workstreamId && !job.workstreamId ? { ...job, workstreamId } : job);
			return { job, reused: true, receipt: `Continued ${backend} Actor ${previous.actorId}` };
		}
		const role = input.role ?? "executor";
		const effectiveReadOnly = isReadOnlySubagent({ role, writeScope: input.writeScope, readOnly: input.readOnly });
		const effectiveWriteScope = await assertCrossBackendWriteScope({
			runtime,
			snapshot,
			role,
			cwd: input.cwd,
			writeScope: effectiveReadOnly ? [] : input.writeScope,
			readOnly: effectiveReadOnly,
			listInput: input,
			prefetchedLists,
		});
		const actorId = subagentActorId({ backend, role, jobId: `actor-${randomUUID().replaceAll("-", "").slice(0, 16)}` });
		const workstreamId = normalizeWs(input.workstreamId);
		const job = await adapter.start({ ...input, role, actorId,
			readOnly: effectiveReadOnly,
			writeScope: effectiveWriteScope,
			...(workstreamId ? { workstreamId } : {}),
			model: input.model ?? input.defaults.model, thinking: input.thinking ?? input.defaults.thinking,
			serviceTier: input.serviceTier ?? input.defaults.speed });
		await registerSubagentRuntimeJob(runtime, workstreamId && !job.workstreamId ? { ...job, workstreamId } : job);
		return { job, reused: false, receipt: `Started ${backend} Actor ${actorId}` };
	});
}

async function isRetireableInputRequiredAction({ action, backend, actorId, jobId, state, adapter, runtime, ctx }) {
	if (action.status !== "input_required") return false;
	if (backend === "antigravity") return true;
	let liveJob = null;
	let liveJobChecked = false;
	if (adapter?.status) {
		try {
			liveJob = await adapter.status({ jobId: action.externalId ?? jobId, runtime, ctx });
			liveJobChecked = true;
		} catch {
			liveJob = null;
			liveJobChecked = true;
		}
	}
	if (liveJobChecked) {
		if (!liveJob || liveJob.status !== "input_required") return true;
		if (backend === "pi") {
			return liveJob.pendingRequest?.route !== "leader";
		}
		if (backend === "codex") {
			return !liveJob.pendingRequest?.id || liveJob.pendingRequest?.respondable === false;
		}
		return liveJob.pendingRequest?.respondable === false || liveJob.pendingRequest?.deliveryMode === "notify";
	}
	if (backend !== "codex") return true;
	const actionJobId = action.externalId ?? jobId;
	const hasRespondableAsk = state.messages.some((item) =>
		(item.status === "queued" || item.status === "delivered")
		&& (item.from === actorId || (actionJobId && item.metadata?.jobId === actionJobId))
		&& isRespondableRuntimeAsk(item),
	);
	return !hasRespondableAsk;
}

// Retirement ends participation, not the recorded outcome of the last turn.
export async function retireRuntimeSubagent({ runtime, jobId, leaderSessionId, ctx }) {
	return await withOwnerFileLock(join(runtime.scopeDir ?? runtime.projectDir, "subagent-dispatch.lock"), async () => {
		await assertRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: leaderSessionId });
		const snapshot = await readRuntimeSnapshot(runtime);
		const actor = snapshot.actors.find((item) => item.metadata?.latestJobId === jobId);
		if (!actor || !runtimeActorBackend(actor)) throw new Error("Unknown subagent job");
		if (actor.metadata?.workspaceKey && actor.metadata.workspaceKey !== runtime.workspaceKey) throw new Error("Actor belongs to another workspace");
		const lock = `${Buffer.from(actor.id).toString("hex")}.actor-delivery.lock`;
		return await withOwnerFileLock(join(runtime.scopeDir ?? runtime.projectDir, lock), async () => {
			await assertRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, { sessionId: leaderSessionId });
			const state = await readRuntimeSnapshot(runtime);
			const current = state.actors.find((item) => item.id === actor.id);
			if (runtimeActorRetired(current)) return current;
			const backend = runtimeActorBackend(actor);
			const adapter = getSubagentRuntimeAdapter(backend);
			const actions = state.actions.filter((item) => item.actorId === actor.id);
			if (!actions.length) throw new Error("Stop or reconcile outstanding Actor actions before retirement");
			const staleInputActions = [];
			for (const action of actions) {
				if (["completed", "failed", "cancelled"].includes(action.status)) continue;
				if (await isRetireableInputRequiredAction({ action, backend, actorId: actor.id, jobId, state, adapter, runtime, ctx })) {
					staleInputActions.push(action);
					continue;
				}
				throw new Error("Stop or reconcile outstanding Actor actions before retirement");
			}
			if (actions.some((item) => (item.metadata?.externalRuns ?? []).some((run) => !["completed", "failed", "cancelled"].includes(run.status)))) throw new Error("Settle external runs before Actor retirement");
			if (adapter?.retire) await adapter.retire({ jobId, runtime, ctx });
			for (const action of staleInputActions) {
				await upsertRuntimeAction(runtime, {
					...action,
					status: "cancelled",
					metadata: {
						...action.metadata,
						progress: action.metadata?.progress ?? "cancelled on actor retirement",
					},
				});
			}
			await appendRuntimeEvent(runtime, "actor.retired", { actorId: actor.id }, { id: `retire:${actor.id}` });
			const latestState = await readRuntimeSnapshot(runtime);
			const reconciledAsks = await reconcileSubagentRuntimeAsks(
				runtime,
				{ id: jobId, actorId: actor.id, status: "cancelled", pendingRequest: null },
				{ snapshot: latestState, matchActorId: true, reason: "actor_retired_outbound" },
			);
			const alreadySettled = new Set(reconciledAsks ?? []);
			const settlements = [];
			for (const message of latestState.messages) {
				if (alreadySettled.has(message.id)) continue;
				if (message.status !== "queued" && message.status !== "delivered") continue;
				if (message.to === actor.id) {
					settlements.push({
						messageId: message.id,
						status: "superseded",
						details: { actorId: actor.id, reason: "actor_retired" },
					});
				} else if (message.from === actor.id) {
					settlements.push({
						messageId: message.id,
						status: "superseded",
						details: {
							actorId: actor.id,
							jobId: message.metadata?.jobId ?? jobId,
							requestId: message.metadata?.requestId ?? null,
							reason: "actor_retired_outbound",
						},
					});
				}
			}
			if (settlements.length) await settleRuntimeMessages(runtime, settlements);
			return { ...current, retiredAt: new Date().toISOString() };
		});
	});
}
