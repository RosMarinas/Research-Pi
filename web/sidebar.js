import { icon, actionIcon, agentIcon } from "./icons.js";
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
  restarts,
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
  const busyHosts = new Set();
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
  function createTreeView(p) {
    const button = make("button", "worktree");
    button.dataset.workspace = p.id;
    const branch = make("i", "");
    icon(branch, "branch");
    const titleSpan = make("span", "");
    const statusBadge = make("small", "actor-status");
    const branchBadge = make("small", "tree-branch");
    button.append(branch, titleSpan);
    button.onclick = () => {
      const ws = getWorkspace();
      if (p !== ws.project || !p.connected) {
        switchProject(p);
        return;
      }
      const lead = leaves(ws.state.tree).find((x) => x.actor === "leader");
      if (lead) {
        activate(lead.id);
        frames.get(lead.id)?.focus();
      } else place(ws.state.active, "center", "leader");
      document.body.classList.remove("open");
    };

    const line = make("div", "worktree-line");
    const runtime = make("button", "worktree-toggle runtime-entry");
    runtime.dataset.tree = p.id;
    runtimeBadge(runtime, p);
    runtime.onclick = () => openTile(p, runtimePane);
    bindDrag(runtime, runtimePane, p);

    let actions = null;
    let menu = null;
    if (restartHost || stopHost) {
      actions = make("button", "worktree-toggle worktree-actions-btn");
      icon(actions, "more");
      actions.type = "button";
      actions.title = "Host actions";
      actions.onclick = (event) => {
        event.stopPropagation();
        activeMenuId = activeMenuId === p.id ? null : p.id;
        nav();
      };
      menu = make("div", "worktree-menu");
      menu.setAttribute("role", "menu");
      for (const [label, action] of [
        ["Restart Host", restartHost],
        ["Stop Host", stopHost],
      ]) {
        if (!action) continue;
        const item = make("button", action === stopHost ? "danger" : "", label);
        item.type = "button";
        item.setAttribute("role", "menuitem");
        item.onclick = async (event) => {
          event.stopPropagation();
          activeMenuId = null;
          busyHosts.add(p.id);
          nav();
          try {
            await action(p);
          } finally {
            busyHosts.delete(p.id);
            nav();
          }
        };
        menu.append(item);
      }
    }

    const toggle = make("button", "worktree-toggle", "›");
    toggle.onclick = async () => {
      const items = actorListState(p.id);
      items.open = !items.open;
      if (!items.open || p === getWorkspace().project) {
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

    let dragBound = false;
    let list = null;
    let fill = null;
    let lastToggleOpen = null;

    function ensureActors(items) {
      if (list) return list;
      list = make("div", "actors");
      const row = (id, label, role) => {
        const wrap = make("div", "actor-wrap"),
          b = make("button", "actor", null);
        b.dataset.actor = id;
        b.dataset.role = role || "general";
        const mark = make("span", "agent-mark");
        agentIcon(mark, role);
        b.append(
          mark,
          make(
            "span",
            "actor-name",
            label.replace(/^(pi|codex|antigravity) · /i, ""),
          ),
        );
        b.title = [label, role].filter(Boolean).join(" · ");
        b.onclick = () => {
          openTile(p, id);
          document.body.classList.remove("open");
        };
        const plus = make("button", "split-row", "◫");
        plus.title = "Split right";
        plus.setAttribute("aria-label", "Split right: " + label);
        plus.onclick = () => {
          if (p !== getWorkspace().project) switchProject(p);
          place(getWorkspace().state.active, "right", id);
        };
        wrap.append(b, plus);
        return wrap;
      };

      const results = make("div", "actor-results");
      let lastRoster, lastCurrent, lastIsCurrent, lastLoading, lastError;
      const rowCache = new Map();
      const filter = make("input", "");
      filter.type = "search";
      filter.placeholder = "Search actors";
      filter.value = items.query;
      const find = actionIcon(
        make("button", "actor-find"),
        "search",
        "Find actor",
      );

      fill = (
        rows = lastRoster || [],
        current = lastCurrent,
        isCurrent = p === getWorkspace().project,
        force = false,
      ) => {
        if (
          !force &&
          rows === lastRoster &&
          current === lastCurrent &&
          isCurrent === lastIsCurrent &&
          items.loading === lastLoading &&
          items.error === lastError
        )
          return;
        lastRoster = rows;
        lastCurrent = current;
        lastIsCurrent = isCurrent;
        lastLoading = items.loading;
        lastError = items.error;
        filter.hidden = !isCurrent || (!items.search && !items.query);
        find.hidden = !isCurrent || rows.length < 5;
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
              (["completed", "cancelled"].includes(a.status) &&
                Date.now() - Date.parse(a.updatedAt) < 300000) ||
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
            cached = {
              node: row(a.id, label, a.role),
              label,
              role: a.role,
              draggable: false,
            };
            rowCache.set(a.id, cached);
          }
          const b = cached.node.firstElementChild;
          if (isCurrent && !cached.draggable) {
            bindDrag(b, a.id, p);
            cached.draggable = true;
          } else if (!isCurrent && cached.draggable) {
            b.draggable = false;
            b.ondragstart = null;
            b.onpointerdown = null;
            cached.draggable = false;
          }
          b.classList.toggle("active", a.id === current);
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
            fill(lastRoster, lastCurrent, lastIsCurrent, true);
          };
          next.push(more);
        }
        reconcile(results, next);
        const present = new Set(rows.map((a) => a.id));
        for (const id of rowCache.keys())
          if (!present.has(id)) rowCache.delete(id);
      };

      filter.oninput = () => {
        items.query = filter.value;
        fill(lastRoster, lastCurrent, lastIsCurrent, true);
      };
      find.onclick = () => {
        items.search = !items.search;
        if (!items.search) filter.value = items.query = "";
        fill(lastRoster, lastCurrent, lastIsCurrent, true);
        if (items.search) filter.focus();
      };
      const rosterHead = make("div", "roster-head");
      rosterHead.append(make("span", "", "Agents"), find);
      list.append(rosterHead, filter, results);
      return list;
    }

    return {
      line,
      update({ isCurrent, busy, hostPhase, menuOpen, items }) {
        const displayName = treeName(p);
        button.classList.toggle("current", isCurrent);
        button.dataset.branch = p.treeLabel || "";
        button.title = [
          p.cwd,
          p.treeLabel,
          p.branchName,
          p.running ? "Host running" : "Host offline",
        ]
          .filter(Boolean)
          .join(" · ");
        button.setAttribute("aria-label", displayName + " · Leader");
        branch.className = p.connected ? "live" : "";
        if (titleSpan.textContent !== displayName)
          titleSpan.textContent = displayName;
        const showStatus = Boolean(
          p.connected && (hostPhase || (!busy && p.leaderStatus)),
        );
        const showBranch = Boolean(
          !showStatus && p.treeLabel && p.treeLabel !== displayName,
        );
        if (showStatus) statusLabel(statusBadge, hostPhase || p.leaderStatus);
        else if (showBranch && branchBadge.textContent !== p.treeLabel)
          branchBadge.textContent = p.treeLabel;
        reconcile(
          button,
          showStatus
            ? [branch, titleSpan, statusBadge]
            : showBranch
              ? [branch, titleSpan, branchBadge]
              : [branch, titleSpan],
        );
        const shouldDrag = isCurrent && Boolean(p.connected);
        if (shouldDrag && !dragBound) {
          bindDrag(button, "leader", p);
          dragBound = true;
        } else if (!shouldDrag && dragBound) {
          button.draggable = false;
          button.ondragstart = null;
          button.onpointerdown = null;
          dragBound = false;
        }
        const lineChildren = [button, runtime];
        if (p.connected && actions) {
          actions.disabled = busy;
          actions.setAttribute("aria-label", "Host actions for " + displayName);
          actions.setAttribute("aria-expanded", String(menuOpen));
          lineChildren.push(actions);
          if (menuOpen && menu) {
            for (const item of menu.children) item.disabled = busy;
            lineChildren.push(menu);
          }
        }
        if (p.connected) {
          if (lastToggleOpen !== items.open) {
            lastToggleOpen = items.open;
            icon(toggle, items.open ? "⌄" : "›");
          }
          toggle.setAttribute(
            "aria-label",
            (items.open ? "Collapse" : "Expand") + " actors for " + displayName,
          );
          toggle.setAttribute("aria-expanded", String(items.open));
          lineChildren.push(toggle);
        } else {
          list = null;
          fill = null;
        }
        reconcile(line, lineChildren);
      },
      mountActors(items, roster, currentActor, isCurrent) {
        const node = ensureActors(items);
        fill(roster, currentActor, isCurrent);
        return node;
      },
    };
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
        const busy = busyHosts.has(p.id);
        const isCurrent = p === project;
        const hostPhase = isCurrent ? null : restarts.get(p.id);
        const roster = isCurrent ? actors : items.rows;
        const currentActor = isCurrent
          ? leaves(state.tree).find((node) => node.id === state.active)?.actor
          : null;
        let view = treeViews.get(p);
        if (!view) {
          view = createTreeView(p);
          treeViews.set(p, view);
        }
        view.update({
          isCurrent,
          busy,
          hostPhase,
          menuOpen: activeMenuId === p.id,
          items,
        });
        children.push(view.line);
        if (p.connected && items.open) {
          children.push(view.mountActors(items, roster, currentActor, isCurrent));
        }
      }
    }
    reconcile(n, children);
    for (const key of groupHeaders.keys())
      if (!groups.has(key)) groupHeaders.delete(key);
    n.scrollTop = scroll;
  }
  return nav;
}
