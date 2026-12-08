import { icon, actionIcon } from "./icons.js";
import { reconcile } from "./ui.js";
import { statusLabel } from "./status.js";
import { leaves } from "./tiles.js";
import { bridgeStarting } from "./api.js";
export function createSidebar({
  getWorkspace,
  $,
  make,
  expandedRepos,
  saved,
  switchProject,
  restartHost,
  stopHost,
  actorListState,
  treeName,
  activate,
  frames,
  place,
  bindDrag,
  runtimeBadge,
  openTile,
  runtimePane,
  readRoster,
}) {
  const groupHeaders = new Map();
  const treeViews = new WeakMap();
  let activeMenuId = null;
  let busyHostId = null;
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", (event) => {
      if (activeMenuId && !event.target?.closest?.(".worktree-line")) {
        activeMenuId = null;
        nav();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && activeMenuId) {
        activeMenuId = null;
        nav();
      }
    });
  }
  function nav() {
    const { projects, project, actors, state } = getWorkspace();
    const n = $("nav");
    const scroll = n.scrollTop;
    const children = [];
    const groups = Map.groupBy(projects, (p) => p.projectKey || p.id);
    for (const [groupKey, trees] of groups) {
      const label = trees[0].projectName || trees[0].name;
      const inGroup = trees.some((p) => p === project);
      const expanded = expandedRepos.has(groupKey);
      let groupButton = groupHeaders.get(groupKey);
      if (!groupButton) {
        groupButton = make("button", "project");
        groupHeaders.set(groupKey, groupButton);
        groupButton.append(
          make("span", "", "▱"),
          make("b", "", label),
          make("span", "", expanded ? "⌄" : "›"),
        );
      }
      groupButton.querySelector("b").textContent = label;
      icon(groupButton.lastElementChild, expanded ? "⌄" : "›");
      groupButton.setAttribute("aria-expanded", String(expanded));
      groupButton.title = trees.find((p) => p.main)?.cwd || trees[0].cwd;
      groupButton.onclick = () => {
        if (inGroup) {
          if (expanded) expandedRepos.delete(groupKey);
          else expandedRepos.add(groupKey);
          nav();
          return;
        }
        expandedRepos.add(groupKey);
        switchProject(
          trees.find((p) => p.id === saved.lastTree?.[groupKey]) ||
            trees.find((p) => p.main && p.connected) ||
            trees.find((p) => p.connected) ||
            trees[0],
        );
      };
      children.push(groupButton);
      if (!expanded) continue;
      for (const p of trees.toSorted(
        (a, b) =>
          Number(b.main) - Number(a.main) ||
          Number(b.connected) - Number(a.connected) ||
          (a.treeLabel || a.name).localeCompare(b.treeLabel || b.name),
      )) {
        const items = actorListState(p.id);
        const roster = p === project ? actors : items.rows;
        const currentActor =
          p === project
            ? leaves(getWorkspace().state.tree).find(
                (n) => n.id === getWorkspace().state.active,
              )?.actor
            : null;
        const viewKey = JSON.stringify([
          p === project,
          p.connected,
          p.leaderStatus,
          activeMenuId === p.id,
          busyHostId === p.id,
          items.open,
          items.loading,
          items.error,
        ]);
        let view = treeViews.get(p);
        if (view?.key === viewKey) {
          children.push(view.line);
          if (view.list) {
            children.push(view.list);
            view.fill(roster, currentActor);
          }
          continue;
        }
        view = { key: viewKey };
        treeViews.set(p, view);
        const button = make(
          "button",
          "worktree" + (p === project ? " current" : ""),
        );
        button.dataset.workspace = p.id;
        button.dataset.branch = p.treeLabel || "";
        button.title = [
          p.cwd,
          p.treeLabel,
          p.branchName,
          p.running ? "Host running" : "Host offline",
        ]
          .filter(Boolean)
          .join(" · ");
        button.append(
          make("i", p.connected ? "live" : ""),
          make("span", "", treeName(p)),
        );
        if (p.connected && p.leaderStatus) {
          const badge = make("small", "actor-status");
          statusLabel(badge, p.leaderStatus);
          button.append(badge);
        } else if (p.treeLabel && p.treeLabel !== treeName(p))
          button.append(make("small", "tree-branch", p.treeLabel));
        button.setAttribute("aria-label", treeName(p) + " · Leader");
        button.onclick = () => {
          if (p !== project || !p.connected) {
            switchProject(p);
            return;
          }
          const lead = leaves(getWorkspace().state.tree).find(
            (x) => x.actor === "leader",
          );
          if (lead) {
            activate(lead.id);
            frames.get(lead.id)?.focus();
          } else place(getWorkspace().state.active, "center", "leader");
          document.body.classList.remove("open");
        };
        if (p === project && p.connected) bindDrag(button, "leader");
        const line = make("div", "worktree-line");
        const runtime = make("button", "worktree-toggle runtime-entry");
        runtime.dataset.tree = p.id;
        runtimeBadge(runtime, p);
        runtime.onclick = () => openTile(p, runtimePane);
        bindDrag(runtime, runtimePane, p);
        line.append(button, runtime);
        if (p.connected && (restartHost || stopHost)) {
          const actions = make("button", "worktree-toggle worktree-actions-btn", "⋯");
          actions.type = "button";
          actions.disabled = busyHostId === p.id;
          actions.title = "Host actions";
          actions.setAttribute("aria-label", "Host actions for " + treeName(p));
          actions.setAttribute("aria-expanded", String(activeMenuId === p.id));
          actions.onclick = (event) => {
            event.stopPropagation();
            activeMenuId = activeMenuId === p.id ? null : p.id;
            nav();
          };
          line.append(actions);
          if (activeMenuId === p.id) {
            const menu = make("div", "worktree-menu");
            menu.setAttribute("role", "menu");
            if (restartHost) {
              const restartBtn = make("button", "", busyHostId === p.id ? "Restarting…" : "Restart Host");
              restartBtn.type = "button";
              restartBtn.setAttribute("role", "menuitem");
              restartBtn.disabled = busyHostId === p.id;
              restartBtn.onclick = async (event) => {
                event.stopPropagation();
                activeMenuId = null;
                busyHostId = p.id;
                nav();
                try {
                  await restartHost(p);
                } finally {
                  busyHostId = null;
                  nav();
                }
              };
              menu.append(restartBtn);
            }
            if (stopHost) {
              const stopBtn = make("button", "danger", busyHostId === p.id ? "Stopping…" : "Stop Host");
              stopBtn.type = "button";
              stopBtn.setAttribute("role", "menuitem");
              stopBtn.disabled = busyHostId === p.id;
              stopBtn.onclick = async (event) => {
                event.stopPropagation();
                activeMenuId = null;
                busyHostId = p.id;
                nav();
                try {
                  await stopHost(p);
                } finally {
                  busyHostId = null;
                  nav();
                }
              };
              menu.append(stopBtn);
            }
            line.append(menu);
          }
        }
        view.line = line;
        children.push(line);
        if (!p.connected) continue;
        const toggle = make(
          "button",
          "worktree-toggle",
          items.open ? "⌄" : "›",
        );
        toggle.setAttribute(
          "aria-label",
          (items.open ? "Collapse" : "Expand") + " actors for " + treeName(p),
        );
        toggle.setAttribute("aria-expanded", String(items.open));
        line.append(toggle);
        toggle.onclick = async () => {
          items.open = !items.open;
          if (!items.open || p === project) {
            nav();
            return;
          }
          items.loading = true;
          items.error = "";
          nav();
          try {
            items.rows = await readRoster(p);
          } catch (e) {
            items.error = bridgeStarting(e) ? "Connecting…" : e.message;
          } finally {
            items.loading = false;
            nav();
          }
        };
        if (!items.open) continue;
        const list = make("div", "actors");
        view.list = list;
        children.push(list);
        const row = (id, label, role) => {
          const wrap = make("div", "actor-wrap"),
            b = make("button", "actor", null);
          b.dataset.actor = id;
          b.classList.toggle(
            "active",
            id ===
              leaves(getWorkspace().state.tree).find(
                (n) => n.id === getWorkspace().state.active,
              )?.actor,
          );
          b.append(
            make("span", "ico", role?.[0]?.toUpperCase() || "π"),
            make("span", "actor-name", label.replace(/^(pi|codex|antigravity) · /i, "")),
          );
          b.title = [label, role].filter(Boolean).join(" · ");
          if (p === project) bindDrag(b, id);
          b.onclick = () => {
            openTile(p, id);
            document.body.classList.remove("open");
          };
          const plus = make("button", "split-row", "◫");
          plus.title = "Split right";
          plus.setAttribute("aria-label", "Split right: " + label);
          plus.onclick = () => {
            if (p !== project) switchProject(p);
            place(getWorkspace().state.active, "right", id);
          };
          wrap.append(b, plus);
          return wrap;
        };

        const results = make("div", "actor-results");
        let lastRoster, lastCurrent;
        const rowCache = new Map();
        const fill = (
          rows = lastRoster,
          current = lastCurrent,
          force = false,
        ) => {
          if (!force && rows === lastRoster && current === lastCurrent) return;
          lastRoster = rows;
          lastCurrent = current;
          filter.hidden =
            p !== getWorkspace().project || (!items.search && !items.query);
          find.hidden = p !== getWorkspace().project || rows.length < 5;
          const next = [];
          const query = items.query.toLowerCase();
          const shown = rows.filter((a) =>
            query
              ? [a.id, a.label, a.role, a.status]
                  .join(" ")
                  .toLowerCase()
                  .includes(query)
              : items.all ||
                a.id === current ||
                (["completed","cancelled"].includes(a.status) && Date.now() - Date.parse(a.updatedAt) < 300000) ||
                [
                  "user",
                  "starting",
                  "running",
                  "input_required",
                  "waiting",
                  "cancelling",
                ].includes(a.status),
          );
          for (const a of shown) {
            const label = a.label || a.id;
            let cached = rowCache.get(a.id);
            if (!cached || cached.label !== label || cached.role !== a.role) {
              cached = { node: row(a.id, label, a.role), label, role: a.role };
              rowCache.set(a.id, cached);
            }
            cached.node.firstElementChild.classList.toggle(
              "active",
              a.id === current,
            );
            const b = cached.node.firstElementChild;
            b.setAttribute("aria-current", a.id === current ? "true" : "false");
            let status = b.querySelector(".actor-status");
            if (!status) {
              status = make("small", "actor-status");
              b.append(status);
            }
            statusLabel(status, a.status);
            if (a.role) status.append(document.createTextNode(" · " + a.role));
            next.push(cached.node);
          }
          if (!rows.length)
            next.push(
              make(
                "small",
                "actor-empty",
                items.loading ? "Loading…" : items.error || "No subagents",
              ),
            );
          if (!query && (items.all || shown.length < rows.length)) {
            const more = make(
              "button",
              "actor",
              items.all ? "Active actors only" : "All actors · " + rows.length,
            );
            more.onclick = () => {
              items.all = !items.all;
              fill(lastRoster, lastCurrent, true);
            };
            next.push(more);
          }
          reconcile(results, next);
          const activeRow = results.querySelector(".actor.active");
          if (activeRow) {
            requestAnimationFrame(() => {
              if (activeRow.isConnected) {
                results.style.setProperty(
                  "--active-top",
                  activeRow.getBoundingClientRect().top -
                    results.getBoundingClientRect().top +
                    "px",
                );
                results.style.setProperty(
                  "--active-height",
                  activeRow.offsetHeight + "px",
                );
              }
            });
          } else results.style.setProperty("--active-height", "0px");
          const present = new Set(rows.map((a) => a.id));
          for (const id of rowCache.keys())
            if (!present.has(id)) rowCache.delete(id);
        };
        const filter = make("input", "");
        filter.type = "search";
        filter.placeholder = "Search actors";
        filter.value = items.query;
        filter.oninput = () => {
          items.query = filter.value;
          fill(lastRoster, lastCurrent, true);
        };
        const find = actionIcon(
          make("button", "actor-find"),
          "search",
          "Find actor",
        );

        find.onclick = () => {
          items.search = !items.search;
          if (!items.search) filter.value = items.query = "";
          fill(lastRoster, lastCurrent, true);
          if (items.search) filter.focus();
        };
        const rosterHead = make("div", "roster-head");
        rosterHead.append(make("span", "", "Agents"), find);
        list.append(rosterHead, filter);
        view.fill = fill;
        fill(roster, currentActor);
        list.append(results);
      }
    }
    reconcile(n, children);
    for (const key of groupHeaders.keys())
      if (!groups.has(key)) groupHeaders.delete(key);
    n.scrollTop = scroll;
  }
  return nav;
}
