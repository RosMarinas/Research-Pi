import { element } from "./ui.js";
const fields = (r) => Object.fromEntries(r.fields);
export function compareExperiments(list, records) {
  const experiments = records.filter((r) => r.kind === "experiment");
  if (!experiments.length) {
    list.textContent = "No matching experiments";
    return;
  }
  const metrics = new Set(
    experiments.flatMap((r) => Object.keys(r.metrics || {})),
  );
  const table = element("table"),
    head = table.insertRow();
  for (const k of ["Experiment", ...metrics, "Observation", "Conclusion"])
    head.append(element("th", k));
  for (const r of experiments) {
    const row = table.insertRow(),
      info = fields(r);
    for (const v of [
      r.title,
      ...[...metrics].map((k) => r.metrics?.[k]),
      info["Observation"],
      info["Conclusion"],
    ])
      row.insertCell().textContent = String(v ?? "—");
  }
  const wrap = element("div", "", "pi-table-wrap");
  wrap.append(table);
  list.append(wrap);
}
export function drawTracks(list, records) {
  const tracks = new Map(),
    edges = [];
  for (const r of [...records].reverse()) {
    const target = r.track || r.trackLabel || "Unlabeled track";
    const source = r.previousTrack || fields(r)["Previous track"];
    if (source && !tracks.has(source))
      tracks.set(source, fields(r)["Previous track"] || source);
    tracks.set(target, r.trackLabel || target);
    if (r.kind === "transition" && source && source !== target)
      edges.push([source, target, r.title]);
  }
  const rows = [...tracks.keys()],
    index = new Map(rows.map((id, i) => [id, i]));
  const indent = 46,
    height = 32,
    ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", String(height * rows.length));
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Research tracks and transitions");
  const draw = (tag, attrs) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    svg.append(n);
    return n;
  };
  edges.forEach(([a, b, label], i) => {
    const start = (index.get(a) + 0.5) * height,
      end = (index.get(b) + 0.5) * height,
      bend = 5 + (i % 5) * 6;
    const p = draw("path", {
      d:
        "M " +
        indent +
        " " +
        start +
        " C " +
        bend +
        " " +
        start +
        " " +
        bend +
        " " +
        end +
        " " +
        indent +
        " " +
        end,
      fill: "none",
      stroke: "var(--primary)",
    });
    const tip = document.createElementNS(ns, "title");
    tip.textContent = tracks.get(a) + " → " + tracks.get(b) + " · " + label;
    p.append(tip);
  });
  rows.forEach((k, i) => {
    const y = (i + 0.5) * height;
    draw("circle", { cx: indent, cy: y, r: 4, fill: "var(--primary)" });
    draw("text", {
      x: indent + 12,
      y: y + 4,
      fill: "var(--ink)",
      "font-size": 12,
    }).textContent = tracks.get(k);
  });
  list.append(svg);
}
