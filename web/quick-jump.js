import { actionIcon } from "./icons.js";
import { bindListNav, h, reconcile } from "./ui.js";

export function mountQuickJump({ trees, current, name, roster, sessions, open, resume }) {
  const titleEl = h("strong", null, "Quick jump");
  const close = actionIcon(h("button", { type: "button", className: "close", onclick: () => dlg.close() }), "close", "Close quick jump");
  const input = h("input", { type: "search" });
  const list = h("div");
  const note = h("small", { role: "status" });
  const dlg = h("dialog", { className: "quick-jump", "aria-label": "Quick jump" }, h("header", null, titleEl, close), input, list, note);
  document.body.append(dlg);

  let entries = [], emptyLabel = "", generation = 0, selected = 0, buttons = [];
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    const hits = entries.filter((e) => e.label.toLowerCase().includes(q)).slice(0, 80);
    selected = Math.max(0, Math.min(selected, hits.length - 1));
    buttons = hits.map((e, i) => {
      const b = (e.button ??= h("button", {
        onclick: async () => {
          try {
            await e.run();
            dlg.close();
          } catch (err) {
            note.textContent = err.message;
          }
        },
      }, e.label));
      b.classList.toggle("selected", i === selected);
      return b;
    });
    reconcile(list, buttons);
    note.textContent = hits.length ? "" : q ? "No matches for “" + input.value.trim() + "”." : emptyLabel;
  };

  async function show({ actorsOnly } = {}) {
    if (dlg.open) return;
    const turn = ++generation;
    selected = 0;
    const title = actorsOnly ? "Switch agent" : "Quick jump";
    titleEl.textContent = title;
    dlg.setAttribute("aria-label", title);
    close.setAttribute("aria-label", "Close " + title.toLowerCase());
    input.placeholder = actorsOnly ? "Find an agent in this worktree" : "Jump to project, worktree, actor, or session";
    input.setAttribute("aria-label", input.placeholder);
    input.value = "";
    note.textContent = "";
    emptyLabel = actorsOnly ? (actorsOnly.connected ? "Loading actors…" : "No actors in this worktree") : "No projects to search.";
    const all = actorsOnly ? [actorsOnly] : trees();
    entries = actorsOnly
      ? (actorsOnly.connected ? [{ label: "Leader", run: () => open(actorsOnly, "leader") }] : [])
      : all.map((p) => ({ label: name(p), run: () => open(p) }));
    draw();
    dlg.showModal();
    input.focus();
    const queue = [...all.filter((p) => p.connected)].sort((a, b) => Number(b === current()) - Number(a === current()));
    async function load() {
      while (dlg.open && generation === turn && queue.length) {
        const p = queue.shift();
        const [actors, history] = await Promise.allSettled([roster(p), actorsOnly ? [] : sessions(p)]);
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
  bindListNav(input, {
    count: () => buttons.length,
    getIndex: () => selected,
    setIndex: (i) => { selected = i; },
    onEscape: () => dlg.close(),
    onRender: (i) => { draw(); buttons[i]?.scrollIntoView({ block: "nearest" }); },
    onSelect: (i) => buttons[i]?.click(),
  });
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      dlg.open ? dlg.close() : show();
    }
  });
  return show;
}
