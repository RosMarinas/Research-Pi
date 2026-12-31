#!/usr/bin/env node
import { windowsPowerShell, nativeWindowsMode } from "../.pi/lib/windows-native.mjs";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBoundaryDoctor, runBoundaryDoctorProcess } from "../.pi/lib/boundary-doctor.mjs";
import { prepareAntigravityAcpProvider } from "../.pi/lib/antigravity-acp-provider.mjs";
import {
	ensureResearchPiConfig,
	loadResearchPiConfigReadOnly,
	researchPiCredentialEnvironmentNames,
	researchPiConfigSummary,
	researchPiDeepSeekSearchEnabled,
	researchPiEnvironment,
	RESEARCH_PI_THEME_CHOICES,
	writeResearchPiAgentConfig,
	writeResearchPiConfig,
} from "../.pi/lib/research-config.mjs";
import {
	CODEX_ANALYSIS_HANDOFF_MAX_CHARS,
	queueCodexAnalysisHandoff,
	readCodexAnalysisContext,
} from "../.pi/lib/research-analysis-bridge.mjs";
import { resolveResearchPiPaths } from "../.pi/lib/runtime-paths.mjs";
import { parseWebOptions } from "../.pi/lib/web-launcher.mjs";
import { researchPiExtensions, providerExtensionPaths } from "../.pi/lib/research-extensions.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const paths = resolveResearchPiPaths({ harnessRoot: packageRoot });
const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const coreVersion = String(packageJson.dependencies?.["@earendil-works/pi-coding-agent"] ?? "").replace(/^[^0-9]*/, "");

function parseCredentialFile(path) {
	if (!existsSync(path)) return {};
	const result = {};
	for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
		if (!match) continue;
		let value = match[2].trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		result[match[1]] = value;
	}
	return result;
}

function ensureRuntimeLayout(config) {
	for (const path of [
		...(paths.development ? [] : [paths.configRoot]),
		paths.stateRoot,
		paths.agentDir,
		paths.sessionDir,
		paths.memoryDir,
		paths.runtimeDir,
		paths.codexDir,
		paths.capabilityDir,
		paths.traceDir,
	]) {
		if (!existsSync(path)) {
			mkdirSync(path, { recursive: true, mode: 0o700 });
			chmodSync(path, 0o700);
		}
	}
	writeResearchPiAgentConfig(paths.agentDir, config, { coreVersion });
}

function readConfigReadOnly() {
	return loadResearchPiConfigReadOnly(paths.configPath);
}

function prepareConfig() {
	const config = ensureResearchPiConfig(paths.configPath);
	ensureRuntimeLayout(config);
	return config;
}

function setup() {
	const config = prepareConfig();
	const credentialNames = researchPiCredentialEnvironmentNames(config);
	if (!existsSync(paths.credentialsPath)) {
		mkdirSync(dirname(paths.credentialsPath), { recursive: true, mode: 0o700 });
		writeFileSync(paths.credentialsPath, `# Research Pi credentials; never commit this file.\n${credentialNames.map((name) => `${name}=`).join("\n")}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		process.stdout.write(`Created ${paths.credentialsPath}\n`);
	} else {
		const current = readFileSync(paths.credentialsPath, "utf8");
		const missing = credentialNames.filter((name) => !new RegExp(`^(?:export\\s+)?${name}=`, "m").test(current));
		if (missing.length) {
			const prefix = current && !current.endsWith("\n") ? "\n" : "";
			writeFileSync(paths.credentialsPath, `${current}${prefix}${missing.map((name) => `${name}=`).join("\n")}\n`, {
				encoding: "utf8",
				mode: 0o600,
			});
			process.stdout.write(`Added credential placeholders: ${missing.join(", ")}\n`);
		} else {
			process.stdout.write(`Credentials file already contains all provider entries: ${paths.credentialsPath}\n`);
		}
	}
	process.stdout.write(`State directory: ${paths.stateRoot}\n`);
	process.stdout.write(`Config file: ${paths.configPath}\n`);
	process.stdout.write("GPT subscription: start pi, then /login openai (Sign in with ChatGPT), or /login openai-codex for the existing Codex provider; select the model with /model.\n");
	process.stdout.write("Codex subagents use the Codex CLI's separate login: codex login. No provider API key is required for either subscription path.\n");
	process.stdout.write("Antigravity subagents use the local agy session; launch agy interactively once for first-time sign-in. Pi subagents reuse Pi's native provider authentication.\n");
}

function loadConfigurationEnvironment() {
	const credentials = parseCredentialFile(paths.credentialsPath);
	for (const [name, value] of Object.entries(credentials)) {
		if (process.env[name] === undefined) process.env[name] = value;
	}
}

export function takeResearchOptions(argv, config) {
	const args = [...argv];
	let sessionMode;
	let fullAccess = process.platform === "win32" ? process.env.RESEARCH_PI_FULL_ACCESS === "1" : process.env.RESEARCH_PI_FULL_ACCESS !== "0";
	for (let index = 0; index < args.length;) {
		if (args[index] === "--full-access" || args[index] === "--no-full-access") {
			fullAccess = args[index] === "--full-access";
			args.splice(index, 1);
		} else index++;
	}
	const analysisIndex = args.indexOf("--analysis");
	if (analysisIndex >= 0) {
		sessionMode = "analysis";
		args.splice(analysisIndex, 1);
		fullAccess = false;
	}
	let workspace = process.env.PI_RESEARCH_WORKSPACE ?? process.cwd();
	const index = args.indexOf("--workspace");
	if (index >= 0) {
		if (!args[index + 1]) throw new Error("Usage: pi --workspace <project-directory> [pi options...]");
		workspace = args[index + 1];
		args.splice(index, 2);
	}
	return { workspace: resolve(workspace), args, config, sessionMode, fullAccess };
}

function applyConfigurationEnvironment(config) {
	for (const [name, value] of Object.entries(researchPiEnvironment(config))) {
		if (process.env[name] === undefined) process.env[name] = value;
	}
	process.env.RESEARCH_PI_CONFIG_FILE = paths.configPath;
}

function expandUserPath(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return join(homedir(), path.slice(2));
	return resolve(path);
}

async function configCommand(argv) {
	const action = argv[0] ?? "show";
	const readOnly = action === "path" || action === "show" || action === "themes" || (action === "web" && argv[1] === undefined);
	const config = readOnly ? readConfigReadOnly() : prepareConfig();
	loadConfigurationEnvironment();
	if (action === "path") {
		process.stdout.write(`${paths.configPath}\n`);
		return;
	}
	if (action === "show") {
		process.stdout.write(`${researchPiConfigSummary(config, paths.configPath)}\n\n${JSON.stringify(config, null, 2)}\n`);
		return;
	}
	if (action === "themes") {
		const active = config.pi.settings.theme;
		for (const theme of RESEARCH_PI_THEME_CHOICES) {
			process.stdout.write(`${theme.name === active ? "*" : " "} ${theme.name}\t${theme.label}\t${theme.description}\n`);
		}
		return;
	}
	if (action === "web") {
		const mode = argv[1];
		if (mode === undefined) { process.stdout.write(JSON.stringify(config.ui.web, null, 2) + "\n"); return; }
		if (!["off", "local", "tailscale"].includes(mode)) throw new Error("Usage: pi config web [off|local|tailscale]");
		writeResearchPiConfig(paths.configPath, { ...config, ui: { ...config.ui, web: { ...config.ui.web, mode } } });
		process.stdout.write("Web Hub auto-launch default: " + mode + ". Applies when starting pi; --no-web skips Web Hub for one launch.\n");
		return;
	}
	if (action === "context") {
		const [id, value] = argv.slice(1);
		const split = id?.indexOf("/") ?? -1;
		if (split < 1 || split === id.length - 1 || value === undefined || argv.length !== 3) throw new Error("Usage: pi config context <provider/model> <tokens|872k|1m|inherit>");
		const { parseContextWindow, setModelContextWindow } = await import("../.pi/lib/model-context.mjs");
		const tokens = parseContextWindow(value);
		await setModelContextWindow(paths.agentDir, id.slice(0, split), id.slice(split + 1), tokens);
		process.stdout.write(`${id}: context ${tokens ?? "catalog default"}. Saved in native models.json; refresh /model or start a new Pi to apply.\n`);
		return;
	}
	if (action === "theme") {
		const name = argv[1];
		if (!name || !RESEARCH_PI_THEME_CHOICES.some((theme) => theme.name === name)) {
			throw new Error(`Usage: pi config theme <${RESEARCH_PI_THEME_CHOICES.map((theme) => theme.name).join("|")}>`);
		}
		const next = writeResearchPiConfig(paths.configPath, {
			...config,
			pi: { ...config.pi, settings: { ...config.pi.settings, theme: name } },
		});
		writeResearchPiAgentConfig(paths.agentDir, next, { coreVersion, environment: process.env });
		process.stdout.write(`${researchPiConfigSummary(next, paths.configPath)}\n`);
		return;
	}
	throw new Error("Usage: pi config [show|path|themes|theme <name>|web [off|local|tailscale]|context <provider/model> <tokens|inherit>]");
}

async function readStandardInput() {
	let text = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) text += chunk;
	return text;
}

async function analysisCommand(argv) {
	const action = argv[0] ?? "context";
	const workspace = resolve(process.env.PI_RESEARCH_WORKSPACE ?? process.cwd());
	if (action === "context" || action === "view") {
		process.stdout.write(`${await readCodexAnalysisContext(workspace)}\n`);
		return;
	}
	if (action === "send") {
		const inline = argv.slice(1).join(" ").trim();
		const input = inline || (process.stdin.isTTY ? "" : await readStandardInput());
		if (!input) {
			throw new Error(`Usage: pi analysis send <message>, or pipe a handoff of at most ${CODEX_ANALYSIS_HANDOFF_MAX_CHARS} characters to pi analysis send`);
		}
		const message = await queueCodexAnalysisHandoff(workspace, input);
		process.stdout.write(`${message.id} queued for the Research Pi Leader; no transcript or Project State was written.\n`);
		return;
	}
	throw new Error("Usage: pi analysis [context|send <message>]");
}

export function usesResidentRuntime(argv) {
	const directMode = argv.some(arg => ["--mode", "--print", "-p", "--version", "--help", "-h"].includes(arg) || arg.startsWith("--mode="));
	const noResident = argv.includes("--no-resident-runtime");
	if (noResident && argv.includes("--resident-runtime")) throw new Error("Choose --resident-runtime or --no-resident-runtime");
	return process.platform !== "win32" && !directMode && !noResident;
}

export function restartSessionArgs(args, sessionId, { emptyUnpersistedSession = false } = {}) {
	const selectsSession = args.some(arg => ["--session", "--session-id", "--resume", "-r", "--continue", "-c", "--fork", "--no-session"].includes(arg));
	return selectsSession || emptyUnpersistedSession ? [...args] : [...args, ...(sessionId ? ["--session", sessionId] : ["--continue"])];
}

async function spawnCore(argv, { background = false, preparedConfig } = {}) {
	const nativeRuntime = usesResidentRuntime(argv);
	const directMode = argv.some(arg => ["--mode", "--print", "-p", "--version", "--help", "-h"].includes(arg) || arg.startsWith("--mode="));
	argv = argv.filter(arg => !["--resident-runtime", "--no-resident-runtime"].includes(arg));
	const preInformational = argv.some((arg) => ["--version", "--help", "-h"].includes(arg));
	const baseConfig = preparedConfig ?? (preInformational ? readConfigReadOnly() : prepareConfig());
	const web = parseWebOptions(argv, process.platform === "win32" ? { ...baseConfig.ui.web, mode: "off" } : baseConfig.ui.web, { interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) });
	const { workspace, args: userArgs, config, sessionMode, fullAccess } = takeResearchOptions(web.args, baseConfig);
	if (web.enabled && userArgs.some((arg) => ["--mode", "--print", "-p"].includes(arg) || arg.startsWith("--mode="))) throw new Error("--web requires interactive TUI mode");
	if (background && !nativeRuntime) throw new Error("Background launch requires resident Runtime mode");
	if (!existsSync(workspace)) throw new Error(`Research workspace does not exist: ${workspace}`);
	loadConfigurationEnvironment();
	applyConfigurationEnvironment(config);
	const informational = userArgs.some((arg) => ["--version", "--help", "-h"].includes(arg));
	const deepSeekSearchEnabled = informational ? false : researchPiDeepSeekSearchEnabled(config, process.env);
	const coreCli = join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
	if (!existsSync(coreCli)) throw new Error(`Pinned Pi core is missing: ${coreCli}`);
	const providerPaths = providerExtensionPaths(config);
	if (!informational) {
		prepareAntigravityAcpProvider(join(paths.agentDir, "npm", "node_modules", "pi-antigravity-acp-provider"));
		for (const entry of providerPaths) {
			if (entry.endsWith("/pi-antigravity-acp-provider/extensions/index.ts")) {
				prepareAntigravityAcpProvider(dirname(dirname(entry)));
			}
		}
	}

	process.env.PI_CODING_AGENT_DIR = paths.agentDir;
	process.env.RESEARCH_PI_CONFIG_DIR = paths.configRoot;
	process.env.RESEARCH_PI_STATE_DIR = paths.stateRoot;
	process.env.RESEARCH_PI_SESSION_DIR = paths.sessionDir;
	process.env.RESEARCH_PI_HARNESS_ROOT = packageRoot;
	process.env.RESEARCH_PI_CORE_CLI = coreCli;
	process.env.RESEARCH_PI_INITIAL_SESSION_MODE = sessionMode === "analysis" ? "analysis" : "project";
	process.env.RESEARCH_PI_FULL_ACCESS = fullAccess ? "1" : "0";
	if (process.env.RESEARCH_PI_TRACE === "1") process.env.PI_TRACE_DIR = paths.traceDir;

	// Extensions from settings packages stay enabled so installed providers (e.g. pi-antigravity-acp-provider) load.
	const args = ["--no-skills", "--no-themes"];
	if (process.platform === "win32" && !informational) { await windowsPowerShell(); args.push("--exclude-tools", "bash"); }
	// A shared, resizable terminal needs an application-owned scroll viewport.
	if (web.enabled && !userArgs.includes("--tui-mode")) args.push("--tui-mode", "fullscreen");
	const skillPaths = [
		join(packageRoot, ".pi", "skills", "research-briefing"),
		join(packageRoot, ".pi", "skills", "research-paper-writing"),
		join(packageRoot, ".pi", "skills", "research-project-management"),
		join(packageRoot, ".pi", "skills", "experiment-systems-optimization"),
		join(packageRoot, ".pi", "skills", "research-html"),
		...config.resources.skills.map((configuredPath) => expandUserPath(configuredPath)),
	];
	for (const skill of new Set(skillPaths)) {
		if (existsSync(join(skill, "SKILL.md"))) args.push("--skill", skill);
	}
	args.push(
		"--theme", join(packageRoot, ".pi", "themes"),
		"--session-dir", paths.sessionDir,
		...(existsSync(join(process.cwd(), ".companion-root"))
			? []
			: ["--append-system-prompt", join(packageRoot, ".pi", "APPEND_SYSTEM.md")]),
	);
	for (const extension of researchPiExtensions(packageRoot, {
		web: web.enabled || nativeRuntime,
		search: deepSeekSearchEnabled,
		anchor: process.env.RESEARCH_PI_DEEPSEEK_ANCHOR === "1" || userArgs.some((arg) => arg === "--v4-pro-anchor" || arg.startsWith("--v4-pro-anchor=")),
		trace: process.env.RESEARCH_PI_TRACE === "1",
	})) args.push("--extension", extension);
	for (const extension of providerPaths) args.push("--extension", extension);
	args.push(...userArgs);

	if (!informational && !nativeRuntime && web.enabled) {
		throw new Error("Web Hub requires resident Runtime mode; remove --no-resident-runtime or pass --no-web");
	}
	if (process.platform !== "win32" && !informational && !nativeRuntime && !directMode) {
		const { findNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
		if (await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis")) throw new Error("A Runtime already owns this workspace; use pi to attach or pi stop before standalone mode");
	}
	if (!informational && nativeRuntime) {
		if (userArgs.some(arg => ["--mode", "--print", "-p"].includes(arg) || arg.startsWith("--mode="))) throw new Error("Resident native presentation supports interactive mode; print/RPC require a separate invocation without an active native Host");
		const { launchNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
		const record = await launchNativeRuntime({
			stateRoot: paths.stateRoot,
			agentDir: paths.agentDir,
			sessionDir: paths.sessionDir,
			cwd: workspace,
			args,
			packageRoot,
			env: process.env,
			background: true,
			analysis: sessionMode === "analysis",
			hasSessionOptions: userArgs.length > 0 || argv.some(arg => ["--full-access", "--no-full-access"].includes(arg)),
		});
		if (web.enabled) {
			try {
				const { ensureWebHub } = await import("../web/ui-cli.mjs");
				const hub = await ensureWebHub({
					stateRoot: paths.stateRoot,
					installRoot: packageRoot,
					port: web.port > 0 ? web.port : 8174,
					tailscale: web.tailscale,
					httpsPort: web.httpsPort,
					autoHttpsPort: web.autoHttpsPort,
					preferExisting: true,
					quiet: true,
				});
				if (hub?.state?.localUrl) {
					process.stderr.write(`Research Pi Web Hub: ${hub.state.localUrl}\n`);
					if (hub.tailscaleAccessUrl) {
						process.stderr.write(`Research Pi Tailscale Web: ${hub.tailscaleAccessUrl}\n`);
					}
				}
			} catch (error) {
				process.stderr.write(`Research Pi Web Hub unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
			}
		}
		if (!background) {
			const { attachResidentTerminal } = await import("../.pi/lib/web-terminal.mjs");
			await attachResidentTerminal(record);
		}
		return record;
	}

	await new Promise((resolveRun, rejectRun) => {
		const child = spawn(process.execPath, [coreCli, ...args], {
			cwd: workspace,
			env: process.env,
			stdio: "inherit",
		});
		child.on("error", rejectRun);
		child.on("exit", (code, signal) => {
			if (signal) return rejectRun(new Error(`Pi terminated by ${signal}`));
			process.exitCode = code ?? 1;
			resolveRun();
		});
	});
}

async function psCommand(argv) {
	const jsonOutput = argv.includes("--json");
	const { listNativeRuntimes } = await import("../.pi/lib/native-runtime-launcher.mjs");
	const { isPidAlive, persistentUiToken, readUiState } = await import("../web/ui-auth.mjs");
	const hosts = await listNativeRuntimes(paths.stateRoot);
	const uiState = await readUiState(paths.stateRoot);
	const webRunning = Boolean(uiState && isPidAlive(uiState.pid));
	const tailscaleAccessUrl =
		webRunning && uiState.tailscaleUrl
			? `${uiState.tailscaleUrl}/#token=${await persistentUiToken(paths.stateRoot).catch(() => "")}`
			: null;
	const payload = {
		webHub: webRunning
			? { pid: uiState.pid, mode: uiState.mode, localUrl: uiState.localUrl, tailscaleAccessUrl }
			: null,
		hosts: hosts.map((h) => ({
			id: h.id,
			pid: h.pid,
			cwd: h.cwd,
			ready: Boolean(h.state?.ready),
			idle: Boolean(h.state?.idle),
			unavailable: Boolean(h.state?.unavailable),
			sessionId: h.state?.sessionId ?? null,
			model: h.state?.model ?? null,
		})),
	};
	if (jsonOutput) {
		process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
		return;
	}
	process.stdout.write(
		webRunning
			? `Web Hub: running (${uiState.mode}, PID ${uiState.pid}) · ${uiState.localUrl}\n`
			: "Web Hub: stopped (run 'pi web start' to start)\n",
	);
	if (!hosts.length) {
		process.stdout.write("Runtime Hosts: none running\n");
		return;
	}
	process.stdout.write(`Runtime Hosts (${hosts.length}):\n`);
	for (const h of hosts) {
		const stateTag = h.state?.unavailable
			? "unavailable"
			: !h.state?.ready
				? "starting"
				: h.state.idle
					? "idle"
					: "running";
		const modelTag = h.state?.model?.id ? ` · ${h.state.model.id}` : "";
		process.stdout.write(`  PID ${h.pid}\t${stateTag}\t${h.cwd}${modelTag}\n`);
	}
}

async function statusCommand(argv) {
	const jsonOutput = argv.includes("--json");
	const filtered = argv.filter((a) => a !== "--json");
	const { workspace, sessionMode } = takeResearchOptions(filtered, readConfigReadOnly());
	const { findNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
	const { isPidAlive, persistentUiToken, readUiState } = await import("../web/ui-auth.mjs");
	const host = await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis");
	const uiState = await readUiState(paths.stateRoot);
	const webRunning = Boolean(uiState && isPidAlive(uiState.pid));
	const tailscaleAccessUrl =
		webRunning && uiState.tailscaleUrl
			? `${uiState.tailscaleUrl}/#token=${await persistentUiToken(paths.stateRoot).catch(() => "")}`
			: null;
	if (jsonOutput) {
		process.stdout.write(
			JSON.stringify(
				{
					workspace,
					host: host ? { pid: host.pid, cwd: host.cwd, state: host.state } : null,
					webHub: webRunning
						? { pid: uiState.pid, mode: uiState.mode, localUrl: uiState.localUrl, tailscaleAccessUrl }
						: null,
				},
				null,
				2,
			) + "\n",
		);
		return;
	}
	if (host) {
		const stateTag = host.state?.ready ? (host.state.idle ? "idle" : "running") : "starting";
		process.stdout.write(`Runtime Host: ${stateTag} (PID ${host.pid}) · ${host.cwd}\n`);
	} else {
		process.stdout.write(`Runtime Host: stopped · ${workspace}\n`);
	}
	process.stdout.write(
		webRunning
			? `Web Hub: running (${uiState.mode}, PID ${uiState.pid}) · ${uiState.localUrl}\n`
			: "Web Hub: stopped\n",
	);
	if (tailscaleAccessUrl) process.stdout.write(`Tailscale URL: ${tailscaleAccessUrl}\n`);
}

async function openCommand(argv) {
	const tailscale = argv.includes("--tailscale");
	const noBrowser = argv.includes("--no-browser");
	const cleaned = argv.filter((a) => !["--tailscale", "--no-browser"].includes(a));
	const config = prepareConfig();
	const record = await spawnCore([...cleaned, "--no-web"], { background: true, preparedConfig: config });
	const { ensureWebHub } = await import("../web/ui-cli.mjs");
	const hub = await ensureWebHub({
		stateRoot: paths.stateRoot,
		installRoot: packageRoot,
		port: config.ui.web.port > 0 ? config.ui.web.port : 8174,
		tailscale: tailscale || config.ui.web.mode === "tailscale",
		httpsPort: config.ui.web.httpsPort > 0 ? config.ui.web.httpsPort : 8443,
		autoHttpsPort: true,
		preferExisting: true,
		quiet: true,
		open: !noBrowser,
	});
	process.stdout.write(`Runtime Host: running (PID ${record.pid}) · ${record.cwd}\n`);
	process.stdout.write(`Web Hub: ${hub.state.localUrl}\n`);
	if (hub.tailscaleAccessUrl) process.stdout.write(`Tailscale URL: ${hub.tailscaleAccessUrl}\n`);
}

async function stopOrRestartHosts(mode, argv) {
	const all = argv.includes("--all");
	const rawArgs = argv.filter((a) => !["--background", "--all"].includes(a));
	const { findNativeRuntime, listNativeRuntimes, stopNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
	if (all) {
		if (rawArgs.includes("--workspace")) throw new Error("Choose either --all or --workspace");
		const hosts = await listNativeRuntimes(paths.stateRoot);
		if (!hosts.length) {
			process.stdout.write("No Runtime Hosts running\n");
			return;
		}
		for (const host of hosts) {
			const sessionId = host.state?.sessionId;
			const emptyUnpersisted = host.state?.emptyUnpersistedSession === true;
			await stopNativeRuntime(host);
			if (mode === "stop") {
				process.stdout.write(`Stopped Research Pi for ${host.cwd}\n`);
			} else {
				const hostFlags = [...rawArgs, ...(host.id.endsWith("-analysis") ? ["--analysis"] : [])];
				await spawnCore(
					restartSessionArgs(["--workspace", host.cwd, "--no-web", ...hostFlags], sessionId, { emptyUnpersistedSession: emptyUnpersisted }),
					{ background: true },
				);
				process.stdout.write(`Restarted Research Pi for ${host.cwd}\n`);
			}
		}
		return;
	}
	if (mode === "restart" && !usesResidentRuntime(rawArgs)) {
		throw new Error("pi restart requires resident interactive mode; use pi stop followed by a standalone invocation instead");
	}
	const { workspace, sessionMode } = takeResearchOptions(rawArgs, readConfigReadOnly());
	const record = await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis");
	const sessionId = record?.state?.sessionId;
	if (record) await stopNativeRuntime(record);
	else {
		const { findResidentWeb, stopResidentWeb } = await import("../.pi/lib/web-resident.mjs");
		const legacy = await findResidentWeb(paths.stateRoot, workspace);
		if (legacy) await stopResidentWeb(legacy);
	}
	if (mode === "stop") {
		process.stdout.write(`Stopped Research Pi for ${workspace}\n`);
		return;
	}
	return spawnCore(
		restartSessionArgs(rawArgs, sessionId, { emptyUnpersistedSession: record?.state?.emptyUnpersistedSession === true }),
		{ background: argv.includes("--background") || !(process.stdin.isTTY && process.stdout.isTTY) },
	);
}

async function branchCommand(argv) {
	const { runResearchBranchCommand, formatResearchBranchCommand } = await import("../.pi/lib/research-branch-cli.mjs");
	process.stdout.write(formatResearchBranchCommand(await runResearchBranchCommand(argv, { stateRoot: paths.stateRoot })));
}

async function main() {
	process.umask(0o077);
	const argv = process.argv.slice(2);
	if (process.platform === "win32") nativeWindowsMode(argv);
	if (argv[0] === "restart" || argv[0] === "stop") {
		return await stopOrRestartHosts(argv[0], argv.slice(1));
	}
	if (argv[0] === "open") return await openCommand(argv.slice(1));
	if (argv[0] === "ps") return await psCommand(argv.slice(1));
	if (argv[0] === "status") return await statusCommand(argv.slice(1));
	if (argv[0] === "companion") {
		// Independent of the project Host, its session history and its Leader lease.
		loadConfigurationEnvironment();
		applyConfigurationEnvironment(readConfigReadOnly());
		process.env.PI_CODING_AGENT_DIR = paths.agentDir;
		const { runCompanion } = await import("../.pi/lib/companion-cli.mjs");
		return runCompanion(paths, argv.slice(1));
	}
	if (argv[0] === "mcp") {
		const { serveResearchMcp } = await import("../.pi/lib/research-mcp-server.mjs");
		return serveResearchMcp(packageJson.version);
	}
	if (argv[0] === "branch") return await branchCommand(argv.slice(1));
	if (argv[0] === "web") {
		const { runWebCommand } = await import("../web/ui-cli.mjs");
		return await runWebCommand(argv.slice(1), {
			stateRoot: paths.stateRoot,
			installRoot: packageRoot,
			webDefaults: readConfigReadOnly().ui.web,
		});
	}
	if (argv[0] === "watch") {
		const { runSubagentWatch } = await import("../.pi/lib/subagent-watch-ui.mjs");
		return await runSubagentWatch(argv.slice(1), paths);
	}
	if (argv[0] === "setup") {
		if (process.platform === "win32") await windowsPowerShell();
		return setup();
	}
	if (argv[0] === "config") return configCommand(argv.slice(1));
	if (argv[0] === "runtime") {
		const action = argv[1] ?? "status";
		const rest = argv.slice(2);
		if (action === "ls") return await psCommand(rest);
		if (action === "start") return spawnCore([...rest, "--no-web", "--resident-runtime"], { background: true });
		if (action === "stop" || action === "restart") return await stopOrRestartHosts(action, rest);
		if (action === "status") return await statusCommand(rest);
		if (action === "attach") {
			const { workspace, sessionMode } = takeResearchOptions(rest, readConfigReadOnly());
			const { findNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
			const { attachResidentTerminal } = await import("../.pi/lib/web-terminal.mjs");
			const record = await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis");
			if (!record) { process.stdout.write("No Runtime Host running\n"); return; }
			return await attachResidentTerminal(record);
		}
		throw new Error("Usage: pi runtime [ls|start|attach|status|restart|stop] [--workspace <path>] [--all]");
	}
	if (argv[0] === "analysis") return analysisCommand(argv.slice(1));
	if (argv[0] === "paths") {
		process.stdout.write(`${JSON.stringify(paths, null, 2)}\n`);
		return;
	}
	if (argv[0] === "doctor") {
		if (process.platform === "win32") await windowsPowerShell();
		const config = readConfigReadOnly();
		loadConfigurationEnvironment();
		applyConfigurationEnvironment(config);
		const { workspace } = takeResearchOptions(argv.slice(1), config);
		const result = await runBoundaryDoctorProcess({ cwd: workspace, environment: process.env });
		process.stdout.write(`${formatBoundaryDoctor(result)}\n`);
		if (!result.ok) process.exitCode = 1;
		return;
	}
	await spawnCore(argv);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => {
	process.stderr.write(`Research Pi: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
