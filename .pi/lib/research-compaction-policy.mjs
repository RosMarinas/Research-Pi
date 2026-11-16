import { defaultResearchPiConfig, readResearchPiConfig } from "./research-config.mjs";
import { RESEARCH_SOFT_COMPACT_TOKENS, RESEARCH_HARD_COMPACT_TOKENS } from "./research-compact.mjs";
import { resolveResearchPiPaths } from "./runtime-paths.mjs";

export function readResearchCompactionConfig() {
	return process.env.RESEARCH_PI_HARNESS_ROOT
		? readResearchPiConfig(resolveResearchPiPaths({ harnessRoot: process.env.RESEARCH_PI_HARNESS_ROOT }).configPath).research.compaction
		: { ...defaultResearchPiConfig().research.compaction, softTokens: RESEARCH_SOFT_COMPACT_TOKENS, hardTokens: RESEARCH_HARD_COMPACT_TOKENS };
}

export function researchCompactionThresholds(model, config = readResearchCompactionConfig()) {
	const overrides = config.modelOverrides ?? {};
	const modelId = model?.id ?? "";
	// Exact model settings take precedence over the longest matching family prefix.
	const family = Object.keys(overrides).filter(key => key.endsWith("*") && modelId.startsWith(key.slice(0, -1)))
		.sort((a, b) => b.length - a.length)[0];
	const override = overrides[modelId] ?? overrides[family];
	const soft = override?.softTokens ?? config.softTokens;
	const hard = override?.hardTokens ?? config.hardTokens;
	const contextWindow = Number(model?.contextWindow);
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return { softTokens: soft, hardTokens: hard };
	const reserved = Math.max(32 * 1024, Math.floor(contextWindow * 0.1));
	const modelSafeHard = Math.max(64 * 1024, contextWindow - reserved);
	const hardTokens = Math.min(hard, modelSafeHard);
	const softTokens = Math.min(soft, Math.floor(hardTokens * soft / hard));
	return { softTokens, hardTokens };
}
