import { element } from "./ui.js";

const fields = (r) => Object.fromEntries(r.fields || []);

const LOWER_TOKENS = new Set([
  "loss",
  "err",
  "error",
  "errors",
  "cer",
  "wer",
  "ter",
  "perplexity",
  "ppl",
  "bpb",
  "nll",
  "mse",
  "rmse",
  "mae",
  "mape",
  "smape",
  "fid",
  "lpips",
  "latency",
  "duration",
  "runtime",
  "cost",
  "memory",
  "vram",
  "params",
  "flops",
  "drift",
  "hallucination",
  "regret",
  "violation",
  "violations",
  "penalty",
  "overhead",
  "slowdown",
]);

const HIGHER_TOKENS = new Set([
  "acc",
  "accuracy",
  "precision",
  "recall",
  "f1",
  "auc",
  "auroc",
  "auprc",
  "ap",
  "map",
  "ndcg",
  "mrr",
  "hit",
  "bleu",
  "rouge",
  "meteor",
  "cider",
  "bertscore",
  "pass",
  "pass@1",
  "pass@5",
  "pass@10",
  "score",
  "reward",
  "return",
  "win",
  "success",
  "throughput",
  "qps",
  "rps",
  "fps",
  "ips",
  "speedup",
  "gain",
  "improvement",
  "reduction",
  "savings",
  "compression",
  "retention",
  "coverage",
  "coherence",
  "elo",
  "snr",
  "psnr",
  "ssim",
  "r2",
  "tokenspersec",
]);

const IMPROVEMENT_HEAD_TOKENS = new Set([
  "reduction",
  "speedup",
  "savings",
  "improvement",
]);

function tokenPolarity(token) {
  if (LOWER_TOKENS.has(token)) return "lower";
  if (HIGHER_TOKENS.has(token)) return "higher";
  const atIndex = token.indexOf("@");
  if (atIndex > 0) {
    const base = token.slice(0, atIndex);
    if (LOWER_TOKENS.has(base)) return "lower";
    if (HIGHER_TOKENS.has(base)) return "higher";
  }
  return null;
}

export function metricPolarity(name) {
  const raw = String(name || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  const normalized = raw.replace(
    /(^|[^a-z0-9])(?:tok(?:en)?s?)(?:\s*\/\s*|_per_|\s+per\s+)(?:s|sec(?:ond)?s?)(?=$|[^a-z0-9])/g,
    "$1 tokenspersec ",
  );
  const tokens = normalized.split(/[^a-z0-9@]+/).filter(Boolean);
  const matches = [];
  for (const token of tokens) {
    const polarity = tokenPolarity(token);
    if (polarity) matches.push({ token, polarity });
  }
  if (!matches.length) return "neutral";
  const hasHigher = matches.some((m) => m.polarity === "higher");
  const hasLower = matches.some((m) => m.polarity === "lower");
  if (hasHigher && !hasLower) return "higher";
  if (hasLower && !hasHigher) return "lower";
  const last = matches.at(-1);
  const prev = matches.at(-2);
  if (
    last &&
    IMPROVEMENT_HEAD_TOKENS.has(last.token) &&
    prev?.polarity === "lower"
  ) {
    return "higher";
  }
  return "neutral";
}

function parseNumeric(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function formatSingleNumber(num, sigDigits) {
  if (Object.is(num, -0) || num === 0) return "0";
  const abs = Math.abs(num);
  if (abs >= 1e6 || abs < 1e-3) {
    return num.toExponential(Math.max(2, sigDigits - 1));
  }
  if (Number.isInteger(num)) return String(num);
  return Number(num.toPrecision(sigDigits)).toString();
}

function hasNumberCollision(formattedList, nums) {
  const seen = new Map();
  for (let i = 0; i < nums.length; i++) {
    const n = nums[i];
    if (!Number.isFinite(n)) continue;
    const text = formattedList[i];
    const prev = seen.get(text);
    if (prev !== undefined && prev !== n) return true;
    seen.set(text, n);
  }
  return false;
}

export function formatColumnNumbers(values, rawMode = false) {
  const nums = values.map((v) => parseNumeric(v));
  if (rawMode) {
    return values.map((raw, i) => {
      if (raw === undefined || raw === null || raw === "") return "—";
      if (Number.isFinite(nums[i])) {
        return typeof raw === "number" ? String(raw) : String(raw).trim();
      }
      return String(raw);
    });
  }
  const formatAt = (sigDigits) =>
    values.map((raw, i) => {
      if (raw === undefined || raw === null || raw === "") return "—";
      if (Number.isFinite(nums[i])) {
        return formatSingleNumber(nums[i], sigDigits);
      }
      return String(raw);
    });

  let sigDigits = 4;
  let formatted = formatAt(sigDigits);
  while (sigDigits < 8 && hasNumberCollision(formatted, nums)) {
    sigDigits += 1;
    formatted = formatAt(sigDigits);
  }
  if (hasNumberCollision(formatted, nums)) {
    const buckets = new Map();
    for (let i = 0; i < nums.length; i++) {
      const n = nums[i];
      if (!Number.isFinite(n)) continue;
      let set = buckets.get(formatted[i]);
      if (!set) {
        set = new Set();
        buckets.set(formatted[i], set);
      }
      set.add(n);
    }
    for (let i = 0; i < nums.length; i++) {
      const n = nums[i];
      if (!Number.isFinite(n)) continue;
      if (buckets.get(formatted[i])?.size > 1) {
        formatted[i] = String(n);
      }
    }
  }
  return formatted;
}

const VALIDITY_LABELS = {
  valid: "Valid",
  invalid: "Invalid",
  inconclusive: "Inconclusive",
};

export function compareExperiments(list, records) {
  const experiments = records.filter((r) => r.kind === "experiment");
  if (!experiments.length) {
    list.textContent = "No matching experiments";
    return;
  }
  const metrics = [
    ...new Set(experiments.flatMap((r) => Object.keys(r.metrics || {}))),
  ];
  const stats = new Map();
  const colRawValues = new Map();
  for (const k of metrics) {
    let validMin = Infinity,
      validMax = -Infinity,
      validCount = 0,
      count = 0;
    const rawValues = [];
    for (const r of experiments) {
      const raw = r.metrics?.[k];
      rawValues.push(raw);
      const n = parseNumeric(raw);
      if (!Number.isFinite(n)) continue;
      count++;
      if (r.judgment === "valid") {
        validCount++;
        if (n < validMin) validMin = n;
        if (n > validMax) validMax = n;
      }
    }
    colRawValues.set(k, rawValues);
    stats.set(k, {
      min: validMin,
      max: validMax,
      count,
      validCount,
      hasRange: validCount >= 2 && validMax > validMin,
      polarity: metricPolarity(k),
    });
  }

  const validRowCount = experiments.filter((r) => r.judgment === "valid").length;
  const summary = element("div", "", "compare-summary");
  const summaryText =
    validRowCount === experiments.length
      ? `${experiments.length} experiment${experiments.length === 1 ? "" : "s"} · all valid`
      : `${experiments.length} experiment${experiments.length === 1 ? "" : "s"} · ${validRowCount} valid (ranked across valid only)`;
  summary.append(element("span", summaryText, "compare-summary-meta"));
  const precisionBtn = element("button", "Raw precision", "compare-precision");
  precisionBtn.type = "button";
  precisionBtn.setAttribute("aria-pressed", "false");
  summary.append(precisionBtn);

  const table = element("table", "", "compare-table");
  const thead =
    typeof table.createTHead === "function"
      ? table.createTHead()
      : element("thead");
  const tbody =
    typeof table.createTBody === "function"
      ? table.createTBody()
      : element("tbody");
  if (!table.createTHead) table.append(thead, tbody);

  const head =
    typeof thead.insertRow === "function" ? thead.insertRow() : element("tr");
  if (!thead.insertRow) thead.append(head);

  const columns = ["Experiment", "Validity", ...metrics, "Observation", "Conclusion"];
  columns.forEach((col, idx) => {
    const th = element("th", col);
    if (idx === 1) {
      th.className = "compare-validity";
    } else if (
      idx >= 2 &&
      idx < 2 + metrics.length &&
      stats.get(col)?.count > 0
    ) {
      th.className = "compare-num";
    }
    head.append(th);
  });

  const metricCellsByCol = new Map(metrics.map((k) => [k, []]));

  for (const r of experiments) {
    const row =
      typeof tbody.insertRow === "function" ? tbody.insertRow() : element("tr");
    if (!tbody.insertRow) tbody.append(row);
    const info = fields(r);
    const addCell = (text, cls = "") => {
      const td =
        typeof row.insertCell === "function" ? row.insertCell() : element("td");
      if (!row.insertCell) row.append(td);
      td.textContent = text;
      if (cls) td.className = cls;
      return td;
    };

    const judgmentKey = Object.hasOwn(VALIDITY_LABELS, r.judgment)
      ? r.judgment
      : "unknown";
    const judgmentLabel = VALIDITY_LABELS[judgmentKey] || "—";
    const isValid = judgmentKey === "valid";

    const titleCell = addCell(String(r.title ?? "—"), "compare-title");
    if (r.judgment && titleCell.dataset) titleCell.dataset.judgment = r.judgment;

    const validityCell = addCell("", "compare-validity");
    if (validityCell.dataset) validityCell.dataset.judgment = judgmentKey;
    const badge = element("span", judgmentLabel, "validity-badge");
    if (badge.dataset) badge.dataset.judgment = judgmentKey;
    validityCell.append(badge);

    for (const k of metrics) {
      const raw = r.metrics?.[k];
      const num = parseNumeric(raw);
      const isNum = Number.isFinite(num);
      const td = addCell(
        "",
        isNum || stats.get(k)?.count > 0 ? "compare-num" : "",
      );
      metricCellsByCol.get(k).push(td);
      const colStats = stats.get(k);
      if (isNum) {
        const rawText = typeof raw === "number" ? String(raw) : String(raw).trim();
        let detail = "";
        if (isValid && colStats?.hasRange) {
          if (colStats.polarity === "lower" && num === colStats.min) {
            if (td.dataset) td.dataset.extreme = "best";
            detail = "Best valid (lower is better)";
          } else if (colStats.polarity === "higher" && num === colStats.max) {
            if (td.dataset) td.dataset.extreme = "best";
            detail = "Best valid (higher is better)";
          } else if (colStats.polarity === "neutral") {
            if (num === colStats.max) {
              if (td.dataset) td.dataset.extreme = "high";
              detail = "Max valid";
            } else if (num === colStats.min) {
              if (td.dataset) td.dataset.extreme = "low";
              detail = "Min valid";
            }
          }
        } else if (!isValid) {
          detail = `Not ranked (${judgmentKey})`;
        }
        td.title = detail ? `Raw: ${rawText} · ${detail}` : `Raw: ${rawText}`;
      }
    }

    addCell(String(info["Observation"] ?? "—"));
    addCell(String(info["Conclusion"] ?? "—"));
  }

  let rawMode = false;
  function applyPrecision() {
    precisionBtn.setAttribute("aria-pressed", String(rawMode));
    if (precisionBtn.dataset) precisionBtn.dataset.raw = String(rawMode);
    for (const k of metrics) {
      const formatted = formatColumnNumbers(colRawValues.get(k), rawMode);
      const cells = metricCellsByCol.get(k);
      for (let i = 0; i < cells.length; i++) {
        cells[i].textContent = formatted[i];
      }
    }
  }
  applyPrecision();
  precisionBtn.onclick = () => {
    rawMode = !rawMode;
    applyPrecision();
  };

  const wrap = element("div", "", "pi-table-wrap compare-table-wrap");
  wrap.append(table);
  list.append(summary, wrap);
}

let trackSeq = 0;

export function drawTracks(list, records, options = {}) {
  const tracks = new Map(),
    counts = new Map(),
    edges = [];
  for (const r of [...records].reverse()) {
    const target = r.track || r.trackLabel || "Unlabeled track";
    const source = r.previousTrack || fields(r)["Previous track"];
    if (source && !tracks.has(source))
      tracks.set(source, fields(r)["Previous track"] || source);
    tracks.set(target, r.trackLabel || target);
    if (r.kind === "experiment") {
      counts.set(target, (counts.get(target) || 0) + 1);
    }
    if (r.kind === "transition" && source && source !== target)
      edges.push([source, target, r.title]);
  }
  const activeTrack =
    options.activeTrack !== undefined
      ? options.activeTrack
      : (records.find((r) => typeof r?.activeTrackRef === "string")
          ?.activeTrackRef ??
        (records[0]?.track || "untracked"));
  const rows = [...tracks.keys()],
    index = new Map(rows.map((id, i) => [id, i]));
  const indent = 52,
    height = 36,
    ns = "http://www.w3.org/2000/svg",
    uid = ++trackSeq;
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "track-graph");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", String(Math.max(height, height * rows.length)));
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Research tracks and transitions");

  const mk = (tag, attrs, parent = svg) => {
    const n = document.createElementNS(ns, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    }
    parent.append(n);
    return n;
  };

  const defs = mk("defs");
  const makeMarker = (id, cls) => {
    const marker = mk(
      "marker",
      {
        id,
        class: cls,
        viewBox: "0 0 10 10",
        refX: "8",
        refY: "5",
        markerWidth: "6",
        markerHeight: "6",
        orient: "auto",
        markerUnits: "userSpaceOnUse",
      },
      defs,
    );
    mk("path", { d: "M 1 1.5 L 9 5 L 1 8.5 z" }, marker);
  };
  const arrowId = `rpi-track-arrow-${uid}`;
  const arrowActiveId = `rpi-track-arrow-active-${uid}`;
  makeMarker(arrowId, "track-marker");
  makeMarker(arrowActiveId, "track-marker track-marker-active");

  const edgeNodes = [];
  const trackNodes = new Map();

  function clearHover() {
    if (svg.dataset) delete svg.dataset.hover;
    for (const edge of edgeNodes) {
      if (edge.el.dataset) delete edge.el.dataset.connected;
      edge.el.setAttribute("marker-end", `url(#${arrowId})`);
    }
    for (const node of trackNodes.values()) {
      if (node.dataset) delete node.dataset.connected;
    }
  }

  function highlightTrack(trackId) {
    if (svg.dataset) svg.dataset.hover = "true";
    const connected = new Set([trackId]);
    for (const edge of edgeNodes) {
      const hit = edge.from === trackId || edge.to === trackId;
      if (hit) {
        if (edge.el.dataset) edge.el.dataset.connected = "true";
        edge.el.setAttribute("marker-end", `url(#${arrowActiveId})`);
        connected.add(edge.from);
        connected.add(edge.to);
      } else {
        if (edge.el.dataset) delete edge.el.dataset.connected;
        edge.el.setAttribute("marker-end", `url(#${arrowId})`);
      }
    }
    for (const [id, node] of trackNodes) {
      if (connected.has(id)) {
        if (node.dataset) node.dataset.connected = "true";
      } else if (node.dataset) {
        delete node.dataset.connected;
      }
    }
  }

  function highlightEdge(targetEdge) {
    if (svg.dataset) svg.dataset.hover = "true";
    for (const edge of edgeNodes) {
      const hit = edge === targetEdge;
      if (hit) {
        if (edge.el.dataset) edge.el.dataset.connected = "true";
        edge.el.setAttribute("marker-end", `url(#${arrowActiveId})`);
      } else {
        if (edge.el.dataset) delete edge.el.dataset.connected;
        edge.el.setAttribute("marker-end", `url(#${arrowId})`);
      }
    }
    for (const [id, node] of trackNodes) {
      const hit = id === targetEdge.from || id === targetEdge.to;
      if (hit) {
        if (node.dataset) node.dataset.connected = "true";
      } else if (node.dataset) {
        delete node.dataset.connected;
      }
    }
  }

  const edgesLayer = mk("g", { class: "track-edges" });
  edges.forEach(([a, b, label], i) => {
    const start = (index.get(a) + 0.5) * height,
      end = (index.get(b) + 0.5) * height,
      bend = 8 + (i % 5) * 6;
    const endX = indent - 7;
    const p = mk(
      "path",
      {
        class: "track-edge",
        d: `M ${indent} ${start} C ${bend} ${start} ${bend} ${end} ${endX} ${end}`,
        fill: "none",
        "marker-end": `url(#${arrowId})`,
      },
      edgesLayer,
    );
    const tip = document.createElementNS(ns, "title");
    tip.textContent = tracks.get(a) + " → " + tracks.get(b) + " · " + label;
    p.append(tip);
    const entry = { el: p, from: a, to: b };
    edgeNodes.push(entry);
    if (typeof p.addEventListener === "function") {
      p.addEventListener("pointerenter", () => highlightEdge(entry));
      p.addEventListener("pointerleave", clearHover);
    }
  });

  const nodesLayer = mk("g", { class: "track-nodes" });
  rows.forEach((k, i) => {
    const y = (i + 0.5) * height;
    const count = counts.get(k) || 0;
    const isActive = k === activeTrack;
    const group = mk("g", { class: "track-node" }, nodesLayer);
    if (group.dataset) {
      group.dataset.track = k;
      if (isActive) group.dataset.active = "true";
    }
    if (isActive) {
      mk("circle", { class: "track-halo", cx: indent, cy: y, r: 9.5 }, group);
    }
    mk(
      "circle",
      { class: "track-dot", cx: indent, cy: y, r: isActive ? 5 : 4 },
      group,
    );

    const pillW = count > 9 ? 30 : 24;
    const pillX = indent + 13;
    const pill = mk("g", { class: "track-count-pill" }, group);
    mk(
      "rect",
      {
        class: "track-count-bg",
        x: pillX,
        y: y - 8.5,
        width: pillW,
        height: 17,
        rx: 8.5,
      },
      pill,
    );
    const countText = mk(
      "text",
      {
        class: "track-count",
        x: pillX + pillW / 2,
        y: y + 3.5,
        "text-anchor": "middle",
        "font-size": 10.5,
      },
      pill,
    );
    countText.textContent = count > 99 ? "99+" : count > 0 ? String(count) : "—";
    const countTip = document.createElementNS(ns, "title");
    countTip.textContent = `${count} experiment${count === 1 ? "" : "s"}`;
    pill.append(countTip);

    const label = mk(
      "text",
      {
        class: "track-label",
        x: pillX + pillW + 9,
        y: y + 4,
        "font-size": 12.5,
      },
      group,
    );
    label.textContent = tracks.get(k);

    trackNodes.set(k, group);
    if (typeof group.addEventListener === "function") {
      group.addEventListener("pointerenter", () => highlightTrack(k));
      group.addEventListener("pointerleave", clearHover);
    }
  });

  list.append(svg);
}
