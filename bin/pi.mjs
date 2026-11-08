#!/usr/bin/env node
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBoundaryDoctor, runBoundaryDoctor } from "../.pi/lib/boundary-doctor.mjs";
import {
	ensureResearchPiConfig,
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
import { researchPiExtensions } from "../.pi/lib/research-extensions.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const paths = resolveResearchPiPaths({ harnessRoot: packageRoot });
const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const coreVersion = String(packageJson.dependencies?.["@earendil-works/pi-coding-agent"] ?? "").replace(/^[^0-9]*/, "");

// Conversations, traces, memory indexes, and capability receipts are private
// even in development mode. The child Pi process inherits this umask.
process.umask(0o077);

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
		mkdirSync(path, { recursive: true, mode: 0o700 });
		chmodSync(path, 0o700);
	}
	writeResearchPiAgentConfig(paths.agentDir, config, { coreVersion });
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

function takeResearchOptions(argv, config) {
	const args = [...argv];
	let sessionMode;
	let fullAccess = process.env.RESEARCH_PI_FULL_ACCESS === "1";
	const fullAccessIndex = args.indexOf("--full-access");
	if (fullAccessIndex >= 0) {
		fullAccess = true;
		args.splice(fullAccessIndex, 1);
	}
	const analysisIndex = args.indexOf("--analysis");
	if (analysisIndex >= 0) {
		sessionMode = "analysis";
		args.splice(analysisIndex, 1);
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
	const config = prepareConfig();
	loadConfigurationEnvironment();
	const action = argv[0] ?? "show";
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
		process.stdout.write("Web default: " + mode + ". Applies when starting pi; --no-web disables it for one launch.\n");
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
	for await (const chunk of process.stdin) text += chunk.toString();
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

function restartSessionArgs(args, sessionId, { emptyUnpersistedSession = false } = {}) {
	const selectsSession = args.some(arg => ["--session", "--session-id", "--resume", "-r", "--continue", "-c", "--fork", "--no-session"].includes(arg));
	return selectsSession || emptyUnpersistedSession ? [...args] : [...args, ...(sessionId ? ["--session", sessionId] : ["--continue"])];
}

async function spawnCore(argv, { background = false } = {}) {
	let nativeRuntime = argv.includes("--resident-runtime");
	argv = argv.filter(arg => arg !== "--resident-runtime");
	const baseConfig = prepareConfig();
	if (background && baseConfig.ui.web.mode === "off" && !argv.includes("--no-web") && !argv.includes("--web-tailscale") && !argv.includes("--web")) argv = [...argv, "--web"];
	const web = parseWebOptions(argv, baseConfig.ui.web, { interactive: background || Boolean(process.stdin.isTTY && process.stdout.isTTY) });
	const { workspace, args: userArgs, config, sessionMode, fullAccess } = takeResearchOptions(web.args, baseConfig);
	if (web.enabled && userArgs.some((arg) => ["--mode", "--print", "-p"].includes(arg) || arg.startsWith("--mode="))) throw new Error("--web requires interactive TUI mode");
	if (background && !web.enabled && !nativeRuntime) throw new Error("Background launch requires a resident Runtime or Web mode");
	writeResearchPiAgentConfig(paths.agentDir, config, { coreVersion });
	if (!existsSync(workspace)) throw new Error(`Research workspace does not exist: ${workspace}`);
	loadConfigurationEnvironment();
	applyConfigurationEnvironment(config);
	writeResearchPiAgentConfig(paths.agentDir, config, { coreVersion, environment: process.env });
	const informational = userArgs.some((arg) => ["--version", "--help", "-h"].includes(arg));
	const deepSeekSearchEnabled = informational ? false : researchPiDeepSeekSearchEnabled(config, process.env);
	const coreCli = join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
	if (!existsSync(coreCli)) throw new Error(`Pinned Pi core is missing: ${coreCli}`);

	process.env.PI_CODING_AGENT_DIR = paths.agentDir;
	process.env.RESEARCH_PI_CONFIG_DIR = paths.configRoot;
	process.env.RESEARCH_PI_STATE_DIR = paths.stateRoot;
	process.env.RESEARCH_PI_SESSION_DIR = paths.sessionDir;
	process.env.RESEARCH_PI_HARNESS_ROOT = packageRoot;
	process.env.RESEARCH_PI_CORE_CLI = coreCli;
	if (sessionMode === "analysis") process.env.RESEARCH_PI_INITIAL_SESSION_MODE = "analysis";
	if (fullAccess) process.env.RESEARCH_PI_FULL_ACCESS = "1";
	if (process.env.RESEARCH_PI_TRACE === "1") process.env.PI_TRACE_DIR = paths.traceDir;

	const args = ["--no-skills", "--no-extensions", "--no-themes"];
	// A shared, resizable terminal needs an application-owned scroll viewport.
	if (web.enabled && !userArgs.includes("--tui-mode")) args.push("--tui-mode", "fullscreen");
	const skillPaths = [
		join(packageRoot, ".pi", "skills", "research-briefing"),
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
		"--append-system-prompt", join(packageRoot, ".pi", "APPEND_SYSTEM.md"),
	);
	for (const extension of researchPiExtensions(packageRoot, {
		web: web.enabled || nativeRuntime,
		search: deepSeekSearchEnabled,
		anchor: process.env.RESEARCH_PI_DEEPSEEK_ANCHOR === "1" || userArgs.some((arg) => arg === "--v4-pro-anchor" || arg.startsWith("--v4-pro-anchor=")),
		trace: process.env.RESEARCH_PI_TRACE === "1",
	})) args.push("--extension", extension);
	args.push(...userArgs);

	if (!informational && !nativeRuntime) {
		const { findNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
		if (await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis")) nativeRuntime = true;
	}
	if (!informational && nativeRuntime) {
		if (userArgs.some(arg => ["--mode", "--print", "-p"].includes(arg) || arg.startsWith("--mode="))) throw new Error("Resident native presentation supports interactive mode; print/RPC require a separate invocation without an active native Host");
		const { launchNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
		await launchNativeRuntime({ stateRoot: paths.stateRoot, agentDir: paths.agentDir, sessionDir: paths.sessionDir,
			cwd: workspace, args, packageRoot, env: process.env, web, background,
			analysis: sessionMode === "analysis", hasSessionOptions: userArgs.length > 0 || argv.includes("--full-access") });
		return;
	}
	if (web.enabled && !informational) {
		if (web.persistent || background) {
			if (!background && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("Use pi web start to launch a resident Pi without an interactive terminal");
			const { ensureResidentWeb } = await import("../.pi/lib/web-resident.mjs");
			const record = await ensureResidentWeb({ stateRoot: paths.stateRoot, cwd: workspace, env: process.env, packageRoot,
				executable: process.execPath, args: [coreCli, ...args], options: web,
				hasSessionOptions: userArgs.length > 0 || argv.includes("--analysis") || argv.includes("--full-access") });
			printWebRecord(record);
			if (!background) {
				process.stderr.write("Ctrl+] detaches this terminal; Pi and Web stay running. Use pi web stop to stop the service.\n");
				const { attachResidentTerminal } = await import("../.pi/lib/web-terminal.mjs");
				await attachResidentTerminal(record);
			}
			return;
		}
		const { launchResearchWeb } = await import("../.pi/lib/web-launcher.mjs");
		process.exitCode = await launchResearchWeb({ executable: process.execPath, args: [coreCli, ...args], cwd: workspace, env: process.env, packageRoot, options: web });
		return;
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

function printWebRecord(record) {
	process.stdout.write(`Research Pi Web: ${record.url}\nWorkspace: ${record.state?.cwd ?? record.cwd}\nProcess: ${record.pid}\nState: ${record.state?.ready ? record.state.idle ? "idle" : "running" : "starting"}\n`);
}

async function webCommand(argv) {
	const action = argv[0] ?? "status";
	if (action === "start") return await spawnCore(argv.slice(1), { background: true });
	if (!["status", "stop"].includes(action)) throw new Error("Usage: pi web [start|status|stop] [--workspace <path>]");
	const { workspace, args, sessionMode } = takeResearchOptions(argv.slice(1), {});
	if (args.some((arg) => arg !== "--json")) throw new Error("Usage: pi web [status|stop] [--workspace <path>] [--json]");
	const { findNativeRuntime, stopNativeGateway } = await import("../.pi/lib/native-runtime-launcher.mjs");
	const native = await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis");
	if (native) {
		if (action === "stop") { await stopNativeGateway(native); process.stdout.write("Stopped Web gateway; Native Runtime continues running\n"); }
		else if (args.includes("--json")) process.stdout.write(JSON.stringify(native, null, 2) + "\n");
		else if (native.url) printWebRecord(native);
		else process.stdout.write("Native Runtime is running without a Web gateway\n");
		return;
	}
	const { findResidentWeb, stopResidentWeb } = await import("../.pi/lib/web-resident.mjs");
	const record = await findResidentWeb(paths.stateRoot, workspace);
	if (action === "stop" && record) { await stopResidentWeb(record); process.stdout.write("Stopped resident Pi for " + workspace + "\n"); return; }
	if (args.includes("--json")) process.stdout.write(JSON.stringify(record, null, 2) + "\n");
	else if (record) printWebRecord(record);
	else process.stdout.write("No resident Pi for " + workspace + "\n");
}

async function branchCommand(argv) {
	const args = [...argv];
	let workspace = process.cwd();
	const index = args.indexOf("--workspace");
	if (index >= 0) {
		if (!args[index + 1]) throw new Error("--workspace requires a path");
		workspace = resolve(args[index + 1]); args.splice(index, 2);
	}
	const asJson = args.includes("--json");
	if (asJson) args.splice(args.indexOf("--json"), 1);
	const [action = "list", ...rest] = args;
	if (!["init", "list", "status"].includes(action) || (action !== "init" && rest.length)) {
		throw new Error("Usage: pi branch [init <name>|list|status] [--workspace <path>] [--json]");
	}
	const { createRuntimeResearchBranch, listResearchBranches, readRuntimeSnapshot, resolveResearchRuntime } = await import("../.pi/lib/research-runtime.mjs");
	const options = { runtimeRoot: process.env.RESEARCH_PI_RUNTIME_DIR ?? join(paths.stateRoot, "runtime", "projects") };
	const runtime = action === "init"
		? await createRuntimeResearchBranch(workspace, { ...options, name: rest.join(" ") })
		: await resolveResearchRuntime(workspace, options);
	if (action !== "list") {
		const output = { projectKey: runtime.projectKey, branchId: runtime.branchId, name: runtime.branchName,
			workspace: runtime.workspaceRoot, legacy: runtime.legacy };
		process.stdout.write(asJson ? JSON.stringify(output, null, 2) + "\n"
			: `${output.name ?? "Legacy shared Runtime"} · ${output.branchId ?? output.projectKey}\nWorkspace: ${output.workspace}\n`);
		return;
	}
	const branches = await listResearchBranches(runtime);
	const rows = await Promise.all(branches.map(async branch => {
		const scopeDir = join(runtime.projectDir, "branches", branch.branchId);
		const snapshot = await readRuntimeSnapshot({ ...runtime, ...branch, scopeDir, ledgerPath: join(scopeDir, "events.jsonl") });
		return { ...branch, current: branch.branchId === runtime.branchId, revision: snapshot.revision,
			leaderSessionId: snapshot.attachments.find(item => item.actorId === "research-leader")?.sessionId ?? null,
			activeActions: snapshot.actions.filter(item => ["starting", "running", "input_required", "cancelling", "outcome_unknown"].includes(item.status)).length };
	}));
	process.stdout.write(asJson ? JSON.stringify({ projectKey: runtime.projectKey, legacy: runtime.legacy, branches: rows }, null, 2) + "\n"
		: rows.length ? rows.map(row => `${row.current ? "*" : " "} ${row.name} · ${row.branchId} · revision ${row.revision} · ${row.activeActions} active\n  ${row.workspaceRoot}`).join("\n") + "\n"
			: "No independent research branches are registered. Existing workspaces retain their legacy Runtime.\n");
}

async function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === "restart" || argv[0] === "stop") {
		const args = argv.slice(1).filter(arg => arg !== "--background");
		if (argv[0] === "restart" && args.some(arg => ["--mode", "--print", "-p", "--version", "--help", "-h"].includes(arg) || arg.startsWith("--mode="))) throw new Error("pi restart requires resident interactive mode");
		const { workspace, sessionMode } = takeResearchOptions(args, prepareConfig());
		const { findNativeRuntime, stopNativeRuntime } = await import("../.pi/lib/native-runtime-launcher.mjs");
		const record = await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis");
		const sessionId = record?.state?.sessionId;
		if (record) await stopNativeRuntime(record);
		else {
			const { findResidentWeb, stopResidentWeb } = await import("../.pi/lib/web-resident.mjs");
			const legacy = await findResidentWeb(paths.stateRoot, workspace);
			if (legacy) await stopResidentWeb(legacy);
		}
		if (argv[0] === "stop") { process.stdout.write(`Stopped Research Pi for ${workspace}\n`); return; }
		return spawnCore([...restartSessionArgs(args, sessionId, { emptyUnpersistedSession: record?.state?.emptyUnpersistedSession === true }), "--resident-runtime"], { background: argv.includes("--background") || !(process.stdin.isTTY && process.stdout.isTTY) });
	}
	if (argv[0] === "branch") return await branchCommand(argv.slice(1));
	if (argv[0] === "web") return await webCommand(argv.slice(1));
	if (argv[0] === "watch") {
		const { runSubagentWatch } = await import("../.pi/lib/subagent-watch-ui.mjs");
		return await runSubagentWatch(argv.slice(1), paths);
	}
	if (argv[0] === "setup") return setup();
	if (argv[0] === "config") return configCommand(argv.slice(1));
	if (argv[0] === "native-runtime") {
		const action = argv[1] ?? "status";
		if (action === "start") return spawnCore([...argv.slice(2), "--resident-runtime"], { background: true });
		const { workspace, sessionMode } = takeResearchOptions(argv.slice(2), prepareConfig());
		const { findNativeRuntime, stopNativeGateway } = await import("../.pi/lib/native-runtime-launcher.mjs");
		const { residentRequest, attachResidentTerminal } = await import("../.pi/lib/web-terminal.mjs");
		const record = await findNativeRuntime(paths.stateRoot, workspace, sessionMode === "analysis");
		if (!record) { process.stdout.write("No native Runtime Host running\n"); return; }
		if (action === "stop") { await stopNativeGateway(record); await residentRequest(record, "stop"); }
		else if (action === "web-stop") await stopNativeGateway(record);
		else if (action === "attach") await attachResidentTerminal(record);
		else if (action === "status") process.stdout.write(JSON.stringify({ pid: record.pid, cwd: record.cwd, state: record.state, web: Boolean(record.url) }, null, 2) + "\n");
		else throw new Error("Usage: pi native-runtime [start|attach|status|web-stop|stop]");
		return;
	}
	if (argv[0] === "analysis") return analysisCommand(argv.slice(1));
	if (argv[0] === "paths") {
		process.stdout.write(`${JSON.stringify(paths, null, 2)}\n`);
		return;
	}
	if (argv[0] === "doctor") {
		const config = prepareConfig();
		loadConfigurationEnvironment();
		applyConfigurationEnvironment(config);
		const { workspace } = takeResearchOptions(argv.slice(1), config);
		const result = await runBoundaryDoctor({ cwd: workspace, environment: process.env });
		process.stdout.write(`${formatBoundaryDoctor(result)}\n`);
		if (!result.ok) process.exitCode = 1;
		return;
	}
	await spawnCore(argv);
}

main().catch((error) => {
	process.stderr.write(`Research Pi: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
