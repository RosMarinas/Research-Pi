import { join } from "node:path";
import { pathToFileURL } from "node:url";
export async function roleSettings(install, cwd, backend) {
  const library = (name) =>
    import(pathToFileURL(join(install, ".pi/lib", name + ".mjs")));
  const { readResearchPiConfig } = await library("research-config");
  const config = readResearchPiConfig(
    process.env.RESEARCH_PI_CONFIG_FILE || join(install, ".pi/config.json"),
  );
  const roles = Object.fromEntries(
    Object.entries({
      ...config.subagents,
      internal: { ...config.codex.internalSubagent, backend: "codex" },
    }).map(([name, r]) => [
      name,
      { backend: r.backend, model: r.model, thinking: r.thinking },
    ]),
  );
  if (!backend) return { roles };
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
