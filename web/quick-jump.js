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
  input.placeholder = "Jump to project, worktree, actor, or session";
  input.setAttribute("aria-label", input.placeholder);
  dlg.append(input, list, note);
  document.body.append(dlg);
  let entries = [],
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
  };
  async function show({actorsOnly} = {}) {
    if (dlg.open) return;
    const turn = ++generation;
    selected = 0;
    input.value = "";
    note.textContent = "";
    const all = actorsOnly ? [actorsOnly] : trees();
    entries = actorsOnly ? [] : all.map((p) => ({ label: name(p), run: () => open(p) }));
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
            label: name(p) + " · " + (a.label || a.id),
            run: () => open(p, a.id),
          });
        for (const s of history.value || [])
          entries.push({
            label: name(p) + " · " + s.name + " · " + s.id.slice(-8),
            run: () => resume(p, s.id),
          });
        if (actorsOnly && !entries.length) note.textContent = actors.status === "rejected" ? actors.reason.message : "No actors in this worktree";
        draw();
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
