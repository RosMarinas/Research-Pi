import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	callPeerRpc,
	readPeerSnapshot,
	writePeerSnapshot,
} from "./companion-federation.mjs";
import { canonicalProjectRootForPath, isHubRole, readTwinSettings, resolveProjectEntryForCwd } from "./companion-settings.mjs";
import { loadJSON } from "./companion-twin.mjs";
import { readProjectAnchor } from "./project-view.mjs";
import { listResearchBranches, researchBranchContext } from "./research-branches.mjs";
import { readRuntimeSnapshot, resolveResearchRuntime } from "./research-runtime.mjs";
import { researchPiStateRoot } from "./runtime-paths.mjs";
import { redactConversationText } from "./sensitive-text.mjs";

const DEFAULT_HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function resolvePortfolioPaths(paths = {}) {
	const harnessRoot = paths?.harnessRoot ? resolve(paths.harnessRoot) : DEFAULT_HARNESS_ROOT;
	const stateRoot = paths?.stateRoot
		? resolve(paths.stateRoot)
		: paths?.memoryDir
			? dirname(resolve(paths.memoryDir))
			: researchPiStateRoot(harnessRoot);
	const memDir = paths?.memoryDir ? resolve(paths.memoryDir) : join(stateRoot, "memory");
	const compRoot = join(memDir, "companion");
	const hasExplicitRuntimeOverride = Boolean(process.env.RESEARCH_PI_RUNTIME_DIR);
	const runtimeRoot = hasExplicitRuntimeOverride
		? resolve(process.env.RESEARCH_PI_RUNTIME_DIR)
		: (paths?.stateRoot || paths?.memoryDir ? join(stateRoot, "runtime", "projects") : undefined);
	return { harnessRoot, stateRoot, memDir, compRoot, runtimeRoot };
}

function normalizePath(value) {
	if (!value || typeof value !== "string") return null;
	const resolved = resolve(value.trim());
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function isExistingDirectory(path) {
	if (!path) return false;
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function isWorktreePath(dir) {
	if (!dir) return false;
	return String(dir).includes(`${sep}.worktrees${sep}`);
}

function tempPrefixes() {
	const raw = [tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
	const prefixes = new Set();
	for (const item of raw) {
		if (!item) continue;
		const resolved = resolve(item);
		prefixes.add(resolved.endsWith(sep) ? resolved : resolved + sep);
		try {
			const real = realpathSync(resolved);
			prefixes.add(real.endsWith(sep) ? real : real + sep);
		} catch {
			// Ignore missing system temp paths on non-macOS platforms.
		}
	}
	return [...prefixes];
}

function isTempTestDir(dir) {
	const prefixes = tempPrefixes();
	const candidates = [resolve(dir)];
	const real = normalizePath(dir);
	if (real && real !== candidates[0]) candidates.push(real);
	return candidates.some((candidate) => {
		const withSep = candidate.endsWith(sep) ? candidate : candidate + sep;
		return prefixes.some((prefix) => withSep.startsWith(prefix));
	});
}

function extractWorkspaceList(raw) {
	const list = Array.isArray(raw) ? raw : Array.isArray(raw?.workspaces) ? raw.workspaces : [];
	const out = [];
	const seen = new Set();
	for (const item of list) {
		const candidate = typeof item === "string" ? item : item?.workspaceRoot ?? item?.path;
		const norm = normalizePath(candidate);
		if (!norm || seen.has(norm)) continue;
		seen.add(norm);
		out.push(norm);
	}
	return out;
}

function compact(value, max = 240) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	if (!text) return "";
	if (text.length <= max) return text;
	return max <= 3 ? text.slice(0, max) : `${text.slice(0, max - 3).trimEnd()}...`;
}

function anchorExcerptFromContent(content, maxChars = 240) {
	const raw = String(content ?? "").trim();
	if (!raw) return "";
	const stripped = raw.replace(/^---[\s\S]*?---\s*/, "").replace(/<!--[\s\S]*?-->/g, "");
	for (const block of stripped.split(/\n\s*\n/)) {
		const lines = block
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !/^#{1,6}\s/.test(line) && !/^---+$/.test(line));
		if (!lines.length) continue;
		const text = compact(lines.join(" "), maxChars);
		if (text) return text;
	}
	return "";
}

function parseTimestampMs(value) {
	const ms = Date.parse(String(value ?? ""));
	return Number.isFinite(ms) ? ms : 0;
}

export function discoverPortfolioWorkspaces(paths, { includeDiscovered = true } = {}) {
	const { stateRoot, compRoot, runtimeRoot } = resolvePortfolioPaths(paths);
	const settings = readTwinSettings(compRoot);
	const projectMap = settings?.scope?.projects ?? {};
	const registered = [];
	const excluded = [];
	const workspaceModes = {};

	for (const [rawPath, entry] of Object.entries(projectMap)) {
		const norm = normalizePath(rawPath);
		if (!norm) continue;
		const mode = entry?.mode ?? "full";
		workspaceModes[norm] = mode;
		if (mode === "excluded") excluded.push(norm);
		else registered.push(norm);
	}
	const registeredSet = new Set(registered);
	const excludedSet = new Set(excluded);
	const isExcludedPath = (p) => {
		if (!p) return false;
		if (excludedSet.has(p)) return true;
		const canon = canonicalProjectRootForPath(p);
		if (canon && excludedSet.has(canon)) return true;
		const matched = resolveProjectEntryForCwd(settings, p);
		return matched?.entry?.mode === "excluded";
	};

	const discovered = [];
	const discoveredSeen = new Set();
	if (includeDiscovered) {
		const workspacesDirs = new Set([join(stateRoot, "runtime", "projects", "workspaces")]);
		if (runtimeRoot) workspacesDirs.add(join(runtimeRoot, "workspaces"));
		for (const workspacesDir of workspacesDirs) {
			if (!existsSync(workspacesDir)) continue;
			let files = [];
			try {
				files = readdirSync(workspacesDir).filter((name) => name.endsWith(".json"));
			} catch {
				continue;
			}
			for (const file of files) {
				let binding;
				try {
					binding = loadJSON(join(workspacesDir, file), null);
				} catch {
					continue;
				}
				const norm = normalizePath(binding?.workspaceRoot);
				if (!norm || discoveredSeen.has(norm)) continue;
				if (!isExistingDirectory(norm)) continue;
				if (existsSync(join(norm, ".companion-root"))) continue;
				if (isExcludedPath(norm)) continue;
				if (isTempTestDir(norm) && !registeredSet.has(norm)) continue;
				discoveredSeen.add(norm);
				if (!workspaceModes[norm]) workspaceModes[norm] = settings.scope.defaultDiscoveredMode ?? "read_only";
				discovered.push(norm);
			}
		}
	}

	const active = [];
	const activeSeen = new Set();
	for (const candidate of registered) {
		if (activeSeen.has(candidate) || isExcludedPath(candidate) || !isExistingDirectory(candidate)) continue;
		if (existsSync(join(candidate, ".companion-root"))) continue;
		activeSeen.add(candidate);
		active.push(candidate);
	}
	for (const candidate of discovered) {
		if (activeSeen.has(candidate) || isExcludedPath(candidate) || !isExistingDirectory(candidate)) continue;
		if (existsSync(join(candidate, ".companion-root"))) continue;
		if (isTempTestDir(candidate) && !registeredSet.has(candidate)) continue;
		activeSeen.add(candidate);
		active.push(candidate);
	}

	return { registered, discovered, excluded, active, workspaceModes };
}

function statSignature(filePath) {
	try {
		const st = statSync(filePath);
		return `${Math.floor(st.mtimeMs)}:${st.size}`;
	} catch {
		return "missing";
	}
}

export function computePortfolioFingerprint(paths) {
	const { active, workspaceModes } = discoverPortfolioWorkspaces(paths);
	const items = [];
	for (const dir of active) {
		if (workspaceModes[dir] === "excluded") continue;
		const sig = [
			dir,
			statSignature(join(dir, ".pi", "research", "ANCHOR.md")),
			statSignature(join(dir, ".pi", "research", "experiments.jsonl")),
			statSignature(join(dir, ".git", "HEAD")),
		].join("|");
		items.push({ workspaceRoot: dir, signature: sig });
	}
	const fingerprint = createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 24);
	return { fingerprint, count: items.length, items };
}

function summarizeBranch(scope, snapshot, fallbackRoot) {
	const workspaceRoot = scope.workspaceRoot || fallbackRoot;
	const state = snapshot?.projectState?.state ?? null;
	const transitions = Array.isArray(snapshot?.transitions) ? snapshot.transitions : [];
	const rawLatestTransition = transitions.length
		? [...transitions].sort((a, b) => parseTimestampMs(a.timestamp ?? a.recordedAt) - parseTimestampMs(b.timestamp ?? b.recordedAt)).at(-1)
		: null;
	const latestTransition = rawLatestTransition
		? {
			id: rawLatestTransition.id ?? null,
			from: compact(rawLatestTransition.from, 160) || null,
			to: compact(rawLatestTransition.to, 200) || null,
			oldDisposition: rawLatestTransition.oldDisposition ?? null,
			reason: compact(rawLatestTransition.reason, 280) || null,
			nextDecision: compact(rawLatestTransition.nextDecision, 220) || null,
			timestamp: rawLatestTransition.timestamp ?? rawLatestTransition.recordedAt ?? null,
		}
		: null;

	const handoffs = Array.isArray(snapshot?.handoffs) ? snapshot.handoffs : [];
	const rawLatestHandoff = handoffs.length
		? [...handoffs].sort((a, b) => parseTimestampMs(a.recordedAt ?? a.timestamp) - parseTimestampMs(b.recordedAt ?? b.timestamp)).at(-1)
		: null;
	const latestHandoff = rawLatestHandoff
		? {
			id: rawLatestHandoff.id ?? null,
			task: compact(rawLatestHandoff.task, 200) || null,
			summary: compact(rawLatestHandoff.summary, 320) || null,
			recordedAt: rawLatestHandoff.recordedAt ?? rawLatestHandoff.timestamp ?? null,
		}
		: null;

	const evidence = Array.isArray(snapshot?.evidence) ? snapshot.evidence : [];
	const sortedValid = evidence
		.filter((item) => item?.validityJudgment === "valid")
		.sort((a, b) => parseTimestampMs(a.timestamp ?? a.recordedAt) - parseTimestampMs(b.timestamp ?? b.recordedAt));
	const rawLatestValid = sortedValid.at(-1) ?? null;
	const latestValidEvidence = rawLatestValid
		? {
			id: rawLatestValid.id ?? null,
			question: compact(rawLatestValid.question, 200) || null,
			observation: compact(rawLatestValid.observation, 280) || null,
			conclusion: compact(rawLatestValid.conclusion, 280) || null,
			evidenceMode: rawLatestValid.evidenceMode ?? null,
			validityJudgment: rawLatestValid.validityJudgment ?? null,
			timestamp: rawLatestValid.timestamp ?? rawLatestValid.recordedAt ?? null,
		}
		: null;

	const confounders = Array.isArray(state?.unresolvedConfounders) ? state.unresolvedConfounders : [];
	const openQuestions = Array.isArray(state?.openQuestions) ? state.openQuestions : [];
	const openBottlenecks = [...confounders, ...openQuestions]
		.map((item) => compact(item, 220))
		.filter(Boolean)
		.slice(0, 5);

	const lastActivityMs = Math.max(
		parseTimestampMs(latestTransition?.timestamp),
		parseTimestampMs(latestValidEvidence?.timestamp),
		parseTimestampMs(latestHandoff?.recordedAt),
		parseTimestampMs(snapshot?.projectState?.updatedAt ?? snapshot?.projectState?.committedAt),
		parseTimestampMs(evidence.at(-1)?.timestamp ?? evidence.at(-1)?.recordedAt),
	);

	return {
		branch: {
			branchId: scope.branchId ?? null,
			branchName: scope.branchName ?? (scope.branchId ? scope.branchId : "legacy"),
			workspaceRoot,
			currentQuestion: compact(state?.researchQuestion || latestTransition?.to || "", 260),
			currentClaim: compact(state?.currentClaim || "", 320),
			openBottlenecks,
			latestTransition,
			latestHandoff,
			evidenceCount: evidence.length,
			latestValidEvidence,
		},
		lastActivityMs,
	};
}

export async function readPortfolioPulse(
	paths,
	{ currentProjectKey, includeDiscovered = true, maxProjects = 12, workspaces, includePeers = true } = {},
) {
	const { compRoot, runtimeRoot } = resolvePortfolioPaths(paths);
	const settings = readTwinSettings(compRoot);
	const localNodeId = settings.federation?.nodeId || "local";
	const localNodeLabel = settings.federation?.nodeLabel || localNodeId;
	const runtimeOpts = runtimeRoot ? { runtimeRoot } : {};

	let candidateWorkspaces;
	if (Array.isArray(workspaces)) {
		const seen = new Set();
		candidateWorkspaces = [];
		for (const item of workspaces) {
			const norm = normalizePath(item);
			if (!norm || seen.has(norm) || !isExistingDirectory(norm)) continue;
			seen.add(norm);
			candidateWorkspaces.push(norm);
		}
	} else {
		candidateWorkspaces = discoverPortfolioWorkspaces(paths, { includeDiscovered }).active;
	}

	const projectsByKey = new Map();
	const projectActivity = new Map();

	for (const cwd of candidateWorkspaces) {
		let runtime;
		try {
			runtime = await resolveResearchRuntime(cwd, runtimeOpts);
		} catch {
			continue;
		}

		let branchEntries = [];
		try {
			branchEntries = await listResearchBranches(runtime);
		} catch {
			branchEntries = [];
		}

		const scopes = [];
		if (branchEntries.length > 0) {
			for (const entry of branchEntries) {
				try {
					scopes.push(researchBranchContext({ ...entry, cwd: entry.workspaceRoot }, runtime.runtimeRoot, entry));
				} catch {
					// Skip malformed branch entries.
				}
			}
			const runtimeNorm = normalizePath(runtime.workspaceRoot);
			const hasScopeByRoot = scopes.some((s) => normalizePath(s.workspaceRoot) === runtimeNorm);
			if (runtime.branchId && !scopes.some((s) => s.branchId === runtime.branchId)) {
				scopes.push(runtime);
			} else if (
				!runtime.branchId
				&& !hasScopeByRoot
				&& (existsSync(runtime.ledgerPath) || existsSync(join(runtime.workspaceRoot, ".pi", "research", "experiments.jsonl")))
			) {
				scopes.push(runtime);
			}
		} else {
			scopes.push(runtime);
		}

		for (const scope of scopes) {
			let snapshot;
			try {
				snapshot = await readRuntimeSnapshot(scope, { cache: false });
			} catch {
				continue;
			}
			if (snapshot?.lifecycle === "archived") continue;

			let anchorExcerpt = "";
			try {
				const anchor = await readProjectAnchor(scope.workspaceRoot || cwd);
				anchorExcerpt = anchorExcerptFromContent(anchor?.content, 240);
			} catch {
				anchorExcerpt = "";
			}

			const { branch, lastActivityMs } = summarizeBranch(scope, snapshot, cwd);
			const key = runtime.projectKey;
			const canonicalRoot = canonicalProjectRootForPath(scope.workspaceRoot || cwd);
			if (!projectsByKey.has(key)) {
				projectsByKey.set(key, {
					projectKey: key,
					projectName: basename(canonicalRoot),
					workspaceRoot: canonicalRoot,
					anchorExcerpt,
					branches: [],
					_branchKeys: new Set(),
				});
				projectActivity.set(key, lastActivityMs);
			} else {
				const existing = projectsByKey.get(key);
				if (isWorktreePath(existing.workspaceRoot) && !isWorktreePath(canonicalRoot) && isExistingDirectory(canonicalRoot)) {
					existing.workspaceRoot = canonicalRoot;
					existing.projectName = basename(canonicalRoot);
				}
				if (!existing.anchorExcerpt && anchorExcerpt) existing.anchorExcerpt = anchorExcerpt;
				if (lastActivityMs > (projectActivity.get(key) ?? 0)) {
					projectActivity.set(key, lastActivityMs);
				}
			}
			const project = projectsByKey.get(key);
			const bKey = branch.branchId ?? `legacy:${branch.workspaceRoot}`;
			if (!project._branchKeys.has(bKey)) {
				project._branchKeys.add(bKey);
				project.branches.push({ ...branch, _lastActivityMs: lastActivityMs });
			}
		}
	}

	const sortedProjects = [...projectsByKey.values()].sort((a, b) => {
		if (currentProjectKey && a.projectKey === currentProjectKey) return -1;
		if (currentProjectKey && b.projectKey === currentProjectKey) return 1;
		return (projectActivity.get(b.projectKey) ?? 0) - (projectActivity.get(a.projectKey) ?? 0);
	});

	const limit = Math.max(0, Number(maxProjects) || 12);
	const localProjects = sortedProjects.slice(0, limit).map(({ _branchKeys, branches, ...rest }) => ({
		...rest,
		nodeId: localNodeId,
		nodeLabel: localNodeLabel,
		isLocal: true,
		peerOnline: true,
		branches: branches
			.sort((a, b) => (b._lastActivityMs ?? 0) - (a._lastActivityMs ?? 0))
			.map(({ _lastActivityMs, ...branchRest }) => branchRest),
	}));

	const peerSummaries = [];
	const peerProjects = [];
	if (includePeers && !Array.isArray(workspaces) && isHubRole(settings)) {
		const enabledPeers = Object.values(settings.federation?.peers ?? {}).filter((p) => p?.enabled && p?.url);
		await Promise.allSettled(
			enabledPeers.map(async (peer) => {
				try {
					const resp = await callPeerRpc(
						compRoot,
						peer.nodeId,
						{ op: "pulse", maxProjects: limit },
						{ timeoutMs: Math.min(8000, peer.timeoutMs || 6000) },
					);
					const remoteList = Array.isArray(resp?.projects) ? resp.projects : [];
					writePeerSnapshot(compRoot, peer.nodeId, {
						nodeLabel: peer.label || peer.nodeId,
						online: true,
						projects: remoteList,
						registered: Array.isArray(resp?.registered) ? resp.registered : [],
						discovered: Array.isArray(resp?.discovered) ? resp.discovered : [],
						modes: resp?.modes && typeof resp.modes === "object" ? resp.modes : {},
					});
					peerSummaries.push({
						nodeId: peer.nodeId,
						label: peer.label || peer.nodeId,
						url: peer.url,
						online: true,
						lastSeenAt: new Date().toISOString(),
						projectCount: remoteList.length,
					});
					for (const rp of remoteList) {
						peerProjects.push({
							...rp,
							nodeId: peer.nodeId,
							nodeLabel: peer.label || peer.nodeId,
							isLocal: false,
							peerOnline: true,
						});
					}
				} catch {
					const snap = readPeerSnapshot(compRoot, peer.nodeId);
					const cachedList = Array.isArray(snap?.projects) ? snap.projects : [];
					peerSummaries.push({
						nodeId: peer.nodeId,
						label: peer.label || snap?.nodeLabel || peer.nodeId,
						url: peer.url,
						online: false,
						lastSeenAt: snap?.lastSeenAt ?? null,
						projectCount: cachedList.length,
					});
					for (const rp of cachedList) {
						peerProjects.push({
							...rp,
							nodeId: peer.nodeId,
							nodeLabel: peer.label || snap?.nodeLabel || peer.nodeId,
							isLocal: false,
							peerOnline: false,
							cachedAt: snap?.lastSeenAt ?? null,
						});
					}
				}
			}),
		);
	}

	return {
		nodeId: localNodeId,
		nodeLabel: localNodeLabel,
		projects: [...localProjects, ...peerProjects],
		peers: peerSummaries,
	};
}

export function renderPortfolioRadar(pulse, { excludeProjectKey, maxChars = 850 } = {}) {
	const limit = Number(maxChars) || 850;
	if (limit <= 0) return "";
	const projects = (Array.isArray(pulse?.projects) ? pulse.projects : [])
		.filter((project) => project && project.projectKey !== excludeProjectKey);
	if (!projects.length) return "";

	const header = "Sibling projects:";
	const lines = [header];
	let totalLen = header.length;

	for (const project of projects) {
		const branches = Array.isArray(project.branches) ? project.branches : [];
		const primary = branches.find((b) => b.currentQuestion || b.openBottlenecks?.length || b.latestTransition) ?? branches[0];
		const parts = [];
		if (primary?.currentQuestion) parts.push(`Q: ${compact(primary.currentQuestion, 110)}`);
		else if (project.anchorExcerpt) parts.push(compact(project.anchorExcerpt, 110));
		if (primary?.openBottlenecks?.length) parts.push(`Bottleneck: ${compact(primary.openBottlenecks[0], 90)}`);
		if (primary?.latestTransition?.to) {
			const arrow = primary.latestTransition.from
				? `${compact(primary.latestTransition.from, 40)} -> ${compact(primary.latestTransition.to, 60)}`
				: compact(primary.latestTransition.to, 80);
			parts.push(`Transition: ${arrow}`);
		}
		const line = parts.length
			? `- ${project.projectName}: ${parts.join(" | ")}`
			: `- ${project.projectName} (${branches.length || 1} branch${branches.length === 1 ? "" : "es"})`;
		const nextLen = totalLen + 1 + line.length;
		if (nextLen <= limit) {
			lines.push(line);
			totalLen = nextLen;
		} else {
			const remaining = limit - totalLen - 1;
			if (remaining >= 18) {
				lines.push(compact(line, remaining));
			}
			break;
		}
	}

	const result = lines.join("\n");
	return result.length <= limit ? result : result.slice(0, limit);
}

export async function resolvePortfolioTarget(paths, { project, branch, workspaces } = {}) {
	const { runtimeRoot } = resolvePortfolioPaths(paths);
	const runtimeOpts = runtimeRoot ? { runtimeRoot } : {};
	const pulse = await readPortfolioPulse(paths, { workspaces, maxProjects: 200 });
	const available = pulse.projects;
	const formatAvailable = () => available.length
		? available.map((p) => `${p.projectName} (${p.projectKey})`).join(", ")
		: "none";

	const query = String(project ?? "").trim();
	if (!query) {
		throw new Error(`Project selector is required. Available projects: ${formatAvailable()}`);
	}
	const qLower = query.toLowerCase();
	const qNorm = normalizePath(query);

	const exactBranchMatches = [];
	for (const p of available) {
		for (const b of p.branches ?? []) {
			if (
				b.branchId === query
				|| String(b.branchName ?? "").toLowerCase() === qLower
				|| basename(b.workspaceRoot || "").toLowerCase() === qLower
				|| (qNorm && normalizePath(b.workspaceRoot) === qNorm)
			) {
				exactBranchMatches.push({ project: p, branch: b });
			}
		}
	}

	let targetProject;
	let matchedBranch = null;
	const exactProjectMatches = available.filter((p) =>
		p.projectKey === query
		|| String(p.projectName ?? "").toLowerCase() === qLower
		|| basename(p.workspaceRoot || "").toLowerCase() === qLower
		|| (qNorm && normalizePath(p.workspaceRoot) === qNorm),
	);

	if (exactProjectMatches.length === 1) {
		targetProject = exactProjectMatches[0];
	} else if (exactProjectMatches.length > 1) {
		throw new Error(
			`Project selector "${query}" is ambiguous (${exactProjectMatches.map((m) => `${m.projectName} (${m.projectKey})`).join(", ")}). Available projects: ${formatAvailable()}`,
		);
	} else if (exactBranchMatches.length === 1) {
		targetProject = exactBranchMatches[0].project;
		matchedBranch = exactBranchMatches[0].branch;
	} else {
		let matches = available.filter((p) =>
			String(p.projectName ?? "").toLowerCase().includes(qLower)
			|| String(p.projectKey ?? "").toLowerCase().includes(qLower)
			|| String(p.workspaceRoot ?? "").toLowerCase().includes(qLower),
		);
		if (!matches.length) {
			const branchMatches = [];
			for (const p of available) {
				for (const b of p.branches ?? []) {
					if (
						String(b.branchName ?? "").toLowerCase().includes(qLower)
						|| String(b.workspaceRoot ?? "").toLowerCase().includes(qLower)
					) {
						branchMatches.push({ project: p, branch: b });
					}
				}
			}
			const matchedProjectKeys = new Set(branchMatches.map((m) => m.project.projectKey));
			if (branchMatches.length === 1) {
				targetProject = branchMatches[0].project;
				matchedBranch = branchMatches[0].branch;
			} else if (matchedProjectKeys.size === 1) {
				targetProject = branchMatches[0].project;
			} else {
				matches = available.filter((p) => matchedProjectKeys.has(p.projectKey));
			}
		}
		if (!targetProject) {
			if (matches.length !== 1) {
				const reason = matches.length === 0
					? `Project "${query}" not found.`
					: `Project selector "${query}" is ambiguous (${matches.map((m) => `${m.projectName} (${m.projectKey})`).join(", ")}).`;
				throw new Error(`${reason} Available projects: ${formatAvailable()}`);
			}
			targetProject = matches[0];
		}
	}

	const branches = Array.isArray(targetProject.branches) ? targetProject.branches : [];
	if (!branches.length) {
		throw new Error(`Project "${targetProject.projectName}" has no active branches.`);
	}

	let targetBranch;
	const branchQuery = String(branch ?? "").trim();
	if (branchQuery) {
		const bLower = branchQuery.toLowerCase();
		let bMatches = branches.filter((b) => b.branchId === branchQuery);
		if (!bMatches.length) {
			bMatches = branches.filter((b) => String(b.branchName ?? "").toLowerCase() === bLower);
		}
		if (bMatches.length !== 1) {
			const availBranches = branches.map((b) => `${b.branchName}${b.branchId ? ` (${b.branchId})` : ""}`).join(", ");
			throw new Error(
				bMatches.length === 0
					? `Branch "${branchQuery}" not found in ${targetProject.projectName}. Available branches: ${availBranches}`
					: `Branch "${branchQuery}" is ambiguous in ${targetProject.projectName}. Available branches: ${availBranches}`,
			);
		}
		targetBranch = bMatches[0];
	} else if (matchedBranch) {
		targetBranch = matchedBranch;
	} else {
		// readPortfolioPulse already orders branches by most recently active first.
		targetBranch = branches[0];
	}

	const runtime = await resolveResearchRuntime(targetBranch.workspaceRoot, runtimeOpts);
	const snapshot = await readRuntimeSnapshot(runtime, { cache: false });

	return {
		runtime,
		snapshot,
		workspaceRoot: targetBranch.workspaceRoot,
		projectKey: targetProject.projectKey,
		projectName: targetProject.projectName,
		branchId: runtime.branchId ?? targetBranch.branchId ?? null,
		branchName: runtime.branchName ?? targetBranch.branchName ?? "legacy",
	};
}

function readLegacyExperimentsJsonl(filePath) {
	if (!existsSync(filePath)) return [];
	const rows = [];
	try {
		const content = readFileSync(filePath, "utf8");
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			try {
				rows.push(JSON.parse(line));
			} catch {
				// Skip malformed line gracefully.
			}
		}
	} catch {
		return [];
	}
	return rows;
}

function normalizeTransitionForRecent(t) {
	return {
		recordKind: "transition",
		id: t.id,
		timestamp: t.recordedAt || t.timestamp || t.at,
		recordedAt: t.recordedAt,
		question: [t.from || "initial", t.to].filter(Boolean).join(" -> "),
		intervention: t.oldDisposition || undefined,
		observation: t.reason,
		conclusion: t.nextDecision || undefined,
		validityJudgment: "valid",
	};
}

export async function readRecentPortfolioEvidence(paths, { perProject = 4, workspaces } = {}) {
	const { runtimeRoot } = resolvePortfolioPaths(paths);
	const runtimeOpts = runtimeRoot ? { runtimeRoot } : {};
	const cap = Math.max(1, Number(perProject) || 4);

	let candidateWorkspaces;
	if (Array.isArray(workspaces)) {
		const seen = new Set();
		candidateWorkspaces = [];
		for (const item of workspaces) {
			const norm = normalizePath(item);
			if (!norm || seen.has(norm) || !isExistingDirectory(norm)) continue;
			seen.add(norm);
			candidateWorkspaces.push(norm);
		}
	} else {
		candidateWorkspaces = discoverPortfolioWorkspaces(paths).active;
	}

	const grouped = new Map();
	const seenScopes = new Set();

	for (const cwd of candidateWorkspaces) {
		let runtime;
		try {
			runtime = await resolveResearchRuntime(cwd, runtimeOpts);
		} catch {
			continue;
		}
		let branchEntries = [];
		try {
			branchEntries = await listResearchBranches(runtime);
		} catch {
			branchEntries = [];
		}
		const scopes = [];
		if (branchEntries.length > 0) {
			for (const entry of branchEntries) {
				try {
					scopes.push(researchBranchContext({ ...entry, cwd: entry.workspaceRoot }, runtime.runtimeRoot, entry));
				} catch {
					// Skip malformed branch entries.
				}
			}
			const runtimeNorm = normalizePath(runtime.workspaceRoot);
			if (
				!runtime.branchId
				&& !scopes.some((s) => normalizePath(s.workspaceRoot) === runtimeNorm)
				&& (existsSync(runtime.ledgerPath) || existsSync(join(runtime.workspaceRoot, ".pi", "research", "experiments.jsonl")))
			) {
				scopes.push(runtime);
			}
		} else {
			scopes.push(runtime);
		}

		for (const scope of scopes) {
			const scopeId = `${runtime.projectKey}:${scope.branchId ?? "legacy:" + normalizePath(scope.workspaceRoot)}`;
			if (seenScopes.has(scopeId)) continue;
			seenScopes.add(scopeId);

			let evidence = [];
			let transitions = [];
			const legacyFile = join(scope.workspaceRoot, ".pi", "research", "experiments.jsonl");
			if (!scope.branchId && !existsSync(scope.ledgerPath) && existsSync(legacyFile)) {
				evidence = readLegacyExperimentsJsonl(legacyFile);
			} else {
				try {
					const snapshot = await readRuntimeSnapshot(scope, { cache: false });
					if (scope.branchId && snapshot?.lifecycle === "archived") continue;
					evidence = Array.isArray(snapshot?.evidence) ? snapshot.evidence : [];
					transitions = Array.isArray(snapshot?.transitions)
						? snapshot.transitions.map(normalizeTransitionForRecent).filter((t) => t.id && t.question && t.observation)
						: [];
				} catch {
					continue;
				}
			}

			const canonicalRoot = canonicalProjectRootForPath(scope.workspaceRoot || cwd);
			if (!grouped.has(runtime.projectKey)) {
				grouped.set(runtime.projectKey, {
					projectKey: runtime.projectKey,
					name: basename(canonicalRoot),
					workspaceRoot: canonicalRoot,
					entries: [],
					seenIds: new Set(),
				});
			}
			const bucket = grouped.get(runtime.projectKey);
			if (isWorktreePath(bucket.workspaceRoot) && !isWorktreePath(canonicalRoot) && isExistingDirectory(canonicalRoot)) {
				bucket.workspaceRoot = canonicalRoot;
				bucket.name = basename(canonicalRoot);
			}

			const branchName = scope.branchName ?? (scope.branchId ? scope.branchId : "legacy");
			for (const [recordKind, list] of [["evidence", evidence], ["transition", transitions]]) {
				for (const item of list) {
					if (!item?.id || item.origin) continue;
					const dedupKey = `${recordKind}:${item.id}`;
					if (bucket.seenIds.has(dedupKey)) continue;
					if (!item.question || !(item.observation || item.conclusion)) continue;
					bucket.seenIds.add(dedupKey);
					bucket.entries.push({
						recordKind,
						branchName,
						evidenceId: item.id,
						at: item.timestamp || item.recordedAt || null,
						question: redactConversationText(String(item.question).trim()),
						intervention: item.intervention ? redactConversationText(String(item.intervention).trim()) : undefined,
						observation: item.observation ? redactConversationText(String(item.observation).trim()) : undefined,
						conclusion: item.conclusion ? redactConversationText(String(item.conclusion).trim()) : undefined,
						validity: item.validityJudgment ?? "inconclusive",
					});
				}
			}
		}
	}

	const projects = [];
	const records = [];
	const sortedKeys = [...grouped.keys()].sort();
	for (const key of sortedKeys) {
		const bucket = grouped.get(key);
		bucket.entries.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")) || a.evidenceId.localeCompare(b.evidenceId));
		const chosen = bucket.entries.slice(-cap);
		const projectTag = `P${projects.length + 1}`;
		projects.push({
			project: projectTag,
			projectKey: bucket.projectKey,
			name: bucket.name,
			workspaceRoot: bucket.workspaceRoot,
			total: bucket.entries.length,
			selected: chosen.length,
		});
		for (const [idx, entry] of chosen.entries()) {
			records.push({
				ref: `${projectTag}.${String(idx + 1).padStart(3, "0")}`,
				project: projectTag,
				projectKey: bucket.projectKey,
				name: bucket.name,
				branchName: entry.branchName,
				evidenceId: entry.evidenceId,
				at: entry.at,
				question: entry.question,
				...(entry.intervention ? { intervention: entry.intervention } : {}),
				...(entry.observation ? { observation: entry.observation } : {}),
				...(entry.conclusion ? { conclusion: entry.conclusion } : {}),
				validity: entry.validity,
				...(entry.recordKind !== "evidence" ? { recordKind: entry.recordKind } : {}),
			});
		}
	}

	return { projects, records };
}
