import { statSync } from "node:fs";
import { defaultResearchPiConfig, readResearchPiConfig } from "./research-config.mjs";
import { RESEARCH_SOFT_COMPACT_TOKENS, RESEARCH_HARD_COMPACT_TOKENS } from "./research-compact.mjs";
import { resolveResearchPiPaths } from "./runtime-paths.mjs";
import { compactionLimits } from "./compaction-limits.mjs";

let cachedConfig = null;
let cachedDefaultConfig = null;

function compactionConfigPath() {
	if (process.env.RESEARCH_PI_CONFIG_FILE) return process.env.RESEARCH_PI_CONFIG_FILE;
	if (process.env.RESEARCH_PI_HARNESS_ROOT) {
		return resolveResearchPiPaths({ harnessRoot: process.env.RESEARCH_PI_HARNESS_ROOT }).configPath;
	}
	return null;
}

export function readResearchCompactionConfig() {
	const configPath = compactionConfigPath();
	if (!configPath) {
		if (!cachedDefaultConfig) {
			cachedDefaultConfig = {
				...defaultResearchPiConfig().research.compaction,
				softTokens: RESEARCH_SOFT_COMPACT_TOKENS,
				hardTokens: RESEARCH_HARD_COMPACT_TOKENS,
			};
		}
		return cachedDefaultConfig;
	}
	let info;
	try {
		info = statSync(configPath, { bigint: true });
	} catch {
		cachedConfig = null;
		return readResearchPiConfig(configPath).research.compaction;
	}
	if (
		cachedConfig
		&& cachedConfig.path === configPath
		&& cachedConfig.mtimeNs === info.mtimeNs
		&& cachedConfig.ctimeNs === info.ctimeNs
		&& cachedConfig.size === info.size
		&& cachedConfig.ino === info.ino
	) {
		return cachedConfig.value;
	}
	cachedConfig = null;
	const value = readResearchPiConfig(configPath).research.compaction;
	cachedConfig = {
		path: configPath,
		mtimeNs: info.mtimeNs,
		ctimeNs: info.ctimeNs,
		size: info.size,
		ino: info.ino,
		value,
	};
	return value;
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
