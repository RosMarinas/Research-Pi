import { basename } from "node:path";
import { listResearchBranches, researchBranchContext } from "./research-branches.mjs";
import { readRuntimeSnapshot } from "./research-runtime.mjs";

const MAX_QUESTION_CHARS = 240;
const MAX_HANDOFF_CHARS = 280;
const MAX_ARTIFACT_NAME_CHARS = 120;
const MAX_ARTIFACT_PATH_CHARS = 400;
const MAX_ARTIFACT_KIND_CHARS = 60;
const MAX_ARTIFACT_SUMMARY_CHARS = 200;
const MAX_ARTIFACTS_PER_BRANCH = 4;

function compactBounded(value, maxChars) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	if (!text) return "";
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function normalizeArtifact(item) {
	if (typeof item === "string") {
		const path = compactBounded(item, MAX_ARTIFACT_PATH_CHARS);
		if (!path) return null;
		const name = compactBounded(basename(path) || path, MAX_ARTIFACT_NAME_CHARS);
		return { name, path };
	}
	if (!item || typeof item !== "object" || Array.isArray(item)) return null;
	const path = compactBounded(item.path ?? item.url ?? item.uri ?? "", MAX_ARTIFACT_PATH_CHARS);
	const name = compactBounded(item.name ?? (path ? basename(path) : ""), MAX_ARTIFACT_NAME_CHARS);
	if (!path) return null;
	const kind = compactBounded(item.kind, MAX_ARTIFACT_KIND_CHARS);
	const summary = compactBounded(item.summary, MAX_ARTIFACT_SUMMARY_CHARS);
	return {
		name: name || path,
		path,
		...(kind ? { kind } : {}),
		...(summary ? { summary } : {}),
	};
}

function parseTimestampMs(item) {
	const parsed = Date.parse(item?.timestamp ?? item?.recordedAt ?? "");
	return Number.isFinite(parsed) ? parsed : 0;
}

function collectRecentArtifacts(snapshot) {
	const sources = [];
	for (const item of snapshot.evidence ?? []) {
		if (Array.isArray(item?.artifacts) && item.artifacts.length) {
			sources.push({ at: parseTimestampMs(item), order: sources.length, artifacts: item.artifacts });
		}
	}
	for (const item of snapshot.handoffs ?? []) {
		if (Array.isArray(item?.artifacts) && item.artifacts.length) {
			sources.push({ at: parseTimestampMs(item), order: sources.length, artifacts: item.artifacts });
		}
	}
	sources.sort((left, right) => (right.at - left.at) || (right.order - left.order));
	const collected = [];
	const seenPaths = new Set();
	for (const source of sources) {
		for (const raw of source.artifacts) {
			const normalized = normalizeArtifact(raw);
			if (!normalized || seenPaths.has(normalized.path)) continue;
			seenPaths.add(normalized.path);
			collected.push(normalized);
			if (collected.length >= MAX_ARTIFACTS_PER_BRANCH) return collected;
		}
	}
	return collected;
}

function summarizeSibling(branch, snapshot) {
	const sortedHandoffs = [...(snapshot.handoffs ?? [])].sort(
		(left, right) => parseTimestampMs(left) - parseTimestampMs(right),
	);
	const latestHandoff = sortedHandoffs.at(-1) ?? null;
	const sortedEvidence = [...(snapshot.evidence ?? [])].sort(
		(left, right) => parseTimestampMs(left) - parseTimestampMs(right),
	);
	const latestEvidence = sortedEvidence.at(-1) ?? null;
	const rawQuestion = snapshot.projectState?.state?.researchQuestion
		|| snapshot.projectBrief?.state?.researchQuestion
		|| snapshot.activeTransition?.to
		|| latestEvidence?.question
		|| "";
	const rawHandoff = latestHandoff?.summary || latestHandoff?.task || "";
	return {
		branchId: branch.branchId,
		branchName: compactBounded(branch.name ?? snapshot.branchName ?? branch.branchId, 120),
		lifecycle: snapshot.lifecycle ?? "active",
		workspaceRoot: branch.workspaceRoot ?? snapshot.workspaceRoot ?? null,
		currentQuestion: compactBounded(rawQuestion, MAX_QUESTION_CHARS) || null,
		latestCheckpointId: snapshot.headCheckpoint?.checkpointId ?? snapshot.checkpoints?.at(-1)?.id ?? null,
		latestHandoffSummary: compactBounded(rawHandoff, MAX_HANDOFF_CHARS) || null,
		artifacts: collectRecentArtifacts(snapshot),
	};
}

export async function readSiblingBranchSummaries(runtime, { maxBranches = 6 } = {}) {
	if (!runtime?.projectKey || !runtime?.projectDir) return [];
	const limit = maxBranches === null || maxBranches === Infinity
		? Infinity
		: Number.isInteger(maxBranches) && maxBranches >= 0
			? maxBranches
			: 6;
	if (limit === 0) return [];
	let branches;
	try {
		branches = await listResearchBranches(runtime, { onError: () => {} });
	} catch {
		return [];
	}
	const summaries = [];
	for (const branch of branches) {
		if (summaries.length >= limit) break;
		if (!branch?.branchId || branch.projectKey !== runtime.projectKey) continue;
		if (branch.branchId === runtime.branchId) continue;
		try {
			const scope = researchBranchContext(
				{ ...branch, cwd: branch.workspaceRoot ?? runtime.workspaceRoot },
				runtime.runtimeRoot,
				branch,
			);
			const snapshot = await readRuntimeSnapshot(scope);
			if ((snapshot.lifecycle ?? "active") === "archived") continue;
			summaries.push(summarizeSibling(branch, snapshot));
		} catch {
			// Best-effort per branch: one broken or unreadable sibling never fails the overview.
		}
	}
	return summaries;
}
