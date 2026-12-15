import { createHash } from "node:crypto";
import { DEFAULT_WORKSTREAM_ID, WORKSTREAM_ENTRY_KIND, normalizeWorkstreamId } from "./research-workstreams.mjs";

export const RESEARCH_COMPACTION_KIND = "research-pi-compaction";
export const RESEARCH_COMPACTION_VERSION = 1;
export const RESEARCH_COMPACTION_POLICY_VERSION = 1;
export const RESEARCH_STATE_TOOL_NAME = "submit_research_state";

const STRING_ARRAY_SCHEMA = Object.freeze({
	type: "array",
	maxItems: 16,
	items: { type: "string", maxLength: 1_000 },
});

const PROJECT_PHASE_SCHEMA = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["goal", "approach", "result"],
	properties: {
		goal: { type: "string", maxLength: 800 },
		approach: { type: "string", maxLength: 1_000 },
		result: { type: "string", maxLength: 1_000 },
	},
});

const PROJECT_BRIEF_SCHEMA = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["overview", "finalGoal", "overallApproach", "userPriorities", "previousPhases"],
	properties: {
		overview: { type: "string", maxLength: 1_200, description: "A short introduction that lets a new Agent or user understand what the project studies" },
		finalGoal: { type: "string", maxLength: 1_200, description: "The durable terminal research goal, not the current experiment or milestone" },
		overallApproach: { type: "string", maxLength: 1_500, description: "The high-level research idea or strategy, excluding current implementation detail" },
		userPriorities: { ...STRING_ARRAY_SCHEMA, maxItems: 6, description: "Enduring concerns, preferences, and guardrails explicitly important to the user" },
		previousPhases: { type: "array", maxItems: 6, items: PROJECT_PHASE_SCHEMA, description: "Closed earlier phases only; each phase is one concise goal-approach-result record" },
	},
});

export const RESEARCH_STATE_TOOL = Object.freeze({
	name: RESEARCH_STATE_TOOL_NAME,
	description: "Submit the final structured research state exactly once after synthesizing the compaction evidence.",
	parameters: {
		type: "object",
		additionalProperties: false,
		required: ["projectBrief", "researchQuestion"],
		properties: {
			projectBrief: PROJECT_BRIEF_SCHEMA,
			researchQuestion: { type: "string", maxLength: 2_000, description: "The current scientific frontier or decision question for Project Delta; do not repeat the stable project introduction" },
			currentClaim: { type: "string", maxLength: 2_000, description: "Current evidence-bounded scientific position, not a software progress statement" },
			hypotheses: {
				type: "array",
				maxItems: 24,
				items: {
					type: "object",
					additionalProperties: false,
					required: ["id", "statement", "status", "predictions", "rationale", "evidenceRefs"],
					properties: {
						id: { type: "string", maxLength: 80 },
						statement: { type: "string", maxLength: 1_200 },
						status: { type: "string", enum: ["active", "supported", "weakened", "rejected", "inconclusive"] },
						predictions: STRING_ARRAY_SCHEMA,
						rationale: { type: "string", maxLength: 1_200 },
						evidenceRefs: STRING_ARRAY_SCHEMA,
					},
				},
			},
			observations: {
				type: "array",
				maxItems: 24,
				items: {
					type: "object",
					additionalProperties: false,
					required: ["statement", "interpretation", "validity", "evidenceRefs"],
					properties: {
						statement: { type: "string", maxLength: 1_200 },
						interpretation: { type: "string", maxLength: 1_200 },
						validity: { type: "string", enum: ["valid", "invalid", "inconclusive", "unverified"] },
						evidenceRefs: STRING_ARRAY_SCHEMA,
					},
				},
			},
			decisions: {
				type: "array",
				maxItems: 16,
				items: {
					type: "object",
					additionalProperties: false,
					required: ["decision", "rationale", "reversible", "evidenceRefs"],
					properties: {
						decision: { type: "string", maxLength: 1_200 },
						rationale: { type: "string", maxLength: 1_200 },
						reversible: { type: "boolean" },
						evidenceRefs: STRING_ARRAY_SCHEMA,
					},
				},
			},
			unresolvedConfounders: STRING_ARRAY_SCHEMA,
			openQuestions: STRING_ARRAY_SCHEMA,
			nextExperiment: {
				type: "object",
				additionalProperties: false,
				required: ["question", "intervention", "distinguishingOutcomes", "validityChecks"],
				properties: {
					question: { type: "string", maxLength: 1_200 },
					intervention: { type: "string", maxLength: 2_000 },
					distinguishingOutcomes: STRING_ARRAY_SCHEMA,
					validityChecks: STRING_ARRAY_SCHEMA,
				},
			},
			criticalContext: { ...STRING_ARRAY_SCHEMA, description: "Current-frontier constraints and continuation principles for Project Delta; durable user priorities belong in projectBrief" },
		},
	},
	constrainedSampling: { type: "json_schema", strict: "prefer" },
});

function configuredPositiveInteger(name, fallback) {
	const value = Number(process.env[name]);
	return Number.isInteger(value) && value > 0 ? value : fallback;
}

export const RESEARCH_SOFT_COMPACT_TOKENS = configuredPositiveInteger("RESEARCH_PI_COMPACT_SOFT_TOKENS", 360 * 1024);
export const RESEARCH_HARD_COMPACT_TOKENS = configuredPositiveInteger("RESEARCH_PI_COMPACT_HARD_TOKENS", 384 * 1024);
export const RESEARCH_SUMMARY_TARGET_TOKENS = configuredPositiveInteger("RESEARCH_PI_COMPACT_SUMMARY_TARGET_TOKENS", 8 * 1024);
export const RESEARCH_SUMMARY_MAX_TOKENS = configuredPositiveInteger("RESEARCH_PI_COMPACT_SUMMARY_MAX_TOKENS", 16 * 1024);

export const RESEARCH_COMPACTION_SYSTEM_PROMPT = `Maintain working state for computational research. Call ${RESEARCH_STATE_TOOL_NAME} exactly once; emit no prose. If tools are unavailable, return one JSON object.

This is a concise research index, not a transcript or development summary. Target at most ${RESEARCH_SUMMARY_TARGET_TOKENS.toLocaleString()} output tokens. Keep the current question, useful understanding, decisions and matters still affecting work. Other fields are optional; do not invent hypotheses, confounders or a next experiment for ordinary tasks. Leave routine execution details and incidental concerns in searchable records. Omit low-value operations; experimental code matters only when it affects interpretation or continuation.

Rules:
1. Invalid/inconclusive experiments and validity_failure do not update hypotheses.
2. supported needs valid confirmatory evidence and a real observation-before prediction; preregistered also needs registrationRef. weakened/rejected needs valid confirmatory or diagnostic evidence. Exploratory evidence cannot alone create a strong status.
3. Use only supplied provenance. Never invent runs, paths, results, predictions, registrations, or evidence modes. Preserve hypothesis IDs and explicit status changes.
4. Separate observation from interpretation; use the conversation language.
5. archived/superseded retires the old route; parallel does not. Retired evidence remains history, but its claim/next experiment is not current. Evidence from another track cannot prove the current intervention ran.
6. runGitCommit identifies executed code; recordedAtGit identifies record-time workspace. Never substitute them.
7. Clean/Analysis summaries are candidate synthesis, not Project authority or evidence.
8. A linked RESEARCH.md Project Anchor is user-maintained authority for durable intent; never rewrite it or treat it as experimental evidence. projectBrief is the compact-generated fixed orientation until the next successful compact. Make it short and clear to a new Agent/user: only overview, final goal, overall approach, enduring user priorities, and closed previous phases. Exclude the active/latest phase, current run/claim, next experiment, Git, and live tasks.
9. Preserve prior projectBrief wording unless evidence changes its durable fields or closes a phase. previousPhases uses concise goal-approach-result records, never a task log.
10. The latest explicit user decision replaces incompatible historical requirements. Remove cancelled budgets, evaluations and recovery work from the active nextExperiment; retain their history only when useful. Agent suggestions become decisions only when accepted. An invalid experiment can inform debugging but cannot establish the scientific outcome.
11. researchQuestion, currentClaim, hypotheses, observations, open questions, criticalContext, and nextExperiment form the live Project Delta. nextExperiment is optional; include it only when a useful experiment is actually proposed.`;

const MAX_HYPOTHESES = 24;
const MAX_OBSERVATIONS = 32;
const MAX_DECISIONS = 24;
const RESEARCH_STATE_KEYS = new Set([
	"projectBrief",
	"researchQuestion",
	"currentClaim",
	"hypotheses",
	"observations",
	"decisions",
	"unresolvedConfounders",
	"openQuestions",
	"nextExperiment",
	"criticalContext",
]);
const AMENDABLE_RESEARCH_STATE_KEYS = new Set([...RESEARCH_STATE_KEYS].filter((key) => key !== "projectBrief"));

export function selectResearchCompactionPolicy(branchEntries, keepRecentTokens) {
	const previousResearchCompactions = branchEntries.filter(
		(entry) =>
			entry?.type === "compaction" &&
			entry.details?.kind === RESEARCH_COMPACTION_KIND &&
			entry.details?.version === RESEARCH_COMPACTION_VERSION,
	).length;
	const ordinal = previousResearchCompactions + 1;
	return {
		version: RESEARCH_COMPACTION_POLICY_VERSION,
		ordinal,
		softTriggerTokens: RESEARCH_SOFT_COMPACT_TOKENS,
		hardTriggerTokens: RESEARCH_HARD_COMPACT_TOKENS,
		keepRecentTokens,
	};
}

function hash(value) {
	return createHash("sha256").update(value).digest("hex");
}

function text(value, maxChars = 2_000) {
	if (typeof value !== "string") return "";
	const normalized = value.replace(/\r\n/g, "\n").trim();
	if (normalized.length > maxChars) {
		throw new Error(`Structured research text exceeds ${maxChars} characters. Regenerate the complete field in concise language; Research Pi will not cut it.`);
	}
	return normalized;
}

function list(value, maxItems = 20, maxChars = 1_000) {
	if (!Array.isArray(value)) return [];
	return value.map((item) => text(item, maxChars)).filter(Boolean).slice(0, maxItems);
}

function conciseArtifactText(value, maxChars) {
	if (typeof value !== "string") return "";
	const normalized = value.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
	return normalized.length > maxChars ? `${normalized.slice(0, Math.max(0, maxChars - 3))}...` : normalized;
}

function normalizeArtifactItem(item, maxChars = 1_000) {
	if (typeof item === "string") return text(item, maxChars);
	if (!item || typeof item !== "object" || Array.isArray(item)) return "";
	const name = conciseArtifactText(item.name, 200);
	const path = conciseArtifactText(item.path ?? item.url ?? item.uri, 500);
	const kind = conciseArtifactText(item.kind, 80);
	const summary = conciseArtifactText(item.summary, 240);
	const originBranch = conciseArtifactText(item.origin?.branchName ?? item.origin?.branchId, 120);
	const originEvidence = conciseArtifactText(item.origin?.evidenceId, 160);
	if (!name && !path && !summary) return "";
	const base = name && path && name !== path ? `${name} (${path})` : (path || name);
	const originRef = [originBranch, originEvidence].filter(Boolean).join("/");
	const qualifiers = [
		kind ? `[${kind}]` : "",
		originRef ? `origin=${originRef}` : "",
		summary ? `— ${summary}` : "",
	].filter(Boolean);
	const formatted = [base, ...qualifiers].filter(Boolean).join(" ");
	return formatted.length > maxChars ? `${formatted.slice(0, Math.max(0, maxChars - 3))}...` : formatted;
}

function artifactList(value, maxItems = 20, maxChars = 1_000) {
	if (!Array.isArray(value)) return [];
	return value.map((item) => normalizeArtifactItem(item, maxChars)).filter(Boolean).slice(0, maxItems);
}

function messageText(entry) {
	const content = entry?.message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function refFor(sessionId, entryId) {
	return `S:${sessionId}/E:${entryId}`;
}

function normalizePredictionStatus(data) {
	return ["preregistered", "recorded_before_observation", "not_recorded", "not_applicable", "unspecified"].includes(data?.predictionStatus)
		? data.predictionStatus
		: data?.prediction
			? "unspecified"
			: "not_recorded";
}

function normalizeEvidenceMode(data, predictionStatus) {
	if (["confirmatory", "exploratory", "diagnostic", "validity_failure"].includes(data?.evidenceMode)) {
		return data.evidenceMode;
	}
	if (data?.validityJudgment === "invalid") return "validity_failure";
	if (data?.prediction && ["preregistered", "recorded_before_observation"].includes(predictionStatus)) {
		return "confirmatory";
	}
	return "exploratory";
}

function normalizeGitIdentity(data) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
	const root = text(data.root, 4_000) || undefined;
	const commit = text(data.commit, 160) || undefined;
	const dirty = typeof data.dirty === "boolean" ? data.dirty : undefined;
	return root || commit || dirty !== undefined ? { root, commit, dirty } : undefined;
}

function normalizeExperiment(data, ref, entryId) {
	const predictionStatus = normalizePredictionStatus(data);
	return {
		ref,
		entryId,
		id: text(data?.id, 180),
		timestamp: text(data?.timestamp, 80),
		question: text(data?.question),
		hypothesis: text(data?.hypothesis),
		intervention: text(data?.intervention),
		prediction: text(data?.prediction),
		predictionStatus,
		evidenceMode: normalizeEvidenceMode(data, predictionStatus),
		registrationRef: text(data?.registrationRef, 1_000) || undefined,
		validityChecks: list(data?.validityChecks, 20, 700),
		observation: text(data?.observation, 4_000),
		validityJudgment: ["valid", "invalid", "inconclusive"].includes(data?.validityJudgment)
			? data.validityJudgment
			: "inconclusive",
		conclusion: text(data?.conclusion, 4_000),
		nextStep: text(data?.nextStep, 2_000),
		runId: text(data?.runId, 300) || undefined,
		runGitCommit: text(data?.runGitCommit, 160) || undefined,
		recordedAtGit: normalizeGitIdentity(data?.recordedAtGit ?? data?.git),
		artifacts: artifactList(data?.artifacts, 20, 1_000),
		trackRef: text(data?.trackRef, 300) || undefined,
		trackLabel: text(data?.trackLabel, 600) || undefined,
		contentHash: hash(JSON.stringify(data ?? {})),
	};
}

function normalizeCheckpoint(data, ref, entryId) {
	return {
		ref,
		entryId,
		id: text(data?.id, 180),
		timestamp: text(data?.timestamp, 80),
		label: text(data?.label, 500),
		rationale: text(data?.rationale, 2_000),
		repository: text(data?.repository, 2_000),
		refName: text(data?.ref, 1_000),
		commit: text(data?.commit, 160),
		hadTrackedChanges: Boolean(data?.hadTrackedChanges),
		untrackedFiles: list(data?.untrackedFiles, 40, 1_000),
		contentHash: hash(JSON.stringify(data ?? {})),
	};
}

function parseTimestampMs(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim()) {
		const trimmed = value.trim();
		if (/^\d+(\.\d+)?$/.test(trimmed)) {
			const numeric = Number(trimmed);
			if (Number.isFinite(numeric)) return numeric;
		}
		const parsed = Date.parse(trimmed);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

export function collectResearchEvidence(branchEntries, sessionId, firstKeptEntryId, options = {}) {
	const experiments = [];
	const checkpoints = [];
	const workstreamId = normalizeWorkstreamId(options.workstreamId ?? DEFAULT_WORKSTREAM_ID);
	let currentHistoricalWorkstream = DEFAULT_WORKSTREAM_ID;
	let latestCompactionWorkstreamId;
	let previousState;
	let previousCompactionEntryId;
	let previousProjectRevision;
	let previousCompactionTimestamp;
	let previousCompactionSessionId;

	for (const entry of branchEntries) {
		const isWorkstreamEntry = (
			(entry?.type === "custom" && entry.customType === WORKSTREAM_ENTRY_KIND)
			|| entry?.customType === WORKSTREAM_ENTRY_KIND
			|| entry?.type === WORKSTREAM_ENTRY_KIND
		);
		if (isWorkstreamEntry) {
			const rawWs = entry?.data?.workstreamId ?? entry?.data?.id ?? entry?.workstreamId;
			if (typeof rawWs === "string" && rawWs.trim()) {
				currentHistoricalWorkstream = normalizeWorkstreamId(rawWs);
			}
			continue;
		}
		const ref = entry?.id ? refFor(sessionId, entry.id) : undefined;
		if (entry?.type === "custom" && entry.customType === "research-experiment" && ref) {
			experiments.push(normalizeExperiment(entry.data ?? {}, ref, entry.id));
		} else if (entry?.type === "custom" && entry.customType === "research-checkpoint" && ref) {
			checkpoints.push(normalizeCheckpoint(entry.data ?? {}, ref, entry.id));
		} else if (entry?.type === "compaction") {
			const entryWorkstreamId = entry.details?.workstreamId
				? normalizeWorkstreamId(entry.details.workstreamId)
				: currentHistoricalWorkstream;
			latestCompactionWorkstreamId = entryWorkstreamId;
			if (
				entry.details?.kind === RESEARCH_COMPACTION_KIND &&
				entry.details?.version === RESEARCH_COMPACTION_VERSION &&
				entry.details?.researchState
			) {
				const entryPolicy = ["clean", "analysis"].includes(entry.details.inheritancePolicy)
					? entry.details.inheritancePolicy
					: "project";
				const requestedPolicy = ["clean", "analysis"].includes(options.inheritancePolicy)
					? options.inheritancePolicy
					: "project";
				if (entryPolicy !== requestedPolicy) continue;
				if (entryWorkstreamId !== workstreamId) continue;
				previousState = entry.details.researchState;
				previousCompactionEntryId = entry.id;
				previousProjectRevision = Number.isInteger(entry.details.projectRevision)
					? entry.details.projectRevision
					: undefined;
				previousCompactionTimestamp = entry.timestamp ?? entry.details.generatedAt ?? undefined;
				previousCompactionSessionId = entry.details.sessionId ?? undefined;
			}
		}
	}

	const cutIndex = branchEntries.findIndex((entry) => entry.id === firstKeptEntryId);
	const discardedEntries = cutIndex >= 0 ? branchEntries.slice(0, cutIndex) : branchEntries;
	const discardedIds = new Set(discardedEntries.map((entry) => entry.id));
	// The catalog locates sources; full text is already in the conversation.
	// Use its edited projection so removed history cannot become a valid source.
	const catalogEntries = options.projectedEntries
		? options.projectedEntries.flatMap(({ sourceEntry, messages }) => sourceEntry.type === "message" && discardedIds.has(sourceEntry.id)
			? messages.map((message) => ({ ...sourceEntry, message })) : [])
		: discardedEntries;
	const contextEdits = new Map(branchEntries.filter((entry) => entry.type === "context_edit").map((entry) => [entry.targetId, entry.id]));
	const catalogCandidates = catalogEntries
		.filter((entry) => entry.type === "message" && ["user", "assistant"].includes(entry.message?.role) && messageText(entry).trim())
		.map((entry) => ({
			ref: refFor(sessionId, entry.id),
			...(contextEdits.has(entry.id) ? { contextEditRef: refFor(sessionId, contextEdits.get(entry.id)) } : {}),
			role: entry.message.role,
			timestamp: entry.timestamp,
		}));
	const sourceCatalog = catalogCandidates.slice(-140);
	const validRefs = new Set([
		...experiments.map((entry) => entry.ref),
		...checkpoints.map((entry) => entry.ref),
		...sourceCatalog.map((entry) => entry.ref),
	]);

	return {
		experiments,
		checkpoints,
		previousState,
		previousCompactionEntryId,
		previousProjectRevision,
		previousCompactionTimestamp,
		previousCompactionSessionId,
		latestCompactionWorkstreamId,
		sourceCatalog,
		sourceCatalogCount: catalogCandidates.length,
		validRefs,
	};
}

function workstreamMemoryAsPreviousState(ws, runtimeSnapshot) {
	if (!ws || typeof ws !== "object") return undefined;
	const mem = ws.memory && typeof ws.memory === "object" ? ws.memory : ws;
	const goal = typeof mem.goal === "string" ? mem.goal.trim() : (typeof ws.goal === "string" ? ws.goal.trim() : "");
	const nextStep = typeof mem.nextStep === "string" ? mem.nextStep.trim() : (typeof ws.nextStep === "string" ? ws.nextStep.trim() : "");
	const summary = typeof mem.summary === "string" ? mem.summary.trim() : (typeof ws.summary === "string" ? ws.summary.trim() : "");
	const openQuestions = Array.isArray(mem.openQuestions)
		? mem.openQuestions.filter(Boolean)
		: (Array.isArray(ws.openQuestions) ? ws.openQuestions.filter(Boolean) : []);
	const nextExperiment = mem.nextExperiment ?? ws.nextExperiment ?? undefined;
	if (!goal && !nextStep && !summary && !openQuestions.length && !nextExperiment) return undefined;
	const branchBrief = runtimeSnapshot?.projectState?.state?.projectBrief;
	return {
		...(branchBrief ? { projectBrief: branchBrief } : {}),
		workstreamId: ws.id ?? ws.workstreamId,
		researchQuestion: goal,
		currentClaim: summary,
		openQuestions,
		...(nextExperiment ? { nextExperiment } : {}),
		...(nextStep ? { criticalContext: [nextStep] } : {}),
		hypotheses: [],
		observations: [],
		decisions: [],
	};
}

export function mergeProjectRuntimeEvidence(evidence, runtimeSnapshot, options = {}) {
	const workstreamId = normalizeWorkstreamId(options.workstreamId ?? DEFAULT_WORKSTREAM_ID);
	if (workstreamId === DEFAULT_WORKSTREAM_ID) {
		if (
			runtimeSnapshot?.projectState?.state
			&& (!evidence.previousState || (runtimeSnapshot.projectState.revision ?? 0) > (evidence.previousProjectRevision ?? -1))
		) {
			evidence.previousState = runtimeSnapshot.projectState.state;
			evidence.previousProjectRevision = runtimeSnapshot.projectState.revision ?? 0;
			evidence.previousProjectStateEntryId = runtimeSnapshot.projectState.source?.entryId ?? evidence.previousProjectStateEntryId;
		}
	} else {
		const ws = (runtimeSnapshot?.workstreams ?? []).find(
			(item) => normalizeWorkstreamId(item?.id ?? item?.workstreamId, null) === workstreamId,
		);
		const wsPreviousState = workstreamMemoryAsPreviousState(ws, runtimeSnapshot);
		const wsUpdatedAtMs = parseTimestampMs(ws?.updatedAt ?? ws?.source?.generatedAt);
		const localCompactMs = parseTimestampMs(evidence.previousCompactionTimestamp);
		const sameLocalCompaction = Boolean(
			evidence.previousCompactionEntryId
			&& ws?.source?.entryId === evidence.previousCompactionEntryId
			&& (!ws?.sessionId || !evidence.previousCompactionSessionId || ws.sessionId === evidence.previousCompactionSessionId)
			&& (!ws?.goal || ws.goal === evidence.previousState?.researchQuestion)
		);
		const ledgerIsNewer = Boolean(
			evidence.previousState
			&& !sameLocalCompaction
			&& wsUpdatedAtMs !== null
			&& (localCompactMs === null || wsUpdatedAtMs > localCompactMs)
		);
		if ((!evidence.previousState || ledgerIsNewer) && wsPreviousState) {
			evidence.previousState = wsPreviousState;
			evidence.previousProjectRevision = Number.isInteger(ws?.source?.basedOnRevision)
				? ws.source.basedOnRevision
				: (runtimeSnapshot?.projectState?.revision ?? 0);
		}
	}
	const seen = new Map(evidence.experiments.map((item) => [item.id, item]));
	for (const record of runtimeSnapshot?.evidence ?? []) {
		if (!record?.id) continue;
		const existing = seen.get(record.id);
		if (existing) {
			existing.trackRef = text(record.trackRef, 300) || existing.trackRef;
			existing.trackLabel = text(record.trackLabel, 600) || existing.trackLabel;
			if (record.evidenceMode) existing.evidenceMode = normalizeEvidenceMode(record, existing.predictionStatus);
			if (record.predictionStatus) existing.predictionStatus = normalizePredictionStatus(record);
			existing.registrationRef = text(record.registrationRef, 1_000) || existing.registrationRef;
			existing.runGitCommit = text(record.runGitCommit, 160) || existing.runGitCommit;
			existing.recordedAtGit = normalizeGitIdentity(record.recordedAtGit) || existing.recordedAtGit;
			continue;
		}
		const sessionId = text(record.source?.sessionId, 200) || "project-runtime";
		const ref = refFor(sessionId, record.id);
		const predictionStatus = normalizePredictionStatus(record);
		const observation = text(record.observation, 4_000);
		const requestedValidity = ["valid", "invalid", "inconclusive"].includes(record.validityJudgment)
			? record.validityJudgment
			: "inconclusive";
		evidence.experiments.push({
			ref,
			entryId: record.id,
			id: record.id,
			timestamp: text(record.timestamp, 80),
			question: text(record.question),
			hypothesis: text(record.hypothesis),
			intervention: text(record.intervention),
			prediction: text(record.prediction),
			predictionStatus,
			evidenceMode: normalizeEvidenceMode(record, predictionStatus),
			registrationRef: text(record.registrationRef, 1_000) || undefined,
			validityChecks: list(record.validityChecks, 20, 700),
			observation,
			// A conclusion without its observation cannot retain a strong validity
			// label when imported from Runtime into a new compaction context.
			validityJudgment: observation ? requestedValidity : "inconclusive",
			conclusion: text(record.conclusion, 4_000),
			nextStep: text(record.nextStep, 2_000),
			runId: text(record.runId, 300) || undefined,
			runGitCommit: text(record.runGitCommit, 160) || undefined,
			recordedAtGit: normalizeGitIdentity(record.recordedAtGit),
			artifacts: artifactList(record.artifacts, 12, 1_000),
			trackRef: text(record.trackRef, 300) || "project:initial",
			trackLabel: text(record.trackLabel, 600) || "initial project track",
			contentHash: hash(JSON.stringify(record)),
			projectRuntimeSource: true,
		});
		evidence.validRefs.add(ref);
		seen.set(record.id, evidence.experiments.at(-1));
	}
	const transition = runtimeSnapshot?.activeTransition;
	evidence.activeTransition = transition ?? null;
	evidence.preservePreviousHypotheses = !(
		transition
		&& transition.revision > (runtimeSnapshot?.projectState?.revision ?? 0)
		&& ["archived", "superseded"].includes(transition.oldDisposition)
	);
	return evidence;
}

function extractFirstJsonObject(value) {
	const raw = String(value ?? "").trim();
	const unfenced = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
	const start = unfenced.indexOf("{");
	if (start < 0) throw new Error("Compaction model did not return a JSON object.");
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < unfenced.length; index += 1) {
		const char = unfenced[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return unfenced.slice(start, index + 1);
		}
	}
	throw new Error("Compaction model returned an unterminated JSON object.");
}

function escapeRawStringControls(value) {
	let result = "";
	let inString = false;
	let escaped = false;
	let repaired = 0;
	for (const char of value) {
		if (!inString) {
			result += char;
			if (char === '"') inString = true;
			continue;
		}
		if (escaped) {
			result += char;
			escaped = false;
			continue;
		}
		if (char === "\\") {
			result += char;
			escaped = true;
			continue;
		}
		if (char === '"') {
			result += char;
			inString = false;
			continue;
		}
		const code = char.codePointAt(0);
		if (code < 0x20) {
			result += char === "\n" ? "\\n" : char === "\r" ? "\\r" : char === "\t" ? "\\t" : `\\u${code.toString(16).padStart(4, "0")}`;
			repaired += 1;
		} else {
			result += char;
		}
	}
	return { value: result, repaired };
}

function removeTrailingCommas(value) {
	let result = "";
	let inString = false;
	let escaped = false;
	let repaired = 0;
	for (let index = 0; index < value.length; index += 1) {
		const char = value[index];
		if (inString) {
			result += char;
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			result += char;
			continue;
		}
		if (char === ",") {
			let next = index + 1;
			while (/\s/.test(value[next] ?? "")) next += 1;
			if (value[next] === "]" || value[next] === "}") {
				repaired += 1;
				continue;
			}
		}
		result += char;
	}
	return { value: result, repaired };
}

function missingCommaPosition(error) {
	if (!(error instanceof SyntaxError)) return undefined;
	const match = error.message.match(/^Expected ',' or '.+' after (?:array element|property value) in JSON at position (\d+)/);
	return match ? Number(match[1]) : undefined;
}

export function parseResearchStateWithDiagnostics(value) {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return { state: value, repairs: [] };
	}
	const extracted = extractFirstJsonObject(value);
	try {
		return { state: JSON.parse(extracted), repairs: [] };
	} catch (strictError) {
		const repairs = [];
		const controls = escapeRawStringControls(extracted);
		let candidate = controls.value;
		if (controls.repaired) repairs.push(`escaped ${controls.repaired} raw control character(s) inside JSON strings`);
		const trailing = removeTrailingCommas(candidate);
		candidate = trailing.value;
		if (trailing.repaired) repairs.push(`removed ${trailing.repaired} trailing comma(s)`);

		let insertedCommas = 0;
		for (let attempt = 0; attempt < 16; attempt += 1) {
			try {
				const state = JSON.parse(candidate);
				if (insertedCommas) repairs.push(`inserted ${insertedCommas} missing comma(s)`);
				return { state, repairs };
			} catch (error) {
				const position = missingCommaPosition(error);
				const next = position === undefined ? "" : candidate[position];
				if (position === undefined || !/["{\[\d\-tfn]/.test(next)) {
					throw strictError;
				}
				candidate = `${candidate.slice(0, position)},${candidate.slice(position)}`;
				insertedCommas += 1;
			}
		}
		throw strictError;
	}
}

export function parseResearchState(value) {
	return parseResearchStateWithDiagnostics(value).state;
}

export function parseResearchCompactionResponse(content) {
	const parts = Array.isArray(content) ? content : [];
	const toolCalls = parts.filter((part) => part?.type === "toolCall" && part.name === RESEARCH_STATE_TOOL_NAME);
	if (toolCalls.length > 1) throw new Error(`Compaction model called ${RESEARCH_STATE_TOOL_NAME} more than once.`);
	if (toolCalls.length === 1) {
		const parsed = parseResearchStateWithDiagnostics(toolCalls[0].arguments);
		return { ...parsed, source: "tool" };
	}
	const raw = parts
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
	if (!raw.trim()) throw new Error("Compaction model returned neither structured state nor text JSON.");
	return { ...parseResearchStateWithDiagnostics(raw), source: "text" };
}

function refs(value, validRefs, maxItems = 16) {
	const raw = list(value, maxItems * 2, 300);
	return [...new Set(raw.filter((ref) => validRefs.has(ref)))].slice(0, maxItems);
}

function hypothesisId(value, index) {
	const normalized = text(value, 80).replace(/[^A-Za-z0-9_.-]/g, "");
	return normalized || `H${index + 1}`;
}

function normalizeNextExperiment(value) {
	const source = value && typeof value === "object" ? value : {};
	return {
		question: text(source.question),
		intervention: text(source.intervention, 3_000),
		distinguishingOutcomes: list(source.distinguishingOutcomes, 10, 1_500),
		validityChecks: list(source.validityChecks, 12, 1_000),
	};
}

function normalizeProjectBrief(value, previous, source = {}) {
	const candidate = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	const prior = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
	const phases = [];
	for (const phase of Array.isArray(candidate.previousPhases) ? candidate.previousPhases : Array.isArray(prior.previousPhases) ? prior.previousPhases : []) {
		if (!phase || typeof phase !== "object" || Array.isArray(phase) || phases.length >= 6) continue;
		const goal = text(phase.goal, 1_200);
		const approach = text(phase.approach, 1_500);
		const result = text(phase.result, 1_500);
		if (!goal && !approach && !result) continue;
		phases.push({ goal, approach, result });
	}
	const fallbackOverview = text(source.researchQuestion, 1_500);
	const fallbackGoal = fallbackOverview;
	return {
		overview: text(candidate.overview, 1_500) || text(prior.overview, 1_500) || fallbackOverview,
		finalGoal: text(candidate.finalGoal, 1_500) || text(prior.finalGoal, 1_500) || fallbackGoal,
		overallApproach: text(candidate.overallApproach, 2_000) || text(prior.overallApproach, 2_000),
		userPriorities: list(
			Array.isArray(candidate.userPriorities) ? candidate.userPriorities : prior.userPriorities,
			6,
			1_000,
		),
		previousPhases: phases,
	};
}

function requireArray(value, label) {
	if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
	return value;
}

function amendmentRefs(value, maxItems = 16) {
	return [...new Set(list(requireArray(value ?? [], "evidenceRefs"), maxItems * 2, 1_000))].slice(0, maxItems);
}

function amendmentHypotheses(value) {
	const allowedStatuses = new Set(["active", "supported", "weakened", "rejected", "inconclusive"]);
	const result = [];
	const seenIds = new Set();
	for (const [index, item] of requireArray(value, "hypotheses").entries()) {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`hypotheses[${index}] must be an object`);
		if (result.length >= MAX_HYPOTHESES) break;
		const id = hypothesisId(item.id, index);
		if (seenIds.has(id)) throw new Error(`Duplicate hypothesis id in Project State amendment: ${id}`);
		const statement = text(item.statement, 3_000);
		if (!statement) throw new Error(`hypotheses[${index}].statement is required`);
		const status = allowedStatuses.has(item.status) ? item.status : "inconclusive";
		const evidenceRefs = amendmentRefs(item.evidenceRefs);
		if (["supported", "weakened", "rejected"].includes(status) && !evidenceRefs.length) {
			throw new Error(`Hypothesis ${id} cannot be ${status} without an evidence reference`);
		}
		result.push({
			id,
			statement,
			status,
			predictions: list(item.predictions, 8, 1_000),
			rationale: text(item.rationale, 2_000),
			evidenceRefs,
		});
		seenIds.add(id);
	}
	return result;
}

function amendmentObservations(value) {
	const allowedValidity = new Set(["valid", "invalid", "inconclusive", "unverified"]);
	const result = [];
	for (const [index, item] of requireArray(value, "observations").entries()) {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`observations[${index}] must be an object`);
		if (result.length >= MAX_OBSERVATIONS) break;
		const statement = text(item.statement, 3_000);
		if (!statement) throw new Error(`observations[${index}].statement is required`);
		const validity = allowedValidity.has(item.validity) ? item.validity : "unverified";
		const evidenceRefs = amendmentRefs(item.evidenceRefs);
		if (validity === "valid" && !evidenceRefs.length) {
			throw new Error(`observations[${index}] cannot be valid without an evidence reference`);
		}
		result.push({
			statement,
			interpretation: text(item.interpretation, 3_000),
			validity,
			evidenceRefs,
		});
	}
	return result;
}

function amendmentDecisions(value) {
	const result = [];
	for (const [index, item] of requireArray(value, "decisions").entries()) {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`decisions[${index}] must be an object`);
		if (result.length >= MAX_DECISIONS) break;
		const decision = text(item.decision, 3_000);
		if (!decision) throw new Error(`decisions[${index}].decision is required`);
		result.push({
			decision,
			rationale: text(item.rationale, 3_000),
			reversible: item.reversible !== false,
			evidenceRefs: amendmentRefs(item.evidenceRefs),
		});
	}
	return result;
}

/**
 * Apply one explicit, bounded Project State correction without re-summarizing
 * the whole project. Omitted top-level fields are preserved. Array fields are
 * complete replacements; nextExperiment merges only its supplied sub-fields.
 */
export function applyResearchStatePatch(current, patch) {
	if (!current || typeof current !== "object" || Array.isArray(current)) {
		throw new Error("A structured Project State is required before it can be amended");
	}
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
		throw new Error("Project State amendment patch must be an object");
	}
	const keys = Object.keys(patch);
	if (!keys.length) throw new Error("Project State amendment patch must change at least one field");
	const unknown = keys.filter((key) => !AMENDABLE_RESEARCH_STATE_KEYS.has(key));
	if (unknown.length) throw new Error(`Unknown Project State amendment field(s): ${unknown.join(", ")}`);

	const state = JSON.parse(JSON.stringify(current));
	if (Object.hasOwn(patch, "researchQuestion")) state.researchQuestion = text(patch.researchQuestion, 3_000);
	if (Object.hasOwn(patch, "currentClaim")) state.currentClaim = text(patch.currentClaim, 3_000);
	if (Object.hasOwn(patch, "hypotheses")) state.hypotheses = amendmentHypotheses(patch.hypotheses);
	if (Object.hasOwn(patch, "observations")) state.observations = amendmentObservations(patch.observations);
	if (Object.hasOwn(patch, "decisions")) state.decisions = amendmentDecisions(patch.decisions);
	if (Object.hasOwn(patch, "unresolvedConfounders")) {
		state.unresolvedConfounders = list(requireArray(patch.unresolvedConfounders, "unresolvedConfounders"), 24, 1_500);
	}
	if (Object.hasOwn(patch, "openQuestions")) state.openQuestions = list(requireArray(patch.openQuestions, "openQuestions"), 24, 1_500);
	if (Object.hasOwn(patch, "criticalContext")) state.criticalContext = list(requireArray(patch.criticalContext, "criticalContext"), 24, 1_500);
	if (Object.hasOwn(patch, "nextExperiment")) {
		if (!patch.nextExperiment || typeof patch.nextExperiment !== "object" || Array.isArray(patch.nextExperiment)) {
			throw new Error("nextExperiment must be an object");
		}
		state.nextExperiment = normalizeNextExperiment({ ...(state.nextExperiment ?? {}), ...patch.nextExperiment });
	}
	return state;
}

function experimentRefsForStrongStatus(status, evidenceSets) {
	return status === "supported" ? evidenceSets.confirmatory : evidenceSets.challenge;
}

function hasStrongExperimentEvidence(status, evidenceRefs, evidenceSets) {
	const allowedRefs = experimentRefsForStrongStatus(status, evidenceSets);
	return evidenceRefs.some((ref) => allowedRefs.has(ref));
}

function mergePreviousHypotheses(current, previous, warnings, validRefs, evidenceSets) {
	if (!Array.isArray(previous?.hypotheses)) return current;
	const ids = new Set(current.map((item) => item.id));
	for (const old of previous.hypotheses) {
		const id = text(old?.id, 80);
		if (!id || ids.has(id) || current.length >= MAX_HYPOTHESES) continue;
		const statement = text(old?.statement, 3_000);
		if (!statement) continue;
		const evidenceRefs = refs(old?.evidenceRefs, validRefs);
		let status = ["active", "supported", "weakened", "rejected", "inconclusive"].includes(old?.status)
			? old.status
			: "inconclusive";
		if (["supported", "weakened", "rejected"].includes(status) && !hasStrongExperimentEvidence(status, evidenceRefs, evidenceSets)) {
			warnings.push(`Downgraded preserved hypothesis ${id} from ${status}: its evidence mode/provenance is not sufficient for that strong update.`);
			status = "inconclusive";
		}
		current.push({
			id,
			statement,
			status,
			predictions: list(old?.predictions, 8, 1_000),
			rationale: text(old?.rationale, 2_000),
			evidenceRefs,
		});
		ids.add(id);
		warnings.push(`Preserved previous hypothesis ${id} because the new synthesis omitted it.`);
	}
	return current;
}

export function normalizeResearchState(candidate, evidence) {
	const source = candidate && typeof candidate === "object" ? candidate : {};
	const warnings = [];
	const validExperimentRefs = new Set(
		evidence.experiments.filter((item) => item.validityJudgment === "valid").map((item) => item.ref),
	);
	const confirmatoryExperimentRefs = new Set(
		evidence.experiments
			.filter((item) =>
				item.validityJudgment === "valid"
				&& item.evidenceMode === "confirmatory"
				&& Boolean(item.prediction)
				&& ["preregistered", "recorded_before_observation"].includes(item.predictionStatus)
				&& (item.predictionStatus !== "preregistered" || Boolean(item.registrationRef)),
			)
			.map((item) => item.ref),
	);
	const challengeExperimentRefs = new Set(
		evidence.experiments
			.filter((item) =>
				item.validityJudgment === "valid"
				&& ["confirmatory", "diagnostic"].includes(item.evidenceMode),
			)
			.map((item) => item.ref),
	);
	const evidenceSets = { confirmatory: confirmatoryExperimentRefs, challenge: challengeExperimentRefs };
	const allowedStatuses = new Set(["active", "supported", "weakened", "rejected", "inconclusive"]);
	const seenIds = new Set();
	const hypotheses = [];
	for (const [index, item] of (Array.isArray(source.hypotheses) ? source.hypotheses : []).entries()) {
		if (!item || typeof item !== "object" || hypotheses.length >= MAX_HYPOTHESES) continue;
		const statement = text(item.statement, 3_000);
		if (!statement) continue;
		let id = hypothesisId(item.id, index);
		while (seenIds.has(id)) id = `${id}-${index + 1}`;
		seenIds.add(id);
		const evidenceRefs = refs(item.evidenceRefs, evidence.validRefs);
		let status = allowedStatuses.has(item.status) ? item.status : "inconclusive";
		if (["supported", "weakened", "rejected"].includes(status) && !hasStrongExperimentEvidence(status, evidenceRefs, evidenceSets)) {
			const requirement = status === "supported"
				? "no cited valid confirmatory record has an observation-before prediction"
				: "no cited valid confirmatory or diagnostic record supports that challenge";
			warnings.push(`Downgraded ${id} from ${status}: ${requirement}.`);
			status = "inconclusive";
		}
		hypotheses.push({
			id,
			statement,
			status,
			predictions: list(item.predictions, 8, 1_000),
			rationale: text(item.rationale, 2_000),
			evidenceRefs,
		});
	}
	if (evidence.preservePreviousHypotheses === false) {
		warnings.push("Did not carry previous hypotheses into the active state because a superseding research transition was recorded.");
	} else {
		mergePreviousHypotheses(hypotheses, evidence.previousState, warnings, evidence.validRefs, evidenceSets);
	}

	const observations = [];
	for (const item of Array.isArray(source.observations) ? source.observations : []) {
		if (!item || typeof item !== "object" || observations.length >= MAX_OBSERVATIONS) continue;
		const statement = text(item.statement, 3_000);
		if (!statement) continue;
		const evidenceRefs = refs(item.evidenceRefs, evidence.validRefs);
		let validity = ["valid", "invalid", "inconclusive", "unverified"].includes(item.validity)
			? item.validity
			: "unverified";
		if (validity === "valid" && !evidenceRefs.some((ref) => validExperimentRefs.has(ref))) {
			validity = "unverified";
			warnings.push("Downgraded an observation from valid to unverified because it lacked a valid experiment reference.");
		}
		observations.push({
			statement,
			interpretation: text(item.interpretation, 3_000),
			validity,
			evidenceRefs,
		});
	}

	const decisions = [];
	for (const item of Array.isArray(source.decisions) ? source.decisions : []) {
		if (!item || typeof item !== "object" || decisions.length >= MAX_DECISIONS) continue;
		const decision = text(item.decision, 3_000);
		if (!decision) continue;
		decisions.push({
			decision,
			rationale: text(item.rationale, 3_000),
			reversible: item.reversible !== false,
			evidenceRefs: refs(item.evidenceRefs, evidence.validRefs),
		});
	}

	return {
		state: {
			projectBrief: normalizeProjectBrief(source.projectBrief, evidence.previousState?.projectBrief, source),
			researchQuestion: text(source.researchQuestion, 3_000),
			currentClaim: text(source.currentClaim, 3_000),
			hypotheses,
			observations,
			decisions,
			unresolvedConfounders: list(source.unresolvedConfounders, 24, 1_500),
			openQuestions: list(source.openQuestions, 24, 1_500),
			nextExperiment: normalizeNextExperiment(source.nextExperiment),
			criticalContext: list(source.criticalContext, 24, 1_500),
		},
		warnings,
	};
}

export const MAX_COMPACTION_PROMPT_EXPERIMENTS = 30;
export const MAX_COMPACTION_PROMPT_CHECKPOINTS = 12;

function selectBoundedExperiments(experiments, { activeTrackRef = null, limit = MAX_COMPACTION_PROMPT_EXPERIMENTS } = {}) {
	if (!Array.isArray(experiments)) return [];
	if (experiments.length <= limit) return experiments;
	if (!activeTrackRef) return experiments.slice(-limit);
	const selectedIndices = new Set();
	for (let i = experiments.length - 1; i >= 0 && selectedIndices.size < limit; i -= 1) {
		if (experiments[i]?.trackRef === activeTrackRef) selectedIndices.add(i);
	}
	for (let i = experiments.length - 1; i >= 0 && selectedIndices.size < limit; i -= 1) {
		selectedIndices.add(i);
	}
	return experiments.filter((_, index) => selectedIndices.has(index));
}

function compactExperimentLedgerEntry(item) {
	return {
		ref: item.ref,
		entryId: item.entryId,
		id: item.id,
		timestamp: item.timestamp,
		validityJudgment: item.validityJudgment,
		evidenceMode: item.evidenceMode,
		...(item.trackRef ? { trackRef: item.trackRef } : {}),
		contentHash: item.contentHash,
	};
}

function compactCheckpointLedgerEntry(item) {
	return {
		ref: item.ref,
		entryId: item.entryId,
		id: item.id,
		timestamp: item.timestamp,
		label: item.label,
		commit: item.commit,
		contentHash: item.contentHash,
	};
}

export function buildResearchCompactionPrompt({
	conversationText,
	previousState,
	legacyPreviousSummary,
	independentSessionSummary,
	experiments,
	experimentCount = Array.isArray(experiments) ? experiments.length : 0,
	checkpoints,
	checkpointCount = Array.isArray(checkpoints) ? checkpoints.length : 0,
	activeTrackRef = null,
	sourceCatalog,
	sourceCatalogCount = sourceCatalog?.length ?? 0,
	projectTransitions = [],
	projectTransitionCount = projectTransitions.length,
	workstreamId = DEFAULT_WORKSTREAM_ID,
	customInstructions,
}) {
	const normalizedWorkstream = normalizeWorkstreamId(workstreamId ?? DEFAULT_WORKSTREAM_ID);
	const workstreamNote = normalizedWorkstream !== DEFAULT_WORKSTREAM_ID
		? `\nActive workstream: ${normalizedWorkstream} (focus working memory on this workstream's goal, progress, and next step; leave nextExperiment omitted unless this workstream actually plans an experiment).\n`
		: "";
	const selectedExperiments = selectBoundedExperiments(experiments, { activeTrackRef });
	const selectedCheckpoints = Array.isArray(checkpoints) ? checkpoints.slice(-MAX_COMPACTION_PROMPT_CHECKPOINTS) : [];
	const experimentWindowNote = selectedExperiments.length < experimentCount
		? `; showing ${selectedExperiments.length} of ${experimentCount}, earlier records remain in research_memory_search/read`
		: "";
	const checkpointWindowNote = selectedCheckpoints.length < checkpointCount
		? ` (newest ${selectedCheckpoints.length} of ${checkpointCount})`
		: "";
	return `Synthesize the following bounded evidence into the supplied research-state tool schema.
${workstreamNote}
Previous structured research state (fallible update input, not a mandate to preserve superseded plans):
${JSON.stringify(previousState ?? null)}

Legacy Pi summary (fallible migration input; present only when no structured research state exists):
${text(legacyPreviousSummary, 40_000) || "None"}

Independent non-Leader Session summary (fallible clean/analysis input, never Project authority by itself):
${text(independentSessionSummary, 40_000) || "None"}

Recorded experiments (authoritative for their exact fields, but interpret according to validityJudgment${experimentWindowNote}):
${JSON.stringify(selectedExperiments)}

Recorded project research transitions (newest ${projectTransitions.length} of ${projectTransitionCount}; authoritative for active-route selection, not for experimental truth):
${JSON.stringify(projectTransitions)}

Research checkpoints${checkpointWindowNote}:
${JSON.stringify(selectedCheckpoints)}

Allowed conversational provenance catalog (newest ${sourceCatalog.length} of ${sourceCatalogCount}; references only, full text is in the conversation; retrieve omitted entries by exact Session reference):
${JSON.stringify(sourceCatalog)}

User compaction focus, if any:
${text(customInstructions, 4_000) || "None"}

Conversation being compacted:
<conversation>
${conversationText}
</conversation>`;
}

function bulletRefs(value) {
	return value?.length ? ` [${value.join(", ")}]` : "";
}

export function renderResearchSummary(state, evidence, fileOps = {}) {
	const lines = ["# Research working state"];
	lines.push("", "## Stable Project Brief");
	lines.push(`- Overview: ${state.projectBrief?.overview || "尚未可靠确定。"}`);
	lines.push(`- Final goal: ${state.projectBrief?.finalGoal || "尚未可靠确定。"}`);
	lines.push(`- Overall approach: ${state.projectBrief?.overallApproach || "尚未可靠确定。"}`);
	lines.push("- User priorities:");
	lines.push(...(state.projectBrief?.userPriorities?.length ? state.projectBrief.userPriorities.map((item) => `  - ${item}`) : ["  - 尚无已记录项。"]))
	lines.push("- Previous phases:");
	lines.push(...(state.projectBrief?.previousPhases?.length
		? state.projectBrief.previousPhases.map((phase) => `  - ${phase.goal} -> ${phase.approach} -> ${phase.result}`)
		: ["  - 尚无已记录项。"]));
	lines.push("", "## Research question", state.researchQuestion || "尚未可靠确定。");
	lines.push("", "## Current claim", state.currentClaim || "尚无足够证据形成当前主张。");
	lines.push("", "## Competing hypotheses");
	if (!state.hypotheses.length) lines.push("- 尚未可靠提取竞争假设。");
	for (const item of state.hypotheses) {
		lines.push(`- ${item.id} [${item.status}] ${item.statement}${bulletRefs(item.evidenceRefs)}`);
		if (item.predictions.length) lines.push(`  Distinguishing predictions: ${item.predictions.join(" | ")}`);
		if (item.rationale) lines.push(`  Rationale: ${item.rationale}`);
	}

	lines.push("", "## Observations and validity");
	if (!state.observations.length) lines.push("- 尚无可保留的结构化观察。");
	for (const item of state.observations) {
		lines.push(`- [${item.validity}] ${item.statement}${bulletRefs(item.evidenceRefs)}`);
		if (item.interpretation) lines.push(`  Interpretation: ${item.interpretation}`);
	}

	lines.push("", "## Decisions");
	if (!state.decisions.length) lines.push("- 尚无明确研究决策。");
	for (const item of state.decisions) {
		lines.push(`- ${item.decision} (${item.reversible ? "reversible" : "frozen"})${bulletRefs(item.evidenceRefs)}`);
		if (item.rationale) lines.push(`  Rationale: ${item.rationale}`);
	}

	lines.push("", "## Unresolved confounders");
	lines.push(...(state.unresolvedConfounders.length ? state.unresolvedConfounders.map((item) => `- ${item}`) : ["- 无已记录项。"]))
	lines.push("", "## Open questions");
	lines.push(...(state.openQuestions.length ? state.openQuestions.map((item) => `- ${item}`) : ["- 无已记录项。"]))

	lines.push("", "## Next highest-information experiment");
	lines.push(`- Question: ${state.nextExperiment.question || "尚未确定。"}`);
	lines.push(`- Intervention: ${state.nextExperiment.intervention || "尚未确定。"}`);
	if (state.nextExperiment.distinguishingOutcomes.length) {
		lines.push(`- Distinguishing outcomes: ${state.nextExperiment.distinguishingOutcomes.join(" | ")}`);
	}
	if (state.nextExperiment.validityChecks.length) {
		lines.push(`- Validity checks: ${state.nextExperiment.validityChecks.join(" | ")}`);
	}

	lines.push("", "## Critical continuation context");
	lines.push(...(state.criticalContext.length ? state.criticalContext.map((item) => `- ${item}`) : ["- 无已记录项。"]))

	const recentExperiments = evidence.experiments.slice(-30);
	lines.push("", "## Recorded evidence ledger");
	if (evidence.experiments.length > recentExperiments.length) {
		lines.push(`- Earlier ${evidence.experiments.length - recentExperiments.length} experiment record(s) remain retrievable through research_memory_search/read.`);
	}
	if (!recentExperiments.length) lines.push("- 当前分支没有 record_experiment 记录。");
	for (const item of recentExperiments) {
		lines.push(
			`- ${item.ref} [${item.validityJudgment}; ${item.evidenceMode ?? "exploratory"}; prediction=${item.predictionStatus ?? "not_recorded"}] track=${item.trackRef ?? "unknown"}${item.runId ? ` run=${item.runId}` : ""}${item.runGitCommit ? ` runGit=${item.runGitCommit}` : ""}: ${item.conclusion || item.observation || item.hypothesis}`,
		);
	}
	const recentCheckpoints = evidence.checkpoints.slice(-12);
	if (recentCheckpoints.length < evidence.checkpoints.length) {
		lines.push(`- Earlier ${evidence.checkpoints.length - recentCheckpoints.length} checkpoint record(s) remain in the Session and Runtime records.`);
	}
	for (const item of recentCheckpoints) {
		lines.push(`- ${item.ref} [checkpoint] ${item.label}: ${item.refName || item.commit}`);
	}

	const readFiles = list(fileOps.read, 30, 1_500);
	const modifiedFiles = list(fileOps.modified, 30, 1_500);
	if (readFiles.length || modifiedFiles.length) {
		lines.push("", "## File continuity");
		if (readFiles.length) lines.push(`- Read${readFiles.length < fileOps.read.length ? ` (showing ${readFiles.length} of ${fileOps.read.length})` : ""}: ${readFiles.join(", ")}`);
		if (modifiedFiles.length) lines.push(`- Modified${modifiedFiles.length < fileOps.modified.length ? ` (showing ${modifiedFiles.length} of ${fileOps.modified.length})` : ""}: ${modifiedFiles.join(", ")}`);
	}
	lines.push("", "关键历史结论应使用 research_memory_read 回到原 entry 校验；本摘要不是事实源。");
	return lines.join("\n");
}

export function buildResearchCompactionDetails({
	state,
	evidence,
	warnings,
	sessionId,
	reason,
	tokensBefore,
	fileOps,
	policy,
	projectRevision,
	inheritancePolicy = "project",
	workstreamId = DEFAULT_WORKSTREAM_ID,
}) {
	return {
		kind: RESEARCH_COMPACTION_KIND,
		version: RESEARCH_COMPACTION_VERSION,
		generatedAt: new Date().toISOString(),
		sessionId,
		reason,
		tokensBefore,
		compactionPolicy: policy,
		projectRevision: Number.isInteger(projectRevision) ? projectRevision : 0,
		inheritancePolicy: ["clean", "analysis"].includes(inheritancePolicy) ? inheritancePolicy : "project",
		workstreamId: normalizeWorkstreamId(workstreamId),
		researchState: state,
		evidenceLedger: {
			experiments: (evidence.experiments ?? []).map(compactExperimentLedgerEntry),
			checkpoints: (evidence.checkpoints ?? []).map(compactCheckpointLedgerEntry),
			activeTransition: evidence.activeTransition ?? null,
		},
		provenance: {
			previousCompactionEntryId: evidence.previousCompactionEntryId,
			previousProjectStateEntryId: evidence.previousProjectStateEntryId,
			sourceRefs: [...evidence.validRefs],
			sourceCatalogTruncated: (evidence.sourceCatalogCount ?? evidence.sourceCatalog.length) > evidence.sourceCatalog.length,
		},
		validationWarnings: warnings,
		fileOps: {
			read: list(fileOps?.read, 100, 2_000),
			modified: list(fileOps?.modified, 100, 2_000),
		},
	};
}
