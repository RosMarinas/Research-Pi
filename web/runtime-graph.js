import { element } from "./ui.js";
import { statusLabel } from "./status.js";

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return totalSec + "s";
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m${s ? " " + s + "s" : ""}`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const shortClockFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const logClockFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const fullStampFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "medium",
});

function clockTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return shortClockFormat.format(ms);
}

const maxTimelineMarks = 200;

function sampleTimelineEvents(events, limit = maxTimelineMarks) {
  if (events.length <= limit) return events;
  const isState = (e) => !/^(Sent|Received) /.test(e.label || "");
  const stateIndices = [];
  const otherIndices = [];
  for (let i = 0; i < events.length; i++) {
    if (isState(events[i])) stateIndices.push(i);
    else otherIndices.push(i);
  }
  const picked = new Set([0, events.length - 1]);
  const addStrided = (indices, budget) => {
    if (budget <= 0 || !indices.length) return;
    if (indices.length <= budget) {
      for (const idx of indices) picked.add(idx);
      return;
    }
    const step = (indices.length - 1) / Math.max(1, budget - 1);
    for (let i = 0; i < budget; i++) {
      picked.add(indices[Math.min(indices.length - 1, Math.round(i * step))]);
    }
  };
  if (stateIndices.length <= limit - 2) {
    for (const idx of stateIndices) picked.add(idx);
    addStrided(otherIndices, limit - picked.size);
  } else {
    addStrided(stateIndices, limit - picked.size);
  }
  return [...picked].sort((a, b) => a - b).map((idx) => events[idx]);
}

export function timelineBar(events, minAt, maxAt) {
  const bar = element("span", "", "timeline-bar");
  if (!events?.length) return bar;
  const from = Number.isFinite(minAt) && minAt > 0 ? minAt : Date.parse(events[0].at);
  const to =
    Number.isFinite(maxAt) && maxAt > from
      ? maxAt
      : Date.parse(events.at(-1).at);
  const formatStamp = (value) => {
    const ms = typeof value === "number" ? value : Date.parse(value);
    return Number.isFinite(ms) ? fullStampFormat.format(ms) : "";
  };
  bar.title = [from, to].map(formatStamp).join(" — ");
  const spanMs = Math.max(1, to - from);
  const scale = (t) =>
    Math.min(100, Math.max(0, (100 * (Date.parse(t) - from)) / spanMs));
  const sampled = sampleTimelineEvents(events, maxTimelineMarks);
  const fragment = document.createDocumentFragment();
  let span;
  let spanLeft = 0;
  for (const e of sampled) {
    const state = !/^(Sent|Received) /.test(e.label || "");
    const at = scale(e.at),
      mark = element("i");
    if (state && span)
      span.style.width = Math.max(0, at - spanLeft) + "%";
    statusLabel(mark, e.label);
    mark.replaceChildren();
    mark.className = state ? "time-state" : "time-event";
    mark.style.left = at + "%";
    mark.title = formatStamp(e.at) + " · " + e.label;
    if (state) {
      span = mark;
      spanLeft = at;
    }
    fragment.append(mark);
  }
  if (span)
    span.style.width =
      Math.max(1.5, scale(events.at(-1).at) - spanLeft) + "%";
  bar.append(fragment);
  return bar;
}

export function drawDelegationTree(parent, data, { open, split } = {}) {
  const nodes = data?.nodes || [];
  if (!nodes.length) {
    parent.textContent = "No agents in this worktree";
    return;
  }
  const hasLive = nodes.some((n) => n.id !== "research-leader" && n.active);
  let mode = hasLive ? "active" : "all";
  let query = "";

  const toolbar = element("div", "", "board-toolbar");
  const filterGroup = element("div", "", "board-filter");
  const activeBtn = element("button", "Active");
  const allBtn = element("button", "All");
  activeBtn.type = allBtn.type = "button";
  const search = element("input", "", "board-search");
  search.type = "search";
  search.placeholder = "Filter agents";
  search.setAttribute("aria-label", "Filter agents");
  const spanLabel = element(
    "small",
    data.minAt && data.maxAt ? `${clockTime(data.minAt)} — ${clockTime(data.maxAt)}` : "",
    "board-span",
  );
  filterGroup.append(activeBtn, allBtn);
  toolbar.append(filterGroup, search, spanLabel);

  const tree = element("div", "", "board-tree");
  const emptyNotice = element("p", "No matching agents", "board-empty");
  emptyNotice.hidden = true;

  const builtRows = nodes.map((node) => {
    const row = element("details", "", "board-row");
    row.style.setProperty("--depth", String(Math.min(node.depth || 0, 5)));
    const head = element("summary", "", "board-row-head");

    const identity = element("span", "", "board-identity");
    const dot = element("span", "", "board-state");
    statusLabel(dot, node.status);
    dot.textContent = "";
    dot.title = node.status;
    const name = element("strong", node.label);
    identity.append(dot, name);
    if (node.role) identity.append(element("small", node.role, "board-role"));

    const metrics = element("span", "", "board-metrics");
    const dur = formatDuration(node.durationMs);
    if (dur) metrics.append(element("span", dur, "board-duration"));
    const msgTotal = (node.msgIn || 0) + (node.msgOut || 0);
    if (msgTotal) metrics.append(element("span", "⇄ " + msgTotal, "board-msgs"));

    const gantt = element("span", "", "board-gantt");
    if (node.events?.length) {
      gantt.append(timelineBar(node.events, data.minAt, data.maxAt));
    }

    const actions = element("span", "", "board-actions");
    if (open) {
      const openBtn = element("button", "Open", "ui-btn ui-btn-sm");
      openBtn.type = "button";
      openBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        open(node.id);
      };
      actions.append(openBtn);
    }
    if (split) {
      const splitBtn = element("button", "◫", "ui-btn ui-btn-ghost ui-btn-sm");
      splitBtn.type = "button";
      splitBtn.title = "Split right";
      splitBtn.setAttribute("aria-label", "Split right: " + node.label);
      splitBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        split(node.id);
      };
      actions.append(splitBtn);
    }

    head.append(identity, metrics, gantt, actions);
    row.append(head);
    row.ontoggle = () => {
      if (row.open && row.children.length === 1) {
        const log = element("div", "", "board-events");
        if (!node.events?.length) {
          log.append(element("small", "No recorded events"));
        } else {
          for (const ev of node.events.slice(-24)) {
            const ms = Date.parse(ev.at);
            log.append(
              element(
                "small",
                (Number.isFinite(ms) ? logClockFormat.format(ms) : "") +
                  " · " +
                  ev.label,
              ),
            );
          }
        }
        row.append(log);
      }
    };
    const searchText = [node.label, node.role, node.status, node.id]
      .join(" ")
      .toLowerCase();
    return { node, row, searchText };
  });

  const treeFragment = document.createDocumentFragment();
  for (const item of builtRows) treeFragment.append(item.row);
  treeFragment.append(emptyNotice);
  tree.append(treeFragment);

  function render() {
    activeBtn.setAttribute("aria-pressed", String(mode === "active"));
    allBtn.setAttribute("aria-pressed", String(mode === "all"));
    const q = query.trim().toLowerCase();
    let visibleCount = 0;
    for (const { node, row, searchText } of builtRows) {
      const show =
        !(mode === "active" && !node.active && node.id !== "research-leader") &&
        (!q || searchText.includes(q));
      row.hidden = !show;
      if (show) visibleCount++;
    }
    emptyNotice.hidden = visibleCount > 0;
  }

  activeBtn.onclick = () => {
    mode = "active";
    render();
  };
  allBtn.onclick = () => {
    mode = "all";
    render();
  };
  search.oninput = () => {
    query = search.value;
    render();
  };

  parent.replaceChildren(toolbar, tree);
  render();
}

export function drawNetwork(parent, data, open) {
  if (!data.nodes.length) {
    parent.textContent = "No actors";
    return;
  }
  const search = element("input", "", "network-search"),
    graph = element("div", "", "network-graph"),
    list = element("div", "", "network-list");
  search.type = "search";
  search.placeholder = "Find actor";
  search.ariaLabel = search.placeholder;
  let center =
    data.nodes.find((n) => n.id === "research-leader") || data.nodes[0];
  function draw() {
    const edges = data.edges.filter(
      (e) => e.from === center.id || e.to === center.id,
    );
    const neighbors = new Map();
    for (const e of edges) {
      const id = e.from === center.id ? e.to : e.from;
      neighbors.set(id, (neighbors.get(id) || 0) + e.count);
    }
    const term = search.value.trim().toLowerCase();
    const available = data.nodes
      .filter(
        (n) =>
          n.id !== center.id &&
          [n.id, n.label].join(" ").toLowerCase().includes(term),
      )
      .sort((a, b) => (neighbors.get(b.id) || 0) - (neighbors.get(a.id) || 0));
    const nodes = [
      center,
      ...available.filter((n) => neighbors.has(n.id)).slice(0, 12),
    ];
    graph.replaceChildren();
    delete graph.dataset.hover;
    list.replaceChildren();
    const ns = "http://www.w3.org/2000/svg",
      svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 500 300");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Actor message graph");
    const pts = new Map(
      nodes.map((n, i) => {
        const angle = ((i - 1) * 2 * Math.PI) / Math.max(1, nodes.length - 1);
        return [
          n.id,
          i
            ? [250 + 175 * Math.cos(angle), 150 + 112 * Math.sin(angle)]
            : [250, 150],
        ];
      }),
    );
    const edgePaths = [];
    for (const e of edges) {
      const a = pts.get(e.from),
        b = pts.get(e.to);
      if (!a || !b) continue;
      const dx = b[0] - a[0],
        dy = b[1] - a[1],
        len = Math.hypot(dx, dy) || 1;
      const cx = (a[0] + b[0]) / 2 - (dy / len) * 14,
        cy = (a[1] + b[1]) / 2 + (dx / len) * 14;
      const path = document.createElementNS(ns, "path");
      path.setAttribute(
        "d",
        `M ${a[0].toFixed(1)} ${a[1].toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${b[0].toFixed(1)} ${b[1].toFixed(1)}`,
      );
      path.setAttribute("fill", "none");
      path.setAttribute("vector-effect", "non-scaling-stroke");
      path.dataset.from = e.from;
      path.dataset.to = e.to;
      path.style.strokeWidth = (
        1.2 + Math.min(1.6, Math.log2(e.count + 1) * 0.35)
      ).toFixed(2);
      const hint = document.createElementNS(ns, "title");
      hint.textContent = e.from + " → " + e.to + " · " + e.count + " messages";
      path.append(hint);
      svg.append(path);
      edgePaths.push(path);
    }
    graph.append(svg);
    const nodeButtons = new Map();
    function setHover(activeId) {
      if (!activeId) {
        delete graph.dataset.hover;
        for (const p of edgePaths) delete p.dataset.connected;
        for (const btn of nodeButtons.values()) delete btn.dataset.connected;
        return;
      }
      graph.dataset.hover = activeId;
      const connectedNodes = new Set([activeId]);
      for (const p of edgePaths) {
        const hit = p.dataset.from === activeId || p.dataset.to === activeId;
        if (hit) {
          p.dataset.connected = "true";
          connectedNodes.add(p.dataset.from);
          connectedNodes.add(p.dataset.to);
        } else delete p.dataset.connected;
      }
      for (const [id, btn] of nodeButtons) {
        if (connectedNodes.has(id)) btn.dataset.connected = "true";
        else delete btn.dataset.connected;
      }
    }
    for (const n of nodes) {
      const pos = pts.get(n.id),
        b = element("button", n.label);
      b.style.left = pos[0] / 5 + "%";
      b.style.top = pos[1] / 3 + "%";
      b.dataset.active = String(["running", "starting"].includes(n.status));
      b.title = n.label + (n.status ? " · " + n.status : "");
      b.onclick = () => open(n.id);
      b.addEventListener("pointerenter", () => setHover(n.id));
      b.addEventListener("pointerleave", () => setHover(null));
      b.addEventListener("focus", () => setHover(n.id));
      b.addEventListener("blur", () => setHover(null));
      nodeButtons.set(n.id, b);
      graph.append(b);
    }
    for (const n of available.slice(0, 35)) {
      const b = element(
        "button",
        n.label + (neighbors.has(n.id) ? " · " + neighbors.get(n.id) : ""),
      );
      b.onclick = () => {
        center = n;
        search.value = "";
        draw();
      };
      list.append(b);
    }
  }
  parent.replaceChildren(search, graph, list);
  search.oninput = draw;
  draw();
}
