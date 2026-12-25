import { join } from "node:path";
import { pathToFileURL } from "node:url";

function rolesFor(config) {
  return Object.fromEntries(Object.entries({
    ...config.subagents,
    internal: { ...config.codex.internalSubagent, backend: "codex" },
  }).map(([name, { backend, model, thinking, speed }]) => [
    name, { backend, model, thinking, speed },
  ]));
}

export async function roleSettings(install, cwd, backend, stateRoot) {
  const library = name => import(pathToFileURL(join(install, ".pi/lib", name + ".mjs")));
  if (!backend) {
    const { readResearchPiConfig, projectRunnerConfig } = await library("research-config");
    const { resolveResearchPiPaths } = await library("runtime-paths");
    const { resolveResearchRuntime } = await library("research-runtime");
    // Use the same installation and state directory as the Hub's Host launcher.
    const environment = stateRoot ? {
      ...process.env,
      RESEARCH_PI_DEV_MODE: stateRoot === join(install, ".pi") ? "1" : "0",
      RESEARCH_PI_STATE_DIR: stateRoot,
    } : process.env;
    const { configPath, runtimeDir } = resolveResearchPiPaths({ harnessRoot: install, environment });
    const global = readResearchPiConfig(configPath);
    const { projectKey, projectDir } = await resolveResearchRuntime(cwd, {
      runtimeRoot: process.env.RESEARCH_PI_RUNTIME_DIR ?? join(runtimeDir, "projects"),
    });
    const { config, overrides } = projectRunnerConfig(global, projectDir);
    return { projectKey, roles: rolesFor(config), globalRoles: rolesFor(global), overrides };
  }
  const lib = await library("model-settings");
  const choices =
    backend === "codex"
      ? await lib.listCodexModels({ cwd })
      : backend === "antigravity"
        ? await lib.listAntigravityModels({ cwd })
        : [];
  return {
    choices: choices.map((x) => ({
      id: x.model,
      efforts:
        backend === "codex"
          ? x.supportedReasoningEfforts?.map((v) => v.reasoningEffort)
          : ["low", "medium", "high", "max"],
    })),
  };
}
