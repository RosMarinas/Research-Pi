import { h, reconcile } from "./ui.js";

export function createMentionPicker({ input, picker, getProject, api, commandPicker }) {
  if (!input || !picker || typeof getProject !== "function" || typeof api !== "function") {
    throw new TypeError("createMentionPicker requires input, picker, getProject, and api");
  }

  let items = [], selectedIndex = 0, isOpen = false, debounceTimer = 0, requestId = 0, activeMatch = null;
  const options = new Map();
  picker.classList.add("mention-picker");
  picker.setAttribute("role", "listbox");
  picker.hidden = true;

  function parseMention() {
    if (commandPicker && !commandPicker.hidden) return null;
    const pos = input.selectionStart;
    if (pos == null || pos !== input.selectionEnd) return null;
    const match = input.value.slice(0, pos).match(/(?:^|\s)@([^\s@]*)$/);
    return match ? { query: match[1], start: pos - match[1].length - 1, end: pos } : null;
  }

  function close() {
    clearTimeout(debounceTimer);
    requestId++;
    items = [];
    activeMatch = null;
    isOpen = false;
    picker.hidden = true;
  }

  function render() {
    if (!activeMatch) return close();
    isOpen = true;
    picker.hidden = false;
    selectedIndex = Math.min(selectedIndex, Math.max(0, items.length - 1));
    if (!items.length) {
      picker.replaceChildren(h("p", { className: "command-picker-empty" }, activeMatch.query ? `No files matching "${activeMatch.query}"` : "No files in worktree"));
      return;
    }
    const nodes = items.map((item, index) => {
      let option = options.get(item.path);
      if (!option) {
        option = h("button", { type: "button" }, h("span", { className: "mention-dot" }), h("span", { className: "mention-name" }), h("span", { className: "mention-dir" }));
        options.set(item.path, option);
      }
      option.className = "command-option mention-option" + (index === selectedIndex ? " selected" : "");
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === selectedIndex));
      const [dot, name, dir] = option.children;
      const slash = item.path.lastIndexOf("/");
      name.textContent = slash >= 0 ? item.path.slice(slash + 1) : item.path;
      dir.textContent = slash >= 0 ? item.path.slice(0, slash) : "";
      dot.dataset.status = item.status || "clean";
      option.onpointerenter = () => {
        selectedIndex = index;
        picker.querySelectorAll(".mention-option").forEach((el, i) => {
          el.classList.toggle("selected", i === selectedIndex);
          el.setAttribute("aria-selected", String(i === selectedIndex));
        });
      };
      option.onclick = () => choose(item);
      return option;
    });
    reconcile(picker, nodes);
    picker.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }

  function choose(item) {
    const match = parseMention() || activeMatch;
    if (!match || !item) return;
    const before = input.value.slice(0, match.start), after = input.value.slice(match.end);
    const insertion = "@" + item.path + (after.startsWith(" ") ? "" : " ");
    input.value = before + insertion + after;
    const cursor = before.length + insertion.length;
    input.setSelectionRange(cursor, cursor);
    close();
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  }

  async function refresh() {
    const match = parseMention();
    if (!match) return close();
    activeMatch = match;
    const project = getProject();
    if (!project?.id) return close();
    const turn = ++requestId;
    try {
      const result = await api("/api/projects/" + encodeURIComponent(project.id) + "/file-search?q=" + encodeURIComponent(match.query));
      if (turn !== requestId || !parseMention()) return;
      items = Array.isArray(result?.files) ? result.files : [];
      selectedIndex = 0;
      render();
    } catch {
      if (turn === requestId) close();
    }
  }

  function schedule() {
    const match = parseMention();
    if (!match) return close();
    activeMatch = match;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(refresh, 75);
  }

  function handleKeydown(event) {
    if (!isOpen) return false;
    if (event.key === "Escape") {
      close();
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && items.length) {
      selectedIndex = (selectedIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      render();
      event.preventDefault();
      return true;
    }
    if (event.key === "Tab" || (event.key === "Enter" && !event.isComposing)) {
      if (!items.length) {
        if (event.key === "Enter") close();
        return false;
      }
      choose(items[Math.min(selectedIndex, items.length - 1)]);
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    return false;
  }

  input.addEventListener("input", schedule);
  input.addEventListener("click", schedule);
  return { handleKeydown, close, isOpen: () => isOpen };
}
