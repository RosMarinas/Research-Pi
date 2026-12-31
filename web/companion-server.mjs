import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	ackSignalBatch,
	captureTwinSignal,
	commitTwinWorkspaceIfDirty,
	deleteTwinNote,
	ensureTwinFiles,
	listTwinActionCards,
	listTwinGitLog,
	patchTwinDoc,
	readPendingSignals,
	readSchedulerLogs,
	readTasteCalibrationSummary,
	readTwinCommitDiff,
	readTwinDoc,
	readTwinOverview,
	resolveTwinActionCard,
	revertTwinCommit,
	writeTwinDoc,
} from "../.pi/lib/companion-twin.mjs";
import {
	canonicalProjectRootForPath,
	isHubRole,
	isSpokeRole,
	readTwinSettings,
	removeProjectScope,
	setProjectScopeMode,
	setTwinIncognito,
	writeTwinSettings,
} from "../.pi/lib/companion-settings.mjs";
import {
	buildVaultSnapshotPayload,
	callHubForward,
	callHubUi,
	callPeerRpc,
	flushSpokeToHub,
	ingestPeerSignalPayload,
	listPeerSnapshots,
	readFederationStatus,
	syncVaultMirrorFromHub,
	writePeerSnapshot,
} from "../.pi/lib/companion-federation.mjs";
import { rebuildTwinIndex, searchTwinIndex } from "../.pi/lib/companion-index.mjs";
import { listTwinRoutines, toggleTwinRoutine, upsertTwinRoutine } from "../.pi/lib/companion-routines.mjs";
import { discoverPortfolioWorkspaces, readPortfolioPulse, readRecentPortfolioEvidence } from "../.pi/lib/companion-portfolio.mjs";
import { consultProjectLeader, inspectPortfolioProject, proposeToProjectLeader } from "../.pi/lib/companion-consult.mjs";
import { createTwinResidentScheduler } from "../.pi/lib/companion-scheduler.mjs";
import { askResearchTwin } from "../.pi/lib/companion-agent.mjs";
import { invokeCompanionMcpTool } from "../.pi/lib/companion-mcp.mjs";
import { dotsGuide } from "./dots-plugin.mjs";

export function createCompanionApi({
	install,
	stateRoot,
	startResidentScheduler = false,
	runStage1,
	runStage2,
} = {}) {
	const root = join(stateRoot, "memory", "companion");
	const paths = {
		stateRoot,
		memoryDir: join(stateRoot, "memory"),
		agentDir: join(stateRoot, "agent"),
		harnessRoot: install,
	};

	let lastJob = null;
	const inFlightOverview = new Map();
	const inFlightPulse = new Map();
	const READ_ONLY_ACTIONS = new Set(["overview", "pulse", "search", "readDoc", "job", "diff"]);

	function clearInFlightReads() {
		inFlightOverview.clear();
		inFlightPulse.clear();
	}

	function coalesceRead(map, key, load) {
		const existing = map.get(key);
		if (existing) return existing;
		const promise = Promise.resolve()
			.then(load)
			.finally(() => {
				if (map.get(key) === promise) map.delete(key);
			});
		map.set(key, promise);
		return promise;
	}

	const scheduler = createTwinResidentScheduler({
		paths,
		hostKind: "web-hub",
		onJobChange(job) {
			if (job) lastJob = job;
		},
		...(runStage1 ? { runStage1 } : {}),
		...(runStage2 ? { runStage2 } : {}),
	});

	if (startResidentScheduler) {
		scheduler.start();
	}

	function launchBackgroundRun(kind, work) {
		const active = scheduler.getJob();
		if (active?.busy) throw new Error(`A ${active.kind} job is already running.`);
		const current = {
			id: createHash("sha256").update(`${kind}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 16),
			kind,
			started: new Date().toISOString(),
			busy: true,
		};
		lastJob = current;
		Promise.resolve()
			.then(work)
			.then((result) => {
				current.result = result;
			})
			.catch((error) => {
				current.error = error instanceof Error ? error.message : String(error);
			})
			.finally(() => {
				current.busy = false;
				current.finished = new Date().toISOString();
			});
		return { job: current };
	}

	async function executeCardAction(payload, card) {
		if (payload?.type === "deliver_leader_proposal") {
			const p = payload.params ?? {};
			return await proposeToProjectLeader(paths, {
				project: p.project,
				branch: p.branch,
				title: p.title || card?.title || "Cross-Project Twin Proposal",
				proposal: p.proposal || card?.summary || "",
				suggestedDiagnostic: p.suggestedDiagnostic || card?.suggestedDiagnostic,
				abstractionId: p.abstractionId,
				fromProject: p.fromProject || "twin",
			});
		}
		return null;
	}

	function localAddWorkspace(targetPath, mode = "full") {
		const target = String(targetPath ?? "").trim();
		if (!target || !isAbsolute(target) || !existsSync(target) || !statSync(target).isDirectory()) {
			throw new Error("Directory does not exist.");
		}
		const real = realpathSync(target);
		if (existsSync(join(real, ".companion-root"))) {
			throw new Error("Cannot register Companion workspace as a project.");
		}
		const settings = setProjectScopeMode(root, real, mode || "full");
		return { workspace: real, registered: Object.keys(settings.scope.projects ?? {}), settings };
	}

	function localSyncWorkspaces() {
		ensureTwinFiles(root);
		const settings = readTwinSettings(root);
		const existing = settings.scope.projects ?? {};
		const { discovered } = discoverPortfolioWorkspaces(paths);
		const added = [];
		for (const item of discovered ?? []) {
			if (existsSync(join(item, ".companion-root"))) continue;
			if (!existing[item]) {
				setProjectScopeMode(root, item, settings.scope.defaultDiscoveredMode || "read_only");
				added.push(item);
			}
		}
		const next = readTwinSettings(root);
		return { added, registered: Object.keys(next.scope.projects ?? {}), settings: next };
	}

	function buildLocalOverviewPayload({ hubOffline = false, localSettings } = {}) {
		ensureTwinFiles(root);
		const settings = localSettings ?? readTwinSettings(root);
		const overview = readTwinOverview(root);
		const pendingInfo = readPendingSignals(root, { limit: 30 });
		const openCards = listTwinActionCards(root, { includeResolved: false, limit: 30 });
		const allCards = listTwinActionCards(root, { includeResolved: true, limit: 50 });
		const resolvedCards = allCards.filter((c) => !["unread", "pending_approval"].includes(c.status));
		const disc = discoverPortfolioWorkspaces(paths);
		const registered = Object.keys(settings.scope.projects ?? {});
		const localNodeId = settings.federation?.nodeId || "local";
		const localNodeLabel = settings.federation?.nodeLabel || localNodeId;
		const fedStatus = readFederationStatus(root);

		const nodes = [
			{
				nodeId: localNodeId,
				nodeLabel: localNodeLabel,
				role: fedStatus.role,
				isLocal: true,
				online: true,
				registered,
				discovered: disc.discovered ?? [],
				modes: settings.scope.projects ?? {},
			},
		];

		if (isHubRole(settings)) {
			const snapById = new Map(listPeerSnapshots(root).map((s) => [s.nodeId, s]));
			for (const peer of fedStatus.peers ?? []) {
				const snap = snapById.get(peer.nodeId);
				nodes.push({
					nodeId: peer.nodeId,
					nodeLabel: peer.label || snap?.nodeLabel || peer.nodeId,
					role: "spoke",
					isLocal: false,
					online: snap ? snap.online !== false : null,
					url: peer.url,
					lastSeenAt: snap?.lastSeenAt ?? null,
					registered: Array.isArray(snap?.registered) ? snap.registered : [],
					discovered: Array.isArray(snap?.discovered) ? snap.discovered : [],
					modes: snap?.modes && typeof snap.modes === "object" ? snap.modes : {},
				});
			}
		}

		return {
			overview,
			cards: openCards,
			resolvedCards,
			briefings: openCards,
			pendingSignals: pendingInfo.signals,
			history: listTwinGitLog(root, { limit: 25 }),
			settings,
			routines: listTwinRoutines(root),
			tasteCalibration: readTasteCalibrationSummary(root, { limit: 20 }),
			scheduler: scheduler.status(),
			schedulerLogs: readSchedulerLogs(root, { limit: 25 }),
			job: scheduler.getJob() || lastJob,
			federation: {
				...fedStatus,
				...(hubOffline ? { hubOnline: false } : {}),
			},
			workspaces: {
				registered,
				discovered: disc.discovered ?? [],
				modes: settings.scope.projects ?? {},
				nodes,
			},
			dots: dotsGuide(install, stateRoot),
		};
	}

	async function refreshPeerSnapshot(peerId) {
		try {
			const pulseResp = await callPeerRpc(root, peerId, { op: "pulse", maxProjects: 20 }, { timeoutMs: 6000 });
			writePeerSnapshot(root, peerId, {
				online: true,
				projects: Array.isArray(pulseResp?.projects) ? pulseResp.projects : [],
				registered: Array.isArray(pulseResp?.registered) ? pulseResp.registered : [],
				discovered: Array.isArray(pulseResp?.discovered) ? pulseResp.discovered : [],
				modes: pulseResp?.modes && typeof pulseResp.modes === "object" ? pulseResp.modes : {},
			});
		} catch {}
	}

	async function companion(input = {}) {
		const { action, id } = input;
		ensureTwinFiles(root);
		const settings = readTwinSettings(root);
		const localNodeId = settings.federation?.nodeId || "local";
		const localOnly = input.localOnly === true;
		const scopeTag = typeof input.scope === "string" ? input.scope : "";
		const isMutating = !READ_ONLY_ACTIONS.has(action);
		if (isMutating) clearInFlightReads();

		try {
		// Spoke transparent Web UI mode -> Hub
		if (!localOnly && isSpokeRole(settings) && settings.federation?.hub?.enabled) {
			if (action === "syncNow") {
				const flushed = await flushSpokeToHub(root, paths);
				const mirrored = await syncVaultMirrorFromHub(root, { force: Boolean(input.force) });
				return { ok: true, flushed, mirrored, federation: readFederationStatus(root) };
			}
			if (action === "overview") {
				const key = `hub\0${localOnly ? "1" : "0"}\0${scopeTag}`;
				return await coalesceRead(inFlightOverview, key, async () => {
					try {
						const remoteRes = await callHubUi(root, input);
						if (remoteRes && typeof remoteRes === "object") {
							return {
								...remoteRes,
								federation: {
									...(remoteRes.federation ?? {}),
									hubOnline: true,
									viewingViaSpoke: {
										nodeId: localNodeId,
										nodeLabel: settings.federation.nodeLabel || localNodeId,
										hubNodeId: settings.federation.hub.nodeId,
										hubUrl: settings.federation.hub.url,
									},
								},
							};
						}
						return remoteRes;
					} catch {
						const fallback = buildLocalOverviewPayload({ hubOffline: true, localSettings: settings });
						fallback.federation.viewingViaSpoke = {
							nodeId: localNodeId,
							nodeLabel: settings.federation.nodeLabel || localNodeId,
							hubNodeId: settings.federation.hub.nodeId,
							hubUrl: settings.federation.hub.url,
						};
						return fallback;
					}
				});
			}
			if (action === "pulse") {
				const key = `hub\0${localOnly ? "1" : "0"}\0${scopeTag}`;
				return await coalesceRead(inFlightPulse, key, () => callHubUi(root, input));
			}
			try {
				const remoteRes = await callHubUi(root, input);
				return remoteRes;
			} catch (err) {
				if (action === "search") return { hits: searchTwinIndex(root, input), hubOffline: true };
				if (action === "readDoc") return { ...readTwinDoc(root, input.path), hubOffline: true };
				if (action === "capture" || action === "signal") {
					const sig = await captureTwinSignal(root, {
						kind: input.kind || "user_thought",
						proposer: input.proposer || "user",
						source: "web-ui",
						text: input.text,
						quote: input.quote || input.text,
						projectName: input.project,
						projectKey: input.projectKey,
						pointer: input.pointer,
						highTension: input.highTension ?? true,
					});
					return { ...sig, queuedOffline: true };
				}
				throw err;
			}
		}

		switch (action) {
			case "overview": {
				const key = `local\0${localOnly ? "1" : "0"}\0${scopeTag}`;
				return await coalesceRead(inFlightOverview, key, () => buildLocalOverviewPayload());
			}

			case "syncNow": {
				const pulse = await readPortfolioPulse(paths, { includePeers: true });
				return { ok: true, peers: pulse.peers ?? [], federation: readFederationStatus(root) };
			}

			case "search":
				return { hits: searchTwinIndex(root, input) };

			case "readDoc":
				return readTwinDoc(root, input.path);

			case "writeDoc": {
				const res = await writeTwinDoc(root, input.path, input.content, {
					message: input.message,
					author: "web-ui",
					authorRole: "user",
				});
				await commitTwinWorkspaceIfDirty(root, input.message || `Update ${input.path} via Web Vault`);
				return res;
			}

			case "patchDoc": {
				const res = await patchTwinDoc(root, {
					path: input.path,
					baseSha256: input.baseSha256,
					ops: input.ops,
					message: input.message,
					author: "web-ui",
					authorRole: "user",
				});
				await commitTwinWorkspaceIfDirty(root, input.message || `Patch ${input.path} via Web Vault`);
				return res;
			}

			case "deleteNote": {
				const res = await deleteTwinNote(root, input.path, {
					hard: input.hard,
					supersededBy: input.supersededBy ?? null,
					message: input.message,
					author: "web-ui",
					authorRole: "user",
				});
				await commitTwinWorkspaceIfDirty(root, input.message || `Archive/delete ${input.path} via Web Vault`);
				return res;
			}

			case "capture":
			case "signal":
				return await captureTwinSignal(root, {
					kind: input.kind || "user_thought",
					proposer: input.proposer || "user",
					source: "web-ui",
					text: input.text,
					quote: input.quote || input.text,
					projectName: input.project,
					projectKey: input.projectKey,
					pointer: input.pointer,
					highTension: input.highTension ?? true,
				});

			case "resolveCard":
			case "dismissBriefing": {
				const decision = action === "dismissBriefing" ? "dismiss" : (input.decision || "approve");
				const res = await resolveTwinActionCard(root, {
					id,
					decision,
					editedPayload: input.editedPayload,
					category: input.category,
					reason: input.reason,
					executeAction: executeCardAction,
				});
				await commitTwinWorkspaceIfDirty(root, `Resolve card ${id} (${decision}) via Web Vault`);
				return res;
			}

			case "runDream":
				return launchBackgroundRun("dream", () =>
					scheduler.runNow({
						stage: 1,
						force: true,
						trigger: "web-manual",
						model: input.model,
						thinking: input.thinking,
					}),
				);

			case "synthesize":
			case "runRoutine": {
				const routineId = input.routineId || "cross-project-patrol";
				return launchBackgroundRun(routineId, () =>
					scheduler.runNow({
						stage: 2,
						routineId,
						force: true,
						trigger: "web-manual",
						model: input.model,
						thinking: input.thinking,
					}),
				);
			}

			case "job":
				return { job: scheduler.getJob() || lastJob };

			case "cancelJob":
				return scheduler.cancelJob(id);

			case "updateSettings":
				return writeTwinSettings(root, input.patch ?? input.settings ?? {});

			case "setIncognito":
				return setTwinIncognito(root, input.duration ?? "2h");

			case "rebuildIndex":
				return rebuildTwinIndex(root);

			case "upsertRoutine":
				return { routine: upsertTwinRoutine(root, input.spec ?? input.routine ?? {}) };

			case "toggleRoutine":
				return { routine: toggleTwinRoutine(root, input.id, input.enabled) };

			case "setScope": {
				if (input.nodeId && input.nodeId !== localNodeId) {
					const rpcRes = await callPeerRpc(root, input.nodeId, {
						op: "set_scope",
						path: input.path || input.workspacePath,
						mode: input.mode,
						extra: input.extra ?? {},
					});
					await refreshPeerSnapshot(input.nodeId);
					return rpcRes;
				}
				return setProjectScopeMode(root, input.path || input.workspacePath, input.mode, input.extra ?? {});
			}

			case "add": {
				if (input.nodeId && input.nodeId !== localNodeId) {
					const rpcRes = await callPeerRpc(root, input.nodeId, {
						op: "add",
						path: input.path,
						mode: input.mode || "full",
					});
					await refreshPeerSnapshot(input.nodeId);
					return rpcRes;
				}
				return localAddWorkspace(input.path, input.mode || "full");
			}

			case "remove": {
				if (input.nodeId && input.nodeId !== localNodeId) {
					const rpcRes = await callPeerRpc(root, input.nodeId, {
						op: "remove",
						path: input.path || input.workspacePath,
					});
					await refreshPeerSnapshot(input.nodeId);
					return rpcRes;
				}
				const target = String(input.path || input.workspacePath || "").trim();
				const canonical = target ? canonicalProjectRootForPath(target) : target;
				const next = removeProjectScope(root, canonical || target);
				return { registered: Object.keys(next.scope.projects ?? {}), settings: next };
			}

			case "syncWorkspaces": {
				if (input.nodeId && input.nodeId !== localNodeId) {
					const rpcRes = await callPeerRpc(root, input.nodeId, { op: "sync_workspaces" });
					await refreshPeerSnapshot(input.nodeId);
					return rpcRes;
				}
				return localSyncWorkspaces();
			}

			case "pulse": {
				const key = `local\0${localOnly ? "1" : "0"}\0${scopeTag}`;
				return await coalesceRead(inFlightPulse, key, () => readPortfolioPulse(paths));
			}

			case "diff":
				return readTwinCommitDiff(root, input.hash);

			case "revert":
				return await revertTwinCommit(root, input.hash);

			case "ackSignals":
				return await ackSignalBatch(root, input.batchId, { holder: "web-ui" });

			default:
				throw new Error(`Unknown companion action: ${action}`);
		}
		} finally {
			if (isMutating) clearInFlightReads();
		}
	}

	companion.scheduler = scheduler;
	companion.startScheduler = () => scheduler.start();
	companion.stopScheduler = () => scheduler.stop();

	companion.handlePeerSignal = async (body = {}) => {
		clearInFlightReads();
		ensureTwinFiles(root);
		try {
			return await ingestPeerSignalPayload(root, body);
		} finally {
			clearInFlightReads();
		}
	};

	companion.handleVaultSnapshot = (sinceCommit) => {
		ensureTwinFiles(root);
		return buildVaultSnapshotPayload(root, { sinceCommit: sinceCommit || null });
	};

	companion.handlePeerRpc = async (body = {}) => {
		ensureTwinFiles(root);
		const op = String(body?.op ?? "").trim();
		const params = body?.params && typeof body.params === "object" ? body.params : {};
		switch (op) {
			case "pulse": {
				const maxProjects = body.maxProjects ?? 16;
				const key = `peer-rpc\0${maxProjects}`;
				return await coalesceRead(inFlightPulse, key, async () => {
					const latestSettings = readTwinSettings(root);
					const pulse = await readPortfolioPulse(paths, {
						includePeers: false,
						maxProjects,
					});
					const disc = discoverPortfolioWorkspaces(paths);
					return {
						nodeId: latestSettings.federation?.nodeId || "local",
						nodeLabel: latestSettings.federation?.nodeLabel || latestSettings.federation?.nodeId || "local",
						projects: pulse.projects ?? [],
						registered: Object.keys(latestSettings.scope?.projects ?? {}),
						discovered: disc.discovered ?? [],
						modes: latestSettings.scope?.projects ?? {},
					};
				});
			}
			case "recent":
				return await readRecentPortfolioEvidence(paths, { perProject: body.perProject ?? 4 });
			case "inspect":
				return await inspectPortfolioProject(paths, { ...params, fromPeerRpc: true });
			case "consult":
				return await consultProjectLeader(paths, { ...params, fromPeerRpc: true });
			case "propose":
				return await proposeToProjectLeader(paths, { ...params, fromPeerRpc: true });
			case "set_scope":
				clearInFlightReads();
				return setProjectScopeMode(root, body.path || body.workspacePath, body.mode, body.extra ?? {});
			case "add":
				clearInFlightReads();
				return localAddWorkspace(body.path, body.mode || "full");
			case "remove": {
				clearInFlightReads();
				const target = String(body.path || body.workspacePath || "").trim();
				const canonical = target ? canonicalProjectRootForPath(target) : target;
				const next = removeProjectScope(root, canonical || target);
				return { registered: Object.keys(next.scope.projects ?? {}), settings: next };
			}
			case "sync_workspaces":
				clearInFlightReads();
				return localSyncWorkspaces();
			default:
				throw new Error(`Unknown peer RPC op: ${op}`);
		}
	};

	companion.handlePeerForward = async (body = {}) => {
		ensureTwinFiles(root);
		const op = String(body?.op ?? "").trim();
		switch (op) {
			case "mcp":
				return await invokeCompanionMcpTool(body.name, body.args ?? {}, {
					workspaceRoot: install,
					paths,
					fromPeer: true,
				});
			case "ask":
				return await askResearchTwin(paths, {
					...(body.params ?? {}),
					callerCwd: body.params?.callerCwd || "__hub_forward__",
				});
			case "dream":
				return await scheduler.runNow({
					stage: 1,
					force: body.force ?? true,
					trigger: "peer-forward",
					routineId: body.routineId,
				});
			case "synthesize":
				return await scheduler.runNow({
					stage: 2,
					force: body.force ?? true,
					trigger: "peer-forward",
					routineId: body.routineId || "cross-project-patrol",
				});
			case "propose":
				return await proposeToProjectLeader(paths, body.params ?? {});
			case "ui":
				return await companion({ ...(body.input ?? {}), localOnly: true });
			default:
				throw new Error(`Unknown peer forward op: ${op}`);
		}
	};

	return companion;
}
