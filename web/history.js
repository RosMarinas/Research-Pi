import {actionIcon} from "./icons.js";
import {skeleton} from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";
import { releaseImages } from "./image-data.js";
const hiddenByDefault = new Set([
  "custom",
  "label",
  "context_edit",
  "model_change",
  "thinking_level_change",
  "session_info",
  "usage",
]);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createHistory(options) {
  const { input, loadHistory, onQuote, onReuse, onNavigate, renderContent } =
    options;
  if (!input || typeof loadHistory !== "function") {
    throw new TypeError("History browser requires input and loadHistory");
  }

  let escapeAt = 0;
  let active = false;
  let rows = [];
  let visible = [];
  let selectedId = null;
  let currentLeafId = null, navigation = null, operation = null;
  const choices = element("section", "history-choice");
  let filterMode = "default";
  let searchQuery = "";
  let folded = new Set();
  let visibleParents = new Map();
  let visibleChildren = new Map();

  const dialog = element("dialog", "history-dialog");
  const shell = element("div", "history-shell");
  const header = element("header", "history-header");
  const title = element("strong", "", "History");
  const close = element("button", "history-close", "×");
  close.type = "button";
  actionIcon(close,"close","Close history");
  header.append(title, close);

  const controls = element("div", "history-controls");
  const search = element("input", "history-search");
  search.type = "search";
  search.placeholder = "Search history";
  search.setAttribute("aria-label", "Search history");
  const filter = element("select", "history-filter");
  filter.setAttribute("aria-label", "History filter");
  for (const [value, label] of [
    ["default", "Default"],
    ["no-tools", "Hide tools"],
    ["user-only", "My messages"],
    ["labeled-only", "Labeled"],
    ["all", "All entries"],
  ]) {
    const option = element("option", "", label);
    option.value = value;
    filter.append(option);
  }
  controls.append(search, filter);

  const body = element("div", "history-body");
  const list = element("nav", "history-list");
  list.setAttribute("aria-label", "History entries");
  const preview = element("section", "history-preview");
  preview.tabIndex = 0;
  preview.setAttribute("aria-label", "Selected history entry");
  body.append(list, preview);

  const footer = element("footer", "history-footer");
  const status = element("span", "history-status");
  const hints = element(
    "span",
    "history-hints",
    "↑↓ · Enter · Esc",
  );
  const actions = element("div", "history-actions");
  const quote = actionIcon(element("button"),"cite","Cite in composer");
  const reuse = actionIcon(element("button"),"edit","Edit in composer");
  const navigate = actionIcon(element("button"),"next","Continue from here");
  quote.type = reuse.type = navigate.type = "button";
  actions.append(quote, reuse, navigate);
  footer.append(status, hints, actions);
  shell.append(header, controls, body, footer);
  dialog.append(shell, choices);
  choices.hidden = true;
  choices.tabIndex = -1;
  options.surface.append(dialog);

  const rowById = () => new Map(rows.map((row) => [row.id, row]));
  const textFor = (row) => (typeof row.text === "string" ? row.text : "");

  function roleLabel(row) {
    switch (row.role) {
      case "user":
        return "You";
      case "assistant":
        return "Pi";
      case "command":
        return "Command";
      case "tool":
        return "Tool";
      case "activity":
        return "Activity";
      case "compaction":
        return "Compaction";
      case "branch_summary":
        return "Summary";
      case "thinking":
        return "Thinking";
      case "runtime":
        return "Runtime";
      case "setting":
        return "Setting";
      case "internal":
        return "Internal";
      default:
        return "Entry";
    }
  }

  function isCurrentLeaf(row) {
    return row.id === currentLeafId || row.isCurrentLeaf === true;
  }

  function isVisibleByMode(row) {
    if (row.hidden) return false;
    if (row.type === "usage" || row.role === "usage") return false;
    const hasContent = Boolean(textFor(row).trim() || row.hasContent);
    if (
      row.role === "assistant" &&
      !hasContent &&
      !row.isError &&
      !isCurrentLeaf(row)
    )
      return false;
    if (filterMode === "all") return true;
    if (filterMode === "user-only")
      return row.role === "user" && (!row.type || row.type === "message");
    if (filterMode === "labeled-only") return Boolean(row.label);
    if (hiddenByDefault.has(row.type)) return false;
    if (row.role === "setting" || row.role === "internal") return false;
    if (row.role === "activity" && /^research[-_]/i.test(row.name || ""))
      return false;
    if (filterMode === "no-tools" && row.role === "tool") return false;
    return [
      "user",
      "assistant",
      "command",
      "tool",
      "activity",
      "compaction",
      "branch_summary",
      "thinking",
      "runtime",
    ].includes(row.role);
  }

  function activePathIds(byId) {
    const path = new Set();
    const seen = new Set();
    let row = byId.get(currentLeafId);
    while (row && !seen.has(row.id)) {
      path.add(row.id);
      seen.add(row.id);
      row = row.parentId ? byId.get(row.parentId) : undefined;
    }
    return path;
  }

  function makeTree() {
    const byId = rowById();
    const queryTokens = searchQuery
      .toLocaleLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const included = rows.filter((row) => {
      if (!isVisibleByMode(row)) return false;
      if (!queryTokens.length) return true;
      const searchable = [row.label, row.name, row.type, row.role, textFor(row)]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase();
      return queryTokens.every((token) => searchable.includes(token));
    });
    const includedIds = new Set(included.map((row) => row.id));
    const parents = new Map();
    const children = new Map([[null, []]]);

    for (const row of included) {
      let candidate = row.parentId || null;
      let parentId = null;
      let cyclic = false;
      const seen = new Set([row.id]);
      while (candidate) {
        if (seen.has(candidate)) {
          cyclic = true;
          break;
        }
        seen.add(candidate);
        const ancestor = byId.get(candidate);
        if (!ancestor) break;
        if (parentId === null && includedIds.has(candidate))
          parentId = candidate;
        candidate = ancestor.parentId || null;
      }
      if (cyclic) parentId = null;
      parents.set(row.id, parentId);
      if (!children.has(parentId)) children.set(parentId, []);
      children.get(parentId).push(row);
      if (!children.has(row.id)) children.set(row.id, []);
    }

    const activePath = activePathIds(byId);
    for (const siblings of children.values()) {
      siblings.sort(
        (a, b) => Number(activePath.has(b.id)) - Number(activePath.has(a.id)),
      );
    }

    visibleParents = parents;
    visibleChildren = new Map(
      [...children].map(([id, list]) => [id, list.map((row) => row.id)]),
    );
    const flattened = [];
    const roots = children.get(null) || [];
    const multipleRoots = roots.length > 1;
    const stack = roots
      .slice()
      .reverse()
      .map((row) => ({
        row,
        depth: multipleRoots ? 1 : 0,
        justBranched: multipleRoots,
      }));
    const walked = new Set();
    while (stack.length) {
      const node = stack.pop();
      if (walked.has(node.row.id)) continue;
      walked.add(node.row.id);
      const descendants = children.get(node.row.id) || [];
      flattened.push({
        ...node.row,
        depth: node.depth,
        hasChildren: descendants.length > 0,
      });
      if (folded.has(node.row.id)) continue;
      const multipleChildren = descendants.length > 1;
      const childDepth = multipleChildren
        ? node.depth + 1
        : node.justBranched && node.depth > 0
          ? node.depth + 1
          : node.depth;
      for (let index = descendants.length - 1; index >= 0; index--) {
        stack.push({
          row: descendants[index],
          depth: Math.min(childDepth, 12),
          justBranched: multipleChildren,
        });
      }
    }
    return flattened;
  }

  function selectedRow() {
    return visible.find((row) => row.id === selectedId);
  }

  function updateButtons(row) {
    const hasText = Boolean(row && (textFor(row) || row.hasContent));
    quote.disabled = !row || !textFor(row);
    reuse.disabled = !row || !textFor(row);
    navigate.hidden = !navigation;
    navigate.disabled = !row || !navigation;
  }

  function renderPreview(opened = false) {
    const row = selectedRow();
    releaseImages(preview);
    preview.replaceChildren();
    if (!row) {
      preview.append(
        element(
          "p",
          "history-empty",
          rows.length ? "Select an entry" : "No history entries",
        ),
      );
      status.textContent = "";
      updateButtons(null);
      return;
    }
    const metaParts = [roleLabel(row), row.name, row.timestamp].filter(Boolean);
    preview.append(
      element("div", "history-preview-meta", metaParts.join(" · ")),
    );
    const text = textFor(row);
    if (
      text &&
      ["user", "assistant"].includes(row.role) &&
      typeof renderContent === "function"
    ) {
      const content = renderContent(text, row);
      if (content && typeof content.nodeType === "number")
        preview.append(content);
      else preview.append(element("pre", "history-preview-text", text));
    } else {
      preview.append(
        element(
          "pre",
          "history-preview-text",
          text || (row.hasContent ? "Contains non-text content" : "No text content in this entry"),
        ),
      );
    }
    if (row.label)
      preview.append(element("div", "history-label", "Label · " + row.label));
    const hasChildren = (visibleChildren.get(row.id) || []).length > 0;
    status.textContent = isCurrentLeaf(row)
      ? "Current visible leaf"
      : hasChildren
        ? "Branch node"
        : opened
          ? "Entry opened"
          : "";
    updateButtons(row);
  }

  function render({ focusSelected = false, opened = false } = {}) {
    const previousId = selectedId;
    visible = makeTree();
    list.replaceChildren();
    if (!visible.length) {
      list.append(
        element(
          "p",
          "history-empty",
          rows.length ? "No matching entries" : "No history entries",
        ),
      );
      selectedId = null;
      renderPreview();
      return;
    }
    if (!visible.some((row) => row.id === selectedId)) {
      const currentIndex = visible.findIndex((row) => isCurrentLeaf(row));
      selectedId =
        currentIndex >= 0
          ? visible[currentIndex].id
          : visible[visible.length - 1].id;
    }

    visible.forEach((row) => {
      const item = element(
        "div",
        "history-row" + (row.id === selectedId ? " selected" : ""),
      );
      item.dataset.id = row.id;
      item.style.setProperty("--depth", String(row.depth));
      const marker = row.hasChildren
        ? element("button", "history-branch", folded.has(row.id) ? "▸" : "▾")
        : element("span", "history-branch history-leaf", "·");
      marker.type = row.hasChildren ? "button" : undefined;
      marker.setAttribute(
        "aria-label",
        row.hasChildren ? (folded.has(row.id) ? "Expand branch" : "Collapse branch") : "",
      );
      if (row.hasChildren)
        marker.onclick = (event) => {
          event.stopPropagation();
          if (folded.has(row.id)) folded.delete(row.id);
          else folded.add(row.id);
          selectedId = row.id;
          render({ focusSelected: true });
        };
      const button = element(
        "button",
        "history-row-main" + (row.id === selectedId ? " selected" : ""),
      );
      button.type = "button";
      button.title = [row.name, row.type].filter(Boolean).join(" · ");
      const role = element("span", "history-role", roleLabel(row));
      role.dataset.role = row.role;
      role.title = row.name || roleLabel(row);
      const content = element(
        "span",
        "history-row-text",
        textFor(row).replace(/\s+/g, " ").trim() ||
          (row.hasContent ? "Image or attachment" : "(No text)"),
      );
      const when = element("time", "history-time");
      if (row.timestamp && !Number.isNaN(Date.parse(row.timestamp))) {
        when.dateTime = row.timestamp;
        when.textContent = new Date(row.timestamp).toLocaleTimeString([], {
          hourCycle:"h23",hour: "2-digit",
          minute: "2-digit",
        });
      }
      button.append(role, content, when);
      button.onclick = () => {
        selectedId = row.id;
        render({ focusSelected: true });
      };
      item.append(marker, button);
      list.append(item);
    });
    renderPreview(opened);
    const selected = list.querySelector(".history-row-main.selected");
    selected?.scrollIntoView({ block: "nearest" });
    if (focusSelected) selected?.focus({ preventScroll: true });
  }

  function foldable(id) {
    const children = visibleChildren.get(id) || [];
    if (!children.length) return false;
    const parent = visibleParents.get(id);
    return parent == null || (visibleChildren.get(parent) || []).length > 1;
  }

  function branchDown() {
    const row = selectedRow();
    if (!row) return;
    const children = visibleChildren.get(row.id) || [];
    if (!children.length) return;
    if (children.length > 1) {
      selectedId = children[0];
    } else {
      let id = children[0];
      while (true) {
        const next = visibleChildren.get(id) || [];
        if (!next.length || next.length > 1) break;
        id = next[0];
      }
      selectedId = id;
    }
    render({ focusSelected: true });
  }

  function branchUp() {
    const row = selectedRow();
    if (!row) return;
    const positions = new Map(visible.map((entry, index) => [entry.id, index]));
    let id = row.id;
    while (true) {
      const parent = visibleParents.get(id);
      if (parent == null) {
        selectedId = id;
        break;
      }
      const siblings = visibleChildren.get(parent) || [];
      if (siblings.length > 1 && positions.get(id) < positions.get(row.id)) {
        selectedId = id;
        break;
      }
      id = parent;
    }
    render({ focusSelected: true });
  }

  function foldOrBranchUp() {
    const row = selectedRow();
    if (row && foldable(row.id) && !folded.has(row.id)) {
      folded.add(row.id);
      render({ focusSelected: true });
    } else branchUp();
  }

  function unfoldOrBranchDown() {
    const row = selectedRow();
    if (row && folded.has(row.id)) {
      folded.delete(row.id);
      render({ focusSelected: true });
    } else branchDown();
  }

  async function accessSelected() {
    const row = selectedRow();
    if (!row) return;
    renderPreview(true);
    preview.focus({ preventScroll: true });
    preview.scrollTop = 0;
    if (!navigation || operation || !choices.hidden) return;
    if (row.id === currentLeafId) { dismiss(); return; }
    const target = row.id;
    const show = (title, buttons, field) => {
      shell.hidden = true;
      choices.hidden = false;
      const card = element("div", "history-choice-card");
      card.append(element("strong", "", title));
      if (field) card.append(field);
      const bar = element("div", "history-choice-actions");
      for (const [index, [label, action]] of buttons.entries()) {
        const variant = label === "Back" || label === "Cancel"
          ? "ui-btn ui-btn-ghost"
          : index === 0
            ? "ui-btn ui-btn-primary"
            : "ui-btn";
        const button = element("button", variant, label);
        button.type = "button";
        button.onclick = action;
        bar.append(button);
      }
      card.append(bar);
      choices.replaceChildren(card);
      (field || card.querySelector("button") || choices).focus();
    };
    const run = async (summarize, customInstructions) => {
      if (operation) return;
      const controller = operation = new AbortController();
      const cancel = () => controller.abort();
      show(summarize ? "Summarizing branch…" : "Switching branch…", summarize ? [["Cancel", cancel]] : []);
      try {
        const done = await onNavigate({...navigation, leaf:currentLeafId, target, summarize, customInstructions}, controller.signal);
        if (controller !== operation) return;
        restoreTree();
        if (done) dismiss();
      } catch (error) {
        if (controller !== operation) return;
        restoreTree();
        status.textContent = error.message;
      } finally {
        if (controller === operation) operation = null;
      }
    };
    const custom = () => {
      const field = element("textarea");
      field.setAttribute("aria-label", "Summary instructions");
      show("Custom summary instructions", [["Summarize", () => run(true, field.value)], ["Back", menu]], field);
      choices.onBack = menu;
    };
    const menu = () => {
      show("Summarize the branch you are leaving?", [
        ["No summary", () => run(false)], ["Summarize", () => run(true)],
        ["Custom instructions…", custom], ["Back", restoreTree],
      ]);
      choices.onBack = restoreTree;
    };
    if (navigation.skipPrompt) await run(false);
    else menu();
  }

  function restoreTree() {
    choices.hidden = true;
    choices.replaceChildren();
    choices.onBack = null;
    shell.hidden = false;
    if (active) search.focus();
  }

  async function open(entryId) {
    if (active) return;
    rows = [];
    visible = [];
    selectedId = null;
    currentLeafId = null;
    navigation = null;
    folded = new Set();
    releaseImages(preview);
    preview.replaceChildren();
    quote.disabled = reuse.disabled = true;
    navigate.hidden = !navigation;
    active = true;
    openPaneDialog(dialog);
    dialog.setAttribute("aria-busy", "true");
    skeleton(list);
    try {
      const result = await loadHistory();
      if (!active) return;
      navigation = result?.canNavigate && onNavigate ? {sessionId:result.sessionId, skipPrompt:result.skipPrompt} : null;
      rows = Array.isArray(result?.entries) ? result.entries : [];
      currentLeafId = result?.currentLeafId ?? result?.leaf ?? null;
      search.value = "";
      const target =
        typeof entryId === "string" && rows.some((row) => row.id === entryId);
      filterMode = target ? "all" : (result?.filterMode || "default");
      filter.value = filterMode;
      selectedId = target ? entryId : currentLeafId;
      render();
    } catch (error) {
      list.replaceChildren(
        element(
          "p",
          "history-error",
          error instanceof Error ? error.message : String(error),
        ),
      );
    } finally {
      dialog.removeAttribute("aria-busy");
    }
    search.focus();
  }

  function dismiss() {
    if (!active) return;
    active = false;
    operation = null;
    restoreTree();
    dialog.close();
    input.focus();
  }

  function handleShortcut(event) {
    if (active || input.disabled || event.defaultPrevented || event.isComposing || input.value.trim() ||
        event.key !== "Escape" || options.surface.querySelector("dialog[open], :popover-open, #picker:not([hidden]), #mention-picker:not([hidden])") ||
        event.composedPath().some(node => node !== input && node.matches?.("input, textarea, select, [contenteditable=true], #pending, #preview, #worktree-files"))) {
      escapeAt = 0;
      return;
    }
    if (event.repeat) return;
    const now = performance.now();
    if (escapeAt && now - escapeAt <= 500) {
      event.preventDefault();
      event.stopPropagation();
      escapeAt = 0;
      const action=options.doubleEscape?.() || "tree";
      if (action==="fork") void options.openFork?.();
      else if (action==="tree") void open();
    } else escapeAt = now;
  }

  search.addEventListener("input", () => {
    const next = search.value;
    if (next !== searchQuery) folded.clear();
    searchQuery = next;
    render();
    search.focus({ preventScroll: true });
  });
  filter.onchange = () => {
    filterMode = filter.value;
    folded.clear();
    render();
    search.focus({ preventScroll: true });
  };
  close.onclick = dismiss;
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (search.value) {
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    dismiss();
  });
  dialog.addEventListener(
    "keydown",
    (event) => {
      if (!choices.hidden) {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (operation) operation.abort();
          else choices.onBack?.();
        }
        return;
      }
      const isSearch = event.target === search;
      const isFilter = event.target === filter;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (search.value) {
          search.value = "";
          search.dispatchEvent(new Event("input", { bubbles: true }));
        } else dismiss();
        return;
      }
      if (isFilter) return;
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        if (!visible.length) return;
        event.preventDefault();
        event.stopPropagation();
        const index = visible.findIndex((row) => row.id === selectedId);
        const direction = event.key === "ArrowUp" ? -1 : 1;
        selectedId =
          visible[(index + direction + visible.length) % visible.length].id;
        render({ focusSelected: !isSearch });
        if (isSearch) search.focus({ preventScroll: true });
        return;
      }
      const horizontal =
        event.key === "ArrowLeft" || event.key === "ArrowRight";
      if (horizontal) {
        const modified = event.altKey || event.ctrlKey;
        const bareTreeFocus = !isSearch || !search.value;
        if (!modified && !bareTreeFocus) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "ArrowLeft") foldOrBranchUp();
        else unfoldOrBranchDown();
        if (isSearch) search.focus({ preventScroll: true });
        return;
      }
      if (
        event.key === "Enter" &&
        !isFilter &&
        !event.target.closest(".history-actions") &&
        !event.target.closest(".history-close")
      ) {
        event.preventDefault();
        event.stopPropagation();
        void accessSelected();
        return;
      }
      if (event.ctrlKey && event.key.toLowerCase() === "o") {
        const modes = [
          "default",
          "no-tools",
          "user-only",
          "labeled-only",
          "all",
        ];
        const current = modes.indexOf(filterMode);
        const step = event.shiftKey ? -1 : 1;
        filterMode = modes[(current + step + modes.length) % modes.length];
        filter.value = filterMode;
        folded.clear();
        render();
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );

  quote.onclick = () => {
    const row = selectedRow();
    if (row && textFor(row)) onQuote?.(textFor(row), row);
    dismiss();
  };
  reuse.onclick = () => {
    const row = selectedRow();
    if (row && textFor(row)) onReuse?.(textFor(row), row);
    dismiss();
  };
  navigate.onclick = () => {
    const row = selectedRow();
    if (row && onNavigate) void accessSelected();
  };

  return {
    open,
    handleShortcut,
    close: dismiss,
    isOpen: () => active,
    handleKeydown(event) {
      if (!active || event.key !== "Escape") return false;
      event.preventDefault();
      dismiss();
      return true;
    },
  };
}
