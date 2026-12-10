import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createAgentSessionServices, createAgentSessionFromServices, createAgentSessionRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { parseArgs } from "../../node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js";
import { builtInExtensions } from "../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/index.js";
import { resolveCliModel, resolveModelScopeWithDiagnostics } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js";
import { initTheme, setThemeJsonValidator } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { validateThemeJson } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-schema.js";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/trust-manager.js";
import { processFileArguments } from "../../node_modules/@earendil-works/pi-coding-agent/dist/cli/file-processor.js";
import { installAcpContextUsage } from "./acp-context-usage.mjs";
import { buildInitialMessage } from "../../node_modules/@earendil-works/pi-coding-agent/dist/cli/initial-message.js";
import { openLazySession, discoverSessionHeaders } from "./lazy-session-history.mjs";
import { runtimeMemoryExtension } from "./runtime-memory.mjs";

export async function createResearchSessionRuntime({ args, cwd, agentDir, sessionDir, extensionFactories = [], model, settingsManager }) {
	setThemeJsonValidator(validateThemeJson);
	const parsed = parseArgs(args);
	const memoryControl = { observed: () => memoryControl.presentationObserved ?? true };
	sessionDir = parsed.sessionDir ?? sessionDir;
	const parseErrors = parsed.diagnostics.filter((x) => x.type === "error"); if (parseErrors.length) throw new Error(parseErrors.map((x) => x.message).join("\n"));
	const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
		const trusted = parsed.projectTrustOverride ?? (!hasTrustRequiringProjectResources(cwd) || new ProjectTrustStore(agentDir).get(cwd) === true);
		const services = await createAgentSessionServices({ cwd, agentDir, settingsManager: settingsManager ?? SettingsManager.create(cwd, agentDir, { projectTrusted: trusted }),
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderOptions: { noExtensions: parsed.noExtensions, noSkills: parsed.noSkills, noThemes: parsed.noThemes, noPromptTemplates: parsed.noPromptTemplates, additionalPromptTemplatePaths: parsed.promptTemplates, noContextFiles: parsed.noContextFiles,
				additionalExtensionPaths: parsed.extensions, additionalSkillPaths: parsed.skills, additionalThemePaths: parsed.themes,
				appendSystemPrompt: parsed.appendSystemPrompt, systemPrompt: parsed.systemPrompt,
				extensionFactories: [...builtInExtensions, pi => runtimeMemoryExtension(pi, memoryControl), ...extensionFactories] } });
		const errors = [...services.diagnostics.filter((x) => x.type === "error"), ...services.resourceLoader.getExtensions().errors];
		if (errors.length) throw new Error(errors.map((x) => x.message ?? `${x.path}: ${x.error}`).join("\n"));
		const resolved = resolveCliModel({ cliProvider: parsed.provider, cliModel: parsed.model, cliThinking: parsed.thinking, inlineApiKey: Boolean(parsed.apiKey), modelRuntime: services.modelRuntime });
		if (resolved.error) throw new Error(resolved.error);
		const patterns = parsed.models ?? services.settingsManager.getEnabledModels();
		const scope = patterns?.length ? await resolveModelScopeWithDiagnostics(patterns, services.modelRuntime) : undefined;
		const scopedModels = scope?.scopedModels;
		if (parsed.apiKey) { const selected = model ?? resolved.model ?? scopedModels?.[0]?.model; if (!selected) throw new Error("--api-key requires an explicit model"); await services.modelRuntime.setRuntimeApiKey(selected.provider, parsed.apiKey); }
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
			model: sessionStartEvent ? undefined : model ?? resolved.model, thinkingLevel: sessionStartEvent ? undefined : parsed.thinking ?? resolved.thinkingLevel,
			scopedModels, tools: parsed.tools, excludeTools: parsed.excludeTools, noTools: parsed.noTools ? "all" : parsed.noBuiltinTools ? "builtin" : undefined });
		created.session.agent.researchPiInstantSteer = true;
		installAcpContextUsage(created.session);
		initTheme(services.settingsManager.getTheme(), false);
		return { ...created, services, diagnostics: [...services.diagnostics, ...(scope?.diagnostics ?? [])] };
	};
	let sessionManager;
	// Discovery needs IDs/headers, not every historical message and search text.
	let sessions;
	const listSessions = async () => sessions ??= sessionDir ? discoverSessionHeaders(sessionDir, cwd) : await SessionManager.list(cwd, sessionDir);
	const resolveSession = async (value) => {
		const path = resolve(cwd, value);
		if (existsSync(path)) return path;
		const matches = (await listSessions()).filter((s) => s.id.startsWith(value));
		if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous session ID" : "No workspace session matches " + value);
		return matches[0].path;
	};
	if (parsed.noSession) sessionManager = SessionManager.inMemory(cwd, { id: parsed.sessionId });
	else if (parsed.fork) sessionManager = SessionManager.forkFrom(await resolveSession(parsed.fork), cwd, sessionDir, { id: parsed.sessionId });
	else if (parsed.session) {
		sessionManager = openLazySession(SessionManager, await resolveSession(parsed.session), sessionDir);
		if (resolve(sessionManager.getCwd()) !== resolve(cwd)) throw new Error("This Session belongs to another workspace; use --fork to copy it into the current workspace");
	}
	else if (parsed.continue) {
		const recent = sessionDir ? (await listSessions()).sort((a, b) => b.mtime - a.mtime)[0] : null;
		sessionManager = recent ? openLazySession(SessionManager, recent.path, sessionDir, cwd) : sessionDir ? undefined : SessionManager.continueRecent(cwd, sessionDir);
	}
	else if (parsed.sessionId) { const existing = (await listSessions()).find((s) => s.id === parsed.sessionId); if (existing) sessionManager = openLazySession(SessionManager, existing.path, sessionDir, cwd); }
	sessionManager ??= SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
	const runtime = await createAgentSessionRuntime(factory, { cwd, agentDir, sessionManager });
	runtime.memoryControl = memoryControl;
	if (parsed.name) runtime.session.setSessionName(parsed.name);
	const files = await processFileArguments(parsed.fileArgs ?? []);
	runtime.startupInput = buildInitialMessage({ parsed, fileText: files.text, fileImages: files.images });
	runtime.startupTuiMode = parsed.tuiMode ?? runtime.services.settingsManager.getTuiMode();
	runtime.startupResume = parsed.resume;
	runtime.startupMessages = parsed.messages;
	return runtime;
}
