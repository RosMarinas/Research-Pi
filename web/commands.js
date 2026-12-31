import { reconcile } from "./ui.js";
const sourceNames = {
  builtin: "Pi",
  extension: "Extension",
  prompt: "Prompt template",
  skill: "Skill",
};

export const webCoreCommands = [
  ["model", "Select model", "Web action"],
  ["thinking", "Thinking level", "Web action"],
  ["usage", "Usage for this conversation", "Web action"],
  ["session", "Session info and usage", "Web action"],
  ["name", "Show or rename this session", "Web action"],
  ["compact", "Compact context", "Web action"],
  ["new", "Start new session in this worktree", "Web action"],
  ["settings", "Configure session behavior", "Web settings (partial)"],
  ["login", "Sign in to a provider", "Web action"],
  ["logout", "Remove a saved provider credential", "Web action"],
  ["share", "Share the current branch", "Web action"],
  ["bug", "Report an issue or export diagnostics", "Web action"],
  ["reload", "Reload Pi resources in this Host", "Web action"],
  ["trust", "Review project trust", "Web action"],
  ["scoped-models", "Select models for cycling", "Web action"],
  ["hotkeys", "Web shortcuts and active Pi keybindings", "Web action"],
  ["changelog", "Read installed Pi Core release notes", "Web action"],
  ["export", "Download this branch as HTML or JSONL", "Web action"],
  ["import", "Open a Pi JSONL file in this worktree", "Web action"],
  ["clone", "Duplicate the current session", "Web action"],
  ["fork", "Fork before a user message", "Web action"],
  ["resume", "Resume saved session in this worktree", "Web action"],
  ["tree", "Browse session branches", "Web action"],
  ["copy", "Copy latest reply", "Web action"],
].map(([name,description,route]) => ({name,description,route,source:"builtin"}));

// These open existing pane controls; they never dispatch a slash command to a sibling.
const paneCommands = new Set(["tree","copy","usage","session","model","thinking","models","watch","runtime","hotkeys","changelog"]);
export const isPaneCommand = (name, args = "") =>
  paneCommands.has(name) && (!args || name === "watch" || (name === "runtime" && args === "board"));

const deliveryCommands = [
  { name: "steer", description: "Guide the active task now (default)", source: "scope" },
  { name: "squeue", description: "Send after the current task finishes", source: "scope" },
];

function contextMatches(value) {
  return typeof value === "string" && /^[^\s/]+$/.test(value);
}

function normalizeCommand(command) {
  if (!command || typeof command !== "object" || !contextMatches(command.name))
    return null;
  if (!Object.hasOwn(sourceNames, command.source)) return null;

  return {
    name: command.name,
    description:
      typeof command.description === "string" ? command.description : "",
    source: command.source,
  };
}

export function createCommands({
  surface,
  signal,
  input,
  picker,
  contextMeter,
  scope,
  execute,
  onUnsupported,
  onError,
}) {
  if (!input || !picker || typeof execute !== "function") {
    throw new TypeError(
      "ResearchPiCommands.create requires input, picker, and execute",
    );
  }

  let contextUsage;
  let availableCommands = [];
  let activeScope = { kind: "leader", label: "Leader" };
  const options = new Map();
  let selectedIndex = 0;
  let candidates = [];
  let isOpen = false;

  picker.classList.add("command-picker");
  picker.setAttribute("role", "listbox");
  picker.hidden = true;

  if (contextMeter) {
    contextMeter.classList.add("context-meter");
    contextMeter.hidden = true;
  }

  function parseInput() {
    const value = input.value.trimStart();
    const match = value.match(/^\/([^\s]*)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    return {
      namePrefix: match[1],
      args: match[2] ?? "",
      hasArgs: match[2] !== undefined,
    };
  }

  function commandList() {
    const catalog = availableCommands.filter(c => !deliveryCommands.some(d => d.name === c.name));
    if (activeScope.kind !== "actor" && activeScope.busy && !activeScope.nativePrompt)
      return [...deliveryCommands, ...catalog.filter(c => isPaneCommand(c.name) || ["session", "export"].includes(c.name))];
    const visible = activeScope.kind === "actor"
      ? catalog.filter(c => paneCommands.has(c.name) && ["builtin", "extension"].includes(c.source))
      : catalog;
    return [...visible, ...deliveryCommands];
  }

  function canRunHostCommand(query) {
    return (!activeScope.nativePrompt && deliveryCommands.some(c => c.name.startsWith(query.namePrefix))) || isPaneCommand(query.namePrefix, query.args.trim()) || ["session", "export"].includes(query.namePrefix) || (!activeScope.nativePrompt && !activeScope.busy);
  }

  function unavailable(name) {
    return activeScope.kind === "actor"
      ? name + " is unavailable for this Actor. Open the worktree Leader for session commands."
      : name + " is not available in this scope.";
  }

  function showNotice(message) {
    picker.replaceChildren();
    const notice = document.createElement("p");
    notice.className = "command-picker-empty";
    notice.textContent = message;
    picker.append(notice);
    picker.hidden = false;
    isOpen = true;
  }

  function scopeLabel() {
    if (activeScope.kind === "actor") {
      return activeScope.label || activeScope.actorName || "Agent";
    }
    return activeScope.label || "Leader";
  }

  function updateScopeLabel() {
    if (!scope) return;
    scope.textContent = scopeLabel();
    scope.dataset.scope = activeScope.kind;
  }

  function matchingCommands(query) {
    const root = query.namePrefix.toLocaleLowerCase();
    return commandList().filter((command) => {
      const name = command.name.toLocaleLowerCase();
      return name.startsWith(root) && (!query.hasArgs || name === root);
    });
  }

  function renderPicker() {
    const query = parseInput();
    if (!query) {
      candidates = [];
      isOpen = false;
      picker.hidden = true;
      return;
    }

    if (activeScope.kind !== "actor" && !canRunHostCommand(query)) {
      candidates = [];
      showNotice(
        activeScope.nativePrompt
          ? "Pi is waiting for terminal input. Finish the current prompt first."
          : "Pi is busy with the current task. Wait for it to finish before running slash commands.",
      );
      return;
    }

    candidates = matchingCommands(query);
    selectedIndex = Math.min(selectedIndex, Math.max(0, candidates.length - 1));
    isOpen = true;
    picker.hidden = false;

    if (!candidates.length) {
      const empty = document.createElement("p");
      empty.className = "command-picker-empty";
      empty.textContent = unavailable("/" + query.namePrefix);
      picker.replaceChildren(empty);
      return;
    }

    const nodes = candidates.map((command, index) => {
      const key = command.name;
      let option = options.get(key);
      if (!option) {
        option = document.createElement("button");
        options.set(key, option);
        for (const cls of [
          "command-name",
          "command-description",
          "command-source",
        ]) {
          const child = document.createElement("span");
          child.className = cls;
          option.append(child);
        }
      }
      option.type = "button";
      option.className =
        "command-option" + (index === selectedIndex ? " selected" : "");
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === selectedIndex));

      const [label, description, source] = option.children;
      label.textContent = "/" + command.name;
      description.textContent =
        command.description || sourceNames[command.source] || "Research agent action";
      source.textContent =
        command.source === "scope" ? "Message" : isPaneCommand(command.name) ? "Pane" : sourceNames[command.source];
      option.onpointerenter = () => {
        selectedIndex = index;
        picker
          .querySelectorAll(".command-option")
          .forEach((item, itemIndex) => {
            item.classList.toggle("selected", itemIndex === selectedIndex);
            item.setAttribute(
              "aria-selected",
              String(itemIndex === selectedIndex),
            );
          });
      };
      option.onclick = () => void chooseCandidate(command);
      return option;
    });
    reconcile(picker, nodes);
  }

  function reportUnsupported(message) {
    if (typeof onUnsupported === "function") onUnsupported(message);
    else showNotice(message);
  }

  async function runCandidate(command) {
    const parsed = parseInput();
    if (!parsed) return;

    const args = parsed.args;
    if (command.source === "scope") {
      if (!args.trim()) {
        input.value = `/${command.name} `;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
        renderPicker();
        return;
      }
      if (!activeScope.actorId) {
        reportUnsupported("Select an actor before sending this message.");
        return;
      }
      await execute({
        kind: "conversation-message",
        action: command.name,
        text: args,
        actorId: activeScope.actorId,
        scope: activeScope,
      });
      if (!input.value) renderPicker();
      return;
    }

    const fullCommand = `/${command.name}${parsed.hasArgs ? ` ${args}` : ""}`;
    if (fullCommand.length > 2000 || /[\r\n\x00-\x1f]/.test(fullCommand)) {
      reportUnsupported("Command exceeds single-line limit or contains unsupported control characters.");
      return;
    }

    if (command.source === "builtin") {
      if (["compact", "new", "resume"].includes(command.name)) {
        if (["new", "resume"].includes(command.name) && args.trim()) {
          reportUnsupported("/" + command.name + " takes no arguments");
          return;
        }
        await execute({
          kind: "host-command",
          command: command.name === "new" ? "/new" : fullCommand,
          name: command.name,
          source: "builtin",
          scope: activeScope,
        });
        return;
      }
      await execute({
        kind: "semantic-action",
        action:command.name,
        args,
        scope: activeScope,
      });
      return;
    }

    await execute({
      kind: "host-command",
      command: fullCommand,
      name: command.name,
      source: command.source,
      scope: activeScope,
    });
  }

  function isComplete(query, command) {
    return (
      query.namePrefix.toLocaleLowerCase() === command.name.toLocaleLowerCase()
    );
  }

  function completeCandidate(command, query) {
    input.value = `/${command.name}${query.hasArgs ? ` ${query.args}` : " "}`;
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  }

  async function runCandidateSafely(command) {
    try {
      await runCandidate(command);
    } catch (error) {
      if (typeof onError === "function") onError(error);
      else
        reportUnsupported(
          error instanceof Error ? error.message : String(error),
        );
    }
  }

  async function chooseCandidate(command) {
    const query = parseInput();
    if (!query) return;
    if (!isComplete(query, command)) {
      completeCandidate(command, query);
      return;
    }
    await runCandidateSafely(command);
  }

  async function submit() {
    const query = parseInput();
    if (!query) return false;
    if (activeScope.kind !== "actor" && !canRunHostCommand(query)) {
      reportUnsupported(
        activeScope.nativePrompt
          ? "Pi is waiting for terminal input. Finish the current prompt first."
          : "Pi is busy with the current task. Wait for it to finish before running slash commands.",
      );
      return true;
    }

    const matches = matchingCommands(query);
    if (!matches.length) {
      reportUnsupported(
        unavailable(input.value.trim()),
      );
      return true;
    }

    const command = matches[Math.min(selectedIndex, matches.length - 1)];
    if (!isComplete(query, command)) {
      completeCandidate(command, query);
      return true;
    }

    await runCandidateSafely(command);
    return true;
  }

  function handleKeydown(event) {
    const query = parseInput();
    if (!query) {
      if (event.key === "Escape" && isOpen) {
        isOpen = false;
        picker.hidden = true;
        event.preventDefault();
        return true;
      }
      return false;
    }

    if (event.key === "Escape") {
      isOpen = false;
      picker.hidden = true;
      event.preventDefault();
      return true;
    }

    if (!isOpen) renderPicker();

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!candidates.length) return false;
      const direction = event.key === "ArrowDown" ? 1 : -1;
      selectedIndex =
        (selectedIndex + direction + candidates.length) % candidates.length;
      renderPicker();
      event.preventDefault();
      return true;
    }

    if (event.key === "Tab") {
      if (!candidates.length) return false;
      const command = candidates[selectedIndex];
      input.value = `/${command.name}${query.hasArgs ? ` ${query.args}` : " "}`;
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      event.preventDefault();
      renderPicker();
      return true;
    }

    if (event.key !== "Enter" || event.isComposing) return false;
    event.preventDefault();
    event.stopPropagation();
    void submit();
    return true;
  }

  function updateCommands(commands) {
    availableCommands = Array.isArray(commands)
      ? commands.map(normalizeCommand).filter(Boolean)
      : [];
    selectedIndex = 0;
    renderPicker();
  }

  const tooltip = document.createElement("div");
  tooltip.id = "context-tip";
  tooltip.hidden = true;
  tooltip.setAttribute("role", "tooltip");
  surface.append(tooltip);
  const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  function hideUsage() {
    tooltip.hidden = true;
  }
  function showUsage() {
    if (!contextMeter || contextMeter.hidden || !contextUsage) return;
    tooltip.hidden = false;
    const rect = contextMeter.getBoundingClientRect(),
      box = tooltip.getBoundingClientRect();
    const bounds = surface.getBoundingClientRect();
    tooltip.style.left =
      Math.max(
        6,
        Math.min(
          bounds.width - box.width - 6,
          rect.right - bounds.left - box.width,
        ),
      ) + "px";
    tooltip.style.top =
      Math.max(6, rect.top - bounds.top - box.height - 7) + "px";
  }
  if (contextMeter) {
    contextMeter.setAttribute("aria-describedby", tooltip.id);
    contextMeter.addEventListener("pointerenter", showUsage);
    contextMeter.addEventListener("pointerleave", () => {
      if (surface.getRootNode().activeElement !== contextMeter) hideUsage();
    });
    contextMeter.addEventListener("focus", showUsage);
    contextMeter.addEventListener("blur", hideUsage);
    contextMeter.addEventListener("keydown", (e) => {
      if (e.key === "Escape") hideUsage();
    });
    window.addEventListener(
      "resize",
      () => {
        if (!tooltip.hidden) showUsage();
      },
      { signal },
    );
  }
  function updateContextUsage(usage) {
    contextUsage = usage;
    if (!contextMeter) return;
    if (!Number.isFinite(usage?.contextWindow) || usage.contextWindow <= 0) {
      contextMeter.hidden = true;
      hideUsage();
      return;
    }
    const known = Number.isFinite(usage.tokens) && usage.tokens >= 0;
    const percent = known
      ? Math.min(
          100,
          Math.max(
            0,
            Number.isFinite(usage.percent)
              ? usage.percent
              : (100 * usage.tokens) / usage.contextWindow,
          ),
        )
      : null;
    const label = known ? "Context · " + Math.round(percent) + "%" : "Context";
    const info =
      (known ? number.format(usage.tokens) : "Unknown") +
      " / " +
      number.format(usage.contextWindow) +
      " tokens";
    const remaining = known ? Math.max(0, usage.contextWindow - usage.tokens) : null;
    const text = label + "\n" + info + (usage.estimated ? " (estimated)" : "") +
      (known ? "\n" + number.format(remaining) + " remaining" : "");
    if (tooltip.textContent !== text) tooltip.textContent = text;
    const value = known ? (usage.estimated ? "≈" : "") + Math.round(percent) + "%" : "—";
    if (contextMeter.textContent !== value) contextMeter.textContent = value;
    contextMeter.removeAttribute("title");
    contextMeter.style.setProperty("--used", (percent ?? 0) + "%");
    contextMeter.dataset.unknown = String(!known);
    contextMeter.dataset.level = percent >= 90 ? "high" : percent >= 75 ? "elevated" : "normal";
    contextMeter.setAttribute(
      "aria-label",
      text.replaceAll("\n", ", ") + ", view usage",
    );
    contextMeter.hidden = false;
    if (!tooltip.hidden) showUsage();
  }
  function updateScope(nextScope) {
    if (typeof nextScope === "string") activeScope = { kind: nextScope };
    else
      activeScope =
        nextScope && typeof nextScope === "object"
          ? { ...nextScope }
          : { kind: "leader" };
    if (activeScope.kind !== "actor") activeScope.kind = "leader";
    updateScopeLabel();
    selectedIndex = 0;
    renderPicker();
  }

  input.addEventListener("input", () => {
    selectedIndex = 0;
    renderPicker();
  });

  updateScope({ kind: "leader", label: "Leader" });
  updateContextUsage(undefined);

  return {
    updateCommands,
    updateContextUsage,
    updateScope,
    handleKeydown,
    submit,
  };
}
