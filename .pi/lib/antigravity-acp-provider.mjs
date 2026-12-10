import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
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
					const advertised = legacy.filter((entry) => entry.modelId === modelOpt.value || splitEffortSuffix(entry.modelId)?.base === modelOpt.value);
					return advertised.length ? advertised : thoughtOptions.map((thoughtOpt) => ({
						modelId: modelOpt.value + "-" + thoughtOpt.value,
						name: modelOpt.name + " (" + thoughtOpt.name + ")",
					}));
				}),
			};`;

function readOptional(path) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
}

function writeAtomic(path, source) {
	const temp = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temp, source);
	renameSync(temp, path);
}

function prepareCatalog(acp) {
	const path = join(acp, "session-state.ts");
	const source = readOptional(path);
	if (!source) return;
	const start = source.indexOf(catalogStart);
	const end = source.indexOf(catalogEnd, start);
	// Leave other package layouts and already fixed copies alone.
	if (!source.includes(splitFallback) || start < 0 || end < 0) return;
	const fixed = (source.slice(0, start) + useAdvertisedCatalog + source.slice(end))
		.replace(splitFallback, useAdvertisedId);
	writeAtomic(path, fixed);
}

function prepareTimerProgress(acp) {
	const original = readOptional(join(acp, "prompt-watchdog.ts"));
	const path = join(acp, "connection.ts");
	const connection = readOptional(path);
	if (!original || !connection) return;
	const hash = source => createHash("sha256").update(source).digest("hex");
	if (hash(original) !== "3f07e2f8a5a8b0bec756ed344f5238a7e67aaeb42de83147234de2e2cf959135") return;
	const preparedImport = 'from "./research-prompt-watchdog.js"';
	const prepared = connection.includes(preparedImport);
	if (!prepared && hash(connection) !== "c86a4b01b07e9cc1d122df53e7f5a24d6942fe948a9dc8b606b2027b71e18c34") return;

	const progress = readFileSync(new URL("./antigravity-timer-progress.ts", import.meta.url), "utf8");
	const watchdog = original
		.replace("private holds = 0;", "timerSession?: { directory: string; id: string };\n\tprivate holds = 0;")
		.replace("arm(): void", "arm(delayMs?: number): void")
		.replace("this.fired = true;", `if (!busy && this.timerSession) {
				const remaining = remainingTimerIdleMs(this.timerSession.directory, this.timerSession.id, duration);
				if (remaining > 0) return this.arm(remaining);
			}
			this.fired = true;`)
		.replace("}, duration);", "}, delayMs ?? duration);");
	// Publish the module before switching the import, including after an interrupted install.
	const modulePath = join(acp, "research-prompt-watchdog.ts");
	const source = progress + "\n" + watchdog;
	if (readOptional(modulePath) !== source) writeAtomic(modulePath, source);
	if (!prepared) {
		writeAtomic(path, 'import { resolveAntigravityAcpDirectory } from "./antigravity.js";\n' + connection
			.replace('from "./prompt-watchdog.js"', preparedImport)
			.replace("private readonly operationTimeoutMs:", "private readonly timerDirectory: string;\n\tprivate readonly operationTimeoutMs:")
			.replace("this.handlers = options.handlers", "this.timerDirectory = resolveAntigravityAcpDirectory(options.env);\n\t\tthis.handlers = options.handlers")
			.replace("watchdog.arm();", "watchdog.timerSession = { directory: this.timerDirectory, id: request.sessionId };\n\t\twatchdog.arm();"));
	}
}

export function prepareAntigravityAcpProvider(root) {
	const manifest = readOptional(join(root, "package.json"));
	if (!manifest || JSON.parse(manifest).version !== "0.1.22") return;
	const acp = join(root, "src", "acp");
	prepareCatalog(acp);
	prepareTimerProgress(acp);
}
