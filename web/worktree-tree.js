import { element } from "./ui.js";
import { icon } from "./icons.js";

const marks = {
  modified: ["M", "Modified"], added: ["A", "Added"], untracked: ["?", "Untracked"],
  deleted: ["D", "Deleted"], renamed: ["R", "Renamed"], conflict: ["!", "Conflict"],
  typechanged: ["T", "Type changed"], changed: ["•", "Contains changes"],
};

// Build only the paths mentioned in this conversation. Git status for each open
// directory still comes from the same worktree listing used by the Files tab.
function chatDirectories(items, cwd) {
  const dirs = new Map([["", new Map()]]);
  for (const { path, kind } of items) {
    if (!path || kind !== "file") continue;
    const relative = path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path;
    const parts = relative.split("/").filter(p => p && p !== ".");
    if (relative.startsWith("/") || parts.includes("..")) continue;
    let parent = "";
    for (const [i, name] of parts.entries()) {
      const full = parent ? parent + "/" + name : name;
      const directory = i < parts.length - 1;
      dirs.get(parent).set(name, { name, path: full, directory });
      if (directory && !dirs.has(full)) dirs.set(full, new Map());
      parent = full;
    }
  }
  return dirs;
}

export function mountWorktreeTree(container, loadDirectory, openFile) {
  const expanded = new Set();
  let revision = 0;
  let selected;
  let reveal;
  let chat;
  let changesOnly = false;

  function makeRow(entry) {
    const row = element(entry.directory ? "summary" : "button", "", "pi-tree-row");
    const glyph = element("span", "", "pi-tree-icon");
    icon(glyph, entry.directory ? "folder" : "file");
    const name = element("span", entry.name, "pi-tree-name");
    const status = entry.status || "clean";
    const containsChanges = entry.directory && entry.openable !== false && marks[status];
    const marker = containsChanges ? marks.changed : marks[status];
    row.dataset.status = containsChanges && status === "deleted" ? "changed" : status;
    row.dataset.path = entry.path;
    row.title = entry.path + (marker ? " · " + marker[1] : "");
    row.setAttribute("aria-label", entry.name + (marker ? ", " + marker[1] : ""));
    row.append(glyph, name);
    if (marker) row.append(element("span", marker[0], "pi-tree-mark"));
    if (!entry.directory) {
      row.type = "button";
      row.disabled = entry.openable === false || status === "deleted";
      if (selected === entry.path) row.setAttribute("aria-current", "true");
      row.onclick = () => {
        reveal = null;
        container.querySelector("[aria-current]")?.removeAttribute("aria-current");
        row.setAttribute("aria-current", "true");
        selected = entry.path;
        openFile(entry.path, { trigger: row });
      };
    }
    return row;
  }

  async function list(parent, dir, turn) {
    parent.setAttribute("aria-busy", "true");
    try {
      const { entries } = await loadDirectory(dir);
      if (turn !== revision || !parent.isConnected) return;
      let visible = entries;
      if (chat) {
        const children = chat.get(dir) || new Map();
        const lookup = new Map(entries.map(e => [e.name, e]));
        visible = Array.from(children.values(), e => lookup.get(e.name) || e)
          .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
      } else if (changesOnly) {
        visible = entries.filter(e => e.status && e.status !== "clean");
      }
      const nodes = visible.map(entry => {
        const row = makeRow(entry);
        if (!entry.directory) return row;
        const folder = element("details");
        const children = element("div", "", "pi-tree-children");
        folder.append(row, children);
        folder.open = expanded.has(entry.path);
        folder.ontoggle = () => {
          if (turn !== revision || !folder.isConnected) return;
          if (!folder.open) {
            expanded.delete(entry.path);
            return;
          }
          expanded.add(entry.path);
          if (!children.hasChildNodes() && !children.hasAttribute("aria-busy"))
            list(children, entry.path, turn);
        };
        return folder;
      });
      parent.replaceChildren(...nodes);
      if (reveal) {
        const row = nodes.find(node => node.dataset.path === reveal);
        if (row) {
          reveal = null;
          row.focus({ preventScroll: true });
          row.scrollIntoView({ block: "center", inline: "nearest" });
        }
      }
      if (!nodes.length)
        parent.append(element("p", changesOnly ? "No changes" : chat ? "No files in this chat" : "Empty folder", "pi-tree-note"));
    } catch (error) {
      if (turn === revision && parent.isConnected)
        parent.replaceChildren(element("p", error.message, "pi-tree-note"));
    } finally {
      if (turn === revision) parent.removeAttribute("aria-busy");
    }
  }

  container.onkeydown = (event) => {
    const row = event.target.closest(".pi-tree-row");
    if (!row) return;
    const folder = row.parentElement;
    if (event.key === "ArrowRight" && row.localName === "summary") {
      if (folder.open) folder.querySelector(".pi-tree-children .pi-tree-row")?.focus();
      else folder.open = true;
    } else if (event.key === "ArrowLeft") {
      if (row.localName === "summary" && folder.open) folder.open = false;
      else row.closest(".pi-tree-children")?.previousElementSibling?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = [...container.querySelectorAll(".pi-tree-row:not(:disabled)")].filter(node => node.checkVisibility());
      rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  function suspend() {
    revision++;
    container.replaceChildren();
    container.removeAttribute("aria-busy");
  }
  return {
    suspend,
    show({ items, cwd, changed = false, revealPath } = {}) {
      chat = items ? chatDirectories(items, cwd) : null;
      changesOnly = changed;
      reveal = revealPath;
      if (revealPath) {
        selected = revealPath;
        const parts = revealPath.split("/");
        for (let i = 1; i < parts.length; i++) expanded.add(parts.slice(0, i).join("/"));
      }
      container.replaceChildren();
      list(container, "", ++revision);
    },
    clear() {
      suspend();
      expanded.clear();
      selected = null;
      chat = null;
    },
  };
}
