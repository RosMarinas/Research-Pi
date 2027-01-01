import { starterCards, stageStarter } from "./starter-cards.js";
import { createSidebar } from "./sidebar.js";
import { subscribeWorkspace, openEventStream } from "./workspace-events.js";
import { statusLabel, isWorking } from "./status.js";
import { skeleton, waitFor, setText } from "./ui.js";
import { createPanePoller } from "./pane-poll.js";
import { removeLegacyEmptyPanes } from "./drafts.js";
import { api, bridgeStarting } from "./api.js";
import { mountAppearance, notificationsEnabled } from "./appearance.js";
import { leaf, leaves, change, insert, moveLeaf, geometry, dropSide, splitHandle, describeHandle, placeBounds as bounds } from "./tiles.js";
import { icon, iconLabel, mountIcons } from "./icons.js";
mountIcons(document);
const $ = (s) => document.querySelector(s);
const make = (tag, cls, text) => {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) {
    node.textContent = text;
    if (text.length === 1) icon(node, text);
  }
  return node;
};
const analysisPane = "@analysis";
const runtimePane = "@runtime";
const restarts = new Map();
let streamState = "connecting";
const runtimeCache = new Map();
const runtimeReads = new Set();
const rosterReads = new Map();
const paintedRuntime = new WeakMap();
const unreadState = new Map();
const knownActorStatus = new Map();
const seededActorProjects = new Set();
let leaderStatusSeeded = false;
const ACTIVE_ACTOR_STATUSES = new Set([
  "starting",
  "running",
  "streaming",
  "waiting",
]);
const NOTIFY_ACTOR_STATUSES = new Set([
  "completed",
  "failed",
  "input_required",
  "user",
]);
const URGENT_ACTOR_STATUSES = new Set(["failed", "input_required", "user"]);
const LEADER_DONE_STATUSES = new Set([
  "",
  "ready",
  "completed",
  "waiting",
  "input_required",
  "failed",
  "error",
]);
const LEADER_URGENT_STATUSES = new Set([
  "waiting",
  "input_required",
  "failed",
  "error",
]);
function normalizeActorId(actorId) {
  return !actorId || actorId === "research-leader" ? "leader" : actorId;
}
function unreadKey(p, actorId) {
  const projectId = typeof p === "string" ? p : p?.id;
  if (!projectId) return "";
  return projectId + ":" + normalizeActorId(actorId);
}
function isActivelyViewing(p, actorId) {
  if (!p || document.hidden || !companionPage.hidden) return false;
  if (project?.id !== p.id || !state) return false;
  const normalized = normalizeActorId(actorId);
  return leaves(state.tree).some(
    (n) => n.id === state.active && normalizeActorId(n.actor) === normalized,
  );
}
function addUnread(p, actorId, delta = 1, urgent = false) {
  const key = unreadKey(p, actorId);
  if (!key) return;
  const step = Math.max(1, Number(delta) || 1);
  const prev = unreadState.get(key) || { count: 0, urgent: false };
  const next = {
    count: Math.min(99, prev.count + step),
    urgent: prev.urgent || Boolean(urgent),
  };
  if (next.count === prev.count && next.urgent === prev.urgent) return;
  unreadState.set(key, next);
  nav();
}
function ensureUrgentUnread(p, actorId) {
  const key = unreadKey(p, actorId);
  if (!key) return;
  const prev = unreadState.get(key) || { count: 0, urgent: false };
  const next = {
    count: Math.min(99, Math.max(prev.count, 1)),
    urgent: true,
  };
  if (next.count === prev.count && next.urgent === prev.urgent) return;
  unreadState.set(key, next);
  nav();
}
function clearUnread(p, actorId) {
  const key = unreadKey(p, actorId);
  if (!key || !unreadState.has(key)) return;
  unreadState.delete(key);
  nav();
}
function clearActiveUnread() {
  if (!project || !state || document.hidden || !companionPage.hidden) return;
  const activeLeaf = leaves(state.tree).find((n) => n.id === state.active);
  if (!activeLeaf) return;
  if (isActivelyViewing(project, activeLeaf.actor)) {
    clearUnread(project, activeLeaf.actor);
  }
}
function getActorUnread(p, actorId) {
  return unreadState.get(unreadKey(p, actorId)) || null;
}
function getWorktreeUnread(p) {
  const projectId = typeof p === "string" ? p : p?.id;
  if (!projectId) return { count: 0, urgent: false };
  const prefix = projectId + ":";
  let count = 0;
  let urgent = false;
  for (const [key, entry] of unreadState) {
    if (!key.startsWith(prefix)) continue;
    count += entry.count || 0;
    if (entry.urgent) urgent = true;
  }
  return { count, urgent };
}
function trackActorStatuses(p, items = [], { isRuntimeRows = false } = {}) {
  if (!p?.id || !Array.isArray(items)) return;
  const projectId = p.id;
  const seeded = seededActorProjects.has(projectId);
  const runtimeUserIds = !isRuntimeRows
    ? new Set(
        (runtimeCache.get(projectId)?.rows || [])
          .filter((r) => r.group === "user")
          .map((r) => normalizeActorId(r.id)),
      )
    : null;
  for (const item of items) {
    const rawId = item?.id;
    if (!rawId) continue;
    const actorId = normalizeActorId(rawId);
    let nextStatus =
      isRuntimeRows && item.group === "user" ? "user" : item.status || "";
    if (
      !isRuntimeRows &&
      runtimeUserIds?.has(actorId) &&
      ACTIVE_ACTOR_STATUSES.has(nextStatus)
    ) {
      nextStatus = "user";
    }
    const key = projectId + ":" + actorId;
    const prevStatus = knownActorStatus.get(key);
    knownActorStatus.set(key, nextStatus);
    if (
      seeded &&
      prevStatus &&
      prevStatus !== nextStatus &&
      ACTIVE_ACTOR_STATUSES.has(prevStatus) &&
      NOTIFY_ACTOR_STATUSES.has(nextStatus) &&
      !isActivelyViewing(p, actorId)
    ) {
      addUnread(p, actorId, 1, URGENT_ACTOR_STATUSES.has(nextStatus));
    }
    if (
      isRuntimeRows &&
      item.group === "user" &&
      !isActivelyViewing(p, actorId)
    ) {
      ensureUrgentUnread(p, actorId);
    }
  }
  seededActorProjects.add(projectId);
}
const store = "rpi-workspace-layout-v1";
const { known: oldKnown, ...saved } = JSON.parse(
  localStorage.getItem(store) || '{"layouts":{},"known":{}}',
);
const {
  projects: legacyProjects,
  actors: legacyActors,
  project: legacyProject,
} = JSON.parse(localStorage.getItem("rpi-live-v1") || "{}");
const inventoryKey = "rpi-known-worktrees-v1";
const known = {
  ...legacyProjects,
  ...oldKnown,
  ...JSON.parse(localStorage.getItem(inventoryKey) || "{}"),
};
let stream;
let project,
  projects = [],
  actors = [],
  state,
  gesture = null,
  revision = 0,
  lastView;
let quickJumpFn, quickJumpPromise;
function openQuickJump(opts) {
  if (quickJumpFn) return quickJumpFn(opts);
  quickJumpPromise ??= import("./quick-jump.js").then(({ mountQuickJump }) =>
    (quickJumpFn = mountQuickJump({
      trees: () => projects,
      current: () => project,
      name: contextName,
      roster: readRoster,
      sessions: (p) => api("/api/projects/" + p.id + "/sessions"),
      open: (p, actor) => (actor ? openTile(p, actor) : switchProject(p)),
      split: (p, actor) => {
        closeCompanion();
        if (p !== project) switchProject(p);
        const targetId = leaves(state.tree).some((n) => n.id === state.active)
          ? state.active
          : leaves(state.tree)[0]?.id;
        if (targetId)
          place(
            targetId,
            "right",
            !actor || actor === "research-leader" ? "leader" : actor,
          );
        document.body.classList.remove("open");
      },
      resume: async (p, target) => {
        const base = "/api/projects/" + p.id;
        const { result } = await api(base + "/command", {
          id: crypto.randomUUID(),
          instance: p.instance,
          method: "state",
          params: {},
        });
        if (result.sessionId !== target)
          await api(base + "/resume", {
            instance: p.instance,
            sessionId: result.sessionId,
            target,
          });
        openTile(p, "leader");
      },
    })),
  );
  return quickJumpPromise.then((fn) => fn(opts));
}
window.addEventListener("keydown", (e) => {
  if (quickJumpFn) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    void openQuickJump();
  }
});
const jumpButton = $("#jump-open");
icon(jumpButton.firstElementChild, "search");
jumpButton.querySelector("kbd").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";
jumpButton.onclick = () => void openQuickJump();
const poller = createPanePoller();
const frames = new Map(),
  handles = new Map();
function write() {
  const recent = JSON.parse(localStorage.getItem(store) || "{}");
  saved.layouts = { ...saved.layouts, ...recent.layouts };
  if (project && state) saved.layouts[project.id] = state;
  localStorage.setItem(store, JSON.stringify(saved));
}
mountAppearance();
const shell = $("#app");
shell.classList.add("workspace-shell");
const sidebarKey = "rpi-sidebar-v1";
const sidebar = JSON.parse(
  localStorage.getItem(sidebarKey) || '{"width":260,"hidden":false}',
);
function needsMenu() {
  return innerWidth <= 700 || sidebar.hidden;
}
function sidebarMax() {
  return Math.max(172, Math.min(innerWidth - 80, 560));
}
function applySidebar() {
  shell.style.setProperty(
    "--sidebar-width",
    Math.min(sidebar.width, sidebarMax()) + "px",
  );
  shell.classList.toggle("sidebar-hidden", sidebar.hidden);
  shell.querySelector("aside").inert = sidebar.hidden && innerWidth > 700;
  $("#sidebar-grip").setAttribute(
    "aria-valuenow",
    String(Math.round(sidebar.width)),
  );
}
function toggleSidebar() {
  if (innerWidth <= 700) document.body.classList.toggle("open");
  else {
    sidebar.hidden = !sidebar.hidden;
    applySidebar();
    localStorage.setItem(sidebarKey, JSON.stringify(sidebar));
  }
  draw();
}
$("#hide-sidebar").onclick = toggleSidebar;
const grip = make("div", "");
grip.id = "sidebar-grip";
grip.tabIndex = 0;
grip.role = "separator";
grip.setAttribute("aria-label", "Sidebar width");
grip.setAttribute("aria-orientation", "vertical");
shell.append(grip);
let resizeStart = null;
const endSidebarResize = () => {
  if (!resizeStart) return;
  resizeStart = null;
  shell.classList.remove("resize-sidebar");
  localStorage.setItem(sidebarKey, JSON.stringify(sidebar));
};
grip.onpointerdown = (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  resizeStart = { x: e.clientX, w: grip.getBoundingClientRect().left + 4 };
  grip.setPointerCapture(e.pointerId);
  shell.classList.add("resize-sidebar");
};
grip.onpointermove = (e) => {
  if (resizeStart) {
    sidebar.width = Math.min(
      sidebarMax(),
      Math.max(172, resizeStart.w + e.clientX - resizeStart.x),
    );
    applySidebar();
  }
};
grip.onpointerup = endSidebarResize;
grip.onpointercancel = endSidebarResize;
grip.onkeydown = (e) => {
  if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
  e.preventDefault();
  sidebar.width = Math.max(
    172,
    Math.min(sidebarMax(), sidebar.width + (e.key === "ArrowLeft" ? -16 : 16)),
  );
  applySidebar();
  localStorage.setItem(sidebarKey, JSON.stringify(sidebar));
};
grip.ondblclick = () => {
  sidebar.width = 260;
  applySidebar();
  localStorage.setItem(sidebarKey, JSON.stringify(sidebar));
};
applySidebar();
window.addEventListener("resize", applySidebar);
window.addEventListener("keydown", (e) => {
  if (
    (e.metaKey || e.ctrlKey) &&
    e.key.toLowerCase() === "b" &&
    !e.altKey &&
    !e.shiftKey
  ) {
    e.preventDefault();
    toggleSidebar();
  }
});
const board = make("section", "tile-board"),
  canvas = make("div", "tile-canvas"),
  hint = make("div", "tile-hint");
hint.hidden = true;
canvas.append(hint);
board.append(canvas);
$("main").replaceWith(board);
// Keep the live panes mounted underneath the personal view, including editor drafts.
const companionButton = $("#companion-open");
icon(companionButton.firstElementChild, "compass");
const companionPage = make("section", "");
companionPage.id = "companion-page";
companionPage.hidden = true;
shell.append(companionPage);
let companionClient;
function closeCompanion() {
  if (companionPage.hidden) return;
  companionPage.hidden = true;
  board.inert = false;
  shell.classList.remove("view-companion");
  companionButton.setAttribute("aria-pressed", "false");
  companionClient?.hide();
  const url = new URL(location.href);
  for (const k of ["companion", "tab", "run", "item"]) url.searchParams.delete(k);
  history.replaceState(null, "", url);
  clearActiveUnread();
  draw();
}
async function showCompanion() {
  document.body.classList.remove("open");
  companionPage.hidden = false;
  board.inert = true;
  shell.classList.add("view-companion");
  companionButton.setAttribute("aria-pressed", "true");
  try {
    const { mountCompanion } = await import("./companion.js");
    if (companionPage.hidden) return;
    companionClient ??= mountCompanion(companionPage, {
      home: closeCompanion,
      menu: toggleSidebar,
      needsMenu,
      poller,
      workspaces: () => projects,
      openProject: (p) => { closeCompanion(); switchProject(p); },
      canPick: sessionInfo.localCapabilities.folderPicker,
      canReveal: sessionInfo?.localCapabilities?.revealInFinder !== false,
    });
    await companionClient.show();
  } catch (e) {
    companionPage.textContent = e.message;
    const back = make("button", "ui-btn ui-btn-ghost", "Back to workspace");
    back.onclick = closeCompanion;
    companionPage.append(back);
    companionClient = undefined;
  }
}
companionButton.onclick = () => void showCompanion();
const title = (id) =>
  id === runtimePane
    ? "Runtime"
    : id === analysisPane ? "Analysis"
    : id === "leader"
      ? "Leader"
      : actors.find((a) => a.id === id)?.label || id;
async function discover() {
  projects = await api("/api/worktrees");
  const discoveredGroups = new Set(projects.map((p) => p.projectKey)),
    ids = new Set(projects.map((p) => p.id));
  for (const p of projects)
    known[p.id] = {
      ...p,
      connected: false,
      running: false,
      instance: undefined,
    };
  if (oldKnown && !localStorage.getItem(inventoryKey)) removeLegacyEmptyPanes();
  localStorage.setItem(
    inventoryKey,
    JSON.stringify({
      ...JSON.parse(localStorage.getItem(inventoryKey) || "{}"),
      ...known,
    }),
  );
  // Keep offline projects visible, while Git remains authoritative for registered trees of a discovered project.
  projects.push(
    ...Object.values(known).filter(
      (p) => !ids.has(p.id) && !discoveredGroups.has(p.projectKey),
    ),
  );
  write();
}
function activate(id) {
  if (!frames.has(id) || state.active === id) return;
  state.active = id;
  write();
  for (const [k, f] of frames)
    f.parentElement.classList.toggle("focused", k === id);
  clearActiveUnread();
  nav();
}
function animateLayout(change) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return change();
  const before = new Map(
    [...frames].map(([id, f]) => [
      id,
      { content: f, rect: f.parentElement.getBoundingClientRect() },
    ]),
  );
  change();
  for (const [id, f] of frames) {
    const node = f.parentElement,
      old = before.get(id)?.rect,
      now = node.getBoundingClientRect();
    if (!now.width || !now.height) continue;
    const from = old
      ? {
          opacity: before.get(id).content === f ? 1 : 0,
          transformOrigin: "0 0",
          transform: `translate(${old.x - now.x}px,${old.y - now.y}px) scale(${old.width / now.width},${old.height / now.height})`,
        }
      : { opacity: 0 };
    node.animate([from, { transform: "none", opacity: 1 }], {
      duration: 160,
      easing: "ease-out",
    });
  }
}
function place(id, side, actor) {
  if (!state || !leaves(state.tree).some((n) => n.id === id)) return;
  const next = insert(state.tree, id, side, actor);
  state.tree = next.tree;
  state.active = next.selected;
  write();
  clearActiveUnread();
  animateLayout(draw);
  nav();
}
function closePane(id) {
  if (!state.tree.axis) return;
  const closedActor = frames.get(id)?.dataset.actor;
  const hostId = closedActor === analysisPane ? project.id + "-analysis" : project.id;
  state.tree = change(state.tree, id, () => null);
  if (id !== "main")
    localStorage.removeItem("rpi-live-pane-" + id + ":composer:" + hostId);
  if (state.active === id) state.active = leaves(state.tree)[0].id;
  if (
    closedActor === analysisPane &&
    !leaves(state.tree).some((n) => n.actor === analysisPane)
  ) {
    clearUnread(project, analysisPane);
  }
  clearActiveUnread();
  write();
  animateLayout(draw);
  nav();
}
function openTile(p, actor, source) {
  closeCompanion();
  if (p !== project) switchProject(p);
  const existing = leaves(state.tree).find((n) => n.actor === actor);
  if (existing) {
    activate(existing.id);
    frames.get(existing.id)?.focus();
  } else place(source || state.active, "center", actor);
  clearActiveUnread();
  document.body.classList.remove("open");
}
async function readRuntime(p, force = false) {
  if (restarts.has(p.id)) return;
  if (
    runtimeReads.has(p.id) ||
    (!force && Date.now() - (runtimeCache.get(p.id)?.checked || 0) < 4500)
  )
    return;
  runtimeReads.add(p.id);
  const instance = p.instance;
  let data;
  try {
    const [runtime, dock] = await Promise.all([
      api("/api/worktrees/" + p.id + "/runtime?watches=1"),
      p.connected ? api("/api/projects/" + p.id + "/command", {
        instance: p.instance, method: "runtime", params: { view: "dock" },
      }).then(reply => reply.result).catch(() => null) : null,
    ]);
    data = {
      rows: runtime.rows ?? runtime,
      frontierCursor: runtime.frontierCursor,
      watches: runtime.watches ?? [],
      mailboxStates: runtime.mailboxStates ?? {},
      retiredActorIds: runtime.retiredActorIds ?? [],
      pendingMailbox: runtime.pendingMailbox ?? [],
      autoSupersededCount: runtime.autoSupersededCount ?? 0,
      dock,
    };
  } catch (err) {
    data = { error: err.message };
  } finally {
    runtimeReads.delete(p.id);
  }
  if (restarts.has(p.id) || p.instance !== instance) return;
  const signature = JSON.stringify(data);
  const previous = runtimeCache.get(p.id);
  if (previous?.signature === signature) {
    previous.checked = Date.now();
    return;
  }
  runtimeCache.set(p.id, { ...data, signature, checked: Date.now() });
  if (Array.isArray(data.rows)) {
    trackActorStatuses(p, data.rows, { isRuntimeRows: true });
  }
  const badge = document.querySelector(".runtime-entry[data-tree='" + p.id + "']");
  if (badge) runtimeBadge(badge, p);
  if (project === p) {
    const statuses = new Map(actors.map(a => [a.id, a.status]));
    if (data.rows?.some(row => statuses.get(row.id) !== (row.group === "user" ? "user" : row.status))) {
      actorListState(p.id).checked = 0;
      void refreshActors();
    }
    for (const panel of canvas.querySelectorAll(".runtime-pane")) {
      paintRuntime(panel);
      if (previous?.frontierCursor!==data.frontierCursor || JSON.stringify(previous?.rows)!==JSON.stringify(data.rows)) panel.refreshFrontier?.();
    }
    for (const frame of frames.values()) {
      const summary = frame.shadowRoot?.querySelector("#runtime-count");
      if (summary) runtimeBadge(summary, p);
    }
  }
}
function runtimeBadge(button, p) {
  const {
    rows,
    dock,
    watches,
    mailboxStates,
    retiredActorIds,
    pendingMailbox,
    autoSupersededCount,
  } = runtimeCache.get(p.id) || {};
  if (button.id === "runtime-count") {
    const root = button.getRootNode();
    root.host.client?.setWatches(watches);
    if (mailboxStates || retiredActorIds || pendingMailbox) {
      root.host.client?.setRuntime?.({
        mailboxStates: mailboxStates || {},
        retiredActorIds: retiredActorIds || [],
        pendingMailbox: pendingMailbox || [],
        autoSupersededCount: autoSupersededCount || 0,
      });
    }
    const strip = root.querySelector("#leader-dock");
    strip.hidden = !dock || root.host.dataset.actor !== "leader";
    if (!strip.hidden) {
      const role = dock.policy === "analysis" ? "Analysis session" : dock.policy === "clean" ? "Clean context" :
        dock.attached ? "Leader here" : dock.owner ? "Leader elsewhere" : "Leader detached";
      const counts = ["active", "waiting", "unknown", "open"].filter(key => dock[key]).map(key => dock[key] + " " + key);
      strip.textContent = [role, "memory " + dock.freshness, ...(counts.length ? counts : ["idle"])].join(" · ");
      strip.title = strip.textContent + (dock.owner ? " · Owner " + dock.owner : "");
    }
  }
  const running = rows?.filter(r => r.group === "running").length;
  const user = rows?.filter(r => r.group === "user").length;
  const waiting = rows?.filter(r => r.group === "waiting").length;
  if (button.id === "runtime-count") button.hidden = !rows;
  if (rows) {
    const counts = [String(running), user && "?" + user, waiting && "◷ " + waiting];
    iconLabel(button, "agents", counts.filter(Boolean).join(" · "));
  } else {
    button.replaceChildren();
    icon(button, "agents");
  }
  button.title = treeName(p) + " · Runtime" + (rows ? " · " + running + " running · " + user + " awaiting you · " + waiting + " waiting" : "");
  button.setAttribute("aria-label", button.title);
}
function makeRuntime(id) {
  const panel = make("section", "tile-frame runtime-pane");
  panel.dataset.pane = id;
  panel.tabIndex = -1;
  panel.addEventListener("pointerdown", () => activate(id), true);
  panel.addEventListener("focusin", () => activate(id));
  const header = make("header", "");
  const menu = make("button", "runtime-menu", "☰");
  menu.title = "Project sidebar";
  menu.onclick = toggleSidebar;
  const heading = make("strong", "", "Runtime");
  heading.title = contextName(project) + " · Drag to split";
  bindDrag(header, runtimePane, project, id);
  header.append(menu, heading);
  const tabs = make("div", "runtime-tabs");
  const frontierTab = make("button", "", "研究图");
  const frontier = make("section", "rf-panel");
  const agentTools = make("div", "runtime-tools");
  const listTab = make("button", "", "Tasks");
  const history = make("button", "", "Experiments");
  const agents = make("button", "runtime-agents-tab", "Subagent");
  const experiments = make("div", "experiment-history");
  const body = make("div", "runtime-body");
  const p = project;
  const openFrameFile = (frame, path, opts) => {
    if (
      opts &&
      (opts.videoTime != null || opts.videoTick != null) &&
      frame.shadowRoot
    ) {
      const surface = frame.shadowRoot.querySelector(".tile-client");
      if (surface) {
        const link = document.createElement("a");
        link.hidden = true;
        link.href = "#";
        link.dataset.projectFile = path;
        if (opts.videoTime != null) link.dataset.videoTime = String(opts.videoTime);
        if (opts.videoTick != null) link.dataset.videoTick = String(opts.videoTick);
        surface.append(link);
        link.click();
        setTimeout(() => link.remove(), 10000);
        return;
      }
    }
    frame.client.openFile(path, opts);
  };
  let expLoader;
  const load = async (focus) => {
    if (!expLoader) {
      const { mountExperimentHistory } = await import("./experiment-history.js");
      expLoader = mountExperimentHistory(
        experiments,
        () => api("/api/worktrees/" + p.id + "/experiments"),
        {
          project: p,
          openQuestion: ref => showFrontier(ref),
          openFile: (path, opts) => {
            if (!p.connected && !browsingOffline) {
              browsingOffline = true;
              $("#workspace-error")?.replaceChildren();
              draw();
            }
            const existing = leaves(state.tree).find((n) => n.actor === "leader");
            if (!existing) place(id, "right", "leader");
            const frame = frames.get(existing?.id || state.active);
            if (frame?.client) openFrameFile(frame, path, opts);
            else if (frame) frame.pendingFile = { path, opts };
          },
        },
      );
    }
    return focus ? expLoader.focus(focus) : expLoader(true);
  };
  const treeTab = make("button", "", "Collaboration"),
    lanes = make("div", "runtime-timeline");
  lanes.hidden = true;
  let version = 0, graph;
  const selectTab=tab=>{
    frontier.hidden=tab!==frontierTab;
    agentTools.hidden=tab!==agents;
    for(const b of [frontierTab,history,agents])b.setAttribute("aria-pressed",String(tab===b));
  };
  const showFrontier=async ref=>{
    const turn=++version;
    selectTab(frontierTab);
    lanes.hidden=body.hidden=experiments.hidden=true;
    try{
      if(!graph){
        skeleton(frontier);
        const {mountFrontier}=await import("./frontier-panel.js");
        if(turn!==version)return;
        graph=mountFrontier(frontier,{
          read:through=>api("/api/worktrees/"+p.id+"/frontier"+(through==null?"":"?through="+through)),
          openExperiments:focus=>show(true,focus),
          openAgent:actor=>openTile(p,actor,id),
          discuss:p.connected?(n,customPrompt)=>{
            openTile(p,"leader",id);
            const frame=frames.get(state.active);
            const text=customPrompt||("围绕研究问题 "+n.id+" 讨论。"+n.question+"\n");
            if(frame?.client?.insertResearchPrompt)frame.client.insertResearchPrompt(text);
            else stageStarter(p.id,state.active,text);
          }:null,
        });
      }
      await graph.load({id:ref});
      if (workspacePollsStarted) scheduleRuntimePoll();
    }catch(error){frontier.textContent=error.message}
  };
  panel.showQuestion=showFrontier;
  panel.refreshFrontier=()=>{if(!frontier.hidden)void graph?.refresh()};
  treeTab.onclick = async () => {
    const turn = ++version;
    body.hidden = experiments.hidden = true;
    lanes.hidden = false;
    selectTab(agents);
    listTab.setAttribute("aria-pressed","false");
    treeTab.setAttribute("aria-pressed","true");
    skeleton(lanes);
    try {
      const [board, { drawDelegationTree }] = await Promise.all([
        api("/api/worktrees/" + p.id + "/board"),
        import("./runtime-graph.js"),
      ]);
      if (turn === version && panel.isConnected)
        drawDelegationTree(lanes, board, {
          getRuntime: () => runtimeCache.get(p.id),
          open: (actorId) =>
            openTile(
              p,
              actorId === "research-leader" ? "leader" : actorId,
              panel.dataset.pane,
            ),
          split: (actorId) =>
            place(
              panel.dataset.pane,
              "right",
              actorId === "research-leader" ? "leader" : actorId,
            ),
        });
    } catch (e) {
      if (turn === version) lanes.textContent = e.message;
    }
  };
  function show(experimentTab,focus) {
    version++;
    selectTab(experimentTab?history:agents);
    listTab.setAttribute("aria-pressed","true");
    lanes.hidden = true;
    treeTab.setAttribute("aria-pressed", "false");
    history.setAttribute("aria-pressed", String(experimentTab));
    agents.setAttribute("aria-pressed", String(!experimentTab));
    experiments.hidden = !experimentTab;
    body.hidden = experimentTab;
    if (experimentTab) load(focus);
    else {
      paintRuntime(panel);
      readRuntime(p);
      if (workspacePollsStarted) scheduleRuntimePoll();
    }
  }
  history.onclick = () => show(true);
  agents.onclick = () => show(false);
  listTab.onclick=agents.onclick;
  frontierTab.onclick=()=>showFrontier();
  tabs.append(frontierTab, history, agents);
  agentTools.append(listTab,treeTab);
  panel.append(header,tabs,frontier,experiments,agentTools,body,lanes);
  showFrontier();
  return panel;
}
function paintRuntime(panel) {
  const id = panel.dataset.pane;
  panel.querySelector(".runtime-menu").hidden = !needsMenu();
  const data = runtimeCache.get(project.id);
  panel.querySelector(".runtime-agents-tab").textContent =
    "Subagent" + (data?.rows?.length ? " · " + data.rows.length : "");
  const body = panel.querySelector(".runtime-body");
  if (
    body.hidden ||
    (paintedRuntime.has(panel) && paintedRuntime.get(panel) === data)
  )
    return;
  paintedRuntime.set(panel, data);
  body.replaceChildren();
  if (!project.connected)
    body.append(make("small", "", "Host offline · Recent snapshot"));
  if (!data || data.error || !data.rows.length) {
    body.append(
      make(
        "p",
        data?.error ? "runtime-error" : "",
        !data ? "Loading…" : data.error || "No active subagents",
      ),
    );
    return;
  }
  for (const [group, label] of [
    ["user", "Waiting for you"],
    ["waiting", "Waiting"],
    ["running", "Running"],
  ]) {
    const rows = data.rows.filter((row) => row.group === group);
    if (!rows.length) continue;
    body.append(make("h3", "", label + " · " + rows.length));
    for (const row of rows) {
      const button = make("button", "runtime-actor");
      button.dataset.actor = row.id;
      const status = make("small", "actor-status");
      statusLabel(status, row.group === "user" ? "user" : row.status);
      button.append(status);
      button.append(make("span", "", row.label));
      if (row.detail && row.detail !== row.label)
        button.append(make("small", "", row.detail));
      button.title = "Open " + row.label;
      if (project.connected) bindDrag(button, row.id);
      button.onclick = async () => {
        const p = project;
        if (p.connected) return openTile(p, row.id, id);
        button.disabled = true;
        try {
          const result = await api("/api/open", { cwd: p.cwd });
          if (p !== project) return;
          await discover();
          if (p !== project) return;
          const live = projects.find((tree) => tree.id === result.id);
          if (!live) throw Error("Project is not connected");
          project = null;
          switchProject(live);
          openTile(live, row.id);
        } catch (err) {
          body.append(make("p", "runtime-error", err.message));
        } finally {
          button.disabled = false;
        }
      };
      body.append(button);
      if(row.question){
        const link=make("button","rf-actor-question",row.question.ref+" · "+row.question.question+" ↗");
        link.onclick=()=>panel.showQuestion(row.question.ref);
        body.append(link);
      }
    }
  }
}
function mountPane(id, content) {
  const pane = make("div", "workspace-pane");
  const close = make("button", "pane-close", "×");
  close.type = "button";
  close.title = "Close pane";
  close.setAttribute("aria-label", close.title);
  close.onclick = () => closePane(id);
  content.paneClose = close;
  content.dataset.pane = id;
  pane.append(content, close);
  canvas.append(pane);
  frames.set(id, content);
}
function removePane(content) {
  content.analysisEvents?.close();
  content.client?.dispose();
  content.parentElement.remove();
}
const baseTitle = document.title,
  attention = new Set();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    attention.clear();
    document.title = baseTitle;
    clearActiveUnread();
  }
});
function markAttention(p, id, status) {
  if (!document.hidden || p !== project) return;
  attention.add(p.id + ":" + id);
  document.title = "(" + attention.size + ") " + baseTitle;
  if (
    notificationsEnabled() &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    try {
      const n = new Notification(contextName(p), {
        body: title(id) + (status ? " · " + status : " needs attention"),
        tag: p.id + ":" + id,
      });
      n.onclick = () => {
        window.focus();
        openTile(p, id === "research-leader" ? "leader" : id);
        n.close();
      };
    } catch {}
  }
}
function mountChat(content, node) {
  const workspace = project;
  const analysis = node.actor === analysisPane;
  const analysisPath = "/api/projects/" + workspace.id + "/analysis";
  const notifyShell = (action, actorId) => {
    if (!content.isConnected || workspace !== project) return;
    if (action === "analysis") {
      const focusExisting = () => {
        const existing = leaves(state.tree).find(n => n.actor === analysisPane);
        if (!existing) return false;
        activate(existing.id);
        frames.get(existing.id)?.focus();
        return true;
      };
      if (focusExisting()) return;
      return api(analysisPath, {}).then(() => {
        if (workspace === project && content.isConnected && !focusExisting()) place(node.id, "right", analysisPane);
      });
    }
    if (action === "actor-status") {
      actorListState(workspace.id).checked = 0;
      void refreshActors();
    }
    if (!analysis && action === "leader-status" && workspace.leaderStatus !== actorId) {
      workspace.leaderStatus = actorId;
      nav();
    }
    if (!analysis && action === "instance-changed" && actorId?.instance) {
      if (workspace.instance !== actorId.instance) {
        Object.assign(workspace, actorId);
        const listed = projects.find((item) => item.id === workspace.id);
        if (listed && listed !== workspace) Object.assign(listed, actorId);
        actorListState(workspace.id).checked = 0;
        runtimeCache.delete(workspace.id);
        for (const frame of frames.values()) {
          if (frame !== content && frame.dataset.actor !== analysisPane)
            frame.client?.syncInstance?.(actorId);
        }
      }
    }
    if (action === "attention" && document.hidden) {
      markAttention(workspace, node.actor, actorId);
    }
    if (action === "unread-message") {
      const info = actorId;
      if (!isActivelyViewing(workspace, node.actor) || info?.scrolledUp) {
        addUnread(workspace, node.actor, info?.count || 1, Boolean(info?.urgent));
      }
    }
    if (action === "read-messages") {
      if (isActivelyViewing(workspace, node.actor)) {
        clearUnread(workspace, node.actor);
      }
    }
    if (action === "actor") {
      const target = actorId === "research-leader" ? "leader" : actorId;
      if (target === "leader" || actors.some(a => a.id === target)) openTile(workspace, target, node.id);
    }
    if (action === "runtime-mailbox-updated" && actorId) {
      const cached = runtimeCache.get(workspace.id) || { rows: [], watches: [] };
      const next = {
        ...cached,
        mailboxStates: actorId.mailboxStates ?? cached.mailboxStates ?? {},
        retiredActorIds: actorId.retiredActorIds ?? cached.retiredActorIds ?? [],
        pendingMailbox: actorId.pendingMailbox ?? cached.pendingMailbox ?? [],
        autoSupersededCount:
          actorId.autoSupersededCount ?? cached.autoSupersededCount ?? 0,
        checked: Date.now(),
      };
      next.signature = JSON.stringify({
        rows: next.rows,
        frontierCursor:next.frontierCursor,
        watches: next.watches,
        mailboxStates: next.mailboxStates,
        retiredActorIds: next.retiredActorIds,
        pendingMailbox: next.pendingMailbox,
        autoSupersededCount: next.autoSupersededCount,
        dock: next.dock,
      });
      runtimeCache.set(workspace.id, next);
      for (const frame of frames.values()) {
        frame.client?.setRuntime?.(next);
      }
    }
    if (action === "refresh-runtime") void readRuntime(workspace, true);
    if (action === "runtime") {
      openTile(workspace, runtimePane, node.id);
      canvas.querySelector(".runtime-pane .runtime-agents-tab")?.click();
    }
    if (action === "watch") {
      if (actorId) openTile(workspace, actorId, node.id);
      else void openQuickJump({actorsOnly:workspace});
    }
    if (action === "start") openDialog(workspace.cwd);
    if (action === "focus") activate(node.id);
    if (action === "menu") toggleSidebar();
    if (action === "split")
      place(
        node.id,
        "right",
        actors.find((a) => a.id !== node.actor)?.id || "leader",
      );
  };
  const load = () =>
    Promise.all([import("./live.js"), analysis ? api(analysisPath) : workspace])
      .then(([{ mountConversation }, paneHost]) => {
        if (!content.isConnected) return;
        content.client = mountConversation(content, {
          workspace: paneHost,
          actorId: analysis ? "leader" : node.actor,
          paneId: node.id,
          actorLabel: id => actors.find(a => a.id === id)?.label,
          notifyShell,
          poller,
          canReveal: sessionInfo?.localCapabilities?.revealInFinder !== false,
        });
        if (restarts.has(workspace.id)) content.client.setRestarting(true);
        if (analysis) {
          content.analysisEvents = openEventStream(
            "/api/projects/" + paneHost.id + "/events?stream=message",
            {
              events: ["changed", "notice", "speed", "delta", "model-error", "tool"],
              onEvent: (type, e) => content.client?.event(type, e.data),
              onOpen: () => content.client?.event("changed", "{}"),
            },
          );
        }
        const header = content.shadowRoot.querySelector("main > header");
        bindDrag(header, node.actor, workspace, node.id);
        content.client.layout(content.layout);
        runtimeBadge(content.shadowRoot.querySelector("#runtime-count"), workspace);
        if (browsingOffline && state.active === node.id && !content.pendingFile)
          content.client.openFiles();
        if (content.pendingFile) {
          const pending = content.pendingFile;
          delete content.pendingFile;
          if (typeof pending === "string") {
            content.client.openFile(pending);
          } else if (
            pending.opts &&
            (pending.opts.videoTime != null || pending.opts.videoTick != null) &&
            content.shadowRoot?.querySelector(".tile-client")
          ) {
            const link = document.createElement("a");
            link.hidden = true;
            link.href = "#";
            link.dataset.projectFile = pending.path;
            if (pending.opts.videoTime != null)
              link.dataset.videoTime = String(pending.opts.videoTime);
            if (pending.opts.videoTick != null)
              link.dataset.videoTick = String(pending.opts.videoTick);
            content.shadowRoot.querySelector(".tile-client").append(link);
            link.click();
            setTimeout(() => link.remove(), 10000);
          } else {
            content.client.openFile(pending.path, pending.opts);
          }
        }
        // Keep the close button with Chat when Files or Preview takes the right edge.
        header.append(content.paneClose);
      })
      .catch((error) => {
        if (!content.isConnected) return;
        const retry = make("button", "ui-btn ui-btn-primary", analysis ? "Open Analysis" : "Reload");
        retry.onclick = async () => {
          if (analysis) {
            retry.disabled = true;
            try { await api(analysisPath, {}); }
            catch (err) { retry.previousElementSibling.textContent = err.message; retry.disabled = false; return; }
            if (!content.isConnected) return;
          }
          removePane(content);
          frames.delete(node.id);
          draw();
        };
        const surface = content.shadowRoot || content;
        surface.replaceChildren(
          make("p", "runtime-error", error.message),
          retry,
        );
      });
  load();
}
let browsingOffline = false;
function draw() {
  if (!state || !project) return;
  if (
    !project.connected && !browsingOffline &&
    !leaves(state.tree).some((n) => n.actor === runtimePane)
  ) {
    frames.forEach(removePane);
    handles.forEach(node => { node.dispose(); node.remove(); });
    frames.clear();
    handles.clear();
    lastView = null;
    const p = project;
    const start = make(
      "button",
      "",
      (p.running ? "Connect to" : "Start") + " Leader",
    );
    start.onclick = () => openDialog(p.cwd);
    const browse = make("button", "offline-files", "Browse files");
    browse.onclick = () => {
      browsingOffline = true;
      $("#workspace-error").replaceChildren();
      draw();
    };
    start.className = "open-project-action";
    const page = workspaceTitle(treeName(p));
    const path = make("p", "workspace-path", p.cwd);
    page.append(path, start, browse);
    $("#workspace-error").replaceChildren(page);
    return;
  }
  lastView = geometry(state.tree, board.clientWidth, board.clientHeight);
  Object.assign(canvas.style, {
    width: lastView.w + "px",
    height: lastView.h + "px",
  });
  for (const [id, node] of frames)
    if (!lastView.panes.some((r) => r.n.id === id)) {
      removePane(node);
      frames.delete(id);
    }
  for (const [id, node] of handles)
    if (!lastView.bars.some((r) => r.n.id === id)) {
      node.dispose();
      node.remove();
      handles.delete(id);
    }
  for (const r of lastView.panes) {
    let f = frames.get(r.n.id);
    const isRuntime = r.n.actor === runtimePane;
    if (
      f &&
      (f.classList.contains("runtime-pane") !== isRuntime ||
        (!isRuntime && f.dataset.actor !== r.n.actor))
    ) {
      removePane(f);
      frames.delete(r.n.id);
      f = null;
    }
    if (!f) {
      f = isRuntime
        ? makeRuntime(r.n.id)
        : make("section", "tile-frame conversation");
      f.dataset.actor = r.n.actor;
      f.tabIndex = -1;
      mountPane(r.n.id, f);
      if (!isRuntime) mountChat(f, r.n);
    }
    const pane = f.parentElement;
    const multiple = !!state.tree.axis;
    pane.classList.toggle("focused", state.active === r.n.id);
    pane.toggleAttribute("data-split", multiple);
    f.paneClose.hidden = !multiple;
    bounds(pane, r);
    if (isRuntime) {
      $("#workspace-error")?.replaceChildren();
      paintRuntime(f);
      if (!runtimeCache.has(project.id)) readRuntime(project);
      continue;
    }
    const drawer = needsMenu();
    if (f.layout?.multiple !== multiple || f.layout.drawer !== drawer) {
      f.layout = { multiple, drawer, contextName: contextName(project) };
      f.client?.layout(f.layout);
    }
    f.title = title(r.n.actor);
  }
  for (const r of lastView.bars) {
    let bar = handles.get(r.n.id);
    if (!bar) {
      bar = splitHandle(canvas, () => lastView?.bars.find(b => b.n.id === r.n.id),
        (ratio, persist) => resize(r.n.id, ratio, persist), "Resize pane");
      bar.dataset.id = r.n.id;
      handles.set(r.n.id, bar);
      canvas.append(bar);
    }
    describeHandle(bar, r);
  }
}
function resize(id, ratio, persist) {
  const r = lastView.bars.find((b) => b.n.id === id);
  if (!r) return;
  r.n.ratio = Math.min(r.max / r.size, Math.max(r.min / r.size, ratio));
  draw();
  if (persist) write();
}
function hit(x, y) {
  const rect = canvas.getBoundingClientRect(),
    cx = x - rect.left,
    cy = y - rect.top;
  const r = lastView?.panes.find(
    (r) => cx >= r.x && cx < r.x + r.w && cy >= r.y && cy < r.y + r.h,
  );
  if (!r) return;
  const side = dropSide(
    { left: rect.left + r.x, top: rect.top + r.y, width: r.w, height: r.h },
    x,
    y,
  );
  return { r, side };
}
let hintPosition;
function mark(target) {
  const position = target && target.r.n.id + ":" + target.side;
  if (hintPosition === position) return;
  hintPosition = position;
  const previous = !hint.hidden && hint.getBoundingClientRect();
  hint.hidden = !target;
  if (!target) return;
  const { r, side } = target;
  const box = { ...r };
  if (side === "left" || side === "right") {
    box.w /= 2;
    if (side === "right") box.x += box.w;
  }
  if (side === "top" || side === "bottom") {
    box.h /= 2;
    if (side === "bottom") box.y += box.h;
  }
  hint.style.width = box.w + "px";
  hint.style.height = box.h + "px";
  hint.style.transform = `translate(${box.x}px,${box.y}px)`;
  if (previous && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const next = hint.getBoundingClientRect();
    hint.animate(
      [
        {
          transformOrigin: "0 0",
          transform: `translate(${box.x + previous.left - next.left}px,${box.y + previous.top - next.top}px) scale(${previous.width / box.w},${previous.height / box.h})`,
        },
        { transform: hint.style.transform },
      ],
      { duration: 100, easing: "ease-out" },
    );
  }
  hint.textContent = {
    left: "Split left",
    right: "Split right",
    top: "Split top",
    bottom: "Split bottom",
    center: gesture?.source ? "Swap panes" : "Replace conversation",
  }[side];
}
function finish() {
  gesture = null;
  mark(null);
  canvas.classList.remove("interacting");
}
window.addEventListener("pointermove", (e) => {
  if (!gesture || gesture.pointer !== e.pointerId) return;
  if (
    !gesture.started &&
    Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) < 5
  )
    return;
  if (gesture.owner !== project) {
    const drag = gesture;
    shell.setPointerCapture(e.pointerId);
    switchProject(drag.owner);
    gesture = drag;
    if (!project.connected && !lastView) {
      place(state.active, "center", runtimePane);
    }
  }
  gesture.started = true;
  shell.setPointerCapture(e.pointerId);
  canvas.classList.add("interacting");
  document.body.classList.remove("open");
  const target = hit(e.clientX, e.clientY);
  mark(target?.r.n.id === gesture.source ? null : target);
});
window.addEventListener("pointerup", (e) => {
  if (!gesture || e.pointerId !== gesture.pointer) return;
  const g = gesture;
  finish();
  if (!g.started) return;
  const t = hit(e.clientX, e.clientY);
  if (t && g.source && g.source !== t.r.n.id) {
    state.tree = moveLeaf(state.tree, g.source, t.r.n.id, t.side);
    state.active = g.source;
    write();
    animateLayout(draw);
    nav();
  } else if (t && !g.source) {
    place(t.r.n.id, t.side, g.actor);
  }
  window.addEventListener(
    "click",
    (e) => {
      e.stopImmediatePropagation();
      e.preventDefault();
    },
    { capture: true, once: true, signal: AbortSignal.timeout(150) },
  );
});
window.addEventListener("pointercancel", () => {
  finish();
});
window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (gesture) finish();
  else if (e.target === document.body && !document.querySelector("dialog[open], :popover-open"))
    frames.get(state?.active)?.client?.handleWorkspaceEscape?.(e);
});
const expandedRepos = new Set(),
  disclosures = new Map();
function actorListState(id) {
  if (!disclosures.has(id))
    disclosures.set(id, {
      open: id === project?.id,
      all: false,
      query: "",
      rows: [],
      error: "",
      loading: false,
    });
  return disclosures.get(id);
}
function treeName(p) {
  return p.main ? "main" : p.name;
}
function contextName(p) {
  return [p.projectName || p.name, treeName(p)].join(" / ");
}
function bindDrag(b, id, owner = project, source = null) {
  if (source) {
    b.classList.add("pane-move-handle");
    b.title = "Drag to move pane · drop in center to swap";
  } else {
    b.draggable = true;
    b.ondragstart = (e) => e.preventDefault();
  }
  b.onpointerdown = (e) => {
    // Buttons and the inner file-layout title have their own gestures.
    if (source && (!state?.tree.axis || e.target.closest("button, a, input, select, [draggable=true]"))) return;
    if (e.isPrimary && e.button === 0) {
      gesture = {
        kind: "drag",
        source,
        pointer: e.pointerId,
        actor: id,
        owner,
        x: e.clientX,
        y: e.clientY,
        started: false,
      };
      b.setPointerCapture(e.pointerId);
    }
  };
}
const connection = $("#host-connection");
const progress = make("div", "host-progress");
progress.hidden = true;
progress.setAttribute("aria-hidden", "true");
board.append(progress);
const connectionLabels = {
  connected: "Host connected",
  connecting: "Connecting…",
  restarting: "Restarting Host…",
  reconnecting: "Reconnecting…",
  offline: "Host offline",
  disconnected: "Disconnected",
};
function paintConnection() {
  const phase = restarts.get(project?.id);
  let state = streamState;
  if (!project?.connected) state = "offline";
  else if (!navigator.onLine) state = "disconnected";
  else if (phase) state = phase;
  connection.hidden = !project;
  connection.dataset.connection = state;
  setText(connection, connectionLabels[state]);
  progress.hidden = !phase;
}

async function restartHost(p) {
  if (restarts.has(p.id)) return;
  restarts.set(p.id, "restarting");
  if (project?.id === p.id) {
    stream?.close();
    $("#workspace-error").replaceChildren();
    for (const frame of frames.values()) frame.client?.setRestarting(true);
  }
  paintConnection();
  nav();
  try {
    const path = "/api/projects/" + p.id;
    const { instance } = await api(path + "/restart", {});
    restarts.set(p.id, "reconnecting");
    paintConnection();
    nav();
    // A process can be running before its session bridge is ready.
    const ready = await waitFor(async () => {
      try {
        const { result } = await api(path + "/command", {
          method: "state", instance, params: { view: "actor", sharedRead: true },
        });
        return result?.ready && result.sessionId;
      } catch (error) {
        if (bridgeStarting(error) || error.message === "Project is not connected") return false;
        throw error;
      }
    }, { interval: 500 });
    if (!ready) throw Error("Timed out waiting for the new Host session");
    p.instance = instance;
    const listed = projects.find(item => item.id === p.id);
    if (listed) Object.assign(listed, { instance, connected: true, running: true });
    runtimeCache.delete(p.id);
    actorListState(p.id).checked = 0;
  } catch (error) {
    $("#workspace-error").replaceChildren(make("small", "restart-error",
      contextName(p) + " · " + error.message));
  } finally {
    restarts.delete(p.id);
    if (project?.id === p.id) {
      project.instance = p.instance;
      for (const frame of frames.values()) frame.client?.setRestarting(false, p.instance);
      connectProject(project, "reconnecting");
    }
    paintConnection();
  }
}
async function stopHost(p) {
  if (
    typeof window.confirm === "function" &&
    !window.confirm(
      "Stop the background Research Pi Host for " +
        treeName(p) +
        "? Other projects and Web Hub will keep running.",
    )
  ) {
    return;
  }
  try {
    const wasActive = project?.id === p.id;
    await api("/api/projects/" + p.id + "/stop", {});
    runtimeCache.delete(p.id);
    await discover();
    if (wasActive) {
      project = null;
      const next =
        projects.find((x) => x.connected) ||
        projects.find((x) => x.id === p.id) ||
        projects[0];
      if (next) switchProject(next);
      else {
        nav();
        draw();
      }
    } else {
      nav();
    }
  } catch (err) {
    $("#workspace-error").replaceChildren(
      make("small", "", err.message || "Failed to stop Host"),
    );
  }
}
const nav = createSidebar({
  getWorkspace: () => ({ projects, project, actors, state }),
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
  activate: id => { closeCompanion(); activate(id); clearActiveUnread(); },
  frames,
  place,
  bindDrag,
  runtimeBadge,
  openTile,
  runtimePane,
  getActorUnread,
  getWorktreeUnread,
  refreshRoster(p) {
    actorListState(p.id).checked = 0;
    void readRuntime(p, true);
    return p === project ? refreshActors() : readRoster(p);
  },
});
async function readRoster(p) {
  const cached = actorListState(p.id);
  if (cached.instance === p.instance && Date.now() - cached.checked < 4500)
    return cached.rows;
  const instance = p.instance;
  const key = p.id + "\0" + (instance || "");
  const inFlight = rosterReads.get(key);
  if (inFlight) return inFlight;
  const request = api("/api/projects/" + p.id + "/command", {
    id: crypto.randomUUID(),
    instance,
    method: "actors",
    params: { view: "sidebar" },
  })
    .then(({ result }) => {
      if (p.instance !== instance) return cached.rows;
      cached.rows = result || [];
      cached.instance = instance;
      cached.checked = Date.now();
      trackActorStatuses(p, cached.rows);
      return cached.rows;
    })
    .finally(() => {
      if (rosterReads.get(key) === request) rosterReads.delete(key);
    });
  rosterReads.set(key, request);
  return request;
}
async function refreshActors() {
  if (!project?.connected || restarts.has(project.id)) return;
  const p = project,
    instance = p.instance,
    seq = revision;
  try {
    const roster = await readRoster(p);
    if (
      seq === revision && p.instance === instance &&
      (actorListState(p.id).error ||
        JSON.stringify(actors) !== JSON.stringify(roster))
    ) {
      actorListState(p.id).error = "";
      actors = roster;
      for (const frame of frames.values()) frame.client?.refreshRoutes?.();
      nav();
      draw();
    }
  } catch (err) {
    if (seq === revision && p.instance === instance && !restarts.has(p.id)) {
      const items = actorListState(p.id);
      items.error = bridgeStarting(err) ? "Connecting…" : err.message;
      if (items.open) nav();
    }
  }
}
function switchProject(p) {
  closeCompanion();
  if (p.id === project?.id) {
    document.body.classList.remove("open");
    return;
  }
  finish();
  stream?.close();
  revision++;
  browsingOffline = false;
  project = p;
  expandedRepos.add(p.projectKey || p.id);
  const roster = actorListState(p.id);
  actors = roster.instance === p.instance ? roster.rows : [];
  document.body.classList.remove("open");
  // Changing worktrees disposes the previous subscriptions and pane instances.
  frames.forEach(removePane);
  frames.clear();
  shell.classList.toggle("workspace-live", !!p.connected);
  handles.forEach(f => { f.dispose(); f.remove(); });
  handles.clear();
  lastView = null;
  Object.assign(
    saved.layouts,
    JSON.parse(localStorage.getItem(store) || "{}").layouts,
  );
  state = saved.layouts[p.id] ??= {
    tree: leaf(legacyActors?.[p.id] || "leader", "main"),
    active: "main",
  };
  (saved.lastTree ??= {})[p.projectKey || p.id] = p.id;
  saved.project = p.id;
  clearActiveUnread();
  write();
  nav();
  $("#workspace-error").replaceChildren();
  draw();
  connectProject(p);
}
function connectProject(p, initial = "connecting") {
  streamState = initial;
  paintConnection();
  if (!p.connected || restarts.has(p.id)) return;
  refreshActors();
  readRuntime(p);
  stream = subscribeWorkspace(
    p,
    frames,
    () => project,
    readRoster,
    (id) => markAttention(p, id),
    () => {
      actorListState(p.id).checked = 0;
      refreshActors();
      readRuntime(p, true);
    },
    state => {
      if (p !== project) return;
      if (state === "connecting" && streamState === "reconnecting") return;
      streamState = state;
      paintConnection();
    },
  );
}
const folderDialog = $("#openProject"),
  folderInput = folderDialog.querySelector("input"),
  browse = $("#browse-folder");
let dialogGeneration = 0;
folderDialog.addEventListener("close", () => {
  dialogGeneration++;
  folderDialog.classList.remove("drag-folder");
});
async function browseFolder() {
  const generation = dialogGeneration;
  browse.disabled = true;
  try {
    const picked = await api("/api/choose-folder", {});
    if (!folderDialog.open || generation !== dialogGeneration) return;
    if (picked.path) {
      folderInput.value = picked.path;
      folderDialog
        .querySelector("form")
        .requestSubmit(folderDialog.querySelector('[type="submit"]'));
    } else if (!picked.available) {
      $("#openError").textContent = "Drop a folder or enter directory path";
      folderInput.focus();
    }
  } catch (e) {
    if (folderDialog.open && generation === dialogGeneration)
      $("#openError").textContent = e.message;
  } finally {
    browse.disabled = false;
  }
}
function openDialog(path = "", starter = "") {
  folderDialog.dataset.starter = starter;
  folderInput.value = path;
  $("#openError").textContent = "";
  folderDialog.showModal();
  if (!path && !browse.hidden) browseFolder();
}
browse.onclick = browseFolder;
folderDialog.ondragover = (e) => {
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  folderDialog.classList.add("drag-folder");
};
folderDialog.ondragleave = (e) => {
  if (!folderDialog.contains(e.relatedTarget))
    folderDialog.classList.remove("drag-folder");
};
folderDialog.ondrop = async (e) => {
  e.preventDefault();
  folderDialog.classList.remove("drag-folder");
  $("#openError").textContent = "";
  const dt = e.dataTransfer,
    entry = dt.items[0]?.webkitGetAsEntry?.(),
    name = entry?.name || dt.files[0]?.name;
  if (entry?.isFile || dt.files.length > 1) {
    $("#openError").textContent = "Drop a single folder";
    return;
  }
  let path =
    dt
      .getData("text/uri-list")
      .split(/\r?\n/)
      .find((s) => s && !s.startsWith("#")) || dt.getData("text/plain").trim();
  const generation = dialogGeneration;
  try {
    if (path.startsWith("file:")) {
      const u = new URL(path);
      path =
        u.hostname && u.hostname !== "localhost"
          ? ""
          : decodeURIComponent(u.pathname);
    }
    if (!path.startsWith("/") && name)
      path = (await api("/api/dropped-folder", { name })).path || "";
    if (!folderDialog.open || generation !== dialogGeneration) return;
    if (!path.startsWith("/")) {
      folderInput.value = "";
      $("#openError").textContent =
        "The browser only provided the folder name; click Choose folder or enter the path";
      return;
    }
    folderInput.value = path;
    folderInput.focus();
  } catch (err) {
    if (generation === dialogGeneration)
      $("#openError").textContent = err.message;
  }
};
$("#add").onclick = () => openDialog();
$("#cancelOpen").onclick = () => $("#openProject").close();
$("#openProject .close").onclick = () => $("#openProject").close();
$("#shade").onclick = () => document.body.classList.remove("open");
$("#openProject form").onsubmit = async (e) => {
  e.preventDefault();
  const submit =
    e.submitter || e.currentTarget.querySelector('[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const { id } = await api("/api/open", {
      cwd: $("#openProject input").value.trim(),
    });
    await discover();
    $("#openProject").close();
    project = null;
    const opened = projects.find((p) => p.id === id);
    switchProject(opened);
    if (folderDialog.dataset.starter) {
      openTile(opened, "leader");
      stageStarter(id, state.active, folderDialog.dataset.starter);
    }
  } catch (err) {
    $("#openError").textContent = err.message;
  } finally {
    submit.disabled = false;
  }
};
new ResizeObserver(draw).observe(board);
let workspacePollsStarted = false;
function pollWorkspace(id, delay, run) {
  const nextDelay = () => (typeof delay === "function" ? delay() : delay);
  const tick = () => {
    Promise.resolve()
      .then(run)
      .catch(() => {})
      .finally(() => poller.schedule(id, id, tick, nextDelay()));
  };
  poller.schedule(id, id, tick, nextDelay());
  return () => poller.schedule(id, id, tick, nextDelay());
}
let scheduleRuntimePoll = () => {};
async function refreshLeaderStatuses() {
  const current = project;
  const states = await api("/api/worktree-status");
  if (current !== project) return;
  let changed = false;
  for (const p of projects) {
    const oldStatus = p.leaderStatus || "";
    const status = states[p.id] || "";
    if (status !== p.leaderStatus) {
      p.leaderStatus = status;
      changed = true;
      if (leaderStatusSeeded && !isActivelyViewing(p, "leader")) {
        const finishedWork =
          isWorking(oldStatus) && LEADER_DONE_STATUSES.has(status);
        const enteredWaiting =
          !["waiting", "input_required"].includes(oldStatus) &&
          ["waiting", "input_required"].includes(status);
        if (finishedWork || enteredWaiting) {
          addUnread(p, "leader", 1, LEADER_URGENT_STATUSES.has(status));
        }
      }
    }
  }
  leaderStatusSeeded = true;
  if (changed) nav();
}
function runtimePanelVisible() {
  return Boolean(canvas.querySelector(".runtime-body:not([hidden]), .runtime-pane .rf-panel:not([hidden])"));
}
function startWorkspacePolls() {
  if (workspacePollsStarted) return;
  workspacePollsStarted = true;
  pollWorkspace("workspace-leader-status", 4000, () => refreshLeaderStatuses());
  pollWorkspace("workspace-roster", 20000, async () => {
    await refreshActors();
    if (
      project &&
      (project.connected || canvas.querySelector(".runtime-pane")) &&
      !runtimePanelVisible() &&
      Date.now() - (runtimeCache.get(project.id)?.checked || 0) >= 19000
    )
      await readRuntime(project);
  });
  scheduleRuntimePoll = pollWorkspace(
    "workspace-runtime",
    () => (runtimePanelVisible() ? 5000 : 20000),
    () => {
      if (!project) return;
      if (runtimePanelVisible()) return readRuntime(project);
      if (
        (runtimeCache.get(project.id)?.watches?.length ||
          runtimeCache.get(project.id)?.pendingMailbox?.length) &&
        Date.now() - (runtimeCache.get(project.id)?.checked || 0) >= 19000
      )
        return readRuntime(project);
    },
  );
}
const restore = make("button", "", "☰");
restore.id = "restore-sidebar";
restore.setAttribute("aria-label", "Expand sidebar");
restore.title = "Expand sidebar";
restore.onclick = toggleSidebar;
board.append(restore);
const error = make("div", "");
error.id = "workspace-error";
board.append(error);

let sessionInfo = {
  remote: false,
  localCapabilities: { folderPicker: true, revealInFinder: true },
};
function applyCapabilities() {
  const canPick = sessionInfo?.localCapabilities?.folderPicker !== false;
  browse.hidden = !canPick;
  if (!canPick) folderInput.placeholder = "Enter absolute project path";
}
async function ensureSession() {
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ""));
  const hashToken = hashParams.get("token");
  if (hashToken) {
    history.replaceState(null, "", location.pathname + location.search);
    await api("/api/login", { token: hashToken });
  }
  try {
    sessionInfo = await api("/api/session-info");
    applyCapabilities();
    return true;
  } catch (err) {
    if (err.status !== 401) throw err;
    if (["127.0.0.1", "localhost"].includes(location.hostname)) {
      await api("/api/local-session", {}, false);
      sessionInfo = await api("/api/session-info");
      applyCapabilities();
      return true;
    }
    return false;
  }
}
function workspaceTitle(title) {
  const page = make("section", "workspace-welcome");
  const heading = make("div", "welcome-heading");
  const figure = make("div", "orbit-study");
  figure.ariaHidden = "true";
  // Oblique views of successive circular sections of a torus.
  for (let i = 0; i < 56; i++) {
    const angle = i * 2 * Math.PI / 56;
    const ring = make("i", "");
    ring.style.transform = `matrix(${Math.cos(angle)},${0.48 * Math.sin(angle)},0,0.88,${86 * Math.cos(angle)},${41 * Math.sin(angle)})`;
    figure.append(ring);
  }
  heading.append(make("h1", "", title), figure);
  page.append(heading);
  return page;
}
async function bootWorkspace() {
  await discover();
  startWorkspacePolls();
  const p =
    projects.find((x) => x.id === (saved.project || legacyProject)) ||
    projects.find((x) => x.connected) ||
    projects[0];
  if (p) switchProject(p);
  else {
    nav();
    const page = workspaceTitle("Research workspace");
    const start = make("button", "open-project-action", "Open project");
    const arrow = make("span", "");
    icon(arrow, "next");
    start.append(arrow);
    start.onclick = () => openDialog();
    page.append(make("p", "", "Open a project folder to work with your research agents."), start,
      starterCards((text) => openDialog("", text), "Start with a question"));
    error.replaceChildren(page);
  }
  companionButton.hidden = false;
  if (new URLSearchParams(location.search).has("companion")) await showCompanion();
}
function renderRemoteAuth() {
  const form = make("form", "remote-auth-card");
  const title = make("strong", "", "Sign in to Research Pi");
  const hintText = make(
    "p",
    "",
    "Open the #token=... URL printed by pi web status (or ./run-pi.sh web status), or paste the access token below.",
  );
  const inputToken = make("input", "");
  inputToken.type = "password";
  inputToken.placeholder = "Access token";
  inputToken.autocomplete = "current-password";
  inputToken.required = true;
  const submit = make("button", "", "Sign in");
  submit.type = "submit";
  const authErr = make("small", "remote-auth-error", "");
  form.append(title, hintText, inputToken, submit, authErr);
  form.onsubmit = async (e) => {
    e.preventDefault();
    submit.disabled = true;
    authErr.textContent = "";
    try {
      await api("/api/login", { token: inputToken.value.trim() });
      sessionInfo = await api("/api/session-info");
      applyCapabilities();
      error.replaceChildren();
      await bootWorkspace();
    } catch (err) {
      authErr.textContent = err.message;
    } finally {
      submit.disabled = false;
    }
  };
  error.replaceChildren(form);
}

try {
  if (await ensureSession()) await bootWorkspace();
  else renderRemoteAuth();
} catch (err) {
  error.textContent = err.message;
}
