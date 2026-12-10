// @ts-check
import { actionIcon } from "./icons.js";
import { element, skeleton } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";

/** @typedef {{input?:number,inputTokens?:number,output?:number,outputTokens?:number,
 * cacheRead?:number,cachedInputTokens?:number,cacheWrite?:number,cacheWriteTokens?:number,
 * totalTokens?:number,cost?:{total?:number}}} TokenUsage */
/** @param {ShadowRoot} root @param {{entries?:{usage?:TokenUsage,message?:{usage?:TokenUsage}}[]}} session
 * @param {string} actor @param {()=>void} settings @param {TokenUsage|undefined} actorUsage
 * @param {null|(()=>Promise<TokenUsage[]>)} loadUsage */
export async function showUsage(
  root,
  session,
  actor,
  settings,
  actorUsage,
  loadUsage,
) {
  const dlg = element("dialog", "", "usage-panel");
  const header = element("header");
  const close = actionIcon(element("button", "", "close"), "close", "Close usage");
  close.type = "button";
  close.onclick = () => dlg.close();
  header.append(element("strong", "Usage"), close);

  const content = element("section");
  const footer = element("footer");
  const model = element("button", "Model & context", "ui-btn");
  model.type = "button";
  model.onclick = () => {
    dlg.addEventListener("close", settings, { once: true });
    dlg.close();
  };
  footer.append(model);
  dlg.append(header, content, footer);

  let records = (actor === "leader" ? session.entries || [] : [])
    .map((e) => (e.message || e).usage)
    .filter(Boolean);
  if (actor !== "leader" && actorUsage && typeof actorUsage === "object")
    records.push(actorUsage);
  root.querySelector(".tile-client").append(dlg);
  dlg.addEventListener("close", () => dlg.remove(), { once: true });
  openPaneDialog(dlg);

  let scope = actor === "leader" ? "Visible messages" : "Current actor";
  if (loadUsage) {
    skeleton(content, 3);
    try {
      const saved = await loadUsage();
      if (saved.length >= records.length) {
        records = saved;
        scope = "Full session (including branches)";
      }
    } catch (e) {
      scope += " · Failed to load full history: " + e.message;
    }
    if (!dlg.open) return;
    content.replaceChildren();
  }

  if (records.length) {
    const dimensions = [
      ["Input", "input", "inputTokens"],
      ["Output", "output", "outputTokens"],
      ["Cache read", "cacheRead", "cachedInputTokens"],
      ["Cache write", "cacheWrite", "cacheWriteTokens"],
    ];
    const sum = (key, alias) => {
      const values = records.map((u) => u[key] ?? u[alias]).filter(Number.isFinite);
      return values.length ? values.reduce((a, b) => a + b, 0) : null;
    };
    const totals = records.map((u) => u.totalTokens).filter(Number.isFinite);
    const totalSum = totals.length ? totals.reduce((a, b) => a + b, 0) : null;
    const costs = records.map((u) => u.cost?.total).filter(Number.isFinite);
    const totalCost = costs.length ? costs.reduce((a, b) => a + b, 0) : null;

    content.append(
      element("small", scope + " · " + records.length + " turns", "usage-scope"),
    );

    const kpis = [];
    if (totalSum !== null) kpis.push(["Total", totalSum.toLocaleString()]);
    if (totalCost !== null) kpis.push(["Cost", "$" + totalCost.toFixed(4)]);
    for (const [label, key, alias] of dimensions) {
      const v = sum(key, alias);
      if (v !== null) kpis.push([label, v.toLocaleString()]);
    }
    if (kpis.length) {
      const grid = element("div", "", "kpi-grid");
      for (const [label, value] of kpis) {
        const card = element("div", "", "kpi-card");
        card.append(
          element("span", label, "kpi-label"),
          element("strong", value, "kpi-value"),
        );
        grid.append(card);
      }
      content.append(grid);
    }

    const values = records.map(
      (u) =>
        u.totalTokens ??
        (u.input || 0) +
          (u.cacheRead || 0) +
          (u.cacheWrite || 0) +
          (u.output || 0),
    );
    if (values.length > 1) {
      const box = element("div", "", "usage-chart");
      const peak = Math.max(1, ...values);
      const head = element("div", "", "usage-chart-head");
      head.append(
        element("span", "Tokens / turn"),
        element("span", "Peak " + peak.toLocaleString()),
      );
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg"),
        area = document.createElementNS(ns, "polygon"),
        line = document.createElementNS(ns, "polyline");
      svg.setAttribute("viewBox", "0 0 300 64");
      svg.setAttribute("aria-label", "Tokens per record");
      const coords = values.map((v, i) => [
        2 + (296 * i) / Math.max(1, values.length - 1),
        60 - (54 * v) / peak,
      ]);
      const pointsStr = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
      area.setAttribute("points", `2,62 ${pointsStr} 298,62`);
      area.setAttribute("fill", "currentColor");
      area.setAttribute("fill-opacity", "0.10");
      line.setAttribute("points", pointsStr);
      line.setAttribute("stroke", "currentColor");
      line.setAttribute("stroke-width", "1.75");
      line.setAttribute("fill", "none");
      svg.append(area, line);
      box.append(head, svg);
      content.append(box);
    }
  } else {
    content.append(
      element("p", "No usage records reported yet.", "dialog-empty"),
    );
  }
}
