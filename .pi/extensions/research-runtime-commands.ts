import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { renderProjectView } from "../lib/project-view.mjs";
import { retireRuntimeSubagent } from "../lib/runtime-subagents.mjs";
import {
	DEFAULT_WORKSTREAM_ID,
	WORKSTREAM_CONTEXT_KIND,
	WORKSTREAM_ENTRY_KIND,
	messageWorkstreamId,
	normalizeWorkstreamId,
} from "../lib/research-workstreams.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RUNTIME_SESSION_POLICY_ENTRY_KIND,
	USER_ACTOR_ID,
	clearRuntimeMailbox,
	createRuntimeMessage,
	detachRuntimeActor,
	isRuntimeActorAttached,
	listResearchBranches,
	readRuntimeSnapshot,
	requestRuntimeSessionInheritance,
	requestRuntimeSessionRotation,
	resolveRuntimeActor,
	runtimeActorAttachment,
	settleRuntimeMessage,
	settleRuntimeSessionInheritance,
	settleRuntimeSessionRotation,
	unconsumedRuntimeMessages,
	upsertRuntimeWorkstream,
} from "../lib/research-runtime.mjs";
import {
	actorLines,
	buildLiveJobResolver,
	compact,
	formatRuntimeHealth,
	formatWorkstreamContextMessage,
	inboxLines,
	runtimeHealth,
	runtimeRotationReadiness,
	splitTargetAndBody,
	type RuntimeContext,
	type RuntimeSnapshot,
	type SessionInheritancePolicy,
} from "./research-runtime-sanitize.ts";

const MESSAGE_TYPES = new Set(["ask", "reply", "notify", "result"]);

export interface RuntimeCommandsState {
	activeWorkstreamId: string;
	attachmentLossNotified: boolean;
	latestProjectView: any;
	localAttachmentEpoch: string | undefined;
	persistedProjectView: any;
	projectContextMode: "project" | "none";
	projectViewHash: string;
	sessionInheritancePolicy: SessionInheritancePolicy;
}

export interface RuntimeCommandsDeps {
	state: RuntimeCommandsState;
	deliverLeaderMailbox: (runtime: RuntimeContext, ctx: ExtensionCommandContext, options?: any) => Promise<any>;
	dispatchMessage: (...args: any[]) => Promise<any>;
	displayOperationalCard: (...args: any[]) => void;
	emitLeaderAttachmentChanged: (event: any) => Promise<void>;
	ensureAnalysisSessionActor: (runtime: any, ctx: ExtensionCommandContext) => Promise<any>;
	getRuntime: (ctx: ExtensionCommandContext, options?: any) => Promise<any>;
	isAnalysisSession: () => boolean;
	queueAnalysisForLeader: (body: string, ctx: ExtensionCommandContext) => Promise<any>;
	refreshDock: (ctx: ExtensionCommandContext, snapshot?: any) => Promise<void>;
	refreshProjectView: (ctx: ExtensionCommandContext, options?: any) => Promise<any>;
	refreshStatus: (ctx: ExtensionCommandContext) => Promise<void>;
	setSessionMode: (mode: SessionInheritancePolicy, context?: "project" | "none") => void;
	showRuntimeBoard: (ctx: ExtensionCommandContext) => Promise<void>;
	startRuntimeMailboxWatch: (runtime: any, ctx: ExtensionCommandContext) => void;
	stopRuntimeMailboxWatch: () => void;
	syncSupersededMessageIds: (runtime: RuntimeContext, snapshot: RuntimeSnapshot) => void;
}

export function registerResearchRuntimeCommands(pi: ExtensionAPI, deps: RuntimeCommandsDeps) {
	const {
		state,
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
	} = deps;

	pi.registerCommand("analysis", {
		description: "Send a discussion synthesis to the Leader (/analysis send <message>)",
		handler: async (args, ctx) => {
			try {
				const match = args.trim().match(/^send\s+([\s\S]+)$/);
				if (!match) throw new Error("Usage: /analysis send <message>");
				const message = await queueAnalysisForLeader(match[1], ctx);
				ctx.ui.notify(`${message.id} queued for the Leader Session; Project State was not changed.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("runtime", {
		description: "Open Project Runtime, enter Analysis Session mode, or explicitly hand off the Leader Session",
		handler: async (args, ctx) => {
			try {
				const [mode = "board", ...rest] = args.trim().split(/\s+/).filter(Boolean);
				if (!["branches", "board", "health", "recommend", "view", "rotate", "takeover", "analysis", "context", "promote", "new", "inherit"].includes(mode)) {
					throw new Error("Usage: /runtime [branches|board|health|recommend|view|analysis [reason]|context <on|off>|promote <reason>|rotate [reason]|takeover <reason>|new <clean|analysis> [reason]|inherit [reason]]");
				}
				if (mode === "branches") {
					const activeRuntime = await getRuntime(ctx);
					const branches = await listResearchBranches(activeRuntime);
					ctx.ui.notify(branches.length ? branches.map(branch => `${branch.branchId === activeRuntime.branchId ? "* " : "  "}${branch.name} · ${branch.branchId} · ${branch.workspaceRoot}`).join("\n") : "This project uses the legacy shared Runtime; no independent research branches are registered.", "info");
					return;
				}
				if (mode === "board") {
					await showRuntimeBoard(ctx);
					await refreshStatus(ctx);
					return;
				}
				if (mode === "context") {
					if (!isAnalysisSession()) throw new Error("/runtime context is for Analysis Sessions; Leader Sessions always use Project context.");
					const requested = rest[0];
					if (requested !== "on" && requested !== "off") throw new Error("Usage: /runtime context <on|off>");
					const activeRuntime = await getRuntime(ctx);
					state.projectContextMode = requested === "on" ? "project" : "none";
					pi.appendEntry(RUNTIME_SESSION_POLICY_ENTRY_KIND, {
						policy: "analysis",
						projectContext: state.projectContextMode,
						reason: `Analysis ProjectView ${requested}`,
						projectKey: activeRuntime.projectKey,
					});
					state.persistedProjectView = undefined;
					if (state.projectContextMode === "project") {
						await refreshProjectView(ctx);
					} else {
						state.projectViewHash = "";
						state.latestProjectView = undefined;
					}
					ctx.ui.notify(`Analysis ProjectView is now ${requested === "on" ? "enabled" : "disabled"}; the Analysis role and capability policy did not change.`, "info");
					await refreshStatus(ctx);
					return;
				}
				if (mode === "takeover") {
					if (isAnalysisSession()) throw new Error("Analysis Session promotion must be explicit: use /runtime promote <reason>.");
					const reason = rest.join(" ").trim();
					if (!reason) throw new Error("Usage: /runtime takeover <reason>");
					const activeRuntime = await getRuntime(ctx, { claim: true, force: true, reason });
					state.attachmentLossNotified = false;
					if (state.sessionInheritancePolicy === "project") {
						startRuntimeMailboxWatch(activeRuntime, ctx);
						await emitLeaderAttachmentChanged({
							type: "attached",
							runtime: activeRuntime,
							sessionId: ctx.sessionManager.getSessionId(),
							attachmentEpoch: state.localAttachmentEpoch,
							ctx,
						});
						const { snapshot } = await refreshProjectView(ctx);
						const delivery = await deliverLeaderMailbox(activeRuntime, ctx, {
							snapshot,
							triggerTurn: true,
							deferWhenBusy: true,
							wakeOnly: false,
						});
						if (delivery.deliveredCount > 0 || delivery.supersededCount > 0) {
							await refreshProjectView(ctx);
						}
					}
					ctx.ui.notify(
						`This ${state.sessionInheritancePolicy === "clean" ? "clean " : ""}Session is now the Leader Session. A previous active Session will stop at its next model boundary.`,
						"warning",
					);
					await refreshStatus(ctx);
					return;
				}
				if (mode === "analysis") {
					const reason = rest.join(" ").trim() || "read-only discussion and analysis";
					const activeRuntime = await getRuntime(ctx);
					const sessionId = ctx.sessionManager.getSessionId();
					if (await isRuntimeActorAttached(activeRuntime, RESEARCH_LEADER_ACTOR_ID, sessionId)) {
						await detachRuntimeActor(activeRuntime, RESEARCH_LEADER_ACTOR_ID, sessionId, state.localAttachmentEpoch);
						state.localAttachmentEpoch = undefined;
					}
					await emitLeaderAttachmentChanged({ type: "detached", runtime: activeRuntime, sessionId });
					pi.appendEntry(RUNTIME_SESSION_POLICY_ENTRY_KIND, {
						policy: "analysis",
						projectContext: "project",
						reason,
						projectKey: activeRuntime.projectKey,
					});
					setSessionMode("analysis");
					stopRuntimeMailboxWatch();
					state.persistedProjectView = undefined;
					await ensureAnalysisSessionActor(activeRuntime, ctx);
					await refreshProjectView(ctx);
					ctx.ui.notify("This is now an Analysis Session: local and approved remote evidence are readable, but execution and Project State writes are blocked. The Leader mailbox remains with the Leader Session.", "info");
					await refreshStatus(ctx);
					return;
				}
				if (mode === "promote") {
					if (!isAnalysisSession()) throw new Error("This is already a Leader or clean Session. To reclaim the Project Leader attachment, use /runtime takeover <reason>; /runtime promote is only for Analysis Sessions.");
					const reason = rest.join(" ").trim();
					if (!reason) throw new Error("Usage: /runtime promote <reason>");
					const activeRuntime = await getRuntime(ctx, { claim: true, force: true, reason });
					pi.appendEntry(RUNTIME_SESSION_POLICY_ENTRY_KIND, {
						policy: "project",
						projectContext: "project",
						reason,
						projectKey: activeRuntime.projectKey,
					});
					setSessionMode("project");
					startRuntimeMailboxWatch(activeRuntime, ctx);
					await emitLeaderAttachmentChanged({
						type: "attached",
						runtime: activeRuntime,
						sessionId: ctx.sessionManager.getSessionId(),
						attachmentEpoch: state.localAttachmentEpoch,
						ctx,
					});
					state.persistedProjectView = undefined;
					state.attachmentLossNotified = false;
					const { snapshot } = await refreshProjectView(ctx);
					await deliverLeaderMailbox(activeRuntime, ctx, {
						snapshot,
						triggerTurn: false,
						deferWhenBusy: true,
						wakeOnly: false,
						framingMode: "background",
					});
					ctx.ui.notify("This Session is now the Leader Session. Execution tools and the durable Leader mailbox are active; a previous Leader will stop at its next model boundary.", "warning");
					await refreshStatus(ctx);
					return;
				}
				if (mode === "new") {
					if (!["clean", "analysis"].includes(rest[0] ?? "")) throw new Error("Usage: /runtime new <clean|analysis> [reason]");
					await ctx.waitForIdle();
					const policy = rest[0] as "clean" | "analysis";
					const activeRuntime = await getRuntime(ctx, { claim: state.sessionInheritancePolicy === "project" });
					const reason = rest.slice(1).join(" ").trim() || (policy === "analysis" ? "fresh read-only Analysis Session" : "explicit clean-context Session");
					const request = await requestRuntimeSessionInheritance(activeRuntime, {
						policy,
						fromSessionId: ctx.sessionManager.getSessionId(),
						fromSessionFile: ctx.sessionManager.getSessionFile(),
						reason,
					});
					let result;
					try {
						result = await ctx.newSession({
							setup: async (sessionManager) => {
								sessionManager.appendCustomEntry(RUNTIME_SESSION_POLICY_ENTRY_KIND, {
									policy,
									projectContext: policy === "clean" ? "none" : "project",
									requestId: request.id,
									reason,
									projectKey: activeRuntime.projectKey,
								});
							},
						});
					} catch (error) {
						await settleRuntimeSessionInheritance(activeRuntime, request.id, "cancelled", {
							reason: `Session replacement failed: ${error instanceof Error ? error.message : String(error)}`,
						});
						throw error;
					}
					if (result.cancelled) {
						await settleRuntimeSessionInheritance(activeRuntime, request.id, "cancelled", {
							reason: "Pi session replacement was cancelled",
						});
						ctx.ui.notify(`${policy === "analysis" ? "Analysis" : "Clean"} Session creation was cancelled; the current Session remains unchanged.`, "info");
					}
					return;
				}
				if (mode === "inherit") {
					await ctx.waitForIdle();
					if (isAnalysisSession()) throw new Error("Use /runtime promote <reason> to turn an Analysis Session into the Leader Session.");
					const activeRuntime = await getRuntime(ctx, { claim: true });
					if (state.sessionInheritancePolicy === "project") {
						ctx.ui.notify("This Session already inherits ProjectView and Runtime mailbox.", "info");
						return;
					}
					const reason = rest.join(" ").trim() || "explicitly restore Project inheritance";
					pi.appendEntry(RUNTIME_SESSION_POLICY_ENTRY_KIND, {
						policy: "project",
						projectContext: "project",
						reason,
						projectKey: activeRuntime.projectKey,
					});
					setSessionMode("project");
					startRuntimeMailboxWatch(activeRuntime, ctx);
					await emitLeaderAttachmentChanged({
						type: "attached",
						runtime: activeRuntime,
						sessionId: ctx.sessionManager.getSessionId(),
						attachmentEpoch: state.localAttachmentEpoch,
						ctx,
					});
					const { snapshot } = await refreshProjectView(ctx);
					await deliverLeaderMailbox(activeRuntime, ctx, {
						snapshot,
						triggerTurn: false,
						deferWhenBusy: true,
						wakeOnly: false,
						framingMode: "background",
					});
					ctx.ui.notify("Project inheritance restored. ProjectView and open mailbox messages will enter subsequent turns.", "info");
					await refreshStatus(ctx);
					return;
				}
				if (mode === "rotate") {
					if (isAnalysisSession()) throw new Error("Analysis Session cannot rotate the Leader. Use /runtime promote <reason>, or continue analysis without taking execution ownership.");
					if (state.sessionInheritancePolicy === "clean") {
						throw new Error("/runtime rotate is a Project-aware handoff. Use /runtime inherit first, or continue the clean Session without Project inheritance.");
					}
					await ctx.waitForIdle();
				}
				const activeRuntime = await getRuntime(ctx, { claim: mode === "rotate" });
				const { snapshot, view } = await refreshProjectView(ctx);
				if (mode === "rotate") {
					const readiness = runtimeRotationReadiness(snapshot);
					if (!readiness.ready) {
						throw new Error(`Runtime rotation is blocked: ${readiness.blockers.join("; ")}. Refresh Project State with /compact or reconcile the listed Action first.`);
					}
					const fromSessionId = ctx.sessionManager.getSessionId();
					const fromSessionFile = ctx.sessionManager.getSessionFile();
					const rotation = await requestRuntimeSessionRotation(activeRuntime, {
						fromSessionId,
						fromSessionFile,
						projectRevision: readiness.projectRevision,
						stateRevision: readiness.stateRevision,
						projectViewFingerprint: state.projectViewHash,
						projectViewFreshness: view.freshness,
						reason: rest.join(" ") || "manual Runtime rotation",
						activeActionIds: readiness.activeActionIds,
						openMessageIds: readiness.openMessageIds,
					});
					const result = await ctx.newSession({
						...(fromSessionFile ? { parentSession: fromSessionFile } : {}),
					});
					if (result.cancelled) {
						await settleRuntimeSessionRotation(activeRuntime, rotation.id, "cancelled", { reason: "Pi session replacement was cancelled" });
						ctx.ui.notify(`Runtime rotation ${rotation.id} was cancelled; the current Session remains attached.`, "info");
					}
					return;
				}
				if (mode === "view") ctx.ui.notify(renderProjectView(view, { includeDirectedMessages: !isAnalysisSession() }), "info");
				else {
					const health = runtimeHealth(snapshot, ctx.getContextUsage(), ctx.sessionManager.getBranch(), state.sessionInheritancePolicy, ctx.model);
					ctx.ui.notify(mode === "recommend" ? `${health.recommendation}: ${health.reason}\nNo lifecycle action was taken.` : formatRuntimeHealth(health), health.unknown ? "warning" : "info");
				}
				await refreshStatus(ctx);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("workstream", {
		description: "List or switch workstreams within the research branch (/workstream [list|use <id> [goal]|new <id> [goal]])",
		handler: async (args, ctx) => {
			try {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const subcommand = parts[0] ?? "list";
				const activeRuntime = await getRuntime(ctx);
				const snapshot = await readRuntimeSnapshot(activeRuntime);
				const sessionId = ctx.sessionManager.getSessionId();
				if (subcommand === "list") {
					const openMessages = unconsumedRuntimeMessages(snapshot, { to: RESEARCH_LEADER_ACTOR_ID });
					const deferredByWs = new Map<string, number>();
					for (const message of openMessages) {
						const ws = messageWorkstreamId(message);
						if (ws && ws !== state.activeWorkstreamId) deferredByWs.set(ws, (deferredByWs.get(ws) ?? 0) + 1);
					}
					const workstreamsById = new Map<string, { id: string; goal?: string; nextStep?: string }>();
					for (const ws of snapshot.workstreams ?? []) workstreamsById.set(ws.id, ws);
					if (!workstreamsById.has(DEFAULT_WORKSTREAM_ID)) {
						workstreamsById.set(DEFAULT_WORKSTREAM_ID, {
							id: DEFAULT_WORKSTREAM_ID,
							goal: snapshot.projectState?.state?.researchQuestion,
						});
					}
					if (!workstreamsById.has(state.activeWorkstreamId)) {
						workstreamsById.set(state.activeWorkstreamId, { id: state.activeWorkstreamId });
					}
					const lines = [...workstreamsById.values()].map((ws) => {
						const marker = ws.id === state.activeWorkstreamId ? "* " : "  ";
						const queued = deferredByWs.get(ws.id) ?? 0;
						const details = [
							ws.goal ? `goal=${compact(ws.goal, 80)}` : "",
							ws.nextStep ? `next=${compact(ws.nextStep, 60)}` : "",
							queued ? `${queued} queued` : "",
						].filter(Boolean).join(" · ");
						return `${marker}${ws.id}${details ? ` — ${details}` : ""}`;
					});
					ctx.ui?.notify?.(lines.join("\n"), "info");
					return;
				}
				if (subcommand !== "use" && subcommand !== "new") {
					throw new Error("Usage: /workstream [list|use <id> [goal]|new <id> [goal]]");
				}
				const rawId = parts[1];
				const nextId = rawId ? normalizeWorkstreamId(rawId, null) : null;
				if (!nextId) {
					throw new Error("Usage: /workstream <use|new> <id> [goal] (id must be a 1-48 char slug [a-z0-9_-])");
				}
				const goalText = parts.slice(2).join(" ").trim();
				const existingWorkstream = (snapshot.workstreams ?? []).find((ws) => ws.id === nextId) ?? null;
				state.activeWorkstreamId = nextId;
				pi.appendEntry(WORKSTREAM_ENTRY_KIND, {
					workstreamId: nextId,
					...(goalText ? { goal: goalText } : {}),
					sessionId,
					at: new Date().toISOString(),
				});
				const attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, sessionId);
				if (attachment && state.sessionInheritancePolicy === "project") {
					await upsertRuntimeWorkstream(activeRuntime, {
						id: nextId,
						label: nextId,
						...(goalText ? { goal: goalText } : {}),
						sessionId,
						attachmentEpoch: attachment.epoch,
					});
				}
				const defaultState = nextId === DEFAULT_WORKSTREAM_ID ? snapshot.projectState?.state : null;
				const workstreamGoal = goalText || existingWorkstream?.goal || defaultState?.researchQuestion || "";
				const workstreamNextExperiment = existingWorkstream?.nextExperiment ?? defaultState?.nextExperiment ?? null;
				const workstreamNextStep = existingWorkstream?.nextStep || workstreamNextExperiment?.question || "";
				const workstreamSummary = existingWorkstream?.summary || defaultState?.currentClaim || "";
				const workstreamOpenQuestions = Array.isArray(existingWorkstream?.openQuestions) && existingWorkstream.openQuestions.length
					? existingWorkstream.openQuestions.filter(Boolean)
					: (Array.isArray(defaultState?.openQuestions) ? defaultState.openQuestions.filter(Boolean) : []);
				pi.sendMessage(
					{
						customType: WORKSTREAM_CONTEXT_KIND,
						content: formatWorkstreamContextMessage(nextId, {
							goal: workstreamGoal,
							nextStep: workstreamNextStep,
							summary: workstreamSummary,
							openQuestions: workstreamOpenQuestions,
							nextExperiment: workstreamNextExperiment,
						}),
						display: true,
						details: { workstreamId: nextId, transient: false },
					},
					{ triggerTurn: false },
				);
				if (attachment && state.sessionInheritancePolicy === "project") {
					await deliverLeaderMailbox(activeRuntime, ctx, {
						triggerTurn: true,
						deferWhenBusy: true,
						wakeOnly: false,
					});
				}
				await refreshStatus(ctx);
				ctx.ui?.notify?.(
					`Active workstream: ${nextId}${goalText ? ` (${goalText})` : ""}.`,
					"info",
				);
			} catch (error) {
				ctx.ui?.notify?.(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("actors", {
		description: "List Actors; /actors all includes history; /actors retire <actor-id> ends participation",
		handler: async (args, ctx) => {
			try {
				const mode = args.trim() || "active";
				const activeRuntime = await getRuntime(ctx);
				if (mode.startsWith("retire ")) {
					if (isAnalysisSession()) throw new Error("Only the Leader may retire Actors");
					const snapshot = await readRuntimeSnapshot(activeRuntime);
					const target = mode.slice(7).trim();
					const actor = snapshot.actors.find((item) => item.metadata?.latestJobId === target) ?? resolveRuntimeActor(snapshot, target);
					await retireRuntimeSubagent({ runtime: activeRuntime, jobId: actor.metadata?.latestJobId, leaderSessionId: ctx.sessionManager.getSessionId(), ctx });
					await refreshDock(ctx);
					ctx.ui.notify(`Retired ${actor.id}; history remains in /actors all.`, "info");
					return;
				}
				if (mode !== "active" && mode !== "all") throw new Error("Usage: /actors [active|all|retire <actor-id-or-job-id>]");
				ctx.ui.notify(actorLines(await readRuntimeSnapshot(activeRuntime), mode !== "all"), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("inbox", {
		description: "Inspect open project Runtime messages (/inbox all includes settled messages)",
		handler: async (args, ctx) => {
			try {
				const activeRuntime = await getRuntime(ctx);
				ctx.ui.notify(inboxLines(await readRuntimeSnapshot(activeRuntime), args.trim() === "all"), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("mailbox", {
		description: "Inspect mailbox, or /mailbox clear [--all] to dismiss Leader messages (retaining live respondable requests unless --all)",
		handler: async (args, ctx) => {
			try {
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const sub = parts[0] ?? "";
				const flag = parts[1] ?? "";
				const valid = (sub === "" && !flag)
					|| (sub === "all" && !flag)
					|| (sub === "clear" && (!flag || flag === "--all") && parts.length <= 2);
				if (!valid) throw new Error("Usage: /mailbox [all|clear [--all]]");
				const activeRuntime = await getRuntime(ctx);
				if (sub !== "clear") { ctx.ui.notify(inboxLines(await readRuntimeSnapshot(activeRuntime), sub === "all"), "info"); return; }
				if (isAnalysisSession()) throw new Error("Clear the mailbox from the attached Leader Session.");
				const includeAllAsks = flag === "--all";
				const result = await clearRuntimeMailbox(activeRuntime, {
					sessionId: ctx.sessionManager.getSessionId(),
					attachmentEpoch: state.localAttachmentEpoch,
					includeAllAsks,
					resolveLiveJob: buildLiveJobResolver(activeRuntime),
				});
				syncSupersededMessageIds(activeRuntime, await readRuntimeSnapshot(activeRuntime));
				await refreshStatus(ctx);
				ctx.ui.notify(`Reconciled ${result.reconciled} stale and cleared ${result.cleared} Leader messages; retained ${result.retainedRequests} live requests awaiting answers. History and running jobs are unchanged; already injected messages cannot be recalled.`, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("message", {
		description: "Send an ask/reply/notify/result to a project Actor",
		handler: async (args, ctx) => {
			try {
				if (isAnalysisSession()) throw new Error("Analysis Session cannot send operational Actor messages. Use /analysis send <message> to hand a proposal to the Leader Session.");
				const match = args.trim().match(/^(ask|reply|notify|result)\s+([\s\S]+)$/);
				if (!match || !MESSAGE_TYPES.has(match[1])) throw new Error("Usage: /message <ask|reply|notify|result> @actor <message>");
				const { target, body } = splitTargetAndBody(match[2]);
				const activeRuntime = await getRuntime(ctx, { claim: true });
				const snapshot = await readRuntimeSnapshot(activeRuntime);
				const actor = resolveRuntimeActor(snapshot, target);
				const message = await createRuntimeMessage(activeRuntime, {
					type: match[1],
					from: USER_ACTOR_ID,
					to: actor.id,
					body,
					metadata: { workspaceKey: activeRuntime.workspaceKey },
				});
				const result = await dispatchMessage(activeRuntime, message, actor, ctx);
				if (result.status === "delivered" && !result.settledByDelivery) await settleRuntimeMessage(activeRuntime, message.id, "delivered", {
					actorId: actor.id,
					...(actor.id === RESEARCH_LEADER_ACTOR_ID ? { sessionId: ctx.sessionManager.getSessionId() } : {}),
					...(actor.id === RESEARCH_LEADER_ACTOR_ID ? { attachmentEpoch: result.attachmentEpoch } : {}),
				});
				displayOperationalCard(message, result.status);
				ctx.ui.notify(`${message.id}: ${result.detail}`, result.status === "delivered" ? "info" : "warning");
				await refreshStatus(ctx);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerCommand("steer", {
		description: "Correct a project Actor without aborting by default; add --preempt for urgent interruption",
		handler: async (args, ctx) => {
			try {
				if (isAnalysisSession()) throw new Error("Analysis Session cannot steer project Actors. Send analysis to the Leader or use /runtime promote <reason> first.");
				let input = args.trim();
				const preempt = input.startsWith("--preempt ");
				if (preempt) input = input.slice("--preempt ".length).trim();
				const { target, body } = splitTargetAndBody(input);
				const activeRuntime = await getRuntime(ctx, { claim: true });
				const snapshot = await readRuntimeSnapshot(activeRuntime);
				const actor = resolveRuntimeActor(snapshot, target);
				const message = await createRuntimeMessage(activeRuntime, {
					type: "steer",
					from: USER_ACTOR_ID,
					to: actor.id,
					body,
					metadata: { workspaceKey: activeRuntime.workspaceKey, preempt },
				});
				const result = await dispatchMessage(activeRuntime, message, actor, ctx, { preempt });
				if (result.status === "delivered" && !result.settledByDelivery) await settleRuntimeMessage(activeRuntime, message.id, "delivered", {
					actorId: actor.id,
					...(actor.id === RESEARCH_LEADER_ACTOR_ID ? { sessionId: ctx.sessionManager.getSessionId() } : {}),
					...(actor.id === RESEARCH_LEADER_ACTOR_ID ? { attachmentEpoch: result.attachmentEpoch } : {}),
				});
				if (actor.id !== RESEARCH_LEADER_ACTOR_ID) displayOperationalCard(message, result.status);
				ctx.ui.notify(`${message.id}: ${result.detail}`, result.status === "delivered" ? "info" : "warning");
				await refreshStatus(ctx);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
