import { defaultResearchPiConfig, readResearchPiConfig } from "./research-config.mjs";
import { RESEARCH_SOFT_COMPACT_TOKENS, RESEARCH_HARD_COMPACT_TOKENS } from "./research-compact.mjs";
import { resolveResearchPiPaths } from "./runtime-paths.mjs";
import { compactionLimits } from "./compaction-limits.mjs";

export function readResearchCompactionConfig() {
	if (process.env.RESEARCH_PI_CONFIG_FILE) return readResearchPiConfig(process.env.RESEARCH_PI_CONFIG_FILE).research.compaction;
	return process.env.RESEARCH_PI_HARNESS_ROOT
		? readResearchPiConfig(resolveResearchPiPaths({ harnessRoot: process.env.RESEARCH_PI_HARNESS_ROOT }).configPath).research.compaction
		: { ...defaultResearchPiConfig().research.compaction, softTokens: RESEARCH_SOFT_COMPACT_TOKENS, hardTokens: RESEARCH_HARD_COMPACT_TOKENS };
}

export function modelCompactionPolicy(model, config = readResearchCompactionConfig()) {
	const overrides = config.modelOverrides ?? {};
	const modelId = model?.id ?? "";
	// Exact model settings take precedence over the longest matching family prefix.
	const family = Object.keys(overrides).filter(key => key.endsWith("*") && modelId.startsWith(key.slice(0, -1)))
		.sort((a, b) => b.length - a.length)[0];
	const override = overrides[model?.provider + "/" + modelId] ?? overrides[modelId] ?? overrides[family] ?? config;
	if (override.mode) return override;
	return { mode: "fixed", hard: override.hardTokens, softPercent: 100 * override.softTokens / override.hardTokens, legacy: true };
}

export function researchCompactionThresholds(model, config = readResearchCompactionConfig()) {
	return compactionLimits(modelCompactionPolicy(model, config), model?.contextWindow)
		?? { softTokens: config.softTokens, hardTokens: config.hardTokens };
}
