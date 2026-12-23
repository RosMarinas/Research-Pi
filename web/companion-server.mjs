import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	ackSignalBatch,
	captureTwinSignal,
	commitTwinWorkspaceIfDirty,
	deleteTwinNote,
	dismissTwinBriefing,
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
	readTwinSettings,
	removeProjectScope,
	setProjectScopeMode,
	setTwinIncognito,
	writeTwinSettings,
} from "../.pi/lib/companion-settings.mjs";
import { rebuildTwinIndex, searchTwinIndex } from "../.pi/lib/companion-index.mjs";
import { listTwinRoutines, toggleTwinRoutine, upsertTwinRoutine } from "../.pi/lib/companion-routines.mjs";
import { discoverPortfolioWorkspaces, readPortfolioPulse } from "../.pi/lib/companion-portfolio.mjs";
import { proposeToProjectLeader } from "../.pi/lib/companion-consult.mjs";
import { createTwinResidentScheduler } from "../.pi/lib/companion-scheduler.mjs";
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

	async function companion(input = {}) {
		const { action, id } = input;
		switch (action) {
			case "overview": {
				ensureTwinFiles(root);
				const settings = readTwinSettings(root);
				const overview = readTwinOverview(root);
				const pendingInfo = readPendingSignals(root, { limit: 30 });
				const openCards = listTwinActionCards(root, { includeResolved: false, limit: 30 });
				const allCards = listTwinActionCards(root, { includeResolved: true, limit: 50 });
				const resolvedCards = allCards.filter((c) => !["unread", "pending_approval"].includes(c.status));
				const disc = discoverPortfolioWorkspaces(paths);
				const registered = Object.keys(settings.scope.projects ?? {});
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
					workspaces: {
						registered,
						discovered: disc.discovered ?? [],
						modes: settings.scope.projects ?? {},
					},
					dots: dotsGuide(install, stateRoot),
				};
			}

			case "search":
				ensureTwinFiles(root);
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
			case "signal": {
				ensureTwinFiles(root);
				const signal = await captureTwinSignal(root, {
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
				return signal;
			}

			case "resolveCard":
			case "dismissBriefing": {
				ensureTwinFiles(root);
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
				ensureTwinFiles(root);
				return writeTwinSettings(root, input.patch ?? input.settings ?? {});

			case "setIncognito":
				ensureTwinFiles(root);
				return setTwinIncognito(root, input.duration ?? "2h");

			case "rebuildIndex":
				ensureTwinFiles(root);
				return rebuildTwinIndex(root);

			case "upsertRoutine":
				ensureTwinFiles(root);
				return { routine: upsertTwinRoutine(root, input.spec ?? input.routine ?? {}) };

			case "toggleRoutine":
				ensureTwinFiles(root);
				return { routine: toggleTwinRoutine(root, input.id, input.enabled) };

			case "setScope":
				ensureTwinFiles(root);
				return setProjectScopeMode(root, input.path || input.workspacePath, input.mode, input.extra ?? {});

			case "add": {
				const target = String(input.path ?? "").trim();
				if (!target || !isAbsolute(target) || !existsSync(target) || !statSync(target).isDirectory()) {
					throw new Error("Directory does not exist.");
				}
				const real = realpathSync(target);
				if (existsSync(join(real, ".companion-root"))) {
					throw new Error("Cannot register Companion workspace as a project.");
				}
				const settings = setProjectScopeMode(root, real, input.mode || "full");
				return { workspace: real, registered: Object.keys(settings.scope.projects ?? {}), settings };
			}

			case "remove": {
				const target = String(input.path || input.workspacePath || "").trim();
				const canonical = target ? canonicalProjectRootForPath(target) : target;
				const settings = removeProjectScope(root, canonical || target);
				return { registered: Object.keys(settings.scope.projects ?? {}), settings };
			}

			case "syncWorkspaces": {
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

			case "pulse":
				return await readPortfolioPulse(paths);

			case "diff":
				return readTwinCommitDiff(root, input.hash);

			case "revert":
				return await revertTwinCommit(root, input.hash);

			case "ackSignals":
				return await ackSignalBatch(root, input.batchId, { holder: "web-ui" });

			default:
				throw new Error(`Unknown companion action: ${action}`);
		}
	}

	companion.scheduler = scheduler;
	companion.startScheduler = () => scheduler.start();
	companion.stopScheduler = () => scheduler.stop();
	return companion;
}
