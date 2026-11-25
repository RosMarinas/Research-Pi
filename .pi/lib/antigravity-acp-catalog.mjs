import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

// The startup thought selector belongs to the selected model. ACP also sends
// the full list of qualified model IDs, including tiers for other models.
const splitFallback = `	return undefined;
}

export function sessionModels`;
const useAdvertisedId = `	const explicit = splitEffortSuffix(modelId);
	return explicit && models.some((option) => option.value === explicit.base)
		&& state.models?.availableModels.some((entry) => entry.modelId === modelId)
		? explicit : undefined;
}

export function sessionModels`;

const catalogStart = "			// Live selectors are authoritative;";
const catalogEnd = "\n		}\n	}\n	return {\n		currentModelId: selector.currentValue,";
const useAdvertisedCatalog = `			const legacy = state.models?.availableModels ?? [];
			return {
				currentModelId,
				availableModels: modelOptions.flatMap((modelOpt) => {
					if (qualified(modelOpt.value)) return [{ modelId: modelOpt.value, name: modelOpt.name }];
					const advertised = legacy.filter((entry) => splitEffortSuffix(entry.modelId)?.base === modelOpt.value);
					return advertised.length ? advertised : thoughtOptions.map((thoughtOpt) => ({
						modelId: modelOpt.value + "-" + thoughtOpt.value,
						name: modelOpt.name + " (" + thoughtOpt.name + ")",
					}));
				}),
			};`;

export function prepareAntigravityAcpCatalog(agentDir) {
	const root = join(agentDir, "npm", "node_modules", "pi-antigravity-acp-provider");
	let path, source;
	try {
		const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		if (version !== "0.1.22") return;
		path = join(root, "src", "acp", "session-state.ts");
		source = readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
	const start = source.indexOf(catalogStart);
	const end = source.indexOf(catalogEnd, start);
	// Leave other package layouts and already fixed copies alone.
	if (!source.includes(splitFallback) || start < 0 || end < 0) return;
	const fixed = (source.slice(0, start) + useAdvertisedCatalog + source.slice(end))
		.replace(splitFallback, useAdvertisedId);
	const temp = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temp, fixed);
	renameSync(temp, path);
}
