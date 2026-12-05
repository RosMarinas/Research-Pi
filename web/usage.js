// @ts-check
import {actionIcon} from "./icons.js";
import { element, skeleton } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";

/** @typedef {{input?:number,inputTokens?:number,output?:number,outputTokens?:number,
 * cacheRead?:number,cachedInputTokens?:number,cacheWrite?:number,cacheWriteTokens?:number,
 * totalTokens?:number,cost?:{total?:number}}} TokenUsage */
/** @param {ShadowRoot} root @param {{entries?:{usage?:TokenUsage,message?:{usage?:TokenUsage}}[]}} session
 * @param {string} actor @param {()=>void} settings @param {TokenUsage|undefined} actorUsage
 * @param {()=>Promise<TokenUsage[]>} loadUsage */
export async function showUsage(
  root,
  session,
  actor,
  settings,
  actorUsage,
  loadUsage,
) {
  const dlg = element("dialog", "", "usage-panel");
  const close = actionIcon(element("button"),"close","Close usage"),
    model = element("button", "Model & context");
  close.onclick = () => dlg.close();
  model.onclick = () => {
    dlg.addEventListener("close", settings, { once: true });
    dlg.close();
  };
  dlg.append(element("strong", "Usage"), close);
  let records = (actor === "leader" ? session.entries || [] : [])
    .map((e) => (e.message || e).usage)
    .filter(Boolean);
  if (actor !== "leader" && actorUsage && typeof actorUsage === "object")
    records.push(actorUsage);
  const content = element("section");
  dlg.append(content, model);
  root.querySelector(".tile-client").append(dlg);
  dlg.addEventListener("close", () => dlg.remove(), { once: true });
  openPaneDialog(dlg);
  let scope = actor === "leader" ? "Visible messages" : "Current actor";
  if (actor === "leader") {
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
    const amounts = dimensions.flatMap(([label, key, alias]) => {
      const values = records
        .map((u) => u[key] ?? u[alias])
        .filter(Number.isFinite);
      return values.length
        ? [label + " " + values.reduce((a, b) => a + b, 0).toLocaleString()]
        : [];
    });
    const totals = records.map((u) => u.totalTokens).filter(Number.isFinite);
    if (totals.length)
      amounts.push(
        "Total " + totals.reduce((a, b) => a + b, 0).toLocaleString(),
      );
    const costs = records.map((u) => u.cost?.total).filter(Number.isFinite);
    content.append(
      element("p", scope + " · " + records.length + " usage records"),
    );
    if (amounts.length) content.append(element("p", amounts.join(" · ")));
    if (costs.length)
      content.append(
        element(
          "p",
          "Recorded cost $" +
            costs.reduce((a, b) => a + b, 0).toFixed(4) +
            " (" +
            costs.length +
            " entries)",
        ),
      );
    const values = records.map(
      (u) =>
        u.totalTokens ??
        (u.input || 0) +
          (u.cacheRead || 0) +
          (u.cacheWrite || 0) +
          (u.output || 0),
    );
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"),
      line = document.createElementNS(svg.namespaceURI, "polyline");
    svg.setAttribute("viewBox", "0 0 300 52");
    svg.setAttribute("aria-label", "Tokens per record");
    const peak = Math.max(1, ...values);
    line.setAttribute(
      "points",
      values
        .map((v, i) =>
          [
            2 + (296 * i) / Math.max(1, values.length - 1),
            50 - (48 * v) / peak,
          ].join(","),
        )
        .join(" "),
    );
    line.setAttribute("stroke", "currentColor");
    line.setAttribute("fill", "none");
    svg.append(line);
    if (values.length > 1) content.append(svg);
  } else content.append(element("p", "Host has not reported per-turn usage for this conversation"));
}
