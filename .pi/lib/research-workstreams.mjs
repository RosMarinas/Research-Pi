export const DEFAULT_WORKSTREAM_ID = "default";
export const WORKSTREAM_ENTRY_KIND = "research-workstream";
export const WORKSTREAM_CONTEXT_KIND = "research-workstream-context";
export const WORKSTREAM_ID_PATTERN = /^[a-z0-9_-]{1,48}$/;

function text(value, maxChars = 2_000) {
	if (typeof value !== "string") return "";
	const normalized = value.replace(/\r\n/g, "\n").trim();
	return normalized.length > maxChars ? normalized.slice(0, maxChars).trim() : normalized;
}

function inlineText(value, maxChars = 2_000) {
	return text(String(value ?? "").replace(/\s+/g, " "), maxChars);
}

/**
 * Normalize a raw workstream identifier into a lowercase slug matching [a-z0-9_-]{1,48}.
 */
export function normalizeWorkstreamId(raw, fallback = DEFAULT_WORKSTREAM_ID) {
	if (raw === null || raw === undefined) return fallback;
	const value = String(raw).trim().toLowerCase();
	if (!value) return fallback;
	const slug = value
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/g, "");
	return WORKSTREAM_ID_PATTERN.test(slug) ? slug : fallback;
}

/**
 * Resolve the active workstream id for a session from its branch entries.
 * Reads the latest "research-workstream" entry and defaults to "default".
 */
export function resolveSessionWorkstream(entries = []) {
	if (!Array.isArray(entries)) return DEFAULT_WORKSTREAM_ID;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		const isCustomEntry = entry?.type === "custom" && entry?.customType === WORKSTREAM_ENTRY_KIND;
		const isDirectEntry = entry?.customType === WORKSTREAM_ENTRY_KIND || entry?.type === WORKSTREAM_ENTRY_KIND;
		if (!isCustomEntry && !isDirectEntry) continue;
		const raw = entry?.data?.workstreamId ?? entry?.data?.id ?? entry?.workstreamId;
		if (typeof raw === "string" && raw.trim()) {
			return normalizeWorkstreamId(raw);
		}
	}
	return DEFAULT_WORKSTREAM_ID;
}

/**
 * Read the explicit workstreamId attached to a Runtime message, if any.
 */
export function messageWorkstreamId(message) {
	const raw = message?.metadata?.workstreamId ?? message?.workstreamId ?? null;
	if (raw === null || raw === undefined) return null;
	const trimmed = String(raw).trim();
	if (!trimmed) return null;
	return normalizeWorkstreamId(trimmed, null);
}

function normalizeWorkstreamNextExperiment(value) {
	if (typeof value === "string") {
		const question = inlineText(value, 1_200);
		return question
			? { question, intervention: "", distinguishingOutcomes: [], validityChecks: [] }
			: null;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const question = inlineText(value.question, 1_200);
	const intervention = text(value.intervention, 2_000);
	const distinguishingOutcomes = Array.isArray(value.distinguishingOutcomes)
		? value.distinguishingOutcomes.map((item) => inlineText(item, 1_000)).filter(Boolean).slice(0, 10)
		: [];
	const validityChecks = Array.isArray(value.validityChecks)
		? value.validityChecks.map((item) => inlineText(item, 1_000)).filter(Boolean).slice(0, 12)
		: [];
	if (!question && !intervention && !distinguishingOutcomes.length && !validityChecks.length) return null;
	return { question, intervention, distinguishingOutcomes, validityChecks };
}

/**
 * Extract workstream-scoped working memory from a compaction researchState
 * without touching or clobbering Branch-wide Scientific Core fields.
 */
export function extractWorkstreamMemoryFromCompaction(researchState, workstreamId) {
	const id = normalizeWorkstreamId(workstreamId);
	const state = researchState && typeof researchState === "object" && !Array.isArray(researchState)
		? researchState
		: {};
	const goal = inlineText(state.goal ?? state.researchQuestion ?? state.projectBrief?.finalGoal ?? "", 2_000);
	const nextExperiment = normalizeWorkstreamNextExperiment(state.nextExperiment);
	const openQuestions = Array.isArray(state.openQuestions)
		? state.openQuestions.map((item) => inlineText(item, 1_000)).filter(Boolean).slice(0, 24)
		: [];
	const criticalContext = Array.isArray(state.criticalContext)
		? state.criticalContext.map((item) => inlineText(item, 600)).filter(Boolean).slice(0, 8)
		: [];
	const nextStep = inlineText(
		state.nextStep
		|| nextExperiment?.question
		|| nextExperiment?.intervention
		|| criticalContext[0]
		|| openQuestions[0]
		|| "",
		2_000,
	);
	const explicitSummary = text(state.summary, 4_000);
	const synthesizedParts = [
		inlineText(state.currentClaim, 1_200),
		...criticalContext.slice(0, 3),
	].filter(Boolean);
	const summary = explicitSummary || synthesizedParts.join(" | ") || goal;
	return {
		workstreamId: id,
		goal,
		nextStep,
		openQuestions,
		nextExperiment,
		summary,
	};
}
