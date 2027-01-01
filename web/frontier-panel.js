// Render the same scoped research questions, causal links, and watches as the Leader.
// A historical position never borrows live job/watch status or silently dispatches work.

const STATUS_LABELS = {
  open: "待探索",
  defer: "暂缓",
  review: "待复议",
  waiting: "等待条件",
  dispatched: "已有派工",
  running: "执行中",
  evidence: "有记录",
  closed: "已收束",
  retired: "旧路线",
  cancelled: "已取消",
  merged: "已合并",
};

const ROLE_LABELS = {
  test: "直接检验",
  origin: "引出问题",
  context: "背景",
  review: "判断依据",
};

const KIND_LABELS = {
  plan: "方案",
  revise: "修订",
  probe: "派工",
  evidence: "证据",
};

const VALIDITY_LABELS = {
  valid: "有效",
  invalid: "无效",
  inconclusive: "待定",
};

const SVG_NS = "http://www.w3.org/2000/svg";
const CARD_W = 264;
const COL_GAP = 64;
const ROW_GAP = 16;
const ROOT_GAP = 26;
const PAD_X = 24;
const PAD_Y = 20;
const NARROW_BREAKPOINT = 520;
const INSPECTOR_SPLIT_WIDTH = 860;
const TIMELINE_DOT_LIMIT = 18;

let instanceCounter = 0;

function pinLabel(source) {
  if (source?.kind === "user_rule") return "用户原话";
  if (source?.kind === "experiment") return "实验结论";
  return "项目判断";
}

function formatTime(at) {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return String(at);
  return d.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function short(text, limit) {
  const s = String(text ?? "").trim();
  return s.length > limit ? s.slice(0, limit) + "…" : s;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null && text !== "") node.textContent = text;
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  return node;
}

function button(text, action, cls = "rf-link") {
  const b = el("button", cls, text);
  b.type = "button";
  if (action) b.onclick = action;
  return b;
}

function svgIcon(name) {
  const svg = svgEl("svg", {
    class: "rf-ico",
    viewBox: "0 0 16 16",
    width: "14",
    height: "14",
    "aria-hidden": "true",
  });
  const paths = {
    dag: [
      "M2.5 8h4",
      "M6.5 8c1.6 0 1.4-4 3.5-4h3.5",
      "M6.5 8c1.6 0 1.4 4 3.5 4h3.5",
    ],
    outline: ["M2.5 3.5h11", "M5.5 8h8", "M5.5 12.5h8", "M3.5 3.5v9h2"],
    search: ["M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Z", "M10.4 10.4 13.5 13.5"],
    focus: [
      "M8 2.2v2",
      "M8 11.8v2",
      "M2.2 8h2",
      "M11.8 8h2",
      "M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
    ],
    refresh: [
      "M13 8a5 5 0 1 1-1.4-3.5",
      "M13 2.5v2.6h-2.6",
    ],
    anchor: [
      "M8 3.2v9.6",
      "M5.5 5.8h5",
      "M3.2 9.5a4.8 4.8 0 0 0 9.6 0",
    ],
    prev: ["M10 3.5 5.5 8 10 12.5"],
    next: ["M6 3.5 10.5 8 6 12.5"],
    fit: [
      "M2.5 5.5v-3h3",
      "M13.5 5.5v-3h-3",
      "M2.5 10.5v3h3",
      "M13.5 10.5v3h-3",
    ],
    clear: ["M4.5 4.5 11.5 11.5", "M11.5 4.5 4.5 11.5"],
  };
  for (const d of paths[name] || []) svg.append(svgEl("path", { d }));
  if (name === "dag") {
    svg.append(
      svgEl("circle", { cx: "2.5", cy: "8", r: "1.4", fill: "currentColor", stroke: "none" }),
      svgEl("circle", { cx: "13.5", cy: "4", r: "1.4", fill: "currentColor", stroke: "none" }),
      svgEl("circle", { cx: "13.5", cy: "12", r: "1.4", fill: "currentColor", stroke: "none" }),
    );
  }
  if (name === "anchor") {
    svg.append(svgEl("circle", { cx: "8", cy: "2.8", r: "1.2" }));
  }
  return svg;
}

function formatMetricVal(v) {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    const abs = Math.abs(v);
    if (Number.isInteger(v)) return String(v);
    if (abs >= 100) return v.toFixed(1);
    if (abs >= 1) return String(Number(v.toFixed(3)));
    if (abs >= 0.001) return String(Number(v.toFixed(4)));
    return v.toExponential(2);
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    return trimmed && trimmed.length <= 24 ? trimmed : null;
  }
  if (typeof v === "boolean") return String(v);
  return null;
}

function scalarMetrics(metrics, limit = 3) {
  if (!metrics || typeof metrics !== "object") return [];
  const entries = [];
  for (const [k, raw] of Object.entries(metrics)) {
    if (raw == null || typeof raw === "object") continue;
    const val = formatMetricVal(raw);
    if (val == null) continue;
    entries.push([k, val]);
    if (entries.length >= limit) break;
  }
  return entries;
}

function latestValidTestMetrics(n) {
  const results = n.results ?? [];
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i];
    if (r.validity === "valid" && r.mode !== "validity_failure") {
      const entries = scalarMetrics(r.metrics, 3);
      if (entries.length) return entries;
    }
  }
  return [];
}

function collectNodeWatches(n) {
  const list = [];
  const seen = new Set();
  const add = (w) => {
    if (!w) return;
    const key = w.id || [w.kind, w.jobId, w.ownerJobId, w.label, w.at, w.nextCheckAt].filter(Boolean).join("|");
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    list.push(w);
  };
  for (const w of n.watches ?? []) add(w);
  for (const job of n.jobs ?? []) {
    if (!job.active && !(job.watches ?? []).length) continue;
    for (const w of job.watches ?? []) add(w);
  }
  return list;
}

function formatWatchCompact(w) {
  if (w.kind === "slurm" || w.jobId) {
    const id = w.jobId ? `slurm ${w.jobId}` : w.kind || "job";
    const state = w.slurmState || w.status || "WATCHING";
    return { icon: "⚡", text: `${id} · ${state}`, kind: "slurm" };
  }
  const kind = w.kind || "watch";
  const detail = w.label
    ? short(w.label, 24)
    : w.sshTarget
      ? w.sshTarget
      : w.nextCheckAt
        ? formatTime(w.nextCheckAt)
        : w.at
          ? formatTime(w.at)
          : w.status || "";
  return { icon: "⏱", text: detail ? `${kind} · ${detail}` : kind, kind: "timer" };
}

function deriveCounts(graph) {
  if (graph?.counts && typeof graph.counts === "object") return graph.counts;
  const nodes = graph?.nodes ?? [];
  const counts = {
    all: nodes.length,
    active: 0,
    review: 0,
    running: 0,
    open: 0,
    waiting: 0,
    evidence: 0,
    defer: 0,
    closed: 0,
    provisional: 0,
  };
  for (const n of nodes) {
    if (n.active) {
      counts.active++;
      if (n.provisional) counts.provisional++;
      if (n.status === "review") counts.review++;
      if (n.status === "running" || n.running) counts.running++;
      if (n.status === "open") counts.open++;
      if (n.status === "waiting") counts.waiting++;
      if (n.status === "evidence") counts.evidence++;
      if (n.status === "defer") counts.defer++;
    } else {
      counts.closed++;
    }
  }
  return counts;
}

function stableNodeSort(a, b) {
  if (a.key && b.key) {
    const cmp = a.key.localeCompare(b.key, undefined, { numeric: true });
    if (cmp !== 0) return cmp;
  } else if (a.key || b.key) {
    return a.key ? -1 : 1;
  }
  const ta = Date.parse(a.createdAt || "") || 0;
  const tb = Date.parse(b.createdAt || "") || 0;
  if (ta !== tb) return ta - tb;
  return String(a.id).localeCompare(String(b.id));
}

function matchesFilter(n, filter) {
  if (filter === "all") return true;
  if (filter === "review") return n.active && (n.status === "review" || (n.pending ?? []).length > 0);
  if (filter === "running") return n.active && (n.status === "running" || Boolean(n.running));
  if (filter === "open") return n.active && n.status === "open";
  if (filter === "waiting") return n.active && n.status === "waiting";
  return true;
}

function matchesSearch(n, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const hay = [
    n.id,
    n.key,
    n.question,
    n.why,
    n.test,
    n.invariant,
    STATUS_LABELS[n.status],
    ...(n.conditions ?? []).map((c) => `${c.ref} ${c.when}`),
    ...(n.hypotheses ?? []).map((h) => `${h.id} ${h.statement}`),
    ...(n.watches ?? []).map((w) => `${w.kind} ${w.jobId} ${w.slurmState} ${w.label} ${w.sshTarget}`),
    ...(n.evidence ?? []).flatMap((e) => [
      e.id,
      e.question,
      e.conclusion,
      e.observation,
      ...Object.entries(e.metrics || {}).map(([k, v]) => `${k}:${v}`),
    ]),
  ];
  return hay.some((item) => item && String(item).toLowerCase().includes(needle));
}

function estimateCardHeight(n) {
  let h = 96;
  const qLen = (n.question || "").length;
  if (qLen > 24) h += 18;
  if (qLen > 52) h += 18;
  if (n.why || (n.results ?? []).at(-1)?.conclusion || n.test) h += 22;
  if (collectNodeWatches(n).length) h += 28;
  if ((n.pending ?? []).length) h += 30;
  if (latestValidTestMetrics(n).length) h += 26;
  if ((n.conditions ?? []).length || (n.unlinkedJobs ?? []).length) h += 20;
  return h;
}

function computeDagLayout(nodes, heights) {
  const visibleIds = new Set(nodes.map((n) => n.id));
  const hasChild = new Set();
  for (const n of nodes) {
    if (n.parent && visibleIds.has(n.parent)) hasChild.add(n.parent);
  }
  const provisional = [];
  const hierarchical = [];
  for (const n of nodes) {
    if (n.provisional && !(n.parent && visibleIds.has(n.parent)) && !hasChild.has(n.id)) {
      provisional.push(n);
    } else {
      hierarchical.push(n);
    }
  }

  const hierIds = new Set(hierarchical.map((n) => n.id));
  const childrenMap = new Map();
  for (const n of hierarchical) childrenMap.set(n.id, []);
  const roots = [];
  for (const n of hierarchical) {
    if (n.parent && hierIds.has(n.parent) && n.parent !== n.id) {
      childrenMap.get(n.parent).push(n);
    } else {
      roots.push(n);
    }
  }
  for (const kids of childrenMap.values()) kids.sort(stableNodeSort);
  roots.sort((a, b) => Number(b.active) - Number(a.active) || stableNodeSort(a, b));

  const subHeights = new Map();
  const measureSubtree = (id, stack) => {
    if (subHeights.has(id)) return subHeights.get(id);
    const own = heights.get(id) || 124;
    if (stack.has(id)) return own;
    stack.add(id);
    const kids = childrenMap.get(id) || [];
    let total = own;
    if (kids.length) {
      let kidsSum = 0;
      for (let i = 0; i < kids.length; i++) {
        kidsSum += measureSubtree(kids[i].id, stack);
        if (i > 0) kidsSum += ROW_GAP;
      }
      total = Math.max(own, kidsSum);
    }
    stack.delete(id);
    subHeights.set(id, total);
    return total;
  };

  const pos = new Map();
  const placed = new Set();
  let maxDepth = 0;
  let cursorY = PAD_Y;

  const placeTree = (n, depth, topY) => {
    if (placed.has(n.id)) return;
    placed.add(n.id);
    maxDepth = Math.max(maxDepth, depth);
    const own = heights.get(n.id) || 124;
    const band = subHeights.get(n.id) || own;
    const x = PAD_X + depth * (CARD_W + COL_GAP);
    const y = Math.round(topY + (band - own) / 2);
    pos.set(n.id, { x, y, w: CARD_W, h: own, depth, provisional: false });
    const kids = (childrenMap.get(n.id) || []).filter((k) => !placed.has(k.id));
    if (kids.length) {
      let kidsTotal = 0;
      for (let i = 0; i < kids.length; i++) {
        kidsTotal += subHeights.get(kids[i].id) || heights.get(kids[i].id) || 124;
        if (i > 0) kidsTotal += ROW_GAP;
      }
      let cy = topY + (band - kidsTotal) / 2;
      for (const k of kids) {
        const kh = subHeights.get(k.id) || heights.get(k.id) || 124;
        placeTree(k, depth + 1, cy);
        cy += kh + ROW_GAP;
      }
    }
  };

  for (const r of roots) {
    const sh = measureSubtree(r.id, new Set());
    placeTree(r, 0, cursorY);
    cursorY += sh + ROOT_GAP;
  }
  // Defensive pass if any cyclic component remained unplaced.
  for (const n of hierarchical) {
    if (placed.has(n.id)) continue;
    const sh = measureSubtree(n.id, new Set());
    placeTree(n, 0, cursorY);
    cursorY += sh + ROOT_GAP;
  }

  let maxX = hierarchical.length ? PAD_X + (maxDepth + 1) * CARD_W + maxDepth * COL_GAP : PAD_X + CARD_W;
  let maxY = hierarchical.length ? Math.max(PAD_Y + 80, cursorY - ROOT_GAP) : PAD_Y;
  let lane = null;

  if (provisional.length) {
    provisional.sort((a, b) => Number(b.active) - Number(a.active) || stableNodeSort(a, b));
    const laneTop = hierarchical.length ? maxY + 34 : PAD_Y;
    const laneCardsTop = laneTop + 36;
    const cols = Math.max(2, Math.min(4, maxDepth + 1));
    const gapX = 22;
    let ry = laneCardsTop;
    for (let i = 0; i < provisional.length; i += cols) {
      const slice = provisional.slice(i, i + cols);
      let rowH = 0;
      for (let c = 0; c < slice.length; c++) {
        const item = slice[c];
        const h = heights.get(item.id) || 124;
        const x = PAD_X + c * (CARD_W + gapX);
        pos.set(item.id, { x, y: ry, w: CARD_W, h, depth: -1, provisional: true });
        maxX = Math.max(maxX, x + CARD_W);
        rowH = Math.max(rowH, h);
      }
      ry += rowH + ROW_GAP;
    }
    const laneBottom = ry - ROW_GAP;
    lane = { top: laneTop, count: provisional.length };
    maxY = Math.max(maxY, laneBottom);
  }

  return {
    pos,
    childrenMap,
    lane,
    width: maxX + PAD_X,
    height: maxY + PAD_Y,
    hierarchicalCount: hierarchical.length,
    provisionalCount: provisional.length,
  };
}

export function mountFrontier(root, { read, openExperiments, openAgent, discuss }) {
  const uid = "rf" + ++instanceCounter;
  let graph = null;
  let selected = null;
  let cursor = undefined;
  let sequence = 0;
  let includeClosed = false;
  let statusFilter = "all";
  let searchQuery = "";
  let userViewMode = null; // null = auto (>=520px => dag, else outline)
  let zoom = 1;
  let composing = false;
  let isLoading = false;
  let currentLayout = null;
  let currentVisible = [];
  let currentVisibleIds = new Set();
  let currentChildrenOf = new Map();
  let stageScrollEl = null;
  let zoomBoxEl = null;
  let canvasEl = null;
  let zoomLabelEl = null;
  let cardElements = new Map();
  let edgeElements = [];
  let savedScroll = null;
  let flashNodeId = null;

  const byId = (id) => graph?.nodes?.find((n) => n.id === id) || null;
  const nodeTitle = (n) => (n?.key ? `${n.key} · ${n.id}` : n?.id || "");
  const effectiveViewMode = () => {
    if (userViewMode) return userViewMode;
    const width = root.clientWidth || 0;
    return width === 0 || width >= NARROW_BREAKPOINT ? "dag" : "outline";
  };

  // Persistent top-level shell so typing in search never breaks focus or IME composition.
  root.tabIndex = -1;
  const shell = el("div", "rf-shell");
  const header = el("div", "rf-header");
  const topbar = el("div", "rf-topbar");

  const viewSwitch = el("div", "rf-view-switch");
  viewSwitch.setAttribute("role", "group");
  viewSwitch.setAttribute("aria-label", "视图模式");
  const dagBtn = button("", () => setViewMode("dag"), "rf-seg-btn");
  dagBtn.append(svgIcon("dag"), el("span", null, "拓扑图"));
  const outlineBtn = button("", () => setViewMode("outline"), "rf-seg-btn");
  outlineBtn.append(svgIcon("outline"), el("span", null, "大纲树"));
  viewSwitch.append(dagBtn, outlineBtn);

  const searchWrap = el("div", "rf-search-wrap");
  searchWrap.append(svgIcon("search"));
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "rf-search";
  searchInput.placeholder = "搜索问题、ID、指标…";
  searchInput.setAttribute("aria-label", "搜索研究问题、ID 或指标");
  const clearSearchBtn = button("", () => {
    searchQuery = "";
    searchInput.value = "";
    clearSearchBtn.hidden = true;
    draw();
    searchInput.focus();
  }, "rf-search-clear");
  clearSearchBtn.setAttribute("aria-label", "清空搜索");
  clearSearchBtn.hidden = true;
  clearSearchBtn.append(svgIcon("clear"));
  searchWrap.append(searchInput, clearSearchBtn);

  searchInput.addEventListener("compositionstart", () => {
    composing = true;
  });
  searchInput.addEventListener("compositionend", () => {
    composing = false;
    searchQuery = searchInput.value.trim();
    clearSearchBtn.hidden = !searchQuery;
    draw();
  });
  searchInput.addEventListener("input", () => {
    if (composing) return;
    searchQuery = searchInput.value.trim();
    clearSearchBtn.hidden = !searchQuery;
    draw();
  });

  const topActions = el("div", "rf-top-actions");
  const focusBtn = button("", () => {
    if (selected) centerNode(selected);
  }, "rf-tool-btn");
  focusBtn.title = "定位并居中当前选中节点";
  focusBtn.append(svgIcon("focus"), el("span", null, "定位焦点"));

  const refreshBtn = button("", () => load({ through: cursor, id: selected }), "rf-tool-btn");
  refreshBtn.title = "刷新研究图";
  refreshBtn.append(svgIcon("refresh"), el("span", null, "刷新"));
  topActions.append(focusBtn, refreshBtn);

  topbar.append(viewSwitch, searchWrap, topActions);

  const filterBar = el("div", "rf-filters");
  const invariantStrip = el("div", "rf-invariants");
  invariantStrip.hidden = true;
  const timelineStrip = el("div", "rf-timeline");
  timelineStrip.hidden = true;

  header.append(topbar, filterBar, invariantStrip, timelineStrip);

  const content = el("div", "rf-content");
  shell.append(header, content);

  function setViewMode(mode) {
    userViewMode = mode;
    draw();
  }

  function updateViewButtons() {
    const mode = effectiveViewMode();
    dagBtn.setAttribute("aria-pressed", String(mode === "dag"));
    outlineBtn.setAttribute("aria-pressed", String(mode === "outline"));
  }

  function stepTimeline(delta) {
    const tl = graph?.timeline ?? [];
    if (!tl.length || isLoading) return;
    let idx = tl.length - 1;
    if (graph.past) {
      const exact = tl.findIndex((t) => t.index === graph.version);
      if (exact >= 0) idx = exact;
      else {
        idx = 0;
        for (let i = 0; i < tl.length; i++) {
          if (tl[i].index <= graph.version) idx = i;
        }
      }
    }
    const nextIdx = idx + delta;
    if (nextIdx < 0) return;
    if (nextIdx >= tl.length - 1) {
      if (graph.past) void load({ through: undefined, id: selected });
      return;
    }
    void load({ through: tl[nextIdx].index, id: selected });
  }

  const onKeyDown = (e) => {
    if (!graph || !root.isConnected) return;
    const target = e.target;
    const inTextControl =
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable);

    if (e.key === "Escape") {
      if (searchQuery || searchInput.value) {
        e.preventDefault();
        searchQuery = "";
        searchInput.value = "";
        clearSearchBtn.hidden = true;
        if (target === searchInput) searchInput.blur();
        draw();
      } else if (statusFilter !== "all") {
        e.preventDefault();
        statusFilter = "all";
        draw();
      } else if (graph.past) {
        e.preventDefault();
        void load({ through: undefined, id: selected });
      }
      return;
    }
    if (inTextControl || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "[") {
      e.preventDefault();
      stepTimeline(-1);
    } else if (e.key === "]") {
      e.preventDefault();
      stepTimeline(1);
    }
  };
  root.addEventListener("keydown", onKeyDown);

  let lastAutoMode = effectiveViewMode();
  let lastClientW = root.clientWidth;
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(() => {
      if (!root.isConnected || !graph) return;
      const w = root.clientWidth;
      if (w === 0) return;
      const nextAuto = w >= NARROW_BREAKPOINT ? "dag" : "outline";
      const becameVisible = lastClientW === 0 && w > 0;
      lastClientW = w;
      if (becameVisible || (!userViewMode && nextAuto !== lastAutoMode)) {
        lastAutoMode = nextAuto;
        draw();
      }
    });
    ro.observe(root);
  }

  function applyZoomTransform(nextZoom, anchor = null) {
    const clamped = Math.max(0.55, Math.min(1.6, Number(nextZoom.toFixed(2))));
    if (!currentLayout || !zoomBoxEl || !canvasEl || !stageScrollEl) {
      zoom = clamped;
      return;
    }
    const prevZoom = zoom;
    const cx = anchor ? anchor.x : stageScrollEl.scrollLeft + stageScrollEl.clientWidth / 2;
    const cy = anchor ? anchor.y : stageScrollEl.scrollTop + stageScrollEl.clientHeight / 2;
    zoom = clamped;
    zoomBoxEl.style.width = `${Math.ceil(currentLayout.width * zoom)}px`;
    zoomBoxEl.style.height = `${Math.ceil(currentLayout.height * zoom)}px`;
    canvasEl.style.transform = `scale(${zoom})`;
    if (zoomLabelEl) zoomLabelEl.textContent = `${Math.round(zoom * 100)}%`;
    if (prevZoom > 0 && prevZoom !== zoom) {
      const ratio = zoom / prevZoom;
      stageScrollEl.scrollLeft = Math.max(0, cx * ratio - stageScrollEl.clientWidth / 2);
      stageScrollEl.scrollTop = Math.max(0, cy * ratio - stageScrollEl.clientHeight / 2);
    }
  }

  function fitGraph() {
    if (!currentLayout || !stageScrollEl) return;
    const availW = Math.max(240, stageScrollEl.clientWidth - 24);
    const availH = Math.max(200, stageScrollEl.clientHeight - 24);
    const target = Math.min(availW / currentLayout.width, availH / currentLayout.height);
    const clamped = Math.max(0.55, Math.min(1.1, target));
    applyZoomTransform(clamped);
    stageScrollEl.scrollTo({ left: 0, top: 0, behavior: "smooth" });
  }

  function centerNode(id) {
    if (!id) return;
    if (effectiveViewMode() === "dag" && currentLayout?.pos.has(id) && stageScrollEl) {
      const p = currentLayout.pos.get(id);
      const targetLeft = Math.max(0, (p.x + p.w / 2) * zoom - stageScrollEl.clientWidth / 2);
      const targetTop = Math.max(0, (p.y + p.h / 2) * zoom - stageScrollEl.clientHeight / 2);
      stageScrollEl.scrollTo({ left: targetLeft, top: targetTop, behavior: "smooth" });
      return;
    }
    const card = cardElements.get(id);
    if (card) card.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
  }

  function computeLineage(focusId) {
    const activeNodes = new Set();
    const activeEdges = new Set();
    if (!focusId || !currentVisibleIds.has(focusId)) return { activeNodes, activeEdges };
    activeNodes.add(focusId);

    // Upstream parent ancestor chain.
    let cur = byId(focusId);
    const seenUp = new Set([focusId]);
    while (cur?.parent && currentVisibleIds.has(cur.parent) && !seenUp.has(cur.parent)) {
      activeEdges.add(`tree:${cur.parent}->${cur.id}`);
      activeNodes.add(cur.parent);
      seenUp.add(cur.parent);
      cur = byId(cur.parent);
    }

    // Downstream children subtree.
    const stack = [focusId];
    const seenDown = new Set([focusId]);
    while (stack.length) {
      const pid = stack.pop();
      for (const child of currentChildrenOf.get(pid) ?? []) {
        if (seenDown.has(child.id)) continue;
        seenDown.add(child.id);
        activeNodes.add(child.id);
        activeEdges.add(`tree:${pid}->${child.id}`);
        stack.push(child.id);
      }
    }

    // Incoming revisitOn prerequisites.
    const focusNode = byId(focusId);
    for (const dep of focusNode?.conditions ?? []) {
      if (currentVisibleIds.has(dep.ref)) {
        activeNodes.add(dep.ref);
        activeEdges.add(`dep:${dep.ref}->${focusId}`);
      }
    }

    // Downstream affected dependents.
    for (const n of currentVisible) {
      if ((n.conditions ?? []).some((d) => d.ref === focusId)) {
        activeNodes.add(n.id);
        activeEdges.add(`dep:${focusId}->${n.id}`);
      }
    }

    return { activeNodes, activeEdges };
  }

  function applyLineage(focusId, isHover = false, explicitPair = null) {
    const container = canvasEl || content.querySelector(".rf-outline");
    if (!container) return;
    let activeNodes;
    let activeEdges;
    if (explicitPair) {
      activeNodes = new Set([explicitPair.src, explicitPair.dst]);
      activeEdges = new Set([explicitPair.key]);
    } else if (focusId && currentVisibleIds.has(focusId)) {
      ({ activeNodes, activeEdges } = computeLineage(focusId));
    } else {
      container.dataset.hovering = "false";
      for (const card of cardElements.values()) delete card.dataset.lineage;
      for (const edge of edgeElements) delete edge.el.dataset.lineage;
      return;
    }

    container.dataset.hovering = isHover ? "true" : "false";
    for (const [id, card] of cardElements) {
      card.dataset.lineage = activeNodes.has(id) ? "active" : "dim";
    }
    for (const edge of edgeElements) {
      edge.el.dataset.lineage = activeEdges.has(edge.key) ? "active" : "dim";
    }
  }

  function choose(id, { center = false, flash = false } = {}) {
    const target = byId(id);
    if (!target) return;
    selected = id;
    if (!target.active) includeClosed = true;
    if (!matchesFilter(target, statusFilter)) statusFilter = "all";
    if (searchQuery && !matchesSearch(target, searchQuery)) {
      searchQuery = "";
      searchInput.value = "";
      clearSearchBtn.hidden = true;
    }
    if (flash) flashNodeId = id;
    draw();
    if (center) {
      requestAnimationFrame(() => centerNode(id));
    }
    if (root.clientWidth < INSPECTOR_SPLIT_WIDTH) {
      content.querySelector(".rf-detail")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  function renderFilterBar() {
    const counts = deriveCounts(graph);
    filterBar.replaceChildren();
    const defs = [
      { key: "all", label: "全部", count: includeClosed ? counts.all : counts.active, tone: "default" },
      { key: "review", label: "待复议", count: counts.review, tone: "review" },
      { key: "running", label: "执行中", count: counts.running, tone: "running" },
      { key: "open", label: "待探索", count: counts.open, tone: "open" },
      { key: "waiting", label: "等待条件", count: counts.waiting, tone: "waiting" },
    ];
    for (const d of defs) {
      const pill = button("", () => {
        statusFilter = d.key;
        draw();
      }, "rf-pill");
      pill.dataset.tone = d.tone;
      pill.dataset.nonzero = String(d.count > 0);
      pill.setAttribute("aria-pressed", String(statusFilter === d.key));
      if (d.key === "running" && d.count > 0) {
        pill.append(el("span", "rf-pulse-dot"));
      }
      pill.append(el("span", null, d.label), el("span", "rf-pill-count", String(d.count)));
      filterBar.append(pill);
    }

    const archiveToggle = button("", () => {
      includeClosed = !includeClosed;
      draw();
    }, "rf-pill rf-archive-toggle");
    archiveToggle.dataset.tone = "archive";
    archiveToggle.setAttribute("aria-pressed", String(includeClosed));
    archiveToggle.append(
      el("span", null, "已收束/归档"),
      el("span", "rf-pill-count", String(counts.closed)),
    );
    filterBar.append(archiveToggle);
  }

  function renderInvariantsStrip() {
    const invariants = graph?.invariants ?? [];
    if (!invariants.length) {
      invariantStrip.hidden = true;
      invariantStrip.replaceChildren();
      return;
    }
    invariantStrip.hidden = false;
    invariantStrip.replaceChildren();

    const label = el("span", "rf-inv-label");
    label.append(svgIcon("anchor"), el("span", null, "全局前提"));
    invariantStrip.append(label);

    const chips = el("div", "rf-inv-chips");
    for (const inv of invariants) {
      const chip = button("", () => choose(inv.id, { center: true, flash: true }), "rf-inv-chip");
      chip.setAttribute("aria-pressed", String(inv.id === selected));
      const prefix = pinLabel(inv.source)+" · "+(inv.key ? `${inv.key} · ` : "");
      chip.title = [inv.text, inv.question ? `来源问题：${inv.question}` : ""].filter(Boolean).join("\n");
      chip.append(el("span", null, `${prefix}${short(inv.text || inv.question || inv.id, 52)}`));
      chips.append(chip);
    }
    invariantStrip.append(chips);
  }

  function renderTimelineStrip() {
    const tl = graph?.timeline ?? [];
    if (!tl.length) {
      timelineStrip.hidden = true;
      timelineStrip.replaceChildren();
      return;
    }
    timelineStrip.hidden = false;
    timelineStrip.replaceChildren();

    const activeIndex = graph.past ? graph.version : tl[tl.length - 1].index;
    let activePos = tl.length - 1;
    if (graph.past) {
      const exact = tl.findIndex((t) => t.index === graph.version);
      if (exact >= 0) activePos = exact;
      else {
        activePos = 0;
        for (let i = 0; i < tl.length; i++) {
          if (tl[i].index <= graph.version) activePos = i;
        }
      }
    }
    const currentStep = tl[activePos] || tl[tl.length - 1];

    const nav = el("div", "rf-tl-nav");
    const prevBtn = button("", () => stepTimeline(-1), "rf-tl-step");
    prevBtn.setAttribute("aria-label", "回退一步 ([)");
    prevBtn.title = "回退一步 ([)";
    prevBtn.disabled = activePos <= 0;
    prevBtn.append(svgIcon("prev"));

    const nextBtn = button("", () => stepTimeline(1), "rf-tl-step");
    nextBtn.setAttribute("aria-label", "前进一步 (])");
    nextBtn.title = "前进一步 (])";
    nextBtn.disabled = !graph.past;
    nextBtn.append(svgIcon("next"));
    nav.append(prevBtn, nextBtn);

    const railWrap = el("div", "rf-tl-rail-wrap");
    if (tl.length <= TIMELINE_DOT_LIMIT) {
      const rail = el("div", "rf-tl-rail");
      rail.setAttribute("role", "list");
      rail.setAttribute("aria-label", "研究演化时间轴");
      for (let i = 0; i < tl.length; i++) {
        const step = tl[i];
        const isLast = i === tl.length - 1;
        const isActive = i === activePos;
        const isFuture = i > activePos;
        const dot = button("", () => {
          void load({ through: isLast ? undefined : step.index, id: selected });
        }, "rf-tl-dot");
        dot.dataset.kind = step.kind || "plan";
        dot.dataset.active = String(isActive);
        dot.dataset.future = String(isFuture);
        const kindLabel = KIND_LABELS[step.kind] || "记录";
        const tip = `#${step.index} · ${formatTime(step.at)} · ${kindLabel}${step.label ? " · " + step.label : ""}`;
        dot.title = tip;
        dot.setAttribute("aria-label", tip);
        dot.setAttribute("aria-pressed", String(isActive));
        rail.append(dot);
      }
      railWrap.append(rail);
    } else {
      const sliderWrap = el("div", "rf-tl-slider-wrap");
      const range = document.createElement("input");
      range.type = "range";
      range.className = "rf-tl-range";
      range.min = "0";
      range.max = String(tl.length - 1);
      range.value = String(activePos);
      range.setAttribute("aria-label", "研究演化时间轴滑块");
      range.onchange = () => {
        const idx = Number(range.value);
        const isLast = idx >= tl.length - 1;
        void load({ through: isLast ? undefined : tl[idx].index, id: selected });
      };
      const jump = document.createElement("select");
      jump.className = "rf-tl-select";
      jump.setAttribute("aria-label", "快速跳转历史节点");
      jump.append(new Option(`最新 (#${tl[tl.length - 1].index})`, ""));
      for (let i = tl.length - 1; i >= 0; i--) {
        const t = tl[i];
        jump.append(
          new Option(
            `#${t.index} · ${formatTime(t.at)} · ${KIND_LABELS[t.kind] || "记录"} · ${short(t.label || t.kind, 40)}`,
            i === tl.length - 1 ? "" : String(t.index),
          ),
        );
      }
      jump.value = graph.past ? String(activeIndex) : "";
      jump.onchange = () => {
        void load({ through: jump.value ? Number(jump.value) : undefined, id: selected });
      };
      sliderWrap.append(range, jump);
      railWrap.append(sliderWrap);
    }

    const readout = el("div", "rf-tl-readout");
    const kindBadge = el("span", "rf-kind-badge", KIND_LABELS[currentStep.kind] || "记录");
    kindBadge.dataset.kind = currentStep.kind || "plan";
    const meta = el(
      "span",
      "rf-tl-meta",
      `#${currentStep.index} / ${tl.length} · ${formatTime(currentStep.at)}`,
    );
    const labelText = el("span", "rf-tl-label", short(currentStep.label || "", 44));
    labelText.title = currentStep.label || "";
    readout.append(meta, kindBadge, labelText);

    timelineStrip.append(nav, railWrap, readout);

    if (graph.past) {
      const backLive = button("回到当前最新", () => void load({ through: undefined, id: selected }), "rf-return-live");
      timelineStrip.append(backLive);
    }
  }

  function renderNodeCard(n, { activeStepIndex, parentFilteredOut = false } = {}) {
    const card = button("", () => choose(n.id), "rf-card");
    card.dataset.nodeId = n.id;
    card.dataset.status = n.status || "open";
    card.dataset.active = String(Boolean(n.active));
    if (n.provisional) card.dataset.provisional = "true";
    if (activeStepIndex > 0 && n.version === activeStepIndex) {
      card.dataset.justChanged = "true";
    }
    if (flashNodeId === n.id) {
      card.dataset.flash = "true";
    }
    card.setAttribute("aria-pressed", String(n.id === selected));

    // Header row: monospace ID pill + invariant/provisional tags + semantic status badge
    const head = el("div", "rf-card-head");
    const idGroup = el("span", "rf-card-id-group");
    idGroup.append(el("span", "rf-id-pill", nodeTitle(n)));
    if (n.invariant) {
      const pin = el("span", "rf-card-pin", "⚓");
      pin.title = "全局前提：" + n.invariant;
      idGroup.append(pin);
    }
    if (n.provisional) {
      idGroup.append(el("span", "rf-card-tag", "游离"));
    }
    if (activeStepIndex > 0 && n.version === activeStepIndex) {
      const dot = el("span", "rf-card-changed-tag", "本步更新");
      idGroup.append(dot);
    }

    const badge = el("span", "rf-status-badge");
    badge.dataset.status = n.status || "open";
    if (n.status === "running" || n.running) {
      badge.append(el("span", "rf-pulse-dot"));
    }
    badge.append(el("span", null, STATUS_LABELS[n.status] || n.status || "未知"));

    head.append(idGroup, badge);
    card.append(head);

    if (parentFilteredOut && n.parent) {
      const pNode = byId(n.parent);
      if (pNode) {
        card.append(el("span", "rf-card-crumb", `↳ 上层 ${nodeTitle(pNode)}`));
      }
    }

    // Question title (2-3 lines max)
    card.append(el("strong", "rf-card-q", n.question || n.id));

    // Concise context / judgment summary
    const lastResult = (n.results ?? []).at(-1);
    const summaryText =
      n.why ||
      lastResult?.conclusion ||
      n.test ||
      ((n.conditions ?? []).length
        ? (n.conditions ?? []).map((d) => `等待 ${byId(d.ref)?.key || d.ref}：${d.when}`).join(" / ")
        : "") ||
      (n.probes ?? []).at(-1)?.probeRef;
    if (summaryText && summaryText !== n.question) {
      card.append(el("span", "rf-card-summary", summaryText));
    }

    // Live watch / Slurm strip
    const watches = collectNodeWatches(n);
    if (watches.length) {
      const watchStrip = el("div", "rf-watch-strip");
      for (const w of watches.slice(0, 2)) {
        const fmt = formatWatchCompact(w);
        const pill = el("span", "rf-watch-pill", `${fmt.icon} ${fmt.text}`);
        pill.dataset.kind = fmt.kind;
        if (w.sshTarget) pill.title = `${fmt.text} (${w.sshTarget})`;
        watchStrip.append(pill);
      }
      if (watches.length > 2) {
        watchStrip.append(el("span", "rf-watch-more", `+${watches.length - 2}`));
      }
      card.append(watchStrip);
    }

    // Pending review callout strip
    if ((n.pending ?? []).length) {
      const trig = n.pending[0];
      const src = byId(trig.ref);
      const srcName = src?.key || trig.ref;
      const callout = el(
        "div",
        "rf-pending-strip",
        `⚡ 待复议 · ${srcName} 新证据${trig.when ? " · " + short(trig.when, 30) : ""}`,
      );
      card.append(callout);
    }

    // Compact scalar metric chips from latest valid test evidence
    const metrics = latestValidTestMetrics(n);
    if (metrics.length) {
      const row = el("div", "rf-metrics-row");
      for (const [k, v] of metrics) {
        const chip = el("span", "rf-metric-chip");
        chip.append(el("span", "rf-metric-k", k), el("span", "rf-metric-v", v));
        row.append(chip);
      }
      card.append(row);
    }

    // Bottom metadata row
    const foot = el("div", "rf-card-foot");
    foot.append(
      el("span", "rf-card-counts", `检验 ${(n.results ?? []).length} · 派工 ${(n.probes ?? []).length}`),
    );
    if ((n.conditions ?? []).length) {
      const deps = (n.conditions ?? []).map((d) => byId(d.ref)?.key || d.ref).join(" · ");
      foot.append(el("span", "rf-card-dep-tag", `依赖 ⇢ ${deps}`));
    }
    if ((n.unlinkedJobs ?? []).length) {
      foot.append(el("span", "rf-card-warn", `未关联实测 · ${n.unlinkedJobs.length}`));
    }
    card.append(foot);

    card.addEventListener("pointerenter", () => applyLineage(n.id, true));
    card.addEventListener("pointerleave", () => applyLineage(selected, false));
    return card;
  }

  function buildDagStage(visible, activeStepIndex) {
    const stageWrap = el("div", "rf-stage-wrap");

    // Floating zoom & legend toolbar
    const stageBar = el("div", "rf-stage-bar");
    const legend = el("div", "rf-legend");
    legend.innerHTML =
      `<span class="rf-leg-item"><i class="rf-leg-solid"></i>问题展开</span>` +
      `<span class="rf-leg-item"><i class="rf-leg-dashed"></i>证据依赖</span>`;

    const zoomGroup = el("div", "rf-zoom-controls");
    const zoomOut = button("−", () => applyZoomTransform(zoom - 0.12), "rf-zoom-btn");
    zoomOut.setAttribute("aria-label", "缩小");
    zoomLabelEl = button(`${Math.round(zoom * 100)}%`, () => applyZoomTransform(1), "rf-zoom-readout");
    zoomLabelEl.title = "重置缩放到 100%";
    const zoomIn = button("+", () => applyZoomTransform(zoom + 0.12), "rf-zoom-btn");
    zoomIn.setAttribute("aria-label", "放大");
    const fitBtn = button("", () => fitGraph(), "rf-zoom-btn rf-zoom-fit");
    fitBtn.title = "适应画布视口";
    fitBtn.setAttribute("aria-label", "适应画布");
    fitBtn.append(svgIcon("fit"), el("span", null, "适应"));
    zoomGroup.append(zoomOut, zoomLabelEl, zoomIn, fitBtn);
    stageBar.append(legend, zoomGroup);

    const scroll = el("div", "rf-stage-scroll");
    const zoomBox = el("div", "rf-zoom-box");
    const canvas = el("div", "rf-canvas");
    zoomBox.append(canvas);
    scroll.append(zoomBox);
    stageWrap.append(stageBar, scroll);

    stageScrollEl = scroll;
    zoomBoxEl = zoomBox;
    canvasEl = canvas;

    // Drag-to-pan on empty canvas background
    let panState = null;
    scroll.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest(".rf-card, button, a, input, select, .rf-dep-badge, .rf-edge-dep-group")) return;
      panState = {
        id: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        scrollLeft: scroll.scrollLeft,
        scrollTop: scroll.scrollTop,
      };
      scroll.dataset.panning = "true";
      scroll.setPointerCapture?.(e.pointerId);
    });
    scroll.addEventListener("pointermove", (e) => {
      if (!panState || e.pointerId !== panState.id) return;
      scroll.scrollLeft = panState.scrollLeft - (e.clientX - panState.startX);
      scroll.scrollTop = panState.scrollTop - (e.clientY - panState.startY);
    });
    const endPan = (e) => {
      if (!panState || (e && e.pointerId !== panState.id)) return;
      panState = null;
      delete scroll.dataset.panning;
    };
    scroll.addEventListener("pointerup", endPan);
    scroll.addEventListener("pointercancel", endPan);

    // Build all cards first; measure their true rendered height after mount, then position + draw SVG edges.
    const filterActive = statusFilter !== "all" || Boolean(searchQuery);
    const nodesLayer = el("div", "rf-nodes-layer");
    cardElements = new Map();
    for (const n of visible) {
      const parentFilteredOut = filterActive && Boolean(n.parent) && !currentVisibleIds.has(n.parent);
      const card = renderNodeCard(n, { activeStepIndex, parentFilteredOut });
      card.style.width = `${CARD_W}px`;
      cardElements.set(n.id, card);
      nodesLayer.append(card);
    }
    canvas.append(nodesLayer);

    const finalizeLayout = () => {
      const heights = new Map();
      for (const n of visible) {
        const card = cardElements.get(n.id);
        const measured = card?.offsetHeight || 0;
        heights.set(n.id, measured > 20 ? Math.ceil(measured) : estimateCardHeight(n));
      }

      const layout = computeDagLayout(visible, heights);
      currentLayout = layout;
      currentChildrenOf = layout.childrenMap;

      let totalW = layout.width;
      let totalH = layout.height;

      // Render provisional lane header if present
      canvas.querySelector(".rf-lane-header")?.remove();
      let laneHeadEl = null;
      if (layout.lane) {
        laneHeadEl = el("div", "rf-lane-header");
        laneHeadEl.style.top = `${layout.lane.top}px`;
        laneHeadEl.style.left = `${PAD_X}px`;
        laneHeadEl.append(
          el("span", "rf-lane-title", "游离探索 / 待归类"),
          el("span", "rf-lane-count", String(layout.lane.count)),
          el("span", "rf-lane-rule"),
        );
        canvas.append(laneHeadEl);
      }

      // Position cards
      for (const [id, p] of layout.pos) {
        const card = cardElements.get(id);
        if (!card) continue;
        card.style.left = `${p.x}px`;
        card.style.top = `${p.y}px`;
        card.style.width = `${p.w}px`;
      }

      // Build dual-edge SVG layer
      canvas.querySelector("svg.rf-edges")?.remove();
      const svg = svgEl("svg", { class: "rf-edges", "aria-hidden": "true" });
      const defs = svgEl("defs");
      const addMarker = (suffix, cls) => {
        const m = svgEl("marker", {
          id: `${uid}-arrow-${suffix}`,
          viewBox: "0 0 10 10",
          refX: "8.2",
          refY: "5",
          markerWidth: "6.5",
          markerHeight: "6.5",
          orient: "auto-start-reverse",
          class: `rf-marker ${cls}`,
        });
        m.append(svgEl("path", { d: "M 1 1.6 L 9 5 L 1 8.4 z" }));
        defs.append(m);
      };
      addMarker("waiting", "rf-marker-waiting");
      addMarker("review", "rf-marker-review");
      addMarker("satisfied", "rf-marker-satisfied");
      addMarker("active", "rf-marker-active");
      svg.append(defs);

      edgeElements = [];
      const treeGroup = svgEl("g", { class: "rf-edge-layer-tree" });
      const depGroup = svgEl("g", { class: "rf-edge-layer-dep" });

      // 1. Solid smooth cubic Bezier curves for parent -> child
      for (const n of visible) {
        if (!n.parent || !layout.pos.has(n.parent) || !layout.pos.has(n.id)) continue;
        const p = layout.pos.get(n.parent);
        const c = layout.pos.get(n.id);
        const x1 = p.x + p.w;
        const y1 = p.y + p.h / 2;
        const x2 = c.x;
        const y2 = c.y + c.h / 2;
        const dx = Math.max(24, (x2 - x1) * 0.52);
        const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        const path = svgEl("path", { d, class: "rf-edge rf-edge-tree" });
        const key = `tree:${n.parent}->${n.id}`;
        treeGroup.append(path);
        edgeElements.push({ key, el: path });
      }

      // 2. Dashed directional cubic Bezier curves for cross-branch revisitOn dependencies
      const sameColLaneCount = new Map();
      for (const dst of visible) {
        const dstPos = layout.pos.get(dst.id);
        if (!dstPos) continue;
        for (const dep of dst.conditions ?? []) {
          const srcPos = layout.pos.get(dep.ref);
          if (!srcPos || dep.ref === dst.id) continue;
          const srcNode = byId(dep.ref);
          const isReview = (dst.pending ?? []).some((p) => p.ref === dep.ref);
          const isSatisfied = !isReview && (dep.evidenceIds ?? []).length > 0;
          const depState = isReview ? "review" : isSatisfied ? "satisfied" : "waiting";

          let d;
          let mx;
          let my;
          const sameCol = Math.abs(srcPos.x - dstPos.x) < 12;
          if (sameCol) {
            const colKey = Math.round(srcPos.x);
            const laneIdx = sameColLaneCount.get(colKey) || 0;
            sameColLaneCount.set(colKey, laneIdx + 1);
            const srcHasKids = (layout.childrenMap.get(dep.ref) || []).length > 0;
            const dstHasKids = (layout.childrenMap.get(dst.id) || []).length > 0;
            const x1 = srcPos.x + srcPos.w;
            const y1 = srcPos.y + srcPos.h * (srcHasKids ? 0.74 : 0.56);
            const x2 = dstPos.x + dstPos.w + 3;
            const y2 = dstPos.y + dstPos.h * (dstHasKids ? 0.26 : 0.44);
            const cx = Math.max(x1, x2) + 32 + laneIdx * 16;
            d = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
            mx = 0.25 * (x1 + x2) / 2 + 0.75 * cx;
            my = (y1 + y2) / 2;
            totalW = Math.max(totalW, cx + 32);
          } else if (srcPos.x + srcPos.w <= dstPos.x) {
            const x1 = srcPos.x + srcPos.w;
            const y1 = srcPos.y + srcPos.h * 0.66;
            const x2 = dstPos.x - 3;
            const y2 = dstPos.y + dstPos.h * 0.34;
            const span = x2 - x1;
            const multiCol = span > COL_GAP + 24;
            const arch = multiCol ? (y2 >= y1 ? 26 : -26) : 0;
            const dx = span * 0.44;
            d = `M ${x1} ${y1} C ${x1 + dx} ${y1 + arch}, ${x2 - dx} ${y2 + arch}, ${x2} ${y2}`;
            mx = (x1 + x2) / 2;
            my = (y1 + y2) / 2 + arch * 0.75;
          } else {
            // Backward dependency across columns: route cleanly below cards
            const x1 = srcPos.x + srcPos.w * 0.25;
            const y1 = srcPos.y + srcPos.h;
            const x2 = dstPos.x + dstPos.w * 0.75;
            const y2 = dstPos.y + dstPos.h + 3;
            const drop = Math.max(y1, y2) + 36;
            d = `M ${x1} ${y1} C ${x1} ${drop}, ${x2} ${drop}, ${x2} ${y2}`;
            mx = (x1 + x2) / 2;
            my = drop - 6;
            totalH = Math.max(totalH, drop + 26);
          }

          const edgeKey = `dep:${dep.ref}->${dst.id}`;
          const g = svgEl("g", { class: "rf-edge-dep-group", "data-dep-state": depState });
          const tipText = `${srcNode?.key || dep.ref} ⇢ ${dst.key || dst.id}${dep.when ? "：" + dep.when : ""}`;
          const titleEl = svgEl("title");
          titleEl.textContent = tipText;

          const hit = svgEl("path", { d, class: "rf-edge-hit" });
          const visiblePath = svgEl("path", {
            d,
            class: "rf-edge rf-edge-dep",
            "data-dep-state": depState,
            "marker-end": `url(#${uid}-arrow-${depState})`,
          });

          g.append(titleEl, hit, visiblePath);

          if (isReview) {
            const pill = svgEl("g", { class: "rf-dep-badge", transform: `translate(${mx}, ${my})` });
            pill.append(
              svgEl("rect", { x: "-10", y: "-9", width: "20", height: "18", rx: "9" }),
              (() => {
                const t = svgEl("text", { x: "0", y: "3.5", "text-anchor": "middle" });
                t.textContent = "⚡";
                return t;
              })(),
            );
            g.append(pill);
          }

          g.addEventListener("pointerenter", () =>
            applyLineage(null, true, { src: dep.ref, dst: dst.id, key: edgeKey }),
          );
          g.addEventListener("pointerleave", () => applyLineage(selected, false));
          g.addEventListener("click", (e) => {
            e.stopPropagation();
            choose(dst.id);
          });

          depGroup.append(g);
          edgeElements.push({ key: edgeKey, el: g });
        }
      }
      // Keep review-triggering dependency edges painted above waiting/satisfied ones.
      for (const reviewGroup of [...depGroup.querySelectorAll('[data-dep-state="review"]')]) {
        depGroup.append(reviewGroup);
      }

      svg.append(treeGroup, depGroup);
      svg.setAttribute("width", String(totalW));
      svg.setAttribute("height", String(totalH));
      svg.setAttribute("viewBox", `0 0 ${totalW} ${totalH}`);
      canvas.prepend(svg);

      if (laneHeadEl) laneHeadEl.style.width = `${Math.max(CARD_W, totalW - PAD_X * 2)}px`;

      currentLayout.width = totalW;
      currentLayout.height = totalH;
      canvas.style.width = `${totalW}px`;
      canvas.style.height = `${totalH}px`;
      zoomBox.style.width = `${Math.ceil(totalW * zoom)}px`;
      zoomBox.style.height = `${Math.ceil(totalH * zoom)}px`;
      canvas.style.transform = `scale(${zoom})`;

      if (savedScroll) {
        scroll.scrollLeft = savedScroll.left;
        scroll.scrollTop = savedScroll.top;
        savedScroll = null;
      } else if (selected && layout.pos.has(selected)) {
        const p = layout.pos.get(selected);
        const pad = 28;
        const viewW = scroll.clientWidth || 640;
        const viewH = scroll.clientHeight || 420;
        const cardRight = (p.x + p.w) * zoom + pad;
        const cardBottom = (p.y + p.h) * zoom + pad;
        if (cardRight > viewW) {
          scroll.scrollLeft = Math.max(0, Math.min((p.x - pad) * zoom, cardRight - viewW));
        }
        if (cardBottom > viewH) {
          scroll.scrollTop = Math.max(0, Math.min((p.y - pad) * zoom, cardBottom - viewH));
        }
      }

      applyLineage(selected, false);
    };

    return { stageWrap, finalizeLayout };
  }

  function buildOutlineTree(visible, activeStepIndex) {
    const outline = el("div", "rf-outline");
    const visibleIds = new Set(visible.map((n) => n.id));
    const hasChild = new Set();
    for (const n of visible) {
      if (n.parent && visibleIds.has(n.parent)) hasChild.add(n.parent);
    }

    const provisional = [];
    const hierarchical = [];
    for (const n of visible) {
      if (n.provisional && !(n.parent && visibleIds.has(n.parent)) && !hasChild.has(n.id)) {
        provisional.push(n);
      } else {
        hierarchical.push(n);
      }
    }

    const hierIds = new Set(hierarchical.map((n) => n.id));
    const childrenMap = new Map();
    for (const n of hierarchical) childrenMap.set(n.id, []);
    const roots = [];
    for (const n of hierarchical) {
      if (n.parent && hierIds.has(n.parent) && n.parent !== n.id) {
        childrenMap.get(n.parent).push(n);
      } else {
        roots.push(n);
      }
    }
    for (const kids of childrenMap.values()) kids.sort(stableNodeSort);
    roots.sort((a, b) => Number(b.active) - Number(a.active) || stableNodeSort(a, b));
    currentChildrenOf = childrenMap;

    const filterActive = statusFilter !== "all" || Boolean(searchQuery);
    cardElements = new Map();
    edgeElements = [];
    canvasEl = null;
    stageScrollEl = null;
    zoomBoxEl = null;
    currentLayout = null;

    const visited = new Set();
    const renderBranch = (n) => {
      if (visited.has(n.id)) return null;
      visited.add(n.id);
      const wrap = el("div", "rf-outline-branch");
      const parentFilteredOut = filterActive && Boolean(n.parent) && !visibleIds.has(n.parent);
      const card = renderNodeCard(n, { activeStepIndex, parentFilteredOut });
      cardElements.set(n.id, card);
      wrap.append(card);
      const kids = childrenMap.get(n.id) || [];
      if (kids.length) {
        const group = el("div", "rf-outline-children");
        for (const k of kids) {
          const b = renderBranch(k);
          if (b) group.append(b);
        }
        if (group.childElementCount) wrap.append(group);
      }
      return wrap;
    };

    if (roots.length) {
      const tree = el("div", "rf-outline-tree");
      for (const r of roots) {
        const b = renderBranch(r);
        if (b) tree.append(b);
      }
      for (const n of hierarchical) {
        if (!visited.has(n.id)) {
          const b = renderBranch(n);
          if (b) tree.append(b);
        }
      }
      outline.append(tree);
    }

    if (provisional.length) {
      provisional.sort((a, b) => Number(b.active) - Number(a.active) || stableNodeSort(a, b));
      const section = el("div", "rf-outline-provisional");
      const head = el("div", "rf-outline-lane-head");
      head.append(
        el("span", "rf-lane-title", "游离探索 / 待归类"),
        el("span", "rf-lane-count", String(provisional.length)),
      );
      const grid = el("div", "rf-outline-provisional-grid");
      for (const n of provisional) {
        const card = renderNodeCard(n, { activeStepIndex, parentFilteredOut: false });
        cardElements.set(n.id, card);
        grid.append(card);
      }
      section.append(head, grid);
      outline.append(section);
    }

    return outline;
  }

  function renderEvidenceItem(item, roleLabel) {
    const validKey = item.validity || "unknown";
    const card = el("div", "rf-ev-card");
    const top = el("div", "rf-ev-top");
    const roleTag = el("span", "rf-ev-role", roleLabel || ROLE_LABELS[item.role] || item.role || "记录");
    roleTag.dataset.role = item.role || "context";
    const valTag = el("span", "rf-val-badge", VALIDITY_LABELS[item.validity] || item.validity || "未判定");
    valTag.dataset.validity = validKey;
    top.append(roleTag, valTag);
    if (item.mode) top.append(el("span", "rf-ev-mode", item.mode));
    if (item.at) top.append(el("span", "rf-ev-time", formatTime(item.at)));
    card.append(top);

    const titleText = item.question || item.id;
    if (!graph.past) {
      const qBtn = button(`${titleText} ↗`, () => openExperiments({ id: item.id }), "rf-ev-title-btn");
      card.append(qBtn);
    } else {
      card.append(el("div", "rf-ev-title", titleText));
    }

    const metrics = scalarMetrics(item.metrics, 6);
    if (metrics.length) {
      const mRow = el("div", "rf-metrics-row");
      for (const [k, v] of metrics) {
        const chip = el("span", "rf-metric-chip");
        chip.append(el("span", "rf-metric-k", k), el("span", "rf-metric-v", v));
        mRow.append(chip);
      }
      card.append(mRow);
    }

    if (item.observation) {
      card.append(el("div", "rf-ev-obs", `观察：${item.observation}`));
    }
    if (item.conclusion) {
      card.append(el("div", "rf-ev-conc", item.conclusion));
    }
    if (graph.past) {
      card.append(button("转到当前实验账本 ↗", () => openExperiments({ id: item.id }), "rf-inline-link"));
    }
    return card;
  }

  function renderNodeChip(target) {
    const b = button("", () => choose(target.id, { center: true }), "rf-node-chip");
    b.append(
      el("span", "rf-id-pill", nodeTitle(target)),
      el("span", "rf-node-chip-q", short(target.question, 48)),
    );
    return b;
  }

  function renderInspector(n) {
    const panel = el("section", "rf-detail");
    panel.setAttribute("aria-label", "节点详情与操作台");
    if (!n) return panel;

    const headBar = el("div", "rf-detail-head");
    const back = button(
      "↑ 返回图",
      () => {
        root.scrollTo({ top: 0, behavior: "smooth" });
      },
      "rf-back-btn",
    );
    const idPill = el("span", "rf-id-pill", `${nodeTitle(n)} · v${n.version}`);
    const statusBadge = el("span", "rf-status-badge");
    statusBadge.dataset.status = n.status || "open";
    if (n.status === "running" || n.running) statusBadge.append(el("span", "rf-pulse-dot"));
    statusBadge.append(el("span", null, STATUS_LABELS[n.status] || n.status || "未知"));

    headBar.append(back, idPill, statusBadge);
    if (n.invariant) {
      const invBadge = el("span", "rf-inv-badge", "⚓ 全局前提");
      headBar.append(invBadge);
    }
    panel.append(headBar, el("h3", "rf-detail-title", n.question || n.id));

    // 4 Quick Action Buttons (staging rich prompts cleanly into Leader composer)
    if (!graph.past && discuss) {
      const actions = el("div", "rf-quick-actions");
      const label = nodeTitle(n);
      const q = n.question || n.id;

      const buildDiscussPrompt = () =>
        [
          `围绕研究问题 ${label} 讨论：${q}`,
          n.why ? `当前判断：${n.why}` : "",
          n.test ? `判别方法：${n.test}` : "",
          "请结合最新证据评估下一步动作。",
        ]
          .filter(Boolean)
          .join("\n") + "\n";

      const buildExpandPrompt = () =>
        `请围绕研究问题 ${label}（${q}）规划 2-3 个可并行推进的子方向，明确各自的判别方法（test）与跨分支复议条件（revisitOn），并更新研究图。\n`;

      const buildAdvisorPrompt = () =>
        `请委派 Advisor 独立审视研究问题 ${label}（${q}）：核查当前假设、潜在混淆因素、判别实验设计与盲点${
          n.why ? `（当前判断：${n.why}）` : ""
        }。\n`;

      const buildReviewPrompt = () => {
        const pendingInfo = (n.pending ?? []).length
          ? `；触发复议的前提：${n.pending
              .map((p) => `${byId(p.ref)?.key || p.ref}(${p.id})`)
              .join("、")}`
          : "";
        return `请复议研究问题 ${label}（${q}，当前状态：${
          STATUS_LABELS[n.status] || n.status
        }${pendingInfo}）。请评估是否继续推进、暂缓（defer）、收束（closed）或调整 revisitOn 依赖条件，并同步更新研究图。\n`;
      };

      actions.append(
        button("💬 讨论此问题", () => discuss(n, buildDiscussPrompt()), "rf-action-btn rf-action-primary"),
        button("🌿 并行展开子方向", () => discuss(n, buildExpandPrompt()), "rf-action-btn"),
        button("🧭 邀 Advisor 审视", () => discuss(n, buildAdvisorPrompt()), "rf-action-btn"),
        button("⏸ 复议 / 调整状态", () => discuss(n, buildReviewPrompt()), "rf-action-btn"),
      );
      panel.append(actions);
    }

    // Section 1: Invariant, Test, Judgment, Hypotheses
    const hasCore =
      Boolean(n.invariant || n.test || n.why || (n.hypotheses ?? []).length);
    if (hasCore) {
      const sec = el("section", "rf-sec");
      if (n.invariant) {
        const box = el("div", "rf-inv-callout");
        const source = n.invariantSource;
        const label = ["⚓ 全局前提", pinLabel(source), source?.entryId, source?.evidenceMode, source?.evidenceId].filter(Boolean).join(" · ");
        box.append(el("small", null, label), el("div", null, n.invariant));
        sec.append(box);
      }
      if (n.test) {
        const f = el("div", "rf-kv");
        f.append(el("small", null, "判别方法 (test)"), el("div", "rf-kv-val", n.test));
        sec.append(f);
      }
      if (n.why) {
        const f = el("div", "rf-kv");
        f.append(el("small", null, "当前判断 (why)"), el("div", "rf-kv-val", n.why));
        sec.append(f);
      }
      if ((n.hypotheses ?? []).length) {
        const hWrap = el("div", "rf-kv");
        hWrap.append(el("small", null, "关联假设 (ProjectState)"));
        for (const h of n.hypotheses) {
          const item = el("div", "rf-hyp-item");
          item.append(
            el("span", "rf-id-pill", h.id),
            el("span", "rf-hyp-status", h.status || "active"),
            el("span", "rf-hyp-text", h.statement),
          );
          hWrap.append(item);
        }
        sec.append(hWrap);
      }
      panel.append(sec);
    }

    // Section 2: Causal Links (Parent, Conditions/revisitOn, Affected)
    const parentNode = n.parent ? byId(n.parent) : null;
    const conditions = (n.conditions ?? []).filter((d) => byId(d.ref));
    const affected = (graph.nodes ?? []).filter(
      (child) => (includeClosed || child.active) && (child.conditions ?? []).some((d) => d.ref === n.id),
    );
    if (parentNode || conditions.length || affected.length) {
      const sec = el("section", "rf-sec");
      sec.append(el("h4", "rf-sec-title", "因果关联与复议条件"));
      if (parentNode) {
        const f = el("div", "rf-kv");
        f.append(el("small", null, "上层问题"), renderNodeChip(parentNode));
        sec.append(f);
      }
      if (conditions.length) {
        const f = el("div", "rf-kv");
        f.append(el("small", null, `依赖条件 (revisitOn · ${conditions.length})`));
        for (const dep of conditions) {
          const source = byId(dep.ref);
          const isPending = (n.pending ?? []).some((p) => p.ref === dep.ref);
          const hasEvidence = (dep.evidenceIds ?? []).length > 0;
          const card = el("div", "rf-dep-card");
          card.dataset.depState = isPending ? "review" : hasEvidence ? "satisfied" : "waiting";

          const top = el("div", "rf-dep-top");
          top.append(
            renderNodeChip(source),
            el(
              "span",
              "rf-dep-state",
              isPending ? "⚡ 待复议" : hasEvidence ? "已有实测" : "等待中",
            ),
          );
          card.append(top);
          if (dep.when) card.append(el("div", "rf-dep-when", dep.when));

          const triggerIds = (dep.evidenceIds ?? [])
            .filter((id) => !(n.links ?? []).some((e) => e.id === id))
            .slice(-3)
            .reverse();
          for (const eid of triggerIds) {
            const ev = (source.evidence ?? []).find((e) => e.id === eid);
            if (ev) {
              const label = (n.pending ?? []).some((p) => p.id === eid) ? "触发待复议" : "前置证据";
              card.append(renderEvidenceItem(ev, label));
            }
          }
          f.append(card);
        }
        sec.append(f);
      }
      if (affected.length) {
        const f = el("div", "rf-kv");
        f.append(el("small", null, `可能影响的方向 (${affected.length})`));
        const list = el("div", "rf-chip-list");
        for (const a of affected) list.append(renderNodeChip(a));
        f.append(list);
        sec.append(f);
      }
      panel.append(sec);
    }

    // Section 3: Live Execution, Remote Watches, Unlinked Jobs & Probes
    const watches = collectNodeWatches(n);
    const probes = n.probes ?? [];
    const jobs = n.jobs ?? [];
    const unlinkedJobs = n.unlinkedJobs ?? [];
    if (watches.length || probes.length || jobs.length || unlinkedJobs.length) {
      const sec = el("section", "rf-sec");
      sec.append(el("h4", "rf-sec-title", "执行与远程监控"));

      if (watches.length) {
        const wBlock = el("div", "rf-kv");
        wBlock.append(el("small", null, `活跃监控 (${watches.length})`));
        for (const w of watches) {
          const wCard = el("div", "rf-watch-card");
          const top = el("div", "rf-watch-card-top");
          top.append(el("span", "rf-watch-kind", w.kind || "watch"));
          if (w.jobId) top.append(el("span", "rf-id-pill", `#${w.jobId}`));
          top.append(el("span", "rf-watch-state", w.slurmState || w.status || "watching"));
          if (w.sshTarget) top.append(el("span", "rf-watch-host", w.sshTarget));
          wCard.append(top);
          if (w.label) wCard.append(el("div", "rf-watch-label", w.label));
          const metaRow = el("div", "rf-watch-meta");
          if (w.nextCheckAt || w.at) {
            metaRow.append(el("span", null, `下次检查 ${formatTime(w.nextCheckAt || w.at)}`));
          }
          if (w.ownerActorId && openAgent) {
            metaRow.append(
              button(`查看执行者 ${w.ownerActorId} ↗`, () => openAgent(w.ownerActorId), "rf-inline-link"),
            );
          }
          if (metaRow.childElementCount) wCard.append(metaRow);
          wBlock.append(wCard);
        }
        sec.append(wBlock);
      }

      if (unlinkedJobs.length) {
        const uBlock = el("div", "rf-unlinked-warn");
        uBlock.append(el("small", null, `⚠ 任务已返回，尚未关联实测 (${unlinkedJobs.length})`));
        for (const job of unlinkedJobs) {
          const row = el("div", "rf-unlinked-job");
          row.append(
            el("strong", null, job.ref || job.id),
            el("div", null, job.report || "等待核验并记录可解释的实验结果。"),
          );
          if (job.actorId && openAgent) {
            row.append(button("打开执行者会话 ↗", () => openAgent(job.actorId), "rf-inline-link"));
          }
          uBlock.append(row);
        }
        sec.append(uBlock);
      }

      if (probes.length) {
        const pBlock = el("div", "rf-kv");
        pBlock.append(el("small", null, `实验设计与派工 (${probes.length})`));
        for (const p of probes) {
          const d = el("details", "rf-probe-item");
          d.append(el("summary", null, `${p.probeRef} · ${p.question}`));
          const body = el("div", "rf-probe-body");
          for (const line of [
            p.context,
            ...(p.distinguishingOutcomes || []),
            ...(p.validityChecks || []),
            p.budgetAndStop,
          ].filter(Boolean)) {
            body.append(el("p", null, line));
          }
          d.append(body);
          pBlock.append(d);

          for (const job of jobs.filter((j) => j.ref === p.probeRef)) {
            const jRow = el("div", "rf-job-row");
            const jBtn = button(
              `${job.mission || job.id} · ${job.status} ↗`,
              () => openAgent?.(job.actorId),
              "rf-job-btn",
            );
            jRow.append(jBtn);
            for (const run of job.runs ?? []) {
              jRow.append(el("span", "rf-run-chip", `${run.id} · ${run.status}`));
            }
            pBlock.append(jRow);
          }
        }
        sec.append(pBlock);
      }

      // Jobs without matching probeRef (defensive)
      const orphanJobs = jobs.filter((j) => !probes.some((p) => p.probeRef === j.ref));
      if (orphanJobs.length) {
        const oBlock = el("div", "rf-kv");
        oBlock.append(el("small", null, "其他派工记录"));
        for (const job of orphanJobs) {
          oBlock.append(
            button(
              `${job.mission || job.id} · ${job.status} ↗`,
              () => openAgent?.(job.actorId),
              "rf-job-btn",
            ),
          );
        }
        sec.append(oBlock);
      }

      panel.append(sec);
    }

    // Section 4: Linked Evidence & Metrics
    const evSec = el("section", "rf-sec");
    const evidence = n.evidence ?? [];
    evSec.append(el("h4", "rf-sec-title", `关联证据与指标 (${evidence.length})`));
    if (evidence.length) {
      const reversed = [...evidence].reverse();
      for (const item of reversed.slice(0, 6)) {
        evSec.append(renderEvidenceItem(item, ROLE_LABELS[item.role]));
      }
      if (reversed.length > 6) {
        const more = el("details", "rf-more-ev");
        more.append(el("summary", null, `展开其余 ${reversed.length - 6} 条记录`));
        for (const item of reversed.slice(6)) {
          more.append(renderEvidenceItem(item, ROLE_LABELS[item.role]));
        }
        evSec.append(more);
      }
      if (!graph.past) {
        evSec.append(
          button("查看此问题的全部实验 ↗", () => openExperiments({ ref: n.id }), "rf-inline-link rf-ev-all"),
        );
      }
    } else {
      evSec.append(el("p", "rf-empty-inline", "暂无直接关联实验记录。"));
    }
    panel.append(evSec);

    // Section 5: Clickable Judgment Evolution History
    const history = n.history ?? [];
    if (history.length) {
      const hSec = el("section", "rf-sec");
      hSec.append(el("h4", "rf-sec-title", `判断演化轨迹 (${history.length})`));
      const timelineByIndex = new Map((graph.timeline ?? []).map((t) => [t.index, t]));
      const hList = el("div", "rf-history-list");
      for (const step of [...history].reverse()) {
        const entry = el("div", "rf-step");
        const stepKind = step.kind || timelineByIndex.get(step.index)?.kind;
        const stepHead = el("div", "rf-step-head");
        const jumpBtn = button(
          `#${step.index} · ${formatTime(step.at)}`,
          () => void load({ through: step.index, id: n.id }),
          "rf-step-jump",
        );
        jumpBtn.title = "跳转到该历史截点";
        stepHead.append(jumpBtn);
        if (stepKind) {
          const kb = el("span", "rf-kind-badge", KIND_LABELS[stepKind] || stepKind);
          kb.dataset.kind = stepKind;
          stepHead.append(kb);
        }
        entry.append(stepHead, el("div", "rf-step-what", step.what));
        if (step.source?.entryId) {
          entry.append(el("small", "rf-step-src", `原始讨论 · ${step.source.entryId}`));
        }
        hList.append(entry);
      }
      hSec.append(hList);
      panel.append(hSec);
    }

    // Section 6: Sources
    if ((n.sources ?? []).length) {
      const sSec = el("section", "rf-sec");
      sSec.append(el("h4", "rf-sec-title", "引用与来源"));
      const list = el("div", "rf-source-list");
      for (const src of n.sources) list.append(el("span", "rf-source-pill", src));
      sSec.append(list);
      panel.append(sSec);
    }

    return panel;
  }

  function draw() {
    if (!graph) return;
    if (stageScrollEl) {
      savedScroll = { left: stageScrollEl.scrollLeft, top: stageScrollEl.scrollTop };
    }
    if (!shell.isConnected) root.replaceChildren(shell);

    updateViewButtons();
    renderFilterBar();
    renderInvariantsStrip();
    renderTimelineStrip();

    const allNodes = graph.nodes ?? [];
    const baseVisible = allNodes.filter((n) => includeClosed || n.active);
    const filtered = baseVisible.filter(
      (n) => matchesFilter(n, statusFilter) && matchesSearch(n, searchQuery),
    );
    const order = (a, b) =>
      Number((b.pending ?? []).length > 0) - Number((a.pending ?? []).length > 0) ||
      Number(Boolean(b.running)) - Number(Boolean(a.running)) ||
      (b.version ?? 0) - (a.version ?? 0);
    const sorted = [...filtered].sort(order);

    const focus = filtered.find((n) => n.id === selected) || baseVisible.find((n) => n.id === selected) || sorted[0] || null;
    selected = focus?.id || null;
    focusBtn.disabled = !selected || !filtered.some((n) => n.id === selected);

    currentVisible = filtered;
    currentVisibleIds = new Set(filtered.map((n) => n.id));

    const tl = graph.timeline ?? [];
    const activeStepIndex = graph.past ? graph.version : (tl.at(-1)?.index ?? 0);

    const mainCol = el("div", "rf-main");

    if (graph.past) {
      const banner = el("div", "rf-historical-banner");
      banner.append(
        el(
          "span",
          null,
          `历史截点 · ${formatTime(graph.cutoff)} · 仅展示当时已记录的研究关系，不包含后续实测或运行态。`,
        ),
      );
      mainCol.append(banner);
    }

    const pendingNodes = baseVisible.filter((n) => (n.pending ?? []).length > 0).sort(order);
    if (pendingNodes.length && statusFilter === "all" && !searchQuery) {
      const alertBar = el("div", "rf-pending-banner");
      alertBar.append(el("strong", null, `⚡ ${pendingNodes.length} 个方向待复议`));
      const chips = el("div", "rf-pending-chips");
      for (const n of pendingNodes) {
        const trig = n.pending[0];
        const src = byId(trig.ref);
        const c = button(
          `${src?.key || trig.ref} → ${n.key || n.id} · ${short(n.question, 34)}`,
          () => choose(n.id, { center: true }),
          "rf-pending-chip",
        );
        chips.append(c);
      }
      alertBar.append(chips);
      mainCol.append(alertBar);
    }

    if ((statusFilter !== "all" || searchQuery) && baseVisible.length > 0) {
      const note = el("div", "rf-filter-status");
      note.append(
        el("span", null, `当前命中 ${filtered.length} / ${baseVisible.length} 个研究问题`),
        button(
          "清空筛选",
          () => {
            statusFilter = "all";
            searchQuery = "";
            searchInput.value = "";
            clearSearchBtn.hidden = true;
            draw();
          },
          "rf-inline-link",
        ),
      );
      mainCol.append(note);
    }

    let finalizeDag = null;
    if (filtered.length) {
      if (effectiveViewMode() === "dag") {
        const { stageWrap, finalizeLayout } = buildDagStage(filtered, activeStepIndex);
        mainCol.append(stageWrap);
        finalizeDag = finalizeLayout;
      } else {
        mainCol.append(buildOutlineTree(filtered, activeStepIndex));
      }
    } else if (baseVisible.length > 0) {
      const empty = el("div", "rf-empty-state");
      empty.append(
        el("h3", null, "当前筛选条件下无匹配问题"),
        el("p", null, "尝试清空搜索词、切换状态筛选，或开启「已收束/归档」。"),
        button(
          "重置筛选",
          () => {
            statusFilter = "all";
            searchQuery = "";
            searchInput.value = "";
            clearSearchBtn.hidden = true;
            draw();
          },
          "rf-action-btn rf-action-primary",
        ),
      );
      mainCol.append(empty);
    } else {
      const empty = el("div", "rf-empty-state");
      empty.append(
        el("h3", null, "尚无活跃的研究问题"),
        el("p", null, "提出多方向方案或派出带实验简报的任务后，研究图会从这里开始演化。"),
      );
      if (allNodes.length > 0 && !includeClosed) {
        empty.append(
          button(
            `查看 ${allNodes.length} 个已收束/归档问题`,
            () => {
              includeClosed = true;
              draw();
            },
            "rf-action-btn",
          ),
        );
      }
      mainCol.append(empty);
    }

    // Secondary footer: unlinked experiments, prior designs, unplanned dispatches
    const footerParts = [];
    if (graph.unlinkedCount) {
      const older = el("details", "rf-footer-box");
      older.open = !filtered.length;
      older.append(el("summary", null, `未关联的实验 · ${graph.unlinkedCount}`));
      const list = el("div", "rf-footer-list");
      for (const r of graph.unlinked ?? []) {
        list.append(
          button(`${short(r.question || r.id, 72)} ↗`, () => openExperiments({ id: r.id }), "rf-footer-item"),
        );
      }
      list.append(
        button(
          graph.past ? "转到当前实验账本 ↗" : "查看实验账本 ↗",
          () => openExperiments({}),
          "rf-inline-link",
        ),
      );
      older.append(list);
      footerParts.push(older);
    }
    if (!baseVisible.length && (graph.priorDesigns ?? []).length) {
      const prev = el("details", "rf-footer-box");
      prev.open = true;
      prev.append(el("summary", null, `历史实验设计 · ${graph.priorDesigns.length}`));
      const list = el("div", "rf-footer-list");
      for (const p of graph.priorDesigns) {
        const d = el("details", "rf-probe-item");
        d.append(el("summary", null, p.question), el("small", "rf-id-pill", p.id));
        for (const s of p.outcomes ?? []) d.append(el("p", null, s));
        list.append(d);
      }
      prev.append(list);
      footerParts.push(prev);
    } else if (!baseVisible.length && (graph.unplanned ?? []).length) {
      const unp = el("details", "rf-footer-box");
      unp.open = true;
      unp.append(el("summary", null, `近期派工 · ${graph.unplanned.length}`));
      const list = el("div", "rf-footer-list");
      for (const j of graph.unplanned) {
        list.append(
          button(
            `${j.mission || j.id} · ${j.status} ↗`,
            () => openAgent?.(j.actorId),
            "rf-footer-item",
          ),
        );
      }
      unp.append(list);
      footerParts.push(unp);
    }
    if (footerParts.length) {
      const footWrap = el("div", "rf-main-footer");
      footWrap.append(...footerParts);
      mainCol.append(footWrap);
    }

    content.replaceChildren(mainCol);
    if (focus) content.append(renderInspector(focus));

    if (finalizeDag) {
      finalizeDag();
    } else {
      applyLineage(selected, false);
    }

    if (flashNodeId) {
      const flashed = flashNodeId;
      flashNodeId = null;
      setTimeout(() => {
        const elCard = cardElements.get(flashed);
        if (elCard) delete elCard.dataset.flash;
      }, 950);
    }
  }

  async function load({ id, through } = {}) {
    const current = ++sequence;
    isLoading = true;
    refreshBtn.dataset.loading = "true";
    try {
      const data = await read(through);
      if (sequence !== current || !root.isConnected) return;
      graph = data;
      cursor = graph.past ? graph.version : undefined;
      if (id) {
        selected = id;
        const target = byId(id);
        if (target && !target.active) includeClosed = true;
        if (target && !matchesFilter(target, statusFilter)) statusFilter = "all";
      }
      draw();
    } catch (error) {
      if (sequence === current) {
        const errWrap = el("div", "rf-error-state");
        errWrap.append(
          el("p", "runtime-error", error?.message || "加载研究图失败"),
          button("重试", () => void load({ id, through }), "rf-action-btn rf-action-primary"),
        );
        root.replaceChildren(errWrap);
      }
    } finally {
      if (sequence === current) {
        isLoading = false;
        delete refreshBtn.dataset.loading;
      }
    }
  }

  return {
    load,
    refresh() {
      if (cursor == null) return load({});
    },
  };
}
