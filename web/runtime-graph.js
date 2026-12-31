import { element } from "./ui.js";
import { formatDuration, formatRelativeAge } from "./format.js";

const logClockFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function middleEllipsis(text, maxLen = 19) {
  const value = String(text || "");
  if (value.length <= maxLen) return value;
  const tail = Math.min(7, Math.max(4, Math.floor((maxLen - 1) * 0.38)));
  const head = Math.max(4, maxLen - 1 - tail);
  return value.slice(0, head) + "…" + value.slice(-tail);
}

export function buildDisplayLabels(nodes, maxLen = 19) {
  const result = new Map();
  const subagents = (nodes || []).filter((n) => n && n.id !== "research-leader");
  const prefixCounts = new Map();
  for (const n of subagents) {
    const raw = String(n.label || n.id || "");
    const match = /^([a-z0-9]{3,16}[-_])/i.exec(raw);
    if (match) {
      const pfx = match[1].toLowerCase();
      prefixCounts.set(pfx, (prefixCounts.get(pfx) || 0) + 1);
    }
  }
  let sharedPrefix = "";
  let sharedCount = 0;
  for (const [pfx, count] of prefixCounts) {
    if (count >= 2 && count > sharedCount) {
      sharedPrefix = pfx;
      sharedCount = count;
    }
  }

  for (const n of nodes || []) {
    if (!n) continue;
    const raw = String(n.label || n.id || "");
    if (n.id === "research-leader") {
      result.set(n.id, raw || "Leader");
      continue;
    }
    let candidate = raw;
    if (
      sharedPrefix &&
      raw.toLowerCase().startsWith(sharedPrefix) &&
      raw.length > maxLen &&
      raw.length - sharedPrefix.length >= 4
    ) {
      candidate = raw.slice(sharedPrefix.length);
    }
    result.set(n.id, middleEllipsis(candidate, maxLen));
  }

  // Guarantee zero label collisions across sibling pills.
  const byDisplay = new Map();
  for (const n of nodes || []) {
    if (!n) continue;
    const text = result.get(n.id);
    const list = byDisplay.get(text) || [];
    list.push(n);
    byDisplay.set(text, list);
  }
  for (const group of byDisplay.values()) {
    if (group.length < 2) continue;
    for (const n of group) {
      const raw = String(n.label || n.id || "");
      const suffix = raw.slice(-8);
      const head = Math.max(4, maxLen - 1 - suffix.length);
      result.set(n.id, raw.length <= maxLen + 4 ? raw : raw.slice(0, head) + "…" + suffix);
    }
  }
  return result;
}

const VIEW_W = 680;
const VIEW_H = 390;

export function layoutHorseshoeNodes(nodes) {
  const positions = new Map();
  const leader = nodes.find((n) => n.id === "research-leader");
  const subagents = nodes.filter((n) => n.id !== "research-leader");
  if (leader) {
    positions.set(leader.id, { x: VIEW_W / 2, y: 48 });
  }
  const n = subagents.length;
  if (n === 0) return positions;
  if (n === 1) {
    positions.set(subagents[0].id, { x: VIEW_W / 2, y: 248 });
    return positions;
  }
  if (n === 2) {
    positions.set(subagents[0].id, { x: 196, y: 236 });
    positions.set(subagents[1].id, { x: 484, y: 236 });
    return positions;
  }

  const placeArc = (items, rx, ry, cy, startDeg, endDeg) => {
    const count = items.length;
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0.5 : i / (count - 1);
      const deg = startDeg + (endDeg - startDeg) * t;
      const rad = (deg * Math.PI) / 180;
      positions.set(items[i].id, {
        x: VIEW_W / 2 + rx * Math.cos(rad),
        y: cy + ry * Math.sin(rad),
      });
    }
  };

  if (n <= 12) {
    const spread = n <= 4 ? [152, 28] : [164, 16];
    placeArc(subagents, 246, 248, 86, spread[0], spread[1]);
  } else {
    const outerCount = Math.ceil(n * 0.65);
    placeArc(subagents.slice(0, outerCount), 252, 256, 82, 166, 14);
    placeArc(subagents.slice(outerCount), 160, 152, 118, 154, 26);
  }
  return positions;
}

function lifecycleForNode(node, statusOverride) {
  if (node.retired && !statusOverride) return "retired";
  const status = statusOverride || node.status || "";
  if (node.id === "research-leader") {
    if (["starting", "running", "cancelling"].includes(status)) return "running";
    if (status === "failed") return "attention";
    return "leader";
  }
  if (["starting", "running", "cancelling"].includes(status)) return "running";
  if (["user", "input_required", "failed"].includes(status)) return "attention";
  if (status === "retired") return "retired";
  return "standby";
}

function statusHumanLabel(node, statusOverride) {
  const status = statusOverride || node.status || "idle";
  const labels = {
    user: "Awaiting your decision",
    input_required: "Waiting for input",
    starting: "Starting",
    running: "Running",
    cancelling: "Stopping",
    waiting: "Standby",
    completed: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
    ready: "Ready",
    idle: "Idle",
    retired: "Retired",
  };
  return labels[status] || status;
}

function formatEdgeBreakdown(byType = {}, pendingCount = 0, pendingUrgent = false) {
  const order = [
    ["ask", "ask"],
    ["steer", "steer"],
    ["result", "result"],
    ["reply", "reply"],
    ["notify", "dispatch"],
  ];
  const parts = [];
  for (const [key, label] of order) {
    const count = Number(byType?.[key]) || 0;
    if (!count) continue;
    parts.push(`${count} ${label}${count === 1 ? "" : label === "dispatch" ? "es" : "s"}`);
  }
  if (pendingCount > 0) {
    parts.unshift(
      pendingUrgent
        ? `${pendingCount} pending ask`
        : `${pendingCount} pending in mailbox`,
    );
  }
  return parts.join(" · ") || "Delegation link";
}

function ellipseEdgeTrim(ux, uy, rx, ry, gap = 5) {
  const denom = Math.hypot(ux / rx, uy / ry) || 1;
  return 1 / denom + gap;
}

function quadPoint(p0, ctrl, p1, t) {
  const mt = 1 - t;
  return [
    mt * mt * p0[0] + 2 * mt * t * ctrl[0] + t * t * p1[0],
    mt * mt * p0[1] + 2 * mt * t * ctrl[1] + t * t * p1[1],
  ];
}

function fallbackEdgesFromNodes(allNodes) {
  const edges = [];
  for (const node of allNodes) {
    if (!node.parentId || node.parentId === node.id) continue;
    const count = Math.max(1, (node.msgIn || 0) + (node.msgOut || 0));
    edges.push({
      from: node.parentId,
      to: node.id,
      count,
      recentCount: count,
      byType: { notify: count, ask: 0, steer: 0, result: 0, reply: 0 },
      recentByType: { notify: count, ask: 0, steer: 0, result: 0, reply: 0 },
      pendingCount: 0,
      pendingUrgent: false,
      lastAt: null,
      lastMs: node.lastActiveMs || 0,
      includesRetired: Boolean(node.retired),
    });
  }
  return edges;
}

let swarmSvgSeq = 0;

export function drawDelegationTree(parent, data, { open, split, getRuntime } = {}) {
  const liveNodes = Array.isArray(data?.nodes) ? data.nodes : [];
  const retiredNodes = Array.isArray(data?.retiredNodes) ? data.retiredNodes : [];
  const allNodes = [...liveNodes, ...retiredNodes];
  if (!allNodes.length) {
    parent.textContent = "No agents in this worktree";
    return;
  }

  const nodeById = new Map(allNodes.map((n) => [n.id, n]));
  const rawEdges =
    Array.isArray(data?.edges) && data.edges.length
      ? data.edges
      : fallbackEdgesFromNodes(allNodes);
  const allSteps = Array.isArray(data?.steps) ? data.steps : [];

  const hasLiveSubagent = liveNodes.some((n) => n.id !== "research-leader" && n.active);
  const hasRecentTraffic = rawEdges.some((e) => (e.recentCount || 0) > 0);
  let scopeMode = hasLiveSubagent || retiredNodes.length > 0 ? "active" : "all";
  let windowMode = hasRecentTraffic ? "recent" : "all";
  let query = "";
  let pacing = "even";
  let speed = 1;
  let replayIndex = null;
  let playing = false;
  let replayTimer = 0;
  let packetFrame = 0;

  // Default selected item prioritizes any agent awaiting attention, else running, else Leader.
  const defaultFocus =
    liveNodes.find((n) => ["user", "failed"].includes(n.group)) ||
    liveNodes.find((n) => n.group === "running") ||
    liveNodes.find((n) => n.id !== "research-leader") ||
    liveNodes[0];
  let selectedTarget = defaultFocus ? { kind: "node", id: defaultFocus.id } : null;
  let hoveredTarget = null;

  const board = element("div", "", "swarm-board");
  const toolbar = element("div", "", "swarm-toolbar");

  // Left: Live / Replay + Pacing + Speed + Scrubber
  const replayGroup = element("div", "", "swarm-replay-group");
  const liveBadge = element("button", "", "swarm-live-pill");
  liveBadge.type = "button";
  const playBtn = element("button", "", "swarm-play-btn");
  playBtn.type = "button";
  const pacingSelect = element("select", "", "swarm-select swarm-pacing");
  pacingSelect.setAttribute("aria-label", "Replay pacing");
  pacingSelect.append(
    Object.assign(element("option", "Even pacing"), { value: "even" }),
    Object.assign(element("option", "Real-time"), { value: "realtime" }),
  );
  const speedSelect = element("select", "", "swarm-select swarm-speed");
  speedSelect.setAttribute("aria-label", "Replay speed");
  for (const s of [1, 2, 4]) {
    const opt = element("option", s + "×");
    opt.value = String(s);
    speedSelect.append(opt);
  }
  const scrub = element("input", "", "swarm-scrub");
  scrub.type = "range";
  scrub.min = "0";
  scrub.max = String(Math.max(0, allSteps.length - 1));
  scrub.value = String(Math.max(0, allSteps.length - 1));
  scrub.setAttribute("aria-label", "Replay step");
  const stepReadout = element("small", "", "swarm-step-readout");
  replayGroup.append(liveBadge, playBtn, pacingSelect, speedSelect, scrub, stepReadout);

  // Right: Scope (Active / All) + Window (Recent / All) + Filter
  const filterBar = element("div", "", "swarm-filter-group");
  const scopeSwitch = element("div", "", "board-filter swarm-scope");
  const activeBtn = element("button", "Active");
  const allLabel = retiredNodes.length ? `All · ${allNodes.length}` : "All";
  const allBtn = element("button", allLabel);
  activeBtn.type = allBtn.type = "button";
  scopeSwitch.append(activeBtn, allBtn);

  const windowSwitch = element("div", "", "board-filter swarm-window");
  const recentBtn = element("button", "Recent");
  const historyBtn = element("button", "Full");
  recentBtn.type = historyBtn.type = "button";
  recentBtn.title = "Message counts from the current active wave";
  historyBtn.title = "All-time message counts in this worktree";
  windowSwitch.append(recentBtn, historyBtn);

  const search = element("input", "", "board-search swarm-search");
  search.type = "search";
  search.placeholder = "Filter…";
  search.setAttribute("aria-label", "Filter agents");
  filterBar.append(scopeSwitch, windowSwitch, search);

  toolbar.append(replayGroup, filterBar);

  const stageFrame = element("div", "", "swarm-stage-frame");
  const stage = element("div", "", "swarm-stage");
  stageFrame.append(stage);
  const inspector = element("div", "", "swarm-inspector");
  board.append(toolbar, stageFrame, inspector);

  function stopReplayTimer() {
    if (replayTimer) {
      clearTimeout(replayTimer);
      replayTimer = 0;
    }
    if (packetFrame && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(packetFrame);
      packetFrame = 0;
    }
  }

  function visibleNodesForMode() {
    const q = query.trim().toLowerCase();
    const base =
      scopeMode === "all"
        ? allNodes
        : hasLiveSubagent
          ? liveNodes.filter((n) => n.id === "research-leader" || n.active || (n.lastActiveMs && n.lastActiveMs >= (data?.recentCutoffMs || 0)))
          : liveNodes;
    const filtered = base.filter((n) => {
      if (n.id === "research-leader") return true;
      if (!q) return true;
      return [n.label, n.role, n.backend, n.status, n.actionLabel, n.id]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    return filtered.length ? filtered : base.slice(0, 1);
  }

  function computeReplayState(visibleIds) {
    if (replayIndex === null || !allSteps.length) return null;
    const clamped = Math.max(0, Math.min(allSteps.length - 1, replayIndex));
    const statusByActor = new Map();
    const edgeCounts = new Map();
    for (let i = 0; i <= clamped; i++) {
      const s = allSteps[i];
      if (s.kind === "state" && visibleIds.has(s.actorId)) {
        statusByActor.set(s.actorId, s.status);
      } else if (s.kind === "message" && visibleIds.has(s.from) && visibleIds.has(s.to)) {
        const key = s.from + "\0" + s.to;
        const entry = edgeCounts.get(key) || {
          from: s.from,
          to: s.to,
          count: 0,
          byType: { ask: 0, steer: 0, result: 0, notify: 0, reply: 0 },
          pendingCount: 0,
          pendingUrgent: false,
          lastAt: s.at,
          lastMs: s.ms,
        };
        entry.count++;
        const tk = ["ask", "steer", "result", "notify", "reply"].includes(s.msgType)
          ? s.msgType
          : "notify";
        entry.byType[tk]++;
        entry.lastAt = s.at;
        entry.lastMs = s.ms;
        edgeCounts.set(key, entry);
      }
    }
    return {
      step: allSteps[clamped],
      index: clamped,
      total: allSteps.length,
      statusByActor,
      edgeCounts,
    };
  }

  function updateInspector(replayState) {
    inspector.replaceChildren();
    const active = hoveredTarget || selectedTarget;
    const rt = typeof getRuntime === "function" ? getRuntime() : null;

    if (replayState && !hoveredTarget) {
      const { step, index, total } = replayState;
      const top = element("div", "", "swarm-ins-top");
      const badge = element("span", `Step ${index + 1}/${total}`, "swarm-ins-badge");
      badge.dataset.tone = "accent";
      const timeStr = Number.isFinite(step.ms) ? logClockFormat.format(step.ms) : "";
      const title = element("strong", "");
      const detail = element("div", "", "swarm-ins-detail");
      if (step.kind === "message") {
        const fromName = nodeById.get(step.from)?.label || step.from;
        const toName = nodeById.get(step.to)?.label || step.to;
        title.textContent = `${fromName} → ${toName}`;
        detail.textContent = `${step.msgType} · ${step.status}${timeStr ? " · " + timeStr : ""}`;
      } else {
        const actorName = nodeById.get(step.actorId)?.label || step.actorId;
        title.textContent = actorName;
        detail.textContent = `State changed to ${step.status}${timeStr ? " · " + timeStr : ""}`;
      }
      top.append(badge, title);
      if (timeStr) top.append(element("small", timeStr, "swarm-ins-time"));
      inspector.append(top, detail);
      return;
    }

    if (active?.kind === "edge" && active.edge) {
      const e = active.edge;
      const fromName = nodeById.get(e.from)?.label || e.from;
      const toName = nodeById.get(e.to)?.label || e.to;
      const top = element("div", "", "swarm-ins-top");
      const badge = element(
        "span",
        e.pendingUrgent ? "Pending ask" : e.pendingCount ? "Pending" : "Channel",
        "swarm-ins-badge",
      );
      badge.dataset.tone = e.pendingUrgent ? "urgent" : e.pendingCount ? "accent" : "neutral";
      const title = element("strong", `${fromName} → ${toName}`);
      const countMeta = element(
        "small",
        windowMode === "recent" && e.count !== e.recentCount
          ? `${e.recentCount} recent · ${e.count} total`
          : `${e.count} ${e.count === 1 ? "message" : "messages"}`,
        "swarm-ins-time",
      );
      top.append(badge, title, countMeta);
      const byType = windowMode === "recent" && e.recentByType ? e.recentByType : e.byType;
      const breakdown = formatEdgeBreakdown(byType, e.pendingCount, e.pendingUrgent);
      const age = formatRelativeAge(e.lastMs);
      const detail = element(
        "div",
        "",
        "swarm-ins-detail",
      );
      detail.textContent = age ? `${breakdown} · last ${age}` : breakdown;
      inspector.append(top, detail);
      return;
    }

    const node =
      (active?.kind === "node" && nodeById.get(active.id)) ||
      liveNodes[0] ||
      allNodes[0];
    if (!node) return;
    const statusOverride = replayState?.statusByActor?.get(node.id);
    const lifecycle = lifecycleForNode(node, statusOverride);
    const top = element("div", "", "swarm-ins-top");

    const statusBadge = element("span", statusHumanLabel(node, statusOverride), "swarm-ins-badge");
    statusBadge.dataset.tone =
      lifecycle === "attention"
        ? node.status === "failed"
          ? "error"
          : "urgent"
        : lifecycle === "running"
          ? "accent"
          : lifecycle === "retired"
            ? "retired"
            : "neutral";

    const title = element("strong", node.label);
    title.title = node.label;
    top.append(statusBadge, title);
    if (node.role) top.append(element("small", node.role, "board-role"));
    if (node.backend) {
      const bk = element("small", node.backend, "board-backend");
      if (bk.dataset) bk.dataset.backend = String(node.backend).toLowerCase();
      top.append(bk);
    }

    const actions = element("span", "", "swarm-ins-actions");
    if (open && !node.retired) {
      const openBtn = element("button", "Open", "ui-btn ui-btn-sm");
      openBtn.type = "button";
      openBtn.onclick = () => open(node.id);
      actions.append(openBtn);
    }
    if (split && !node.retired) {
      const splitBtn = element("button", "◫", "ui-btn ui-btn-ghost ui-btn-sm");
      splitBtn.type = "button";
      splitBtn.title = "Split right";
      splitBtn.setAttribute("aria-label", "Split right: " + node.label);
      splitBtn.onclick = () => split(node.id);
      actions.append(splitBtn);
    }
    top.append(actions);

    const detail = element("div", "", "swarm-ins-detail");
    const liveRow = rt?.rows?.find?.((r) => r.id === node.id);
    const pendingMail = rt?.pendingMailbox?.find?.((m) => m.from === node.id);
    const summaryText =
      liveRow?.detail ||
      pendingMail?.summary ||
      node.actionLabel ||
      "";
    const metaParts = [];
    const activeDur = formatDuration(node.activeDurationMs);
    if (activeDur) {
      metaParts.push(lifecycle === "running" ? `Running ${activeDur}` : `Ran ${activeDur}`);
    }
    const age = formatRelativeAge(node.lastActiveMs);
    if (age && lifecycle !== "running") metaParts.push(`active ${age}`);
    const totalMsgs = (node.msgIn || 0) + (node.msgOut || 0);
    if (totalMsgs) metaParts.push(`${node.msgOut || 0} sent · ${node.msgIn || 0} received`);
    detail.textContent = [summaryText, metaParts.join(" · ")].filter(Boolean).join(" — ") || "Orchestrator workspace";

    inspector.append(top, detail);
  }

  function updateToolbarControls(replayState) {
    activeBtn.setAttribute("aria-pressed", String(scopeMode === "active"));
    allBtn.setAttribute("aria-pressed", String(scopeMode === "all"));
    recentBtn.setAttribute("aria-pressed", String(windowMode === "recent"));
    historyBtn.setAttribute("aria-pressed", String(windowMode === "all"));

    const hasSteps = allSteps.length > 0;
    const isLive = replayState === null;
    liveBadge.textContent = isLive ? "● Live" : "● Go live";
    liveBadge.dataset.live = String(isLive);
    liveBadge.title = isLive ? "Showing live topology" : "Return to live topology";
    playBtn.hidden = !hasSteps;
    playBtn.textContent = playing ? "⏸ Pause" : "▶ Replay";
    pacingSelect.hidden = !hasSteps;
    speedSelect.hidden = !hasSteps;
    scrub.hidden = !hasSteps;
    if (hasSteps) {
      scrub.max = String(allSteps.length - 1);
      scrub.value = String(isLive ? allSteps.length - 1 : replayState.index);
      stepReadout.textContent = isLive
        ? `${allSteps.length} events`
        : `${replayState.index + 1}/${allSteps.length}`;
    } else {
      stepReadout.textContent = "";
    }
  }

  function renderGraph() {
    if (packetFrame && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(packetFrame);
      packetFrame = 0;
    }
    const nodes = visibleNodesForMode();
    const visibleIds = new Set(nodes.map((n) => n.id));
    const replayState = computeReplayState(visibleIds);
    updateToolbarControls(replayState);

    const labels = buildDisplayLabels(nodes);
    const pts = layoutHorseshoeNodes(nodes);

    let edgesToDraw;
    if (replayState) {
      edgesToDraw = [...replayState.edgeCounts.values()].map((e) => ({
        ...e,
        recentCount: e.count,
        recentByType: e.byType,
      }));
    } else {
      edgesToDraw = rawEdges.filter((e) => {
        if (!visibleIds.has(e.from) || !visibleIds.has(e.to)) return false;
        const cnt = windowMode === "recent" ? e.recentCount : e.count;
        return cnt > 0 || e.pendingCount > 0;
      });
    }
    const edgeSet = new Set(edgesToDraw.map((e) => e.from + "\0" + e.to));

    stage.replaceChildren();
    delete stage.dataset.hover;

    const ns = "http://www.w3.org/2000/svg";
    const uid = ++swarmSvgSeq;
    const createSvg = (tag, attrs, target) => {
      const el =
        typeof document.createElementNS === "function"
          ? document.createElementNS(ns, tag)
          : document.createElement(tag);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      }
      if (target) target.append(el);
      return el;
    };

    const svg = createSvg("svg", {
      viewBox: `0 0 ${VIEW_W} ${VIEW_H}`,
      class: "swarm-svg",
      role: "img",
      "aria-label": "Multi-agent collaboration graph",
    });
    const defs = createSvg("defs", null, svg);
    const markerIds = {
      normal: `swarm-arrow-${uid}`,
      active: `swarm-arrow-active-${uid}`,
      urgent: `swarm-arrow-urgent-${uid}`,
      pending: `swarm-arrow-pending-${uid}`,
    };
    for (const [kind, id] of Object.entries(markerIds)) {
      const m = createSvg(
        "marker",
        {
          id,
          class: `swarm-marker swarm-marker-${kind}`,
          viewBox: "0 0 10 10",
          refX: "8.2",
          refY: "5",
          markerWidth: "6.5",
          markerHeight: "6.5",
          orient: "auto",
          markerUnits: "userSpaceOnUse",
        },
        defs,
      );
      createSvg("path", { d: "M 1 1.5 L 9 5 L 1 8.5 z" }, m);
    }

    const edgesLayer = createSvg("g", { class: "swarm-edges" }, svg);
    const badgesLayer = createSvg("g", { class: "swarm-edge-badges" }, svg);
    const packetLayer = createSvg("g", { class: "swarm-packets" }, svg);
    const edgeItems = [];
    const nodeButtons = new Map();

    const applyHoverVisuals = () => {
      const focus = hoveredTarget;
      if (!focus) {
        delete stage.dataset.hover;
        for (const item of edgeItems) {
          delete item.path.dataset.connected;
          delete item.badge.dataset.connected;
          item.path.setAttribute("marker-end", `url(#${markerIds[item.baseKind]})`);
        }
        for (const btn of nodeButtons.values()) delete btn.dataset.connected;
        return;
      }
      stage.dataset.hover = focus.kind === "node" ? focus.id : `${focus.edge.from}->${focus.edge.to}`;
      const connectedNodes = new Set();
      if (focus.kind === "node") connectedNodes.add(focus.id);
      else {
        connectedNodes.add(focus.edge.from);
        connectedNodes.add(focus.edge.to);
      }
      for (const item of edgeItems) {
        const hit =
          focus.kind === "node"
            ? item.edge.from === focus.id || item.edge.to === focus.id
            : item.edge.from === focus.edge.from && item.edge.to === focus.edge.to;
        if (hit) {
          item.path.dataset.connected = "true";
          item.badge.dataset.connected = "true";
          item.path.setAttribute(
            "marker-end",
            `url(#${markerIds[item.baseKind === "urgent" ? "urgent" : "active"]})`,
          );
          connectedNodes.add(item.edge.from);
          connectedNodes.add(item.edge.to);
        } else {
          delete item.path.dataset.connected;
          delete item.badge.dataset.connected;
          item.path.setAttribute("marker-end", `url(#${markerIds[item.baseKind]})`);
        }
      }
      for (const [id, btn] of nodeButtons) {
        if (connectedNodes.has(id)) btn.dataset.connected = "true";
        else delete btn.dataset.connected;
      }
    };

    let activePacketGeometry = null;

    for (const e of edgesToDraw) {
      const a = pts.get(e.from);
      const b = pts.get(e.to);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const hasReverse = edgeSet.has(e.to + "\0" + e.from);
      const curveOffset = hasReverse ? 20 : 9;
      const cx = (a.x + b.x) / 2 - (dy / len) * curveOffset;
      const cy = (a.y + b.y) / 2 + (dx / len) * curveOffset;

      const sdx = cx - a.x;
      const sdy = cy - a.y;
      const slen = Math.hypot(sdx, sdy) || 1;
      const padStart = ellipseEdgeTrim(
        sdx / slen,
        sdy / slen,
        e.from === "research-leader" ? 56 : 68,
        19,
        3,
      );
      const sx = a.x + (sdx / slen) * Math.min(padStart, len * 0.35);
      const sy = a.y + (sdy / slen) * Math.min(padStart, len * 0.35);

      const tdx = b.x - cx;
      const tdy = b.y - cy;
      const tlen = Math.hypot(tdx, tdy) || 1;
      const padEnd = ellipseEdgeTrim(
        tdx / tlen,
        tdy / tlen,
        e.to === "research-leader" ? 58 : 70,
        20,
        5,
      );
      const ex = b.x - (tdx / tlen) * Math.min(padEnd, len * 0.42);
      const ey = b.y - (tdy / tlen) * Math.min(padEnd, len * 0.42);

      const displayCount = windowMode === "recent" && !replayState ? e.recentCount : e.count;
      const isReplayHit =
        replayState?.step?.kind === "message" &&
        replayState.step.from === e.from &&
        replayState.step.to === e.to;
      const baseKind = isReplayHit
        ? "active"
        : e.pendingUrgent
          ? "urgent"
          : e.pendingCount > 0
            ? "pending"
            : "normal";

      const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
      const path = createSvg(
        "path",
        {
          d,
          class: "swarm-edge",
          fill: "none",
          "vector-effect": "non-scaling-stroke",
          "marker-end": `url(#${markerIds[baseKind]})`,
        },
        edgesLayer,
      );
      path.dataset.from = e.from;
      path.dataset.to = e.to;
      path.dataset.state = baseKind;
      if (isReplayHit) {
        path.dataset.replay = "true";
        activePacketGeometry = { p0: [sx, sy], ctrl: [cx, cy], p1: [ex, ey] };
      }
      path.style.strokeWidth = (
        1.3 + Math.min(2.3, Math.log2(Math.max(1, displayCount) + 1) * 0.5)
      ).toFixed(2);

      const [mx, my] = quadPoint([sx, sy], [cx, cy], [ex, ey], hasReverse ? 0.58 : 0.52);
      const countText = String(Math.max(1, displayCount));
      const badgeW = Math.max(18, countText.length * 6.2 + 9);
      const badge = createSvg("g", { class: "swarm-edge-badge" }, badgesLayer);
      badge.dataset.from = e.from;
      badge.dataset.to = e.to;
      badge.dataset.state = baseKind;
      createSvg(
        "rect",
        {
          x: (mx - badgeW / 2).toFixed(1),
          y: (my - 8).toFixed(1),
          width: badgeW.toFixed(1),
          height: "16",
          rx: "8",
        },
        badge,
      );
      const labelEl = createSvg(
        "text",
        {
          x: mx.toFixed(1),
          y: (my + 3.2).toFixed(1),
          "text-anchor": "middle",
          "font-size": "9.5",
        },
        badge,
      );
      labelEl.textContent = countText;

      const item = { edge: e, path, badge, baseKind };
      edgeItems.push(item);
      for (const interactive of [path, badge]) {
        if (typeof interactive.addEventListener === "function") {
          interactive.addEventListener("pointerenter", () => {
            hoveredTarget = { kind: "edge", edge: e };
            applyHoverVisuals();
            updateInspector(replayState);
          });
          interactive.addEventListener("pointerleave", () => {
            hoveredTarget = null;
            applyHoverVisuals();
            updateInspector(replayState);
          });
          interactive.addEventListener("click", () => {
            selectedTarget = { kind: "edge", edge: e };
            updateInspector(replayState);
          });
        }
      }
    }

    if (activePacketGeometry) {
      const packet = createSvg(
        "circle",
        {
          class: "swarm-packet",
          r: "4.5",
          cx: activePacketGeometry.p0[0].toFixed(1),
          cy: activePacketGeometry.p0[1].toFixed(1),
        },
        packetLayer,
      );
      if (typeof requestAnimationFrame === "function") {
        const startTime = performance.now();
        const animMs = Math.max(240, Math.round(560 / speed));
        const tickPacket = (nowTime) => {
          if (!packet.isConnected) return;
          const progress = Math.min(1, (nowTime - startTime) / animMs);
          const eased = 1 - Math.pow(1 - progress, 2);
          const [px, py] = quadPoint(
            activePacketGeometry.p0,
            activePacketGeometry.ctrl,
            activePacketGeometry.p1,
            eased,
          );
          packet.setAttribute("cx", px.toFixed(1));
          packet.setAttribute("cy", py.toFixed(1));
          if (progress < 1) packetFrame = requestAnimationFrame(tickPacket);
        };
        packetFrame = requestAnimationFrame(tickPacket);
      }
    }

    stage.append(svg);

    for (const n of nodes) {
      const pos = pts.get(n.id);
      if (!pos) continue;
      const statusOverride = replayState?.statusByActor?.get(n.id);
      const lifecycle = lifecycleForNode(n, statusOverride);
      const isSelected = selectedTarget?.kind === "node" && selectedTarget.id === n.id;
      const isReplayNode =
        replayState?.step?.kind === "state" && replayState.step.actorId === n.id;

      const pill = element("button", "", "swarm-node");
      pill.type = "button";
      pill.dataset.actorId = n.id;
      pill.dataset.lifecycle = lifecycle;
      if (n.role) pill.dataset.role = String(n.role).toLowerCase();
      if (isSelected) pill.dataset.selected = "true";
      if (isReplayNode) pill.dataset.replay = "true";
      pill.style.left = ((pos.x / VIEW_W) * 100).toFixed(2) + "%";
      pill.style.top = ((pos.y / VIEW_H) * 100).toFixed(2) + "%";
      pill.title = [n.label, statusHumanLabel(n, statusOverride), n.role, n.backend]
        .filter(Boolean)
        .join(" · ");
      pill.setAttribute("aria-label", pill.title);

      const dot = element("span", "", "swarm-node-dot");
      const text = element("span", labels.get(n.id) || n.label, "swarm-node-label");
      pill.append(dot, text);

      if (lifecycle === "attention") {
        const badge = element("span", n.status === "failed" ? "!" : "?", "swarm-node-alert");
        pill.append(badge);
      } else if (n.backend && n.id !== "research-leader") {
        const shortBackend =
          String(n.backend).toLowerCase() === "antigravity"
            ? "ag"
            : String(n.backend).toLowerCase() === "codex"
              ? "cx"
              : String(n.backend).toLowerCase();
        const tag = element("small", shortBackend, "swarm-node-tag");
        tag.dataset.backend = String(n.backend).toLowerCase();
        pill.append(tag);
      }

      if (typeof pill.addEventListener === "function") {
        pill.addEventListener("pointerenter", () => {
          hoveredTarget = { kind: "node", id: n.id };
          applyHoverVisuals();
          updateInspector(replayState);
        });
        pill.addEventListener("pointerleave", () => {
          hoveredTarget = null;
          applyHoverVisuals();
          updateInspector(replayState);
        });
        pill.addEventListener("focus", () => {
          hoveredTarget = { kind: "node", id: n.id };
          applyHoverVisuals();
          updateInspector(replayState);
        });
        pill.addEventListener("blur", () => {
          hoveredTarget = null;
          applyHoverVisuals();
          updateInspector(replayState);
        });
        pill.addEventListener("dblclick", () => {
          if (open && !n.retired) open(n.id);
        });
      }
      pill.onclick = () => {
        selectedTarget = { kind: "node", id: n.id };
        for (const [id, btn] of nodeButtons) {
          if (id === n.id) btn.dataset.selected = "true";
          else delete btn.dataset.selected;
        }
        updateInspector(replayState);
      };

      nodeButtons.set(n.id, pill);
      stage.append(pill);
    }

    updateInspector(replayState);
  }

  function scheduleNextStep() {
    stopReplayTimer();
    if (!playing || !parent.isConnected || !allSteps.length) {
      playing = false;
      return;
    }
    if (replayIndex === null) replayIndex = 0;
    if (replayIndex >= allSteps.length - 1) {
      playing = false;
      renderGraph();
      return;
    }
    let delayMs = Math.round(760 / speed);
    if (pacing === "realtime") {
      const cur = allSteps[replayIndex]?.ms || 0;
      const next = allSteps[replayIndex + 1]?.ms || cur;
      const rawDelta = Math.max(120, next - cur);
      // Compress long multi-minute/overnight pauses to 1.4s max so playback never stalls.
      const compressed = rawDelta > 4000 ? 1400 : rawDelta;
      delayMs = Math.max(180, Math.round(compressed / speed));
    }
    replayTimer = setTimeout(() => {
      replayTimer = 0;
      if (!playing || !parent.isConnected) return;
      replayIndex = Math.min(allSteps.length - 1, (replayIndex ?? 0) + 1);
      renderGraph();
      scheduleNextStep();
    }, delayMs);
  }

  liveBadge.onclick = () => {
    playing = false;
    stopReplayTimer();
    replayIndex = null;
    renderGraph();
  };
  playBtn.onclick = () => {
    if (!allSteps.length) return;
    if (playing) {
      playing = false;
      stopReplayTimer();
      renderGraph();
      return;
    }
    playing = true;
    if (replayIndex === null || replayIndex >= allSteps.length - 1) {
      replayIndex = 0;
    }
    renderGraph();
    scheduleNextStep();
  };
  pacingSelect.onchange = () => {
    pacing = pacingSelect.value;
  };
  speedSelect.onchange = () => {
    speed = Number(speedSelect.value) || 1;
  };
  scrub.oninput = () => {
    playing = false;
    stopReplayTimer();
    const val = Number(scrub.value);
    replayIndex = val >= allSteps.length - 1 ? null : val;
    renderGraph();
  };
  activeBtn.onclick = () => {
    scopeMode = "active";
    renderGraph();
  };
  allBtn.onclick = () => {
    scopeMode = "all";
    renderGraph();
  };
  recentBtn.onclick = () => {
    windowMode = "recent";
    renderGraph();
  };
  historyBtn.onclick = () => {
    windowMode = "all";
    renderGraph();
  };
  search.oninput = () => {
    query = search.value;
    renderGraph();
  };

  parent.replaceChildren(board);
  renderGraph();
}

export const drawSwarmGraph = drawDelegationTree;
