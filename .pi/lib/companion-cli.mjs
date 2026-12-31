import { readFileSync } from "node:fs";
import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import {
	ackSignalBatch,
	captureTwinSignal,
	cleanLegacyTwinDebris,
	commitTwinWorkspaceIfDirty,
	companionRoot,
	deleteTwinNote,
	dismissTwinBriefing,
	ensureTwinFiles,
	listTwinActionCards,
	listTwinGitLog,
	patchTwinDoc,
	peekPendingSignals,
	readSchedulerLogs,
	readTasteCalibrationSummary,
	readTwinCommitDiff,
	readTwinDoc,
	readTwinOverview,
	resolveTwinActionCard,
	revertTwinCommit,
	writeTwinDoc,
} from "./companion-twin.mjs";
import {
	isSpokeRole,
	readTwinSettings,
	removePeerConfig,
	removeProjectScope,
	setFederationConfig,
	setProjectScopeMode,
	setTwinIncognito,
	upsertPeerConfig,
	writeTwinSettings,
} from "./companion-settings.mjs";
import {
	callHubForward,
	ensurePeerServerToken,
	flushSpokeToHub,
	readFederationStatus,
	removePeerToken,
	setHubToken,
	setPeerToken,
	syncVaultMirrorFromHub,
} from "./companion-federation.mjs";
import { rebuildTwinIndex, searchTwinIndex, syncTwinIndex } from "./companion-index.mjs";
import { listTwinRoutines, toggleTwinRoutine, upsertTwinRoutine } from "./companion-routines.mjs";
import { readPortfolioPulse, readRecentPortfolioEvidence } from "./companion-portfolio.mjs";
import { consultProjectLeader, inspectPortfolioProject, proposeToProjectLeader } from "./companion-consult.mjs";
import {
	askResearchTwin,
	createPersistentTwinChatSession,
	runFastDreamerTurn,
	runTwinChatTurn,
	runTwinSynthesis,
} from "./companion-agent.mjs";
import { invokeCompanionMcpTool, runCompanionMcpServer } from "./companion-mcp.mjs";
import { renderDotsPluginHelp } from "../../web/dots-plugin.mjs";

function parseArgs(argv) {
	const flags = {};
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const key = arg.slice(2);
		const eq = key.indexOf("=");
		if (eq !== -1) {
			flags[key.slice(0, eq)] = key.slice(eq + 1);
			continue;
		}
		const next = argv[i + 1];
		if (
			["json", "fresh", "hard", "deep", "force", "enable", "disable", "always-allow", "all", "local"].includes(key) ||
			!next ||
			next.startsWith("--")
		) {
			flags[key] = true;
		} else {
			flags[key] = next;
			i++;
		}
	}
	return { flags, positional };
}

function printOutput(data, asJson) {
	if (asJson) {
		process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
		return;
	}
	if (typeof data === "string") {
		process.stdout.write(`${data}\n`);
		return;
	}
	process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function companionUsage() {
	return [
		"Research Pi V4 Personal Digital Twin",
		"",
		"Usage:",
		"  pi companion status [--json]",
		"  pi companion overview [--json]",
		"  pi companion search <query...> [--kind K] [--domain D] [--motif M] [--status S] [--limit N] [--json]",
		"  pi companion doc <MIND.md|THREADS.md|notes/<slug>.md> [--json]",
		"  pi companion patch <path> <opsJson> [--message M] [--base-sha256 S] [--json]",
		"  pi companion write <path> [<content>|--file <localFile>] [--message M] [--json]",
		"  pi companion delete-note <pathOrSlug> [--hard] [--superseded-by S] [--message M] [--json]",
		"  pi companion signal <text...> [--kind K] [--proposer P] [--quote Q] [--project N] [--json]",
		"  pi companion note <text...> [--json]",
		"  pi companion signals [--json]",
		"  pi companion dream [--deep] [--force] [--routine <id>] [--model M] [--json]",
		"  pi companion synthesize [--routine <id>] [--model M] [--json]",
		"  pi companion routines [list|enable <id>|disable <id>|upsert <json>] [--json]",
		"  pi companion cards [list|approve <id>|dismiss <id>|discuss <id>|calibration] [--reason R] [--category C] [--always-allow] [--json]",
		"  pi companion settings [get|patch <json>|rebuild-index] [--json]",
		"  pi companion scope [list|set <workspace> <full|read_only|excluded>|remove <workspace>] [--json]",
		"  pi companion mute [<duration>|off] [--json]",
		"  pi companion history [log|diff <hash>|revert <hash>] [--limit N] [--json]",
		"  pi companion rebuild-index [--json]",
		"  pi companion logs [--limit N] [--json]",
		"  pi companion ask <question...> --hypothesis <text> [--depth quick|deep] [--project P] [--json]",
		"  pi companion pulse [--json]",
		"  pi companion recent [--json]",
		"  pi companion inspect <project> [--branch B] [--query Q] [--json]",
		"  pi companion consult <project> <question...> [--branch B] [--timeout S] [--json]",
		"  pi companion propose <project> <proposal...> [--branch B] [--kind K] [--json]",
		"  pi companion chat [--fresh] [--model M] [--consult P] [message...]",
		"  pi companion peer [status|token|set-role|add|remove|sync] [--json]",
		"  pi companion dots [--origin URL] [--json]",
		"  pi companion mcp",
	].join("\n");
}

async function runInteractiveChat(paths, flags) {
	const session = await createPersistentTwinChatSession(paths, {
		fresh: Boolean(flags.fresh),
		model: typeof flags.model === "string" ? flags.model : undefined,
		thinking: typeof flags.thinking === "string" ? flags.thinking : "high",
	});
	process.stdout.write(`Digital Twin persistent chat ready (${session.model}). Type 'exit' or Ctrl+D to quit.\n`);
	const rl = readline.createInterface({ input, output });
	try {
		while (true) {
			const line = await rl.question("\ntwin> ");
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (trimmed === "exit" || trimmed === "quit" || trimmed === "/exit") break;
			const reply = await session.send(trimmed);
			process.stdout.write(`\n${reply}\n`);
		}
	} finally {
		rl.close();
		await session.dispose();
	}
}

export async function runCompanion(paths, argv = []) {
	const { flags, positional } = parseArgs(argv);
	const asJson = Boolean(flags.json);
	const cmd = positional[0] || "status";
	const rest = positional.slice(1);
	const root = companionRoot(paths);

	if (cmd === "help" || cmd === "--help" || cmd === "-h") {
		printOutput(companionUsage(), false);
		return;
	}

	if (cmd === "mcp") {
		// Codex and Dots launch stdio servers in the plugin cache. Keep the
		// installation's resolved Vault and federation settings across that boundary.
		await runCompanionMcpServer({ paths });
		return;
	}

	if (cmd === "status") {
		const cleanup = await cleanLegacyTwinDebris(root);
		ensureTwinFiles(root);
		const indexSync = syncTwinIndex(root);
		const overview = readTwinOverview(root);
		const settings = readTwinSettings(root);
		const pending = peekPendingSignals(root);
		const out = {
			root,
			cleanup,
			indexSync,
			notesCount: overview.notesCount,
			openCardsCount: overview.openCardsCount,
			pendingSignalsCount: pending.pendingCount,
			routinesCount: overview.routines?.length ?? 0,
			incognitoUntil: settings.incognitoUntil ?? null,
			lastDreamAt: overview.synthesisState?.lastStage1At ?? null,
			lastSynthesisAt: overview.synthesisState?.lastStage2At ?? null,
			federation: readFederationStatus(root),
		};
		if (asJson) {
			printOutput(out, true);
			return;
		}
		process.stdout.write(
			`Twin Vault: ${root} (${out.federation.role} / ${out.federation.nodeId})\n` +
			`Notes indexed: ${out.notesCount} | Open cards: ${out.openCardsCount} | Pending signals: ${out.pendingSignalsCount}\n` +
			`Routines: ${out.routinesCount} | Incognito: ${out.incognitoUntil || "off"}\n` +
			`Last Stage1 Dream: ${out.lastDreamAt || "never"} | Last Stage2 Synthesis: ${out.lastSynthesisAt || "never"}\n`,
		);
		return;
	}

	ensureTwinFiles(root);
	const settings = readTwinSettings(root);

	if (cmd === "peer") {
		const sub = rest[0] || "status";
		if (sub === "status") {
			printOutput(readFederationStatus(root), asJson);
			return;
		}
		if (sub === "token") {
			const serverToken = ensurePeerServerToken(root);
			printOutput({ nodeId: settings.federation.nodeId, serverToken }, asJson);
			return;
		}
		if (sub === "set-role") {
			const role = rest[1];
			if (!["standalone", "hub", "spoke"].includes(role)) {
				throw new Error("Usage: pi companion peer set-role <standalone|hub|spoke> [--node-id ID] [--label L] [--hub-url URL] [--hub-node ID] [--hub-token T]");
			}
			ensurePeerServerToken(root);
			const patch = {
				role,
				...(typeof flags["node-id"] === "string" ? { nodeId: flags["node-id"] } : {}),
				...(typeof flags.label === "string" ? { nodeLabel: flags.label } : {}),
			};
			if (role === "spoke" && typeof flags["hub-url"] === "string") {
				patch.hub = {
					nodeId: typeof flags["hub-node"] === "string" ? flags["hub-node"] : "hub",
					label: typeof flags["hub-label"] === "string" ? flags["hub-label"] : "",
					url: flags["hub-url"],
					enabled: true,
				};
				if (typeof flags["hub-token"] === "string") {
					setHubToken(root, flags["hub-token"]);
				}
			} else if (role !== "spoke") {
				patch.hub = { nodeId: "", label: "", url: "", enabled: false };
			}
			setFederationConfig(root, patch);
			printOutput(readFederationStatus(root), asJson);
			return;
		}
		if (sub === "add") {
			const nodeId = rest[1];
			const url = typeof flags.url === "string" ? flags.url : "";
			const token = typeof flags.token === "string" ? flags.token : "";
			if (!nodeId || !url || !token) {
				throw new Error("Usage: pi companion peer add <nodeId> --url <https://...> --token <secret> [--label L]");
			}
			ensurePeerServerToken(root);
			upsertPeerConfig(root, {
				nodeId,
				url,
				label: typeof flags.label === "string" ? flags.label : nodeId,
				enabled: true,
			});
			setPeerToken(root, nodeId, token);
			printOutput(readFederationStatus(root), asJson);
			return;
		}
		if (sub === "remove") {
			const nodeId = rest[1];
			if (!nodeId) throw new Error("Usage: pi companion peer remove <nodeId>");
			removePeerConfig(root, nodeId);
			removePeerToken(root, nodeId);
			printOutput(readFederationStatus(root), asJson);
			return;
		}
		if (sub === "sync") {
			if (isSpokeRole(settings)) {
				const flushed = await flushSpokeToHub(root, paths);
				const mirrored = await syncVaultMirrorFromHub(root, { force: Boolean(flags.force) });
				printOutput({ role: "spoke", flushed, mirrored, federation: readFederationStatus(root) }, asJson);
				return;
			}
			const pulse = await readPortfolioPulse(paths, { includePeers: true });
			printOutput({ role: settings.federation.role, peers: pulse.peers ?? [], federation: readFederationStatus(root) }, asJson);
			return;
		}
		throw new Error(`Unknown peer action: ${sub}`);
	}

	// Spoke-to-Hub transparent forwarding for non-local CLI invocations
	if (!flags.local && isSpokeRole(settings) && settings.federation?.hub?.enabled) {
		if (["signal", "note"].includes(cmd)) {
			const text = rest.join(" ").trim();
			if (!text) throw new Error(`Usage: pi companion ${cmd} <text...>`);
			const res = await captureTwinSignal(root, {
				kind: typeof flags.kind === "string" ? flags.kind : "user_thought",
				proposer: typeof flags.proposer === "string" ? flags.proposer : "user",
				source: "cli",
				text,
				quote: typeof flags.quote === "string" ? flags.quote : text,
				projectName: typeof flags.project === "string" ? flags.project : undefined,
				highTension: true,
			});
			await flushSpokeToHub(root, paths, { includePulse: false, includeEpisodes: false }).catch(() => {});
			printOutput(res, asJson);
			return;
		}
		if (cmd === "dream" || cmd === "synthesize") {
			const op = cmd === "synthesize" || flags.deep ? "synthesize" : "dream";
			const res = await callHubForward(root, {
				op,
				routineId: typeof flags.routine === "string" ? flags.routine : undefined,
				force: Boolean(flags.force),
			});
			printOutput(res, asJson);
			return;
		}
		if (cmd === "overview") {
			printOutput(await callHubForward(root, { op: "mcp", name: "twin_overview", args: {} }), asJson);
			return;
		}
		if (cmd === "search") {
			const query = rest.join(" ").trim();
			printOutput(await invokeCompanionMcpTool("twin_search", { query, limit: flags.limit ? Number(flags.limit) : 10 }, { paths }), asJson);
			return;
		}
		if (cmd === "doc") {
			printOutput(await invokeCompanionMcpTool("twin_read_doc", { path: rest[0] || "MIND.md" }, { paths }), asJson);
			return;
		}
		if (cmd === "cards") {
			const sub = rest[0] || "list";
			if (sub === "list") {
				printOutput(await invokeCompanionMcpTool("twin_cards", { action: "list", includeResolved: Boolean(flags.all), limit: flags.limit ? Number(flags.limit) : 25 }, { paths }), asJson);
				return;
			}
			if (sub === "calibration") {
				printOutput(await invokeCompanionMcpTool("twin_cards", { action: "taste_calibration", limit: flags.limit ? Number(flags.limit) : 20 }, { paths }), asJson);
				return;
			}
			if (["approve", "dismiss", "discuss"].includes(sub)) {
				const id = rest[1];
				if (!id) throw new Error(`Usage: pi companion cards ${sub} <cardId>`);
				const decision = sub === "approve" ? (flags["always-allow"] ? "always_allow_project" : "approve") : sub;
				printOutput(await invokeCompanionMcpTool("twin_cards", {
					action: "resolve",
					id,
					decision,
					reason: typeof flags.reason === "string" ? flags.reason : undefined,
					category: typeof flags.category === "string" ? flags.category : undefined,
				}, { paths }), asJson);
				return;
			}
		}
		if (cmd === "pulse") {
			printOutput(await invokeCompanionMcpTool("project_pulse", {}, { paths }), asJson);
			return;
		}
		if (cmd === "inspect" && rest[0]) {
			printOutput(await invokeCompanionMcpTool("project_inspect", { project: rest[0], branch: flags.branch, memoryQuery: flags.query }, { paths }), asJson);
			return;
		}
		if (cmd === "consult" && rest[0]) {
			printOutput(await invokeCompanionMcpTool("project_consult", { project: rest[0], branch: flags.branch, question: rest.slice(1).join(" ").trim() }, { paths }), asJson);
			return;
		}
		if (cmd === "propose" && rest[0]) {
			const proposal = rest.slice(1).join(" ").trim();
			printOutput(await callHubForward(root, {
				op: "propose",
				params: {
					project: rest[0],
					branch: typeof flags.branch === "string" ? flags.branch : undefined,
					title: typeof flags.title === "string" ? flags.title : proposal.slice(0, 80),
					proposal,
					suggestedDiagnostic: typeof flags.diagnostic === "string" ? flags.diagnostic : undefined,
					fromProject: `spoke:${settings.federation.nodeId}`,
				},
			}), asJson);
			return;
		}
		if (cmd === "routines") {
			const sub = rest[0] || "list";
			if (sub === "list") {
				printOutput(await invokeCompanionMcpTool("twin_routines", { action: "list" }, { paths }), asJson);
				return;
			}
			if (sub === "enable" || sub === "disable") {
				printOutput(await invokeCompanionMcpTool("twin_routines", { action: "toggle", id: rest[1], enabled: sub === "enable" }, { paths }), asJson);
				return;
			}
		}
		if (cmd === "history") {
			const sub = rest[0] || "log";
			printOutput(await invokeCompanionMcpTool("twin_history", { action: sub, hash: rest[1], limit: flags.limit ? Number(flags.limit) : 20 }, { paths }), asJson);
			return;
		}
		if (cmd === "scope") {
			const sub = rest[0] || "list";
			if (sub === "set" && rest[1] && rest[2]) {
				const res = setProjectScopeMode(root, rest[1], rest[2]);
				await flushSpokeToHub(root, paths, { includePulse: true, includeEpisodes: false }).catch(() => {});
				printOutput(res.scope, asJson);
				return;
			}
			if (sub === "remove" && rest[1]) {
				const res = removeProjectScope(root, rest[1]);
				await flushSpokeToHub(root, paths, { includePulse: true, includeEpisodes: false }).catch(() => {});
				printOutput(res.scope, asJson);
				return;
			}
		}
	}

	switch (cmd) {
		case "overview": {
			const overview = readTwinOverview(root);
			printOutput(overview, asJson);
			return;
		}

		case "search": {
			const query = rest.join(" ").trim();
			const hits = searchTwinIndex(root, {
				query,
				kind: typeof flags.kind === "string" ? flags.kind : undefined,
				kinds: typeof flags.kind === "string" ? [flags.kind] : undefined,
				statuses: typeof flags.status === "string" ? [flags.status] : undefined,
				domain: typeof flags.domain === "string" ? flags.domain : undefined,
				motif: typeof flags.motif === "string" ? flags.motif : undefined,
				includeSuperseded: Boolean(flags.all),
				limit: flags.limit ? Number(flags.limit) : 10,
			});
			printOutput({ query, hits }, asJson);
			return;
		}

		case "doc": {
			const docPath = rest[0] || "MIND.md";
			printOutput(readTwinDoc(root, docPath), asJson);
			return;
		}

		case "patch": {
			const docPath = rest[0];
			const opsRaw = rest[1] || flags.ops;
			if (!docPath || !opsRaw) throw new Error("Usage: pi companion patch <path> <opsJson>");
			const ops = JSON.parse(String(opsRaw));
			const res = await patchTwinDoc(root, {
				path: docPath,
				baseSha256: typeof flags["base-sha256"] === "string" ? flags["base-sha256"] : undefined,
				ops,
				message: typeof flags.message === "string" ? flags.message : undefined,
				author: "cli",
				authorRole: "user",
			});
			await commitTwinWorkspaceIfDirty(root, flags.message || `CLI patch ${docPath}`);
			printOutput(res, asJson);
			return;
		}

		case "write": {
			const docPath = rest[0];
			if (!docPath) throw new Error("Usage: pi companion write <path> [<content>|--file <localFile>]");
			const content = typeof flags.file === "string"
				? readFileSync(flags.file, "utf8")
				: rest.slice(1).join(" ");
			if (!content) throw new Error("Provide content text or --file <path>.");
			const res = await writeTwinDoc(root, docPath, content, {
				message: typeof flags.message === "string" ? flags.message : undefined,
				author: "cli",
				authorRole: "user",
			});
			await commitTwinWorkspaceIfDirty(root, flags.message || `CLI write ${docPath}`);
			printOutput(res, asJson);
			return;
		}

		case "delete-note": {
			const slugOrPath = rest[0];
			if (!slugOrPath) throw new Error("Usage: pi companion delete-note <pathOrSlug> [--hard]");
			const res = await deleteTwinNote(root, slugOrPath, {
				hard: Boolean(flags.hard),
				supersededBy: typeof flags["superseded-by"] === "string" ? flags["superseded-by"] : null,
				message: typeof flags.message === "string" ? flags.message : undefined,
				author: "cli",
				authorRole: "user",
			});
			await commitTwinWorkspaceIfDirty(root, flags.message || `CLI delete/archive ${slugOrPath}`);
			printOutput(res, asJson);
			return;
		}

		case "signal":
		case "note": {
			const text = rest.join(" ").trim();
			if (!text) throw new Error(`Usage: pi companion ${cmd} <text...>`);
			const res = await captureTwinSignal(root, {
				kind: typeof flags.kind === "string" ? flags.kind : "user_thought",
				proposer: typeof flags.proposer === "string" ? flags.proposer : "user",
				source: "cli",
				text,
				quote: typeof flags.quote === "string" ? flags.quote : text,
				projectName: typeof flags.project === "string" ? flags.project : undefined,
				highTension: true,
			});
			printOutput(res, asJson);
			return;
		}

		case "signals": {
			printOutput(peekPendingSignals(root, { limit: flags.limit ? Number(flags.limit) : 40 }), asJson);
			return;
		}

		case "dream": {
			if (flags.deep) {
				const res = await runTwinSynthesis(paths, {
					trigger: "manual-deep",
					routineId: typeof flags.routine === "string" ? flags.routine : "cross-project-patrol",
					model: typeof flags.model === "string" ? flags.model : undefined,
					thinking: typeof flags.thinking === "string" ? flags.thinking : undefined,
				});
				printOutput(res, asJson);
				return;
			}
			const stage1 = await runFastDreamerTurn(paths, {
				trigger: "manual-dream",
				forceAllEpisodes: Boolean(flags.force),
				model: typeof flags.model === "string" ? flags.model : undefined,
				thinking: typeof flags.thinking === "string" ? flags.thinking : undefined,
			});
			printOutput(stage1, asJson);
			return;
		}

		case "synthesize": {
			const res = await runTwinSynthesis(paths, {
				trigger: "manual-synthesize",
				routineId: typeof flags.routine === "string" ? flags.routine : "cross-project-patrol",
				model: typeof flags.model === "string" ? flags.model : undefined,
				thinking: typeof flags.thinking === "string" ? flags.thinking : undefined,
			});
			printOutput(res, asJson);
			return;
		}

		case "routines": {
			const sub = rest[0] || "list";
			if (sub === "list") {
				printOutput({ routines: listTwinRoutines(root) }, asJson);
				return;
			}
			if (sub === "enable" || sub === "disable") {
				const id = rest[1];
				if (!id) throw new Error(`Usage: pi companion routines ${sub} <id>`);
				printOutput({ routine: toggleTwinRoutine(root, id, sub === "enable") }, asJson);
				return;
			}
			if (sub === "upsert") {
				const rawSpec = rest[1];
				if (!rawSpec) throw new Error("Usage: pi companion routines upsert '<json>'");
				printOutput({ routine: upsertTwinRoutine(root, JSON.parse(rawSpec)) }, asJson);
				return;
			}
			throw new Error(`Unknown routines action: ${sub}`);
		}

		case "cards": {
			const sub = rest[0] || "list";
			if (sub === "list") {
				printOutput({
					cards: listTwinActionCards(root, {
						includeResolved: Boolean(flags.all),
						limit: flags.limit ? Number(flags.limit) : 25,
					}),
				}, asJson);
				return;
			}
			if (sub === "calibration") {
				printOutput({ calibration: readTasteCalibrationSummary(root, { limit: flags.limit ? Number(flags.limit) : 20 }) }, asJson);
				return;
			}
			if (sub === "approve" || sub === "dismiss" || sub === "discuss") {
				const id = rest[1];
				if (!id) throw new Error(`Usage: pi companion cards ${sub} <cardId>`);
				const decision = sub === "approve"
					? (flags["always-allow"] ? "always_allow_project" : "approve")
					: sub;
				const res = await resolveTwinActionCard(root, {
					id,
					decision,
					reason: typeof flags.reason === "string" ? flags.reason : undefined,
					category: typeof flags.category === "string" ? flags.category : undefined,
					executeAction: async (payload, card) => {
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
					},
				});
				await commitTwinWorkspaceIfDirty(root, `CLI resolve card ${id} (${decision})`);
				printOutput(res, asJson);
				return;
			}
			throw new Error(`Unknown cards action: ${sub}`);
		}

		case "settings": {
			const sub = rest[0] || "get";
			if (sub === "get") {
				printOutput(readTwinSettings(root), asJson);
				return;
			}
			if (sub === "patch") {
				const raw = rest[1];
				if (!raw) throw new Error("Usage: pi companion settings patch '<json>'");
				printOutput(writeTwinSettings(root, JSON.parse(raw)), asJson);
				return;
			}
			if (sub === "rebuild-index") {
				printOutput(rebuildTwinIndex(root), asJson);
				return;
			}
			throw new Error(`Unknown settings action: ${sub}`);
		}

		case "scope": {
			const sub = rest[0] || "list";
			if (sub === "list") {
				printOutput(readTwinSettings(root).scope, asJson);
				return;
			}
			if (sub === "set") {
				const workspacePath = rest[1];
				const mode = rest[2];
				if (!workspacePath || !mode) throw new Error("Usage: pi companion scope set <workspace> <full|read_only|excluded>");
				printOutput(setProjectScopeMode(root, workspacePath, mode), asJson);
				return;
			}
			if (sub === "remove") {
				const workspacePath = rest[1];
				if (!workspacePath) throw new Error("Usage: pi companion scope remove <workspace>");
				printOutput(removeProjectScope(root, workspacePath), asJson);
				return;
			}
			throw new Error(`Unknown scope action: ${sub}`);
		}

		case "mute": {
			const spec = rest[0] || "2h";
			printOutput(setTwinIncognito(root, spec), asJson);
			return;
		}

		case "history": {
			const sub = rest[0] || "log";
			if (sub === "log") {
				printOutput({ commits: listTwinGitLog(root, { limit: flags.limit ? Number(flags.limit) : 20 }) }, asJson);
				return;
			}
			if (sub === "diff") {
				const hash = rest[1];
				if (!hash) throw new Error("Usage: pi companion history diff <hash>");
				printOutput({ hash, diff: readTwinCommitDiff(root, hash) }, asJson);
				return;
			}
			if (sub === "revert") {
				const hash = rest[1];
				if (!hash) throw new Error("Usage: pi companion history revert <hash>");
				printOutput(await revertTwinCommit(root, hash), asJson);
				return;
			}
			throw new Error(`Unknown history action: ${sub}`);
		}

		case "rebuild-index": {
			printOutput(rebuildTwinIndex(root), asJson);
			return;
		}

		case "logs": {
			printOutput({ logs: readSchedulerLogs(root, { limit: flags.limit ? Number(flags.limit) : 25 }) }, asJson);
			return;
		}

		case "ask": {
			const question = rest.join(" ").trim();
			const hypothesis = typeof flags.hypothesis === "string" ? flags.hypothesis : "";
			if (!question || !hypothesis) {
				throw new Error("Usage: pi companion ask <question...> --hypothesis <preliminaryHypothesis> [--depth quick|deep]");
			}
			const res = await askResearchTwin(paths, {
				callerCwd: typeof flags.project === "string" ? flags.project : paths.workspace,
				question,
				preliminaryHypothesis: hypothesis,
				depth: flags.depth === "quick" ? "quick" : "deep",
				model: typeof flags.model === "string" ? flags.model : undefined,
			});
			printOutput(res, asJson);
			return;
		}

		case "pulse": {
			printOutput(await readPortfolioPulse(paths), asJson);
			return;
		}

		case "recent": {
			printOutput(await readRecentPortfolioEvidence(paths), asJson);
			return;
		}

		case "inspect": {
			const project = rest[0];
			if (!project) throw new Error("Usage: pi companion inspect <project>");
			printOutput(
				await inspectPortfolioProject(paths, {
					project,
					branch: typeof flags.branch === "string" ? flags.branch : undefined,
					memoryQuery: typeof flags.query === "string" ? flags.query : undefined,
				}),
				asJson,
			);
			return;
		}

		case "consult": {
			const project = rest[0];
			const question = rest.slice(1).join(" ").trim();
			if (!project || !question) throw new Error("Usage: pi companion consult <project> <question...>");
			printOutput(
				await consultProjectLeader(paths, {
					project,
					branch: typeof flags.branch === "string" ? flags.branch : undefined,
					question,
					timeoutSeconds: flags.timeout ? Number(flags.timeout) : undefined,
				}),
				asJson,
			);
			return;
		}

		case "propose": {
			const project = rest[0];
			const proposal = rest.slice(1).join(" ").trim();
			if (!project || !proposal) throw new Error("Usage: pi companion propose <project> <proposal...> [--title T]");
			printOutput(
				await proposeToProjectLeader(paths, {
					project,
					branch: typeof flags.branch === "string" ? flags.branch : undefined,
					title: typeof flags.title === "string" ? flags.title : proposal.slice(0, 80),
					proposal,
					suggestedDiagnostic: typeof flags.diagnostic === "string" ? flags.diagnostic : undefined,
					fromProject: "companion-cli",
				}),
				asJson,
			);
			return;
		}

		case "chat": {
			if (rest.length > 0) {
				const res = await runTwinChatTurn(paths, {
					message: rest.join(" "),
					consult: typeof flags.consult === "string" ? flags.consult : undefined,
					branch: typeof flags.branch === "string" ? flags.branch : undefined,
					model: typeof flags.model === "string" ? flags.model : undefined,
					thinking: typeof flags.thinking === "string" ? flags.thinking : "high",
				});
				printOutput(asJson ? res : res.text, asJson);
				return;
			}
			await runInteractiveChat(paths, flags);
			return;
		}

		case "dots": {
			const origin = typeof flags.origin === "string" ? flags.origin : "http://127.0.0.1:8174";
			printOutput(renderDotsPluginHelp(origin), asJson);
			return;
		}

		default:
			throw new Error(`Unknown companion command '${cmd}'. Run 'pi companion help'.`);
	}
}
