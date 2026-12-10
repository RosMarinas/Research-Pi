import { readFile } from "node:fs/promises";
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
  if (backend === "pi") {
    const { stripJsonComments } = await import(
      pathToFileURL(
        join(
          install,
          "node_modules/@earendil-works/pi-coding-agent/dist/utils/json.js",
        ),
      )
    );
    const read = async (name) => {
      try {
        return JSON.parse(
          stripJsonComments(
            (await readFile(join(install, ".pi/agent", name), "utf8")).replace(
              /^\uFEFF/,
              "",
            ),
          ),
        );
      } catch (e) {
        if (e.code === "ENOENT") return {};
        throw e;
      }
    };
    const [store, registered] = await Promise.all([
      read("models-store.json"),
      read("models.json"),
    ]);
    const choices = [];
    for (const provider of new Set([
      ...Object.keys(store),
      ...Object.keys(registered.providers || {}),
    ])) {
      const custom = registered.providers?.[provider] || {};
      const models = new Map();
      for (const item of [
        ...(store[provider]?.models || []),
        ...(custom.models || []),
      ])
        models.set(item.id, { ...models.get(item.id), ...item });
      for (const id of new Set([
        ...models.keys(),
        ...Object.keys(custom.modelOverrides || {}),
      ])) {
        const base = models.get(id) || {},
          override = custom.modelOverrides?.[id] || {};
        const info = { ...base, ...override };
        choices.push({
          id: provider + "/" + id,
          efforts:
            typeof info.reasoning === "boolean"
              ? lib.getSupportedThinkingLevels(info)
              : undefined,
          reasoning: info.reasoning === true,
          vision: info.input?.includes("image") === true,
          catalogWindow: base.contextWindow ?? null,
          windowOverride: override.contextWindow ?? null,
        });
      }
    }
    return { choices };
  }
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
