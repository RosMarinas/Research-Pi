import { execFile } from "node:child_process";
import { mkdir, mkdtemp, copyFile, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

const run = promisify(execFile);
function serverConfig(install, root) {
  return { type: "stdio", command: process.execPath, args: [join(install, "bin", "pi.mjs"), "companion", "mcp"],
    env: { RESEARCH_PI_DEV_MODE: root === join(install, ".pi") ? "1" : "0", RESEARCH_PI_STATE_DIR: root } };
}

export function dotsGuide(install, root) {
  const config = serverConfig(install, root);
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const command = [...Object.entries(config.env).map(([k,v]) => k + "=" + quote(v)),
    quote(config.command), quote(config.args[0]), "companion"].join(" ");
  return {
    command,
    instruction: `Use Research Pi on my connected computer as the local memory layer. Start by calling twin_core to read PROFILE.md, THREADS.md, the CASEBOOK index, and pending inbox count. When discussing analogies or cross-project structure, call twin_search to retrieve full CASEBOOK examples. For live project facts, use project_pulse, project_recent, or project_consult. If plugin tools are unavailable, run a local task with:
${command} core
${command} pending --peek
Form your own independent judgment first, then apply structure mapping and surface key mismatches or counterexamples. Separate my words, experimental facts, and your inferences. Capture my own statements with twin_capture(proposer="user") and your own ideas with twin_capture(proposer="model"); via CLI, pipe text to:
${command} capture --proposer user
Always reply in the language the user writes in. If the computer is offline, say so clearly instead of guessing. Do not start experiments or message project Leaders unless explicitly asked.`,
    followUp: `Periodically run a heartbeat check and consolidation against Research Pi on my connected computer. First call twin_pending({peek:true}) (or run ${command} pending --peek).
When pendingCount >= 10 or the oldest event is over 2 hours old with no active lease, call twin_pending() to lease a batch, follow the returned instructions and schema, and commit via twin_apply_edits (retry once after fixing any validation error).
You may also check project_pulse and project_recent for meaningful cross-project developments. Only notify me proactively when new evidence could change a near-term research decision, falsify a key assumption, or make a paused idea testable; otherwise consolidate silently. Always reply in the language the user writes in. Do not start experiments, edit project code, or message Leaders unless asked.`,
    config: { mcpServers: { "research-pi": config } },
  };
}

export async function buildDotsPlugin(install, root) {
  const dir = await mkdtemp(join(tmpdir(), "research-pi-plugin-"));
  try {
    const repository = "https://github.com/RosMarinas/Research-Pi";
    const metadata = {
      name: "research-pi-companion", version: "0.1.2",
      description: "Discuss local research, review cross-project hypotheses and capture ideas.",
      author: { name: "RosMarinas" },
      homepage: repository, repository, license: "MIT",
      keywords: ["research", "experiments", "memory"],
    };
    const presentation = {
      displayName: "Research Pi Companion",
      shortDescription: "Cross-project research memory",
      longDescription: "Read experiment records and personal research notes on this computer. Compare hypotheses across projects, capture ideas, and update or revert local research memory.",
      developerName: metadata.author.name,
      category: "Productivity",
      capabilities: ["Read", "Write"],
      logo: "./assets/icon.svg", composerIcon: "./assets/icon.svg",
      defaultPrompt: ["Run a read-only check on the local Research Pi connection and report the Casebook count and pending inbox event count without leasing a batch or writing memory."],
    };
    const schema = "https://agent-plugins.org/schemas/1.0.0/";
    const server = serverConfig(install, root);
    // Portable commands must be bare or plugin-relative. Desktop PATH may omit Homebrew's Node.
    const local = { ...server, command: "env", args: [server.command, ...server.args] };
    const files = {
      "plugin.json": { $schema: schema + "plugin.schema.json", ...metadata,
        extensions: { "com.openai": { interface: presentation } } },
      "mcp.json": { $schema: schema + "mcp.schema.json", mcpServers: { "research-pi": local } },
      ".codex-plugin/plugin.json": { ...metadata, interface: presentation, mcpServers: "./.mcp.json", skills: "./skills/" },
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
  } finally { await rm(dir, { recursive: true, force: true }); }
}
