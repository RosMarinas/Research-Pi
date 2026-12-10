// @ts-check
import { createDialogChrome, h, skeleton } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";

/** @typedef {{input?:number,inputTokens?:number,output?:number,outputTokens?:number,
 * cacheRead?:number,cachedInputTokens?:number,cacheWrite?:number,cacheWriteTokens?:number,
 * totalTokens?:number,cost?:{total?:number}}} TokenUsage */
/** @param {ShadowRoot} root @param {{entries?:{usage?:TokenUsage,message?:{usage?:TokenUsage}}[]}} session
 * @param {string} actor @param {()=>void} settings @param {TokenUsage|undefined} actorUsage
 * @param {null|(()=>Promise<TokenUsage[]>)} loadUsage */
export async function showUsage(root, session, actor, settings, actorUsage, loadUsage) {
  const { dlg, body: content, footer } = createDialogChrome({
    className: "usage-panel",
    title: "Usage",
    closeLabel: "Close usage",
  });
  footer.append(
    h("button", {
      type: "button",
      className: "ui-btn",
      onclick: () => {
        dlg.addEventListener("close", settings, { once: true });
        dlg.close();
      },
    }, "Model & context"),
  );

  let records = (actor === "leader" ? session.entries || [] : [])
    .map((e) => (e.message || e).usage)
    .filter(Boolean);
  if (actor !== "leader" && actorUsage && typeof actorUsage === "object") records.push(actorUsage);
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

  if (!records.length) {
    content.append(h("p", { className: "dialog-empty" }, "No usage records reported yet."));
    return;
  }

  const sum = (key, alias) => {
    const vals = records.map((u) => u[key] ?? u[alias]).filter(Number.isFinite);
    return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
  };
  const totals = records.map((u) => u.totalTokens).filter(Number.isFinite);
  const totalSum = totals.length ? totals.reduce((a, b) => a + b, 0) : null;
  const costs = records.map((u) => u.cost?.total).filter(Number.isFinite);
  const totalCost = costs.length ? costs.reduce((a, b) => a + b, 0) : null;

  const kpis = [];
  if (totalSum !== null) kpis.push(["Total", totalSum.toLocaleString()]);
  if (totalCost !== null) kpis.push(["Cost", "$" + totalCost.toFixed(4)]);
  for (const [label, key, alias] of [
    ["Input", "input", "inputTokens"],
    ["Output", "output", "outputTokens"],
    ["Cache read", "cacheRead", "cachedInputTokens"],
    ["Cache write", "cacheWrite", "cacheWriteTokens"],
  ]) {
    const v = sum(key, alias);
    if (v !== null) kpis.push([label, v.toLocaleString()]);
  }

  content.append(
    h("small", { className: "usage-scope" }, scope + " · " + records.length + " turns"),
    kpis.length
      ? h("div", { className: "kpi-grid" }, kpis.map(([l, v]) =>
          h("div", { className: "kpi-card" }, h("span", { className: "kpi-label" }, l), h("strong", { className: "kpi-value" }, v))))
      : null,
  );

  const values = records.map(
    (u) => u.totalTokens ?? (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0),
  );
  if (values.length > 1) {
    const peak = Math.max(1, ...values);
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 300 64");
    svg.setAttribute("aria-label", "Tokens per record");
    const pts = values.map((v, i) => `${(2 + (296 * i) / (values.length - 1)).toFixed(1)},${(60 - (54 * v) / peak).toFixed(1)}`).join(" ");
    const area = document.createElementNS(ns, "polygon");
    area.setAttribute("points", `2,62 ${pts} 298,62`);
    area.setAttribute("fill", "currentColor");
    area.setAttribute("fill-opacity", "0.10");
    const line = document.createElementNS(ns, "polyline");
    line.setAttribute("points", pts);
    line.setAttribute("stroke", "currentColor");
    line.setAttribute("stroke-width", "1.75");
    line.setAttribute("fill", "none");
    svg.append(area, line);
    content.append(
      h("div", { className: "usage-chart" },
        h("div", { className: "usage-chart-head" }, h("span", null, "Tokens / turn"), h("span", null, "Peak " + peak.toLocaleString())),
        svg),
    );
  }
}
