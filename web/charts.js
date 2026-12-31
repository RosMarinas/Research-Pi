import {parseDelimited} from "./tabular.js";
import { element } from "./ui.js";
const numeric = (v) =>
  (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) &&
  Number.isFinite(Number(v));
export function metricRows(source, lang) {
  if (source.length > 250000) return [];
  let rows;
  try {
    if (lang === "json") {
      const obj = JSON.parse(source);
      rows = Array.isArray(obj) ? obj : obj.metrics || obj.history || obj.data;
      if (!Array.isArray(rows)) {
        const cols = Object.entries(rows || obj).filter(([, v]) =>
          Array.isArray(v),
        );
        if (cols.length)
          rows = cols[0][1].map((_, i) =>
            Object.fromEntries(cols.map(([k, values]) => [k, values[i]])),
          );
      }
    } else if (lang === "csv" || lang === "tsv") {
      const sep = lang === "csv" ? "," : "\t";
      const [head,...lines]=parseDelimited(source,sep);
      if(!head||head.length<2)return [];
      const keys=head.map(s=>s.trim());
      rows=lines.filter(line=>line.length===keys.length).map(line=>Object.fromEntries(line.map((v,i)=>[keys[i],v.trim()])));
    }
  } catch {
    return [];
  }
  return Array.isArray(rows)
    ? rows.filter((r) => r && typeof r === "object" && !Array.isArray(r))
    : [];
}
function hasTwoNumericSamples(rows, key) {
  let count = 0;
  for (let i = 0; i < rows.length; i++) {
    if (numeric(rows[i][key]) && ++count >= 2) return true;
  }
  return false;
}

let chartSeq = 0;

function formatMetric(value) {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e5 || abs < 1e-3) return value.toExponential(2);
  if (Number.isInteger(value)) return String(value);
  return Number(value.toPrecision(4)).toString();
}

function formatDelta(first, last) {
  if (!Number.isFinite(first) || !Number.isFinite(last) || Math.abs(first) <= 1e-12)
    return "";
  const pct = ((last - first) / Math.abs(first)) * 100;
  if (!Number.isFinite(pct) || Math.abs(pct) >= 1e6) return "";
  const sign = pct > 0 ? "+" : "";
  const body = Math.abs(pct) >= 100 ? Math.round(pct) : pct.toFixed(1);
  return `${sign}${body}%`;
}

function svgEl(ns, tag, attrs) {
  const el = document.createElementNS(ns, tag);
  if (attrs && typeof el.setAttribute === "function") {
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  }
  return el;
}

export function metricChart(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const keys = [...new Set(rows.slice(0, 32).flatMap(Object.keys))].slice(0, 100);
  const x = keys.find(
    (k) =>
      /^(?:_?step|epoch|iteration|time|tick)$/i.test(k) &&
      rows.some((r) => numeric(r[k])),
  );
  const series = keys.filter((k) => k !== x && hasTwoNumericSamples(rows, k));
  if (!series.length) return null;
  const rowCount = rows.length;
  const xValues = x ? new Float64Array(rowCount) : null;
  if (xValues) {
    for (let i = 0; i < rowCount; i++) {
      xValues[i] = numeric(rows[i][x]) ? Number(rows[i][x]) : NaN;
    }
  }
  const seriesValues = new Map();
  for (const name of series) {
    const ys = new Float64Array(rowCount);
    for (let i = 0; i < rowCount; i++) {
      ys[i] = numeric(rows[i][name]) ? Number(rows[i][name]) : NaN;
    }
    seriesValues.set(name, ys);
  }
  rows = null;
  const figure = element("figure", "", "metric-chart"),
    caption = element("figcaption"),
    sel = element("select");
  sel.ariaLabel = "Metric";
  for (const name of series) {
    if (typeof Option === "function" && typeof sel.add === "function") {
      sel.add(new Option(name, name));
    } else {
      const opt = element("option", name);
      opt.value = name;
      sel.append(opt);
    }
  }
  if (!sel.value) sel.value = series[0];
  const values = element("small"),
    ns = "http://www.w3.org/2000/svg";
  const width = 480,
    height = 84,
    padX = 6,
    padTop = 10,
    padBottom = 10,
    plotW = width - padX * 2,
    plotH = height - padTop - padBottom,
    baseY = height - padBottom;
  const gradId = "rpi-metric-grad-" + ++chartSeq;
  const svg = svgEl(ns, "svg", {
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: "none",
    role: "img",
  });
  const defs = svgEl(ns, "defs");
  const grad = svgEl(ns, "linearGradient", {
    id: gradId,
    x1: "0",
    y1: "0",
    x2: "0",
    y2: "1",
  });
  grad.append(
    svgEl(ns, "stop", {
      offset: "0%",
      "stop-color": "var(--primary)",
      "stop-opacity": "0.24",
    }),
    svgEl(ns, "stop", {
      offset: "100%",
      "stop-color": "var(--primary)",
      "stop-opacity": "0.01",
    }),
  );
  defs.append(grad);

  const guides = svgEl(ns, "g", { class: "metric-guides", "aria-hidden": "true" });
  for (const gy of [padTop, padTop + plotH / 2, baseY]) {
    guides.append(
      svgEl(ns, "line", {
        class: "metric-guide",
        x1: padX,
        y1: gy,
        x2: width - padX,
        y2: gy,
        "vector-effect": "non-scaling-stroke",
      }),
    );
  }

  const area = svgEl(ns, "polygon", {
    class: "metric-area",
    fill: `url(#${gradId})`,
  });
  const line = svgEl(ns, "polyline", {
    class: "metric-line",
    fill: "none",
    "vector-effect": "non-scaling-stroke",
  });
  const crosshair = svgEl(ns, "line", {
    class: "metric-crosshair",
    y1: padTop - 4,
    y2: baseY + 2,
    "vector-effect": "non-scaling-stroke",
  });
  const endDot = svgEl(ns, "circle", { class: "metric-end", r: "3.2" });
  const activeDot = svgEl(ns, "circle", { class: "metric-active", r: "4" });
  const setVisible = (node, show) => {
    if (node?.style) node.style.display = show ? "" : "none";
  };
  setVisible(crosshair, false);
  setVisible(activeDot, false);
  setVisible(endDot, false);

  svg.append(defs, guides, area, line, crosshair, endDot, activeDot);
  caption.append(sel, values);
  figure.append(caption, svg);

  let plotted = [];
  let summaryText = "";

  function clearInspect() {
    setVisible(crosshair, false);
    setVisible(activeDot, false);
    setVisible(endDot, plotted.length > 0);
    if (values.dataset) delete values.dataset.inspecting;
    values.textContent = summaryText;
  }

  function draw() {
    const activeSeries = sel.value || series[0];
    const ys = seriesValues.get(activeSeries);
    const points = [];
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    if (ys) {
      for (let i = 0; i < rowCount; i++) {
        const a = xValues ? xValues[i] : i;
        const b = ys[i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        points.push([a, b]);
        if (a < minX) minX = a;
        if (a > maxX) maxX = a;
        if (b < minY) minY = b;
        if (b > maxY) maxY = b;
      }
    }
    plotted = [];
    setVisible(crosshair, false);
    setVisible(activeDot, false);
    if (values.dataset) delete values.dataset.inspecting;
    if (!points.length) {
      line.removeAttribute?.("points");
      area.removeAttribute?.("points");
      setVisible(endDot, false);
      summaryText = "No valid coordinates";
      values.textContent = summaryText;
      svg.setAttribute?.("aria-label", activeSeries + " · " + summaryText);
      return;
    }
    const stride = Math.max(1, Math.ceil(points.length / 720));
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const coords = [];
    for (let i = 0; i < points.length; i++) {
      if (i % stride !== 0 && i !== points.length - 1) continue;
      const [a, b] = points[i];
      const sx = padX + (spanX ? ((a - minX) / spanX) * plotW : plotW / 2);
      const sy = spanY
        ? baseY - ((b - minY) / spanY) * plotH
        : padTop + plotH / 2;
      plotted.push({ xVal: a, yVal: b, sx, sy });
      coords.push(`${sx.toFixed(1)},${sy.toFixed(1)}`);
    }
    const linePoints = coords.join(" ");
    line.setAttribute?.("points", linePoints);
    const firstPt = plotted[0];
    const lastPt = plotted[plotted.length - 1];
    area.setAttribute?.(
      "points",
      `${linePoints} ${lastPt.sx.toFixed(1)},${baseY} ${firstPt.sx.toFixed(1)},${baseY}`,
    );
    endDot.setAttribute?.("cx", lastPt.sx.toFixed(1));
    endDot.setAttribute?.("cy", lastPt.sy.toFixed(1));
    setVisible(endDot, true);

    const firstY = points[0][1];
    const lastY = points[points.length - 1][1];
    const delta = points.length >= 2 ? formatDelta(firstY, lastY) : "";
    const latestPart = delta
      ? `${formatMetric(lastY)} (${delta})`
      : formatMetric(lastY);
    summaryText = `${latestPart} · ${formatMetric(minY)}–${formatMetric(maxY)}`;
    values.textContent = summaryText;
    svg.setAttribute?.(
      "aria-label",
      `${activeSeries} · ${x || "index"} ${formatMetric(minX)}–${formatMetric(maxX)} · ${summaryText}`,
    );
  }

  if (typeof svg.addEventListener === "function") {
    svg.addEventListener("pointermove", (ev) => {
      if (!plotted.length || typeof svg.getBoundingClientRect !== "function")
        return;
      const rect = svg.getBoundingClientRect();
      if (!rect || !rect.width) return;
      const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const targetX = ratio * width;
      let best = plotted[0];
      let bestDist = Math.abs(best.sx - targetX);
      for (let i = 1; i < plotted.length; i++) {
        const d = Math.abs(plotted[i].sx - targetX);
        if (d < bestDist) {
          bestDist = d;
          best = plotted[i];
        }
      }
      const xStr = best.sx.toFixed(1);
      const yStr = best.sy.toFixed(1);
      crosshair.setAttribute?.("x1", xStr);
      crosshair.setAttribute?.("x2", xStr);
      activeDot.setAttribute?.("cx", xStr);
      activeDot.setAttribute?.("cy", yStr);
      setVisible(crosshair, true);
      setVisible(activeDot, true);
      if (values.dataset) values.dataset.inspecting = "true";
      values.textContent = `${x || "index"} ${formatMetric(best.xVal)} · ${formatMetric(best.yVal)}`;
    });
    svg.addEventListener("pointerleave", clearInspect);
    svg.addEventListener("pointercancel", clearInspect);
  }

  sel.onchange = draw;
  draw();
  return figure;
}
