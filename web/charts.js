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
export function metricChart(rows) {
  if (rows.length < 2) return null;
  const keys = [...new Set(rows.slice(0, 32).flatMap(Object.keys))].slice(0,100);
  const x=keys.find(k=>/^(?:_?step|epoch|iteration|time|tick)$/i.test(k)&&rows.some(r=>numeric(r[k])));
  const series = keys.filter(
    (k) => k !== x && rows.filter((r) => numeric(r[k])).length >= 2,
  );
  if (!series.length) return null;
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
    const points = rows
      .map((r, i) => [x ? r[x] : i, r[sel.value]])
      .filter((p) => p.every(numeric))
      .map((p) => p.map(Number));
    if (!points.length) {
      line.removeAttribute("points");
      values.textContent = "No valid coordinates";
      return;
    }
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const [a, b] of points) {
      minX = Math.min(minX, a);
      maxX = Math.max(maxX, a);
      minY = Math.min(minY, b);
      maxY = Math.max(maxY, b);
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
