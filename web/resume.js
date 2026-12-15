import { bindListNav, h, skeleton } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";

const dialogSeq = new WeakMap();

export function selectSession(root, sessions, current, { fork = false } = {}) {
  const dlg = root.querySelector("#resume-dialog"),
    filter = dlg.querySelector("input"),
    list = dlg.querySelector(".resume-list");
  if (dlg.open) dlg.close("");
  const seq = (dialogSeq.get(dlg) || 0) + 1;
  dialogSeq.set(dlg, seq);
  const isCurrent = () => dlg.open && dialogSeq.get(dlg) === seq;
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
  const closeBtn = dlg.querySelector(".close");
  closeBtn.onclick = () => dlg.close("");
  filter.oninput = () => { selected = 0; draw(); };
  bindListNav(filter, {
    count: () => items.length,
    getIndex: () => selected,
    setIndex: (i) => { selected = i; },
    onRender: () => { draw(); list.querySelector(".selected")?.scrollIntoView({ block: "nearest" }); },
    onSelect: (i) => items[i] && dlg.close(items[i].id),
  });
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (dialogSeq.get(dlg) === seq) dialogSeq.set(dlg, seq + 1);
      filter.oninput = null;
      filter.onkeydown = null;
      closeBtn.onclick = null;
      dlg.onclose = null;
      list.replaceChildren();
      records = [];
      items = [];
    };
    dlg.onclose = () => {
      if (settled) return;
      settled = true;
      const value = dlg.returnValue || null;
      cleanup();
      resolve(value);
    };
    skeleton(list);
    Promise.resolve(sessions)
      .then((result) => {
        if (!isCurrent()) return;
        records = result || [];
        draw();
      })
      .catch((err) => {
        if (!isCurrent()) return;
        list.textContent = err.message;
      });
    openPaneDialog(dlg);
    filter.focus();
  });
}
