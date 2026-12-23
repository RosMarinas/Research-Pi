import { bindListNav, h, skeleton } from "./ui.js";
import { icon, iconLabel } from "./icons.js";
import { openPaneDialog } from "./pane-dialog.js";

// A fork is its own resumable file. In-file tree navigation is intentionally
// absent here. Link only to sessions already scoped to the same worktree.
export function sessionTree(records, matches, collapsed) {
  const nodes = new Map(records.map(item => [item.id, {
    item, children: [], latest: item.modified, visible: !matches,
  }]));
  const roots = [];
  for (const node of nodes.values()) {
    const parent = nodes.get(node.item.parentId);
    let cursor = parent;
    while (cursor && cursor !== node) cursor = cursor.parent;
    if (parent && !cursor) {
      node.parent = parent;
      parent.children.push(node);
    } else roots.push(node);
  }
  const result = [];
  function update(node) {
    node.visible ||= matches?.has(node.item.id);
    for (const child of node.children) {
      update(child);
      if (child.visible) node.visible = true;
      if (child.latest > node.latest) node.latest = child.latest;
    }
  }
  function visit(siblings, depth) {
    siblings.sort((a,b) => b.latest.localeCompare(a.latest));
    for (const node of siblings) {
      if (!node.visible) continue;
      const { id } = node.item;
      const expanded = !!matches || !collapsed.has(id);
      result.push({ item: matches?.get(id) || node.item, depth, expanded,
        context: !!matches && !matches.has(id), children: node.children.some(n => n.visible) });
      if (expanded) visit(node.children, depth + 1);
    }
  }
  roots.forEach(update);
  visit(roots, 0);
  return result;
}

function highlight(text, query) {
  if (!query) return text;
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return text;
  return [text.slice(0, start), h("mark", null, text.slice(start, start + query.length)), text.slice(start + query.length)];
}

export function selectSession(root, sessions, current, { fork = false, search } = {}) {
  const dlg = root.querySelector("#resume-dialog"),
    filter = dlg.querySelector("input"),
    list = dlg.querySelector(".resume-list"),
    closeBtn = dlg.querySelector(".close");
  if (dlg.open) return Promise.resolve(null);
  let records, results, selected = 0, buttons = [], tree = false, timer, request = 0;
  const collapsed = new Set(), toggles = new Map();
  let closed = false;
  const status = h("span", { className: "resume-count", role: "status" });
  const recent = h("button", { type: "button", onclick: () => setView(false) });
  const branches = h("button", { type: "button", onclick: () => setView(true) });
  iconLabel(recent, "clock", "Recent");
  iconLabel(branches, "branch", "Tree");
  const bar = h("div", { className: "resume-bar" },
    h("div", { className: "resume-modes", role: "group", "aria-label": "Session view" }, recent, branches), status);
  if (!fork) dlg.insertBefore(bar, list);
  dlg.classList.toggle("resume-history", !fork);
  dlg.querySelector("strong").textContent = fork ? "Fork from message" : "Resume session";
  filter.placeholder = fork ? "Search messages" : "Search titles, messages or session ID";
  filter.setAttribute("aria-label", filter.placeholder);
  filter.value = "";
  dlg.returnValue = "";
  closeBtn.onclick = () => dlg.close("");

  function setView(value) {
    tree = value;
    selected = 0;
    list.scrollTop = 0;
    draw();
    filter.focus();
  }

  function draw() {
    recent.setAttribute("aria-pressed", String(!tree));
    branches.setAttribute("aria-pressed", String(tree));
    if (!results) return;
    const query = filter.value.trim().replace(/\s+/g, " ");
    const hits = results.filter(r => r.id !== current);
    status.textContent = query ? hits.length + (hits.length === 1 ? " match" : " matches")
      : hits.length + (hits.length === 1 ? " session" : " sessions");
    const rows = tree ? sessionTree(records, query ? new Map(hits.map(x => [x.id, x])) : null, collapsed)
      : hits.map(item => ({ item, depth: 0 }));
    buttons = [];
    toggles.clear();
    list.replaceChildren(...rows.map(({item, depth, children, expanded, context}) => {
      const active = item.id === current;
      const choose = h("button", {
        type: "button", className: "resume-choice", disabled: active || context,
        onclick: () => dlg.close(item.id), title: item.name,
      }, h("strong", null, highlight(item.name, query)));
      if (!active && !context) buttons.push(choose);
      if (fork) return choose;
      if (item.snippet) {
        choose.append(h("span", {className:"resume-snippet"},
          h("b", null, item.role === "user" ? "You · " : "Assistant · "),
          highlight(item.snippet, query)));
      } else if (!query && item.preview) {
        choose.append(h("span", {className:"resume-preview"}, item.preview));
      }
      const date = new Date(item.modified).toLocaleString(undefined, {
        year:"numeric", month:"short", day:"numeric", hour:"numeric", minute:"2-digit",
      });
      choose.append(h("small", null,
        active && h("b", null, "Current"),
        item.analysis && h("b", null, "Analysis"),
        h("span", null, date),
        h("code", null, highlight(item.id.slice(-8), query)),
        item.turns > 0 && h("span", null, item.turns + (item.turns === 1 ? " turn" : " turns")),
        !tree && item.parentId && h("span", {title:"Parent session"}, "From " + item.parentId.slice(-8)),
        item.inherited && h("span", null, "Inherited match")));
      let toggle;
      if (children && !query) {
        toggle = h("button", {
          type:"button", className:"resume-toggle", "aria-expanded":String(expanded),
          "aria-label":(expanded ? "Collapse " : "Expand ") + item.name,
          onclick: () => {
            if (expanded) collapsed.add(item.id); else collapsed.delete(item.id);
            draw();
            toggles.get(item.id)?.focus({preventScroll:true});
          },
        });
        icon(toggle, "expand");
        toggles.set(item.id, toggle);
      }
      const row = h("div", {
        className: "resume-row" + (tree ? " is-tree" : "") + (depth ? " is-child" : ""),
        style: "--depth:" + Math.min(depth, 7),
      }, toggle, choose);
      return row;
    }));
    selected = Math.max(0, Math.min(selected, buttons.length - 1));
    buttons[selected]?.classList.add("selected");
    if (!rows.length)
      list.textContent = query ? "No matches" : fork ? "No user messages to fork from" : "No other saved sessions in this worktree";
  }

  function refresh() {
    const turn = ++request;
    clearTimeout(timer);
    selected = 0;
    list.scrollTop = 0;
    const query = filter.value.trim();
    if (!records) return;
    if (!query || !search) {
      results = query ? records.filter(s => [s.name, s.id, s.modified].join(" ").toLowerCase().includes(query.toLowerCase())) : records;
      draw();
      return;
    }
    results = null;
    buttons = [];
    status.textContent = "Searching…";
    list.replaceChildren();
    timer = setTimeout(async () => {
      try {
        const found = await search(query);
        if (!dlg.open || request !== turn) return;
        results = found;
        draw();
      } catch (err) {
        if (!dlg.open || request !== turn) return;
        status.textContent = "";
        list.textContent = err.message;
      }
    }, 140);
  }

  filter.oninput = refresh;
  bindListNav(filter, {
    count: () => buttons.length,
    getIndex: () => selected,
    setIndex: i => { buttons[selected]?.classList.remove("selected"); selected = i; },
    onRender: () => {
      buttons[selected]?.classList.add("selected");
      buttons[selected]?.scrollIntoView({ block: "nearest" });
    },
    onSelect: i => buttons[i]?.click(),
  });
  return new Promise(resolve => {
    dlg.onclose = () => {
      closed = true;
      request++;
      clearTimeout(timer);
      filter.oninput = filter.onkeydown = closeBtn.onclick = dlg.onclose = null;
      bar.remove();
      list.replaceChildren();
      resolve(dlg.returnValue || null);
    };
    skeleton(list);
    draw();
    openPaneDialog(dlg);
    filter.focus();
    Promise.resolve(sessions).then(data => {
      if (closed || !dlg.open) return;
      records = data || [];
      refresh();
    }).catch(err => {
      if (!closed && dlg.open) list.textContent = err.message;
    });
  });
}
