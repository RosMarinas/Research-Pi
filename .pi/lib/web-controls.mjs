import { computeCacheWaste } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-stats.js";
import { getUsageCostBreakdown } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/usage-totals.js";
import { formatCacheWarmingStatus } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js";
import {
  ProjectTrustStore,
  getProjectTrustOptions,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/trust-manager.js";
import { resolveModelScopeFromModels } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js";
import {
  getChangelogPath,
  normalizeChangelogLinks,
  parseChangelog,
} from "../../node_modules/@earendil-works/pi-coding-agent/dist/utils/changelog.js";
import { KEYBINDINGS } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";

export async function webControls(runtime, mode, name, change) {
  const session = runtime.session,
    settings = session.settingsManager;
  if (change && !session.isIdle)
    throw Error("Wait for the current turn to finish");
  if (name === "session") {
    const entries = session.sessionManager.getEntries(),
      warming = session.cacheWarmingStatus;
    return {
      ...session.getSessionStats(),
      name: session.sessionManager.getSessionName(),
      model: session.model?.id,
      breakdown: getUsageCostBreakdown(entries),
      cacheWaste: computeCacheWaste(entries, session.modelRuntime),
      warming: warming ? formatCacheWarmingStatus(warming) : "Inactive",
      warmingMode: settings.getCacheWarmingMode(),
      economics: warming?.decision?.economicsAvailable
        ? { miss: warming.decision.missCost, warm: warming.decision.warmCost }
        : null,
    };
  }
  if (name === "login")
    return mode.getLoginProviderOptions().map((p) => ({
      id: p.id,
      method: p.authType,
      label: p.name + " · " + p.authType,
      interactive: !!p.method?.login,
    }));
  if (name === "logout") {
    const accounts = await mode.getLogoutProviderOptions();
    if (!change)
      return accounts.map((p) => ({
        id: p.id,
        label: p.name + " · " + p.authType,
      }));
    if (!accounts.some((p) => p.id === change.provider))
      throw Error("No saved credential for this provider");
    await session.modelRuntime.logout(change.provider, {
      signal: AbortSignal.timeout(15000),
    });
    await mode.updateAvailableProviderCount();
    return { message: "Removed stored credential for " + change.provider };
  }
  if (name === "share")
    return { destination: settings.getSessionShareDestination() };
  if (name === "settings") {
    const bool = [true, false],
      queue = ["all", "one-at-a-time"];
    const models = session.modelRuntime.getAvailableSnapshot();
    const keys = models.map((m) => m.provider + "/" + m.id);
    const defaultKey = [
      settings.getDefaultProvider(),
      settings.getDefaultModel(),
    ]
      .filter(Boolean)
      .join("/");
    const fields = [
      [
        "Default model",
        defaultKey,
        keys,
        (key) => {
          const m = models.find((m) => m.provider + "/" + m.id === key);
          settings.setDefaultModelAndProvider(m.provider, m.id);
        },
      ],
      [
        "Default thinking",
        settings.getDefaultThinkingLevel() || "medium",
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        (v) => settings.setDefaultThinkingLevel(v),
      ],
      [
        "Auto-compaction",
        session.autoCompactionEnabled,
        bool,
        (v) => session.setAutoCompactionEnabled(v),
      ],
      [
        "Automatic retries",
        settings.getRetryEnabled(),
        bool,
        (v) => session.setAutoRetryEnabled(v),
      ],
      [
        "Steering delivery",
        session.steeringMode,
        queue,
        (v) => session.setSteeringMode(v),
      ],
      [
        "Follow-up delivery",
        session.followUpMode,
        queue,
        (v) => session.setFollowUpMode(v),
      ],
      [
        "Resize large images",
        settings.getImageAutoResize(),
        bool,
        (v) => settings.setImageAutoResize(v),
      ],
      [
        "Block image inputs",
        settings.getBlockImages(),
        bool,
        (v) => settings.setBlockImages(v),
      ],
      [
        "Model transport",
        settings.getTransport(),
        ["auto", "sse", "websocket", "websocket-cached"],
        (v) => {
          settings.setTransport(v);
          session.agent.transport = v;
        },
      ],
      [
        "Cache warming",
        settings.getCacheWarmingMode(),
        ["off", "streaming", "idle"],
        (v) => session.setCacheWarmingMode(v),
      ],
      [
        "Double Escape",
        settings.getDoubleEscapeAction(),
        ["tree", "fork", "none"],
        (v) => settings.setDoubleEscapeAction(v),
      ],
      [
        "History filter",
        settings.getTreeFilterMode(),
        ["default", "no-tools", "user-only", "labeled-only", "all"],
        (v) => settings.setTreeFilterMode(v),
      ],
      [
        "Enable skill commands",
        settings.getEnableSkillCommands(),
        bool,
        (v) => {
          settings.setEnableSkillCommands(v);
          mode.setupAutocompleteProvider();
        },
      ],
      [
        "Sharing destination",
        settings.getSessionShareDestination(),
        ["auto", "radius", "gist"],
        (v) => settings.setSessionShareDestination(v),
      ],
    ];
    if (!change)
      return fields.map(([label, value, choices]) => ({
        label,
        value,
        choices,
      }));
    const field = fields.find(([label]) => label === change.label);
    if (!field || !field[2].includes(change.value))
      throw Error("Invalid session setting");
    field[3](change.value);
    return { message: "Setting saved" };
  }
  if (name === "hotkeys")
    return Object.entries(KEYBINDINGS).map(([id, binding]) => ({
      label: binding.description || id,
      value: mode.keybindings.getKeys(id).join(" / "),
    }));
  if (name === "changelog")
    return parseChangelog(getChangelogPath())
      .reverse()
      .map((e) => ({
        label: [e.major, e.minor, e.patch].join("."),
        value: normalizeChangelogLinks(e.content, e),
      }));
  if (name === "trust") {
    const cwd = session.sessionManager.getCwd(),
      store = new ProjectTrustStore(runtime.services.agentDir);
    const options = getProjectTrustOptions(cwd);
    if (change) {
      const choice = options.find((o) => o.label === change.choice);
      if (!choice) throw Error("Unknown trust option");
      store.setMany(choice.updates);
      return {
        message:
          "Trust decision saved. Restart this Host for it to take effect.",
      };
    }
    const saved = store.getEntry(cwd);
    return {
      cwd,
      trusted: settings.isProjectTrusted(),
      saved,
      choices: options.map((o) => o.label),
    };
  }
  if (name === "scoped-models") {
    const models = await session.modelRuntime.getAvailable();
    const ids = models.map((m) => m.provider + "/" + m.id),
      patterns = settings.getEnabledModels();
    if (!change) {
      const resolved =
        patterns?.length && resolveModelScopeFromModels(patterns, models);
      const scoped = session.scopedModels.length
        ? session.scopedModels
        : resolved?.scopedModels;
      return {
        ids,
        selected: scoped
          ? scoped.map((s) => s.model.provider + "/" + s.model.id)
          : ids,
      };
    }
    if (
      !Array.isArray(change.ids) ||
      change.ids.some((id) => !ids.includes(id))
    )
      throw Error("Model catalog changed");
    const selected = new Set(change.ids);
    if (!selected.size) throw Error("Select at least one model");
    const all = selected.size === ids.length;
    session.setScopedModels(
      all
        ? []
        : resolveModelScopeFromModels([...selected], models).scopedModels,
    );
    if (change.persist === true)
      settings.setEnabledModels(all ? undefined : [...selected]);
    mode.updateAvailableProviderCount();
    mode.ui.requestRender();
    return {
      message: change.persist
        ? "Model scope saved"
        : "Model scope applied to this session",
    };
  }
  throw Error("Unknown Web control");
}
