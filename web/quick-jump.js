import { actionIcon } from "./icons.js";
import { element, reconcile } from "./ui.js";

export function mountQuickJump({
  trees,
  current,
  name,
  roster,
  sessions,
  open,
  resume,
}) {
  const dlg = element("dialog", "", "quick-jump"),
    input = element("input"),
    list = element("div"),
    note = element("small");
  input.type = "search";

  const header = element("header");
  const close = actionIcon(element("button", "", "close"), "close", "Close quick jump");
  close.type = "button";
  close.onclick = () => dlg.close();
  header.append(element("strong", "Quick jump"), close);
  dlg.setAttribute("aria-label", "Quick jump");
  note.setAttribute("role", "status");
  dlg.append(header, input, list, note);
  document.body.append(dlg);
  let entries = [],
    emptyLabel = "",
    generation = 0,
    selected = 0,
    buttons = [];
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const hits = entries
      .filter((e) => e.label.toLowerCase().includes(q))
      .slice(0, 80);
    selected = Math.max(0, Math.min(selected, hits.length - 1));
    buttons = hits.map((e, i) => {
      const b = (e.button ??= element("button", e.label));
      b.classList.toggle("selected", i === selected);
      b.onclick = async () => {
        try {
          await e.run();
          dlg.close();
        } catch (err) {
          note.textContent = err.message;
        }
      };
      return b;
    });
    reconcile(list, buttons);
    note.textContent = hits.length ? "" : q ? "No matches for “" + input.value.trim() + "”." : emptyLabel;
  };
  async function show({actorsOnly} = {}) {
    if (dlg.open) return;
    const turn = ++generation;
    selected = 0;
    const title = actorsOnly ? "Switch agent" : "Quick jump";
    header.querySelector("strong").textContent = title;
    dlg.setAttribute("aria-label", title);
    close.setAttribute("aria-label", "Close " + title.toLowerCase());
    input.placeholder = actorsOnly ? "Find an agent in this worktree" : "Jump to project, worktree, actor, or session";
    input.setAttribute("aria-label", input.placeholder);
    input.value = "";
    note.textContent = "";
    emptyLabel = actorsOnly ? (actorsOnly.connected ? "Loading actors…" : "No actors in this worktree") : "No projects to search.";
    const all = actorsOnly ? [actorsOnly] : trees();
    entries = actorsOnly ? (actorsOnly.connected ? [{label: "Leader", run: () => open(actorsOnly, "leader")}] : []) : all.map((p) => ({ label: name(p), run: () => open(p) }));
    draw();
    dlg.showModal();
    input.focus();
    const queue = [...all.filter((p) => p.connected)].sort(
      (a, b) => Number(b === current()) - Number(a === current()),
    );
    async function load() {
      while (dlg.open && generation === turn && queue.length) {
        const p = queue.shift();
        const [actors, history] = await Promise.allSettled([
          roster(p),
          actorsOnly ? [] : sessions(p),
        ]);
        if (!dlg.open || generation !== turn) return;
        for (const a of actors.value || [])
          entries.push({
            label: actorsOnly ? [a.label || a.id, a.role, a.status].filter(Boolean).join(" · ") : name(p) + " · " + (a.label || a.id),
            run: () => open(p, a.id),
          });
        for (const s of history.value || [])
          entries.push({
            label: name(p) + " · " + s.name + " · " + s.id.slice(-8),
            run: () => resume(p, s.id),
          });
        if (actorsOnly && !entries.length) emptyLabel = actors.status === "rejected" ? actors.reason.message : "No actors in this worktree";
        draw();
        if (actorsOnly && actors.status === "rejected") note.textContent = actors.reason.message;
      }
    }
    await Promise.all([load(), load()]);
  }
  dlg.onclose = () => {
    generation++;
    entries = [];
    buttons = [];
    list.replaceChildren();
  };
  input.oninput = () => {
    selected = 0;
    draw();
  };
  input.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      dlg.close();
      return;
    }
    if (["ArrowDown", "ArrowUp"].includes(e.key)) {
      e.preventDefault();
      selected += e.key === "ArrowDown" ? 1 : -1;
      draw();
      buttons[selected]?.scrollIntoView({ block: "nearest" });
    }
    if (e.key === "Enter") {
      e.preventDefault();
      buttons[selected]?.click();
    }
  };
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      dlg.open ? dlg.close() : show();
    }
  });
  return show;
}
