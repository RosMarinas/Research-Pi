import { bindListNav, h, skeleton } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";

export function selectSession(root, sessions, current, { fork = false } = {}) {
  const dlg = root.querySelector("#resume-dialog"),
    filter = dlg.querySelector("input"),
    list = dlg.querySelector(".resume-list");
  let records = [], selected = 0, items = [];
  dlg.querySelector("strong").textContent = fork ? "Fork from message" : "Resume session";
  filter.placeholder = fork ? "Search messages" : "Search sessions in this worktree";
  filter.setAttribute("aria-label", filter.placeholder);
  filter.value = "";

  function draw() {
    const query = filter.value.trim().toLowerCase();
    items = records.filter(
      (s) => s.id !== current && [s.name, s.id, s.modified].join(" ").toLowerCase().includes(query),
    );
    selected = Math.max(0, Math.min(selected, items.length - 1));
    list.replaceChildren(
      ...items.map((item, i) =>
        h("button", { className: i === selected ? "selected" : "", onclick: () => dlg.close(item.id) },
          h("strong", null, item.name),
          h("small", null, [item.modified && new Date(item.modified).toLocaleString(), item.id.slice(-8)].filter(Boolean).join(" · ")))),
    );
    if (!items.length)
      list.textContent = query ? "No matches" : fork ? "No user messages to fork from" : "No other saved sessions in this worktree";
  }

  dlg.returnValue = "";
  dlg.querySelector(".close").onclick = () => dlg.close("");
  filter.oninput = () => { selected = 0; draw(); };
  bindListNav(filter, {
    count: () => items.length,
    getIndex: () => selected,
    setIndex: (i) => { selected = i; },
    onRender: () => { draw(); list.querySelector(".selected")?.scrollIntoView({ block: "nearest" }); },
    onSelect: (i) => items[i] && dlg.close(items[i].id),
  });
  return new Promise((resolve) => {
    dlg.onclose = () => resolve(dlg.returnValue || null);
    skeleton(list);
    Promise.resolve(sessions)
      .then((result) => {
        if (dlg.open) {
          records = result;
          draw();
        }
      })
      .catch((err) => {
        if (dlg.open) list.textContent = err.message;
      });
    openPaneDialog(dlg);
    filter.focus();
  });
}
