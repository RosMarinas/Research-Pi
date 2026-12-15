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

export function metricChart(rows) {
  if (rows.length < 2) return null;
  const keys = [...new Set(rows.slice(0, 32).flatMap(Object.keys))].slice(0,100);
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
  for (const name of series) sel.add(new Option(name, name));
  const values = element("small"),
    ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 360 72");
  svg.setAttribute("preserveAspectRatio", "none");
  const line = document.createElementNS(ns, "polyline");
  svg.append(line);
  caption.append(sel, values);
  figure.append(caption, svg);
  function draw() {
    const ys = seriesValues.get(sel.value);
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
    if (!points.length) {
      line.removeAttribute("points");
      values.textContent = "No valid coordinates";
      return;
    }
    const stride = Math.max(1, Math.ceil(points.length / 720));
    line.setAttribute(
      "points",
      points
        .filter((_, i) => i % stride === 0 || i === points.length - 1)
        .map(([a, b]) =>
          [
            2 + ((a - minX) / (maxX - minX || 1)) * 356,
            68 - ((b - minY) / (maxY - minY || 1)) * 64,
          ].join(","),
        )
        .join(" "),
    );
    values.textContent =
      (x || "index") + " " + minX + "–" + maxX + " · " + minY + "–" + maxY;
    svg.setAttribute("aria-label", sel.value + " · " + values.textContent);
  }
  sel.onchange = draw;
  draw();
  return figure;
}
