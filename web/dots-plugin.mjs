import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function readBundledSkill(packageRoot = REPO_ROOT) {
	try {
		return readFileSync(join(packageRoot, "integrations/dots/skills/research-pi/SKILL.md"), "utf8");
	} catch {
		return "";
	}
}

function serverConfig(install, root) {
	return {
		type: "stdio",
		command: process.execPath,
		args: [join(install, "bin", "pi.mjs"), "companion", "mcp"],
		env: {
			RESEARCH_PI_DEV_MODE: root === join(install, ".pi") ? "1" : "0",
			RESEARCH_PI_STATE_DIR: root,
		},
	};
}

export const COMPANION_MCP_TOOL_NAMES = [
	"twin_overview",
	"twin_search",
	"twin_read_doc",
	"twin_patch_doc",
	"twin_write_doc",
	"twin_delete_note",
	"twin_signal",
	"twin_pending_signals",
	"twin_cards",
	"twin_routines",
	"twin_settings",
	"twin_history",
	"project_pulse",
	"project_inspect",
	"project_consult",
];

export function dotsGuide(install, root) {
	const config = serverConfig(install, root);
	const quote = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
	const command = [
		...Object.entries(config.env).map(([k, v]) => `${k}=${quote(v)}`),
		quote(config.command),
		quote(config.args[0]),
		"companion",
	].join(" ");
	return {
		command,
		instruction: `Use Research Pi on my connected computer as the V4 Personal Digital Twin Vault. Start by calling twin_overview to read MIND.md, THREADS.md, indexed note summaries, Action Cards, routines, and settings. Search notes before creating or updating anything via twin_search (local SQLite trigram FTS5). For live project facts, use project_pulse, project_inspect, or project_consult. If plugin tools are unavailable, run:
${command} overview
${command} search "<query>"
Form your own independent judgment first, apply Gentner structure mapping with explicit mismatches, and respect the LDPC extrinsic information principle (repeated LLM summaries never count as independent evidence). Capture my own statements with twin_signal(proposer="user", quote="...") and model ideas with twin_signal(proposer="model"). Propose MIND.md updates or Leader interventions via twin_cards(action="create") unless I explicitly instruct direct edits.
Always reply in the language the user writes in. Do not start experiments or message project Leaders unless explicitly approved.`,
		followUp: `Run a scheduled Dream / Patrol consolidation against Research Pi on my connected computer. First inspect pending signals and cards with twin_pending_signals() and twin_cards(action="list").
When high-tension signals accumulate or routines are due, run twin_search + twin_patch_doc / twin_write_doc (never directly mutating MIND.md in background — create a mind_proposal Action Card via twin_cards instead). Respect project scope modes (full | read_only | excluded) from twin_settings(action="get").
Only surface proactive briefings or proposals when evidence could change a near-term decision, expose a blind spot/staleness, or make a paused spark testable.`,
		config: { mcpServers: { "research-pi": config } },
	};
}

export function buildDotsPluginManifest(origin, { packageRoot = REPO_ROOT } = {}) {
	return {
		schema: "research-pi.dots-plugin.v3",
		name: "research-pi",
		version: "0.3.0",
		title: "Research Pi Digital Twin",
		description: "Personal Digital Twin Vault (MIND.md, THREADS.md, SQLite-indexed notes), Action Cards, configurable Dream routines, and cross-project inspection via stdio MCP.",
		mcp: {
			serverName: "research-pi",
			transport: "stdio",
			command: process.execPath,
			args: [join(packageRoot, ".pi", "lib", "companion-mcp.mjs")],
			cwd: packageRoot,
		},
		tools: [...COMPANION_MCP_TOOL_NAMES],
		webHubUrl: origin,
		twinUiUrl: `${origin}/?companion=1`,
		skillPath: "integrations/dots/skills/research-pi/SKILL.md",
	};
}

export function renderDotsPluginHelp(origin, { packageRoot = REPO_ROOT } = {}) {
	const manifest = buildDotsPluginManifest(origin, { packageRoot });
	return [
		"# Research Pi V4 — Dots / Claude Code / Codex MCP Integration",
		"",
		"Register the Research Pi Digital Twin MCP server via stdio (15 symmetric tools):",
		"",
		"```json",
		JSON.stringify({
			mcpServers: {
				"research-pi": {
					command: manifest.mcp.command,
					args: manifest.mcp.args,
					cwd: manifest.mcp.cwd,
				},
			},
		}, null, 2),
		"```",
		"",
		`Web Vault UI: ${manifest.twinUiUrl}`,
		"",
		readBundledSkill(packageRoot),
	].join("\n");
}

export async function buildDotsPlugin(install, root) {
	const dir = await mkdtemp(join(tmpdir(), "research-pi-plugin-"));
	try {
		const repository = "https://github.com/RosMarinas/Research-Pi";
		const metadata = {
			name: "research-pi-companion",
			version: "0.3.0",
			description: "V4 Personal Digital Twin Vault: cross-project research abstractions, Action Cards, SQLite FTS5 search, and configurable Dream routines.",
			author: { name: "RosMarinas" },
			homepage: repository,
			repository,
			license: "MIT",
			keywords: ["research", "experiments", "memory", "digital-twin"],
		};
		const presentation = {
			displayName: "Research Pi Digital Twin",
			shortDescription: "Cross-project cognitive vault & research twin",
			longDescription: "Search and curate your Git-backed MIND.md, THREADS.md, and YAML+Markdown research notes, inspect live sibling projects, review Action Cards, and configure Dream routines.",
			developerName: metadata.author.name,
			category: "Productivity",
			capabilities: ["Read", "Write"],
			logo: "./assets/icon.svg",
			composerIcon: "./assets/icon.svg",
			defaultPrompt: [
				"Run a read-only check using twin_overview, twin_pending_signals, and twin_cards(action='list') and report open Action Cards, pending signals, and indexed note counts without modifying memory.",
			],
		};
		const schema = "https://agent-plugins.org/schemas/1.0.0/";
		const server = serverConfig(install, root);
		// Portable commands must be bare or plugin-relative. Desktop PATH may omit Homebrew's Node.
		const local = { ...server, command: "env", args: [server.command, ...server.args] };
		const files = {
			"plugin.json": {
				$schema: `${schema}plugin.schema.json`,
				...metadata,
				extensions: { "com.openai": { interface: presentation } },
			},
			"mcp.json": { $schema: `${schema}mcp.schema.json`, mcpServers: { "research-pi": local } },
			".codex-plugin/plugin.json": {
				...metadata,
				interface: presentation,
				mcpServers: "./.mcp.json",
				skills: "./skills/",
			},
			".mcp.json": { mcpServers: { "research-pi": server } },
		};
		const stage = join(dir, metadata.name);
		const skill = "skills/research-pi/SKILL.md";
		for (const folder of [".codex-plugin", "skills/research-pi", "assets"]) {
			await mkdir(join(stage, folder), { recursive: true });
		}
		for (const [file, contents] of Object.entries(files)) {
			await writeFile(join(stage, file), JSON.stringify(contents, null, 2));
		}
		await copyFile(join(install, "integrations/dots", skill), join(stage, skill));
		await copyFile(join(install, "web/icon.svg"), join(stage, "assets/icon.svg"));
		await run("zip", ["-q", "-X", join(dir, "plugin.zip"), ...Object.keys(files), skill, "assets/icon.svg"], { cwd: stage });
		return await readFile(join(dir, "plugin.zip"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
