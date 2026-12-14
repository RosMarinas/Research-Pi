import {actionIcon} from "./icons.js";
import {h, skeleton} from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";
import { releaseImages } from "./image-data.js";
import { disposeCodeBlocks } from "./code-blocks.js";
const hiddenByDefault = new Set([
  "custom",
  "label",
  "context_edit",
  "model_change",
  "thinking_level_change",
  "session_info",
  "usage",
]);

const historyTimeFormat = new Intl.DateTimeFormat(undefined, {
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});

// Resolve nearest included ancestor for each included row in O(N) time with
// iterative 3-state cycle detection (any cycle reachable from a node maps to null).
export function resolveHistoryParents(byId, includedIds) {
  const state = new Map(); // 1 = visiting, 2 = resolved
  const cyclic = new Map();
  const nearestAtOrAbove = new Map();
  const parents = new Map();

  for (const startId of includedIds) {
    if (state.get(startId) === 2) continue;
    const trail = [];
    let curr = startId;
    let tailCyclic = false;
    let tailNearest = null;
    while (curr) {
      const s = state.get(curr);
      if (s === 1) {
        tailCyclic = true;
        tailNearest = null;
        break;
      }
      if (s === 2) {
        tailCyclic = cyclic.get(curr);
        tailNearest = nearestAtOrAbove.get(curr);
        break;
      }
      const entry = byId.get(curr);
      if (!entry) break;
      state.set(curr, 1);
      trail.push(curr);
      curr = entry.parentId || null;
    }
    for (let i = trail.length - 1; i >= 0; i--) {
      const id = trail[i];
      state.set(id, 2);
      cyclic.set(id, tailCyclic);
      if (includedIds.has(id)) parents.set(id, tailCyclic ? null : tailNearest);
      tailNearest = tailCyclic
        ? null
        : includedIds.has(id)
          ? id
          : tailNearest;
      nearestAtOrAbove.set(id, tailNearest);
    }
  }
  return parents;
}

const element = (tag, className, text) => h(tag, { className }, text);

export function createHistory(options) {
  const { input, loadHistory, onQuote, onReuse, onNavigate, renderContent } =
    options;
  if (!input || typeof loadHistory !== "function") {
    throw new TypeError("History browser requires input and loadHistory");
  }

  let escapeAt = 0;
  let active = false;
  let openSeq = 0;
  let searchTimer = 0;
  let rows = [];
  let visible = [];
  let selectedId = null;
  let visibleLeafId = null;
  let currentLeafId = null, navigation = null, operation = null;
  const choices = h("section", { className: "history-choice", hidden: true, tabIndex: -1 });
  let filterMode = "default";
  let searchQuery = "";
  let folded = new Set();
  let visibleParents = new Map();
  let visibleChildren = new Map();
  let rowElements = new Map();
  let visibleIndex = new Map();

  const close = actionIcon(h("button", { type: "button", className: "history-close" }, "×"), "close", "Close history");
  const search = h("input", { type: "search", className: "history-search", placeholder: "Search history", "aria-label": "Search history" });
  const filter = h("select", { className: "history-filter", "aria-label": "History filter" },
    [["default", "Default"], ["no-tools", "Hide tools"], ["user-only", "My messages"], ["labeled-only", "Labeled"], ["all", "All entries"]]
      .map(([value, label]) => new Option(label, value)));
  const list = h("nav", { className: "history-list", "aria-label": "History entries" });
  const preview = h("section", { className: "history-preview", tabIndex: 0, "aria-label": "Selected history entry" });
  const status = h("span", { className: "history-status" });
  const quote = actionIcon(h("button", { type: "button" }), "cite", "Cite in composer");
  const reuse = actionIcon(h("button", { type: "button" }), "edit", "Edit in composer");
  const navigate = actionIcon(h("button", { type: "button" }), "next", "Continue from here");
  const shell = h("div", { className: "history-shell" },
    h("header", { className: "history-header" }, h("strong", null, "History"), close),
    h("div", { className: "history-controls" }, search, filter),
    h("div", { className: "history-body" }, list, preview),
    h("footer", { className: "history-footer" }, status, h("span", { className: "history-hints" }, "↑↓ · Enter · Esc"), h("div", { className: "history-actions" }, quote, reuse, navigate)),
  );
  const dialog = h("dialog", { className: "history-dialog" }, shell, choices);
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
    let row = byId.get(currentLeafId);
    while (row && !path.has(row.id)) {
      path.add(row.id);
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
    const parents = resolveHistoryParents(byId, includedIds);
    const children = new Map([[null, []]]);

    for (const row of included) {
      const parentId = parents.get(row.id) ?? null;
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
    // The Host leaf may be a hidden usage or settings entry. The last
    // visible ancestor belongs to this branch even when other branches follow.
    visibleLeafId = flattened.findLast(row => activePath.has(row.id))?.id;
    return flattened;
  }

  function selectedRow() {
    const idx = visibleIndex.get(selectedId);
    return idx === undefined ? visible.find((row) => row.id === selectedId) : visible[idx];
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
    disposeCodeBlocks(preview);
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
    status.textContent = row.id === visibleLeafId
      ? "Current visible leaf"
      : hasChildren
        ? "Branch node"
        : opened
          ? "Entry opened"
          : "";
    updateButtons(row);
  }

  function selectRow(nextId, { focusSelected = false, center = false } = {}) {
    const prevId = selectedId;
    selectedId = nextId;
    if (prevId !== nextId) {
      const prev = rowElements.get(prevId);
      if (prev) {
        prev.item.classList.remove("selected");
        prev.button.classList.remove("selected");
      }
      const next = rowElements.get(nextId);
      if (next) {
        next.item.classList.add("selected");
        next.button.classList.add("selected");
      }
    }
    renderPreview();
    const selected = rowElements.get(selectedId);
    selected?.item.scrollIntoView({ block: center ? "center" : "nearest" });
    if (focusSelected) selected?.button.focus({ preventScroll: true });
  }

  function render({ focusSelected = false, center = false } = {}) {
    visible = makeTree();
    rowElements.clear();
    visibleIndex.clear();
    if (!visible.length) {
      list.replaceChildren(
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
    visible.forEach((row, index) => visibleIndex.set(row.id, index));
    if (!visibleIndex.has(selectedId)) {
      selectedId = visibleLeafId ?? visible.at(-1).id;
    }

    const fragment = document.createDocumentFragment();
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
      const parsedTime = row.timestamp ? Date.parse(row.timestamp) : NaN;
      if (!Number.isNaN(parsedTime)) {
        when.dateTime = row.timestamp;
        when.textContent = historyTimeFormat.format(parsedTime);
      }
      button.append(role, content, when);
      button.onclick = () => {
        selectRow(row.id, { focusSelected: true });
      };
      item.append(marker, button);
      rowElements.set(row.id, { item, button });
      fragment.append(item);
    });
    list.replaceChildren(fragment);
    renderPreview();
    const selected = rowElements.get(selectedId);
    selected?.item.scrollIntoView({ block: center ? "center" : "nearest" });
    if (focusSelected) selected?.button.focus({ preventScroll: true });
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
    let nextId;
    if (children.length > 1) {
      nextId = children[0];
    } else {
      let id = children[0];
      while (true) {
        const next = visibleChildren.get(id) || [];
        if (!next.length || next.length > 1) break;
        id = next[0];
      }
      nextId = id;
    }
    selectRow(nextId, { focusSelected: true });
  }

  function branchUp() {
    const row = selectedRow();
    if (!row) return;
    let id = row.id;
    let nextId = row.id;
    const rowPos = visibleIndex.get(row.id);
    while (true) {
      const parent = visibleParents.get(id);
      if (parent == null) {
        nextId = id;
        break;
      }
      const siblings = visibleChildren.get(parent) || [];
      if (siblings.length > 1 && visibleIndex.get(id) < rowPos) {
        nextId = id;
        break;
      }
      id = parent;
    }
    selectRow(nextId, { focusSelected: true });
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
      const card = h("div", { className: "history-choice-card" },
        h("strong", null, title),
        field,
        h("div", { className: "history-choice-actions" }, buttons.map(([label, action], index) =>
          h("button", {
            type: "button",
            className: label === "Back" || label === "Cancel" ? "ui-btn ui-btn-ghost" : index === 0 ? "ui-btn ui-btn-primary" : "ui-btn",
            onclick: action,
          }, label))),
      );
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
    const seq = ++openSeq;
    clearTimeout(searchTimer);
    searchTimer = 0;
    rows = [];
    visible = [];
    selectedId = null;
    visibleLeafId = null;
    currentLeafId = null;
    navigation = null;
    folded = new Set();
    rowElements.clear();
    visibleIndex.clear();
    disposeCodeBlocks(preview);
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
      if (!active || seq !== openSeq) return;
      navigation = result?.canNavigate && onNavigate ? {sessionId:result.sessionId, skipPrompt:result.skipPrompt} : null;
      rows = Array.isArray(result?.entries) ? result.entries : [];
      currentLeafId = result?.currentLeafId ?? result?.leaf ?? rows.find(row => row.isCurrentLeaf)?.id ?? null;
      searchQuery = search.value = "";
      const target =
        typeof entryId === "string" && rows.some((row) => row.id === entryId);
      filterMode = target ? "all" : (result?.filterMode || "default");
      filter.value = filterMode;
      selectedId = target ? entryId : currentLeafId;
      render({ center: true });
    } catch (error) {
      if (!active || seq !== openSeq) return;
      list.replaceChildren(
        element(
          "p",
          "history-error",
          error instanceof Error ? error.message : String(error),
        ),
      );
    } finally {
      if (seq === openSeq) dialog.removeAttribute("aria-busy");
    }
    if (active && seq === openSeq) search.focus();
  }

  function dismiss() {
    if (!active) return;
    active = false;
    openSeq++;
    clearTimeout(searchTimer);
    searchTimer = 0;
    const pendingOp = operation;
    operation = null;
    pendingOp?.abort();
    rows = [];
    visible = [];
    selectedId = null;
    visibleLeafId = null;
    currentLeafId = null;
    navigation = null;
    folded.clear();
    visibleParents.clear();
    visibleChildren.clear();
    rowElements.clear();
    visibleIndex.clear();
    disposeCodeBlocks(preview);
    releaseImages(preview);
    list.replaceChildren();
    preview.replaceChildren();
    dialog.removeAttribute("aria-busy");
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

  function applySearch() {
    clearTimeout(searchTimer);
    searchTimer = 0;
    const next = search.value;
    if (next !== searchQuery) folded.clear();
    searchQuery = next;
    render();
    if (active) search.focus({ preventScroll: true });
  }
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    if (!search.value) {
      applySearch();
      return;
    }
    searchTimer = setTimeout(applySearch, 100);
  });
  filter.onchange = () => {
    clearTimeout(searchTimer);
    searchTimer = 0;
    searchQuery = search.value;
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
        const index = visibleIndex.get(selectedId) ?? -1;
        const direction = event.key === "ArrowUp" ? -1 : 1;
        const nextId =
          visible[(index + direction + visible.length) % visible.length].id;
        selectRow(nextId, { focusSelected: !isSearch });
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
        clearTimeout(searchTimer);
        searchTimer = 0;
        searchQuery = search.value;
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
