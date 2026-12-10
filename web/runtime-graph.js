import { element } from "./ui.js";
import { statusLabel } from "./status.js";

export function timelineBar(events) {
  const bar = element("span", "", "timeline-bar");
  const from = Date.parse(events[0].at),
    to = Date.parse(events.at(-1).at);
  bar.title = [from, to].map((t) => new Date(t).toLocaleString()).join(" — ");
  const scale = (t) => (100 * (Date.parse(t) - from)) / Math.max(1, to - from);
  let span;
  for (const e of events) {
    const state = !/^(Sent|Received) /.test(e.label || "");
    const at = scale(e.at),
      mark = element("i");
    if (state && span)
      span.style.width = Math.max(0, at - parseFloat(span.style.left)) + "%";
    statusLabel(mark, e.label);
    mark.replaceChildren();
    mark.className = state ? "time-state" : "time-event";
    mark.style.left = at + "%";
    mark.title = new Date(e.at).toLocaleString() + " · " + e.label;
    if (state) span = mark;
    bar.append(mark);
  }
  if (span)
    span.style.width = Math.max(0, 100 - parseFloat(span.style.left)) + "%";
  return bar;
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
