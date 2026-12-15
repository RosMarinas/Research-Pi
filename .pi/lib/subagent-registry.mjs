import { uploadedImages } from "./workspace-uploads.mjs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { createSubagentSessionManager } from "./subagent-sessions.mjs";
import { createSubagentActivityWriter } from "./subagent-activity.mjs";
import { subagentTaskText, subagentBelongsToWorkspace } from "./runtime-subagents.mjs";
import { getHostCapabilityUiAdapter, getRuntimeUiAdapter, getSubagentRuntimeAdapter, registerLeaderAttachmentListener, registerSubagentRuntimeAdapter } from "./research-runtime-adapters.mjs";
import { readRuntimeSnapshot, reconcileSubagentRuntimeAsks, recordSubagentRuntimeEvent, registerSubagentRuntimeJob, resolveResearchRuntime, runtimeMessageText, settleRuntimeMessages, subagentActorId, runtimeActorAttachment, RESEARCH_LEADER_ACTOR_ID } from "./research-runtime.mjs";
import { createSubagentOwners } from "./subagent-owners.mjs";

const TERMINAL = new Set(["completed", "failed", "cancelled", "input_required"]);
const BACKENDS = ["pi", "antigravity"];
const DETACHED_UI = Symbol("detached_ui");
const DISPOSED_UI = Symbol("disposed_ui");
const registries = new Map();

function createSubagentRegistry(options = {}) {
	const stateRoot = resolve(options.stateRoot ?? process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	const owners = createSubagentOwners();
	const runtimes = new Map();
	const writers = new Map();
	const fingerprints = new Map();
	const deliveredTurns = new Map();
	const openJobRequests = new Map();
	const adapters = new Map();
	const unregisterAdapters = [];
	const sessionUiControllers = new Map();
	const pendingReattachWaiters = new Set();
	const rehydratedScopes = new Set();
	const inFlightRehydrates = new Map();
	let disposed = false;
	let approvalQueue = Promise.resolve();

	const getSessionUiController = (sessionId) => {
		let controller = sessionUiControllers.get(sessionId);
		if (!controller || controller.signal.aborted) {
			controller = new AbortController();
			sessionUiControllers.set(sessionId, controller);
		}
		return controller;
	};

	const releaseSession = (sessionId) => {
		if (!sessionId) return false;
		const released = owners.releaseSession(sessionId);
		const controller = sessionUiControllers.get(sessionId);
		if (controller) {
			sessionUiControllers.delete(sessionId);
			controller.abort();
		}
		return released;
	};

	const wakePendingUiWaiters = () => {
		for (const waiter of [...pendingReattachWaiters]) waiter.resolve();
	};

	const manager = createSubagentSessionManager({
		...options.managerOptions,
		coreCli: options.coreCli ?? process.env.RESEARCH_PI_CORE_CLI,
		stateRoot,
		boundaryExtension: options.boundaryExtension
			?? (process.env.RESEARCH_PI_HARNESS_ROOT ? join(process.env.RESEARCH_PI_HARNESS_ROOT, ".pi", "extensions", "project-boundary.ts") : undefined),
		canHibernate: async (job) => {
			const runtime = runtimes.get(job.id);
			if (!runtime) return false;
			const snapshot = await readRuntimeSnapshot(runtime);
			const ctx = owners.context(job.id);
			if (!ctx || !runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, ctx.sessionManager.getSessionId())) return false;
			const settled = new Set(["completed", "failed", "cancelled"]);
			return !snapshot.messages.some((message) => message.to === job.actorId && message.status === "queued")
				&& snapshot.actions.filter((action) => action.actorId === job.actorId).every((action) => settled.has(action.status)
					&& !(action.metadata?.externalRuns ?? []).some((run) => !settled.has(run.status)));
		},
		onUiRequest: async (job, request, { signal } = {}) => {
			const unavailable = () => (request.method === "host_capability"
				? { error: "Leader capability review is unavailable" }
				: { cancelled: true });
			const runUiCall = async (ctx, attemptSignal) => {
				if (request.method === "host_capability") {
					const adapter = getHostCapabilityUiAdapter();
					if (!adapter) return { error: "Leader capability review is unavailable" };
					const reviewCtx = {
						...ctx,
						ui: {
							...ctx.ui,
							select: (title, choices, selectOptions) =>
								ctx.ui.select(`${job.backend}/${job.role} · ${job.mission ?? job.id}\n${title}`, choices, selectOptions),
							confirm: (title, message, confirmOptions) =>
								ctx.ui.confirm(`${job.backend}/${job.role} · ${job.mission ?? job.id}\n${title}`, message, confirmOptions),
						},
					};
					return { decision: await adapter.review({ job, pendingRequest: request.pendingRequest, ctx: reviewCtx, signal: attemptSignal }) };
				}
				if (!ctx.hasUI) return { cancelled: true };
				const title = `${job.backend}/${job.role} · ${job.mission ?? job.id}\n${request.title ?? ""}`;
				if (request.method === "confirm") return { confirmed: await ctx.ui.confirm(title, request.message ?? "", { signal: attemptSignal }) };
				const value = request.method === "select" ? await ctx.ui.select(title, request.options ?? [], { signal: attemptSignal })
					: request.method === "editor" ? await ctx.ui.editor(title, request.prefill ?? "")
					: await ctx.ui.input(title, request.placeholder, { signal: attemptSignal });
				return value === undefined ? { cancelled: true } : { value };
			};
			while (!disposed) {
				signal?.throwIfAborted();
				const review = async () => {
					signal?.throwIfAborted();
					if (disposed) return DISPOSED_UI;
					const ctx = owners.context(job.id);
					const runtime = runtimes.get(job.id);
					const sessionId = ctx?.sessionManager?.getSessionId?.();
					const isAttachedLeader = Boolean(
						ctx && runtime && sessionId
						&& runtimeActorAttachment(await readRuntimeSnapshot(runtime), RESEARCH_LEADER_ACTOR_ID, sessionId),
					);
					if (!isAttachedLeader) return unavailable();
					const sessionController = getSessionUiController(sessionId);
					const attemptController = new AbortController();
					const onCallerAbort = () => attemptController.abort();
					const onSessionAbort = () => attemptController.abort();
					signal?.addEventListener("abort", onCallerAbort, { once: true });
					sessionController.signal.addEventListener("abort", onSessionAbort, { once: true });
					const uiPromise = runUiCall(ctx, attemptController.signal);
					uiPromise.catch(() => undefined);
					let onDetach;
					let onSignal;
					const abortPromise = new Promise((resolveRace, rejectRace) => {
						onDetach = () => resolveRace(DETACHED_UI);
						onSignal = () => rejectRace(signal?.reason ?? new Error("Aborted"));
						if (signal?.aborted) onSignal();
						else if (sessionController.signal.aborted) onDetach();
						else {
							signal?.addEventListener("abort", onSignal, { once: true });
							sessionController.signal.addEventListener("abort", onDetach, { once: true });
						}
					});
					try {
						return await Promise.race([uiPromise, abortPromise]);
					} finally {
						signal?.removeEventListener("abort", onCallerAbort);
						sessionController.signal.removeEventListener("abort", onSessionAbort);
						signal?.removeEventListener("abort", onSignal);
						sessionController.signal.removeEventListener("abort", onDetach);
					}
				};
				const pending = approvalQueue.then(review, review);
				approvalQueue = pending.catch(() => undefined);
				const outcome = await pending;
				if (outcome === DISPOSED_UI) return unavailable();
				if (outcome !== DETACHED_UI) return outcome;
				if (signal?.aborted || disposed) return unavailable();
				const resumed = await new Promise((resolveWait) => {
					let waiter;
					const cleanup = () => {
						pendingReattachWaiters.delete(waiter);
						signal?.removeEventListener("abort", onAbort);
					};
					const onAbort = () => {
						cleanup();
						resolveWait(false);
					};
					waiter = {
						resolve: () => {
							cleanup();
							resolveWait(!disposed && !signal?.aborted);
						},
					};
					pendingReattachWaiters.add(waiter);
					if (signal?.aborted || disposed) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});
				if (!resumed) return unavailable();
			}
			return unavailable();
		},
		onDelta: async (job, event) => {
			const runtime = runtimes.get(job.id);
			if (!runtime) return;
			let writer = writers.get(job.id);
			const residency = job.residency ?? (job.closed ? "closed" : "warm");
			if (!writer && residency === "warm") {
				writer = createSubagentActivityWriter(join(stateRoot, "subagents", job.id, "events.jsonl"));
				writers.set(job.id, writer);
			}
			await writer?.append(job, event);
		},
		onUpdate: async (job, event) => {
			const ownership = owners.token(job.id);
			const ctx = owners.context(job.id);
			const runtime = runtimes.get(job.id);
			if (!runtime) return;
			const shutdownCancel = disposed || job.cancelledByShutdown === true;
			let writer = writers.get(job.id);
			if (!writer && job.residency === "warm") {
				writer = createSubagentActivityWriter(join(stateRoot, "subagents", job.id, "events.jsonl"));
				writers.set(job.id, writer);
			}
			await writer?.append(job, event);
			if (
				event
				&& !job.stalled
				&& (event.type === "assistant_delta" || event.type === "thinking_delta" || event.raw?.step_type === "agent_response")
			) {
				return;
			}
			const fingerprint = JSON.stringify([job.status, job.stalled, job.turn, job.residency, job.model, job.thinking, job.backendSessionId, job.nativeTerminal, job.contextUsage?.tokens, job.contextUsage?.contextWindow, job.pendingRequest?.id]);
			const changed = fingerprint !== fingerprints.get(job.id);
			if (changed) {
				fingerprints.set(job.id, fingerprint);
				await registerSubagentRuntimeJob(runtime, job);
			}
			const hadOpenRequest = openJobRequests.has(job.id);
			const previousRequestKey = openJobRequests.get(job.id) ?? null;
			const currentIsMailboxRequest = job.status === "input_required" && job.pendingRequest?.route !== "leader";
			const currentRequestKey = currentIsMailboxRequest
				? (job.pendingRequest?.id ?? "__input_required__")
				: null;
			const shouldReconcileAsks = (hadOpenRequest && (!currentIsMailboxRequest || currentRequestKey !== previousRequestKey))
				|| (shutdownCancel && TERMINAL.has(job.status));
			if (shouldReconcileAsks) {
				const snapshot = await readRuntimeSnapshot(runtime);
				const reconciledIds = await reconcileSubagentRuntimeAsks(runtime, job, {
					snapshot,
					...(shutdownCancel ? { reason: "session_closed" } : {}),
				});
				if (!currentIsMailboxRequest) {
					const settled = new Set(reconciledIds ?? []);
					const staleNativeNotifies = snapshot.messages.filter((message) =>
						!settled.has(message.id)
						&& (message.status === "queued" || message.status === "delivered")
						&& message.type === "notify"
						&& message.metadata?.jobId === job.id
						&& (
							message.metadata?.kind === "native_blocked"
							|| message.metadata?.requestKind === "native_blocked"
							|| message.metadata?.respondable === false
						),
					);
					if (staleNativeNotifies.length) {
						await settleRuntimeMessages(
							runtime,
							staleNativeNotifies.map((message) => ({
								messageId: message.id,
								status: "superseded",
								details: {
									jobId: job.id,
									reason: shutdownCancel ? "session_closed" : `subagent_job_${String(job.status ?? "not_waiting")}`,
								},
							})),
						);
					}
					openJobRequests.delete(job.id);
				}
			}
			if (currentIsMailboxRequest) {
				openJobRequests.set(job.id, currentRequestKey);
			}
			// Text deltas stay in the batched display journal. The Leader Dock only
			// refreshes for lifecycle changes or completed/started tools, not each token.
			if (!shutdownCancel && ctx && (changed || (event?.type === "tool" && (event.phase === "completed" || event.args)))) {
				await getRuntimeUiAdapter()?.refresh(ctx, { backend: job.backend, jobs: manager.list(job.backend, { activeOnly: true }) });
			}
			if (!shutdownCancel && event?.type === "stall" && job.stalled && job.status === "running") {
				await writer?.flush();
				const stallKey = `${job.id}:${job.turn}:stall`;
				if (deliveredTurns.get(job.id) !== stallKey) {
					deliveredTurns.set(job.id, stallKey);
					if (ctx?.hasUI) ctx.ui.notify(`${job.backend}/${job.role} (${job.id}) appears stalled: ${job.stallReason ?? job.progress}`, "warning");
					const message = await recordSubagentRuntimeEvent(runtime, job);
					if (ctx && message) await getRuntimeUiAdapter()?.deliver(ctx, { messageId: message.id });
				}
				return;
			}
			if (!TERMINAL.has(job.status)) return;
			if (job.pendingRequest?.route === "leader") return;
			await writer?.flush();
			const turnKey = `${job.id}:${job.turn}:${job.status}:${job.pendingRequest?.id ?? ""}`;
			try {
				if (deliveredTurns.get(job.id) === turnKey) return;
				deliveredTurns.set(job.id, turnKey);
				if (shutdownCancel) {
					await recordSubagentRuntimeEvent(runtime, job, { suppressMailboxResult: true });
					return;
				}
				const message = await recordSubagentRuntimeEvent(runtime, job);
				if (ctx && message) await getRuntimeUiAdapter()?.deliver(ctx, { messageId: message.id });
			} finally {
				if (["cold", "closed"].includes(job.residency)) {
					writers.delete(job.id);
					owners.release(job.id, ownership);
					deliveredTurns.delete(job.id);
				}
				if (job.residency === "closed") { runtimes.delete(job.id); fingerprints.delete(job.id); openJobRequests.delete(job.id); }
			}
		},
	});

	const start = async (input) => {
		const backend = String(input.backend).toLowerCase();
		const id = `${backend}-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
		const actorId = input.actorId ?? subagentActorId({ backend, jobId: id, role: input.role });
		const runtime = input.runtime ?? await resolveResearchRuntime(input.ctx.cwd);
		owners.remember(id, input.ctx);
		runtimes.set(id, runtime);
		const activityPath = join(stateRoot, "subagents", id, "events.jsonl");
		writers.set(id, createSubagentActivityWriter(activityPath));
		try {
			return await manager.start({
				...input,
				id,
				actorId,
				activityPath,
				workspaceKey: runtime.workspaceKey,
				projectKey: runtime.projectKey,
				branchId: runtime.branchId,
				task: subagentTaskText(input),
			});
		} catch (error) {
			owners.release(id);
			runtimes.delete(id);
			writers.delete(id);
			fingerprints.delete(id);
			deliveredTurns.delete(id);
			openJobRequests.delete(id);
			throw error;
		}
	};

	for (const backend of BACKENDS) {
		adapters.set(backend, {
			start,
			retire: async ({ jobId }) => {
				const ctx = owners.context(jobId);
				await manager.retire(jobId);
				await writers.get(jobId)?.flush();
				owners.release(jobId);
				runtimes.delete(jobId);
				writers.delete(jobId);
				fingerprints.delete(jobId);
				deliveredTurns.delete(jobId);
				openJobRequests.delete(jobId);
				if (ctx) await getRuntimeUiAdapter()?.refresh(ctx, { backend, jobs: manager.list(backend, { activeOnly: true }) });
			},
			resume: async (input) => {
				return await manager.resume(input.jobId, {
					...input,
					followUp: subagentTaskText({ ...input, task: input.followUp }),
					onReady: () => {
						owners.remember(input.jobId, input.ctx);
						if (input.runtime) runtimes.set(input.jobId, input.runtime);
						if (!writers.has(input.jobId)) {
							writers.set(input.jobId, createSubagentActivityWriter(join(stateRoot, "subagents", input.jobId, "events.jsonl")));
						}
					},
				});
			},
			status: async ({ jobId }) => manager.get(jobId),
			result: async ({ jobId }) => manager.readResult(jobId),
			wait: async ({ jobId, signal }) => await manager.wait(jobId, signal),
			cancel: async ({ jobId, actionId }) => await manager.cancel(jobId, actionId),
			list: () => manager.list(backend),
			dispatch: async ({ runtime, actor, message, jobId, ctx, snapshot }) => {
				let job = null;
				if (jobId) {
					try {
						const candidate = manager.get(jobId);
						if (candidate.backend === backend && candidate.residency !== "retired") job = candidate;
					} catch {
						job = null;
					}
				} else {
					job = manager.getByActor(actor.id);
				}
				if (!job && jobId && message.metadata?.watchId) {
					const restored = await manager.rehydrate({ ...runtime, jobId });
					job = restored.find(item => item.id === jobId && item.actorId === actor.id);
				}
				if (!job) return { status: "queued", detail: "The owning Pi process is not connected" };
				if (!subagentBelongsToWorkspace(job, runtime)) throw new Error("This subagent belongs to another workspace");
				const currentSnapshot = snapshot ?? await readRuntimeSnapshot(runtime);
				const body = runtimeMessageText(message, currentSnapshot.actors);
				let images;
				if (backend === "pi" && message.metadata?.imagePaths?.length) {
					try { images = await uploadedImages(runtime.cwd, message.metadata.imagePaths); }
					catch { return {status:"superseded", detail:"Staged image is unavailable or has changed"}; }
				}
				return await manager.send(actor.id, { ...message, body, images }, {
					jobId: job.id,
					onReady: () => {
						owners.remember(job.id, ctx);
						runtimes.set(job.id, runtime);
						if (!writers.has(job.id)) {
							writers.set(job.id, createSubagentActivityWriter(join(stateRoot, "subagents", job.id, "events.jsonl")));
						}
					},
				});
			},
		});
	}

	const ensureAdapters = () => {
		for (const [backend, adapter] of adapters) {
			if (getSubagentRuntimeAdapter(backend) !== adapter) {
				unregisterAdapters.push(registerSubagentRuntimeAdapter(backend, adapter));
			}
		}
	};

	const flushWriters = async () => {
		await Promise.all([...writers.values()].map((writer) => writer.flush()));
	};

	const ensureWorkspaceRehydrated = async (runtime, cwd) => {
		if (!runtime) return [];
		const scopeKey = `${runtime.projectKey ?? ""}:${runtime.branchId ?? ""}:${runtime.workspaceKey ?? ""}`;
		if (rehydratedScopes.has(scopeKey)) return [];
		const inFlight = inFlightRehydrates.get(scopeKey);
		if (inFlight) return await inFlight;
		const promise = (async () => {
			const rehydrated = await manager.rehydrate({
				projectKey: runtime.projectKey,
				branchId: runtime.branchId,
				workspaceKey: runtime.workspaceKey,
				cwd: cwd ?? runtime.cwd,
			});
			rehydratedScopes.add(scopeKey);
			return rehydrated;
		})();
		inFlightRehydrates.set(scopeKey, promise);
		try {
			return await promise;
		} finally {
			if (inFlightRehydrates.get(scopeKey) === promise) inFlightRehydrates.delete(scopeKey);
		}
	};

	const attachLeaderContext = async ({ runtime, sessionId, ctx } = {}) => {
		if (!runtime || !ctx) return false;
		const resolvedSessionId = sessionId ?? ctx.sessionManager?.getSessionId?.();
		if (!resolvedSessionId) return false;
		const snapshot = await readRuntimeSnapshot(runtime);
		if (!runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, resolvedSessionId)) return false;
		await ensureWorkspaceRehydrated(runtime, ctx.cwd ?? runtime.cwd);
		const workspaceJobs = manager.list().filter((job) =>
			job.residency !== "retired" && subagentBelongsToWorkspace(job, runtime),
		);
		for (const job of workspaceJobs) {
			if (!runtimes.has(job.id)) runtimes.set(job.id, runtime);
			if (job.status === "input_required" && job.pendingRequest?.route !== "leader") {
				openJobRequests.set(job.id, job.pendingRequest?.id ?? "__input_required__");
			}
		}
		owners.rebindWorkspaceJobs(workspaceJobs.map((job) => job.id), ctx);
		wakePendingUiWaiters();
		return true;
	};

	const unsubscribeAttachment = registerLeaderAttachmentListener(async (event) => {
		if (event?.type === "attached") {
			await attachLeaderContext(event);
		} else if (event?.type === "detached" && event.sessionId) {
			releaseSession(event.sessionId);
		}
	});

	const dispose = async () => {
		disposed = true;
		registries.delete(stateRoot);
		unsubscribeAttachment();
		for (const controller of sessionUiControllers.values()) controller.abort();
		sessionUiControllers.clear();
		wakePendingUiWaiters();
		pendingReattachWaiters.clear();
		rehydratedScopes.clear();
		inFlightRehydrates.clear();
		try {
			await manager.dispose();
			await flushWriters();
		} finally {
			owners.clear();
			runtimes.clear();
			writers.clear();
			fingerprints.clear();
			deliveredTurns.clear();
			openJobRequests.clear();
			for (const unregister of unregisterAdapters.splice(0)) unregister();
		}
	};

	return {
		stateRoot,
		manager,
		owners,
		runtimes,
		writers,
		fingerprints,
		deliveredTurns,
		ensureWorkspaceRehydrated,
		attachLeaderContext,
		releaseSession,
		ensureAdapters,
		flushWriters,
		dispose,
	};
}

export function getSubagentRegistry(options = {}) {
	const stateRoot = resolve(options.stateRoot ?? process.env.RESEARCH_PI_STATE_DIR ?? ".pi");
	let registry = registries.get(stateRoot);
	if (!registry) {
		registry = createSubagentRegistry({ ...options, stateRoot });
		registries.set(stateRoot, registry);
	}
	return registry;
}

export async function disposeAllSubagentRegistries() {
	const active = [...registries.values()];
	registries.clear();
	await Promise.all(active.map((registry) => registry.dispose()));
}
