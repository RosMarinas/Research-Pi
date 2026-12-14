const shapes = {
  system: "M3 4h18v13H3zM8 21h8m-4-4v4",
  light: "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
  dark: "M20.6 14.5A9 9 0 0 1 9.5 3.4a9 9 0 1 0 11.1 11.1z",
  palette: "M12 3a9 9 0 0 0 0 18c3 0 3-2 2-3.5S14 15 16 15h2c5 0 4-12-6-12zM7 10h.2m3-3h.2m4 0h.2m2.5 3h.2",
  branch: "M6 3v13m3 3a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm12-13a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm-3 3c0 7-12 2-12 7",
  agents: "M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM3 20c0-7 14-7 14 0m0-15a3.5 3.5 0 0 1 0 7m1 3q4 1 4 5",
  terminal: "m4 6 6 6-6 6m9 0h7",
  compass: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0zm-5-4-2.5 5.5L8 16l2.5-5.5z",
  pulse: "M2 12h5l3-8 4 16 3-8h5",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2",
  cache: "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2",
  unlock: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8-1m-4 9v2",
  message: "M4 4h16v13H9l-5 4zM8 9h8m-8 4h4",
  dispatch: "M21 3 3 10l8 3 3 8zM11 13 21 3",
  turns: "M6 5h14m-14 7h14M6 19h14M2 5h.1M2 12h.1M2 19h.1",
  leader: "M3 9q1-3 5-3h13M9 6c0 8-1 11-4 13M16 6l-1 10q0 5 5 2",
  model: "m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10",
  play: "m7 4 14 8-14 8z",
  pause: "M8 4v16M16 4v16",
  previous: "M20 12H5m6-6-6 6 6 6",
  wrap: "M3 5h18M3 10h13a4 4 0 0 1 0 8h-5m3-3-3 3 3 3M3 16h4",
  compare: "M3 4h18v16H3zM12 2v20m-8-6 3-3 3 2m3-2 3-3 4 4",
  maximize: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  restore: "M9 4v5H4m11-5v5h5m-5 11v-5h5M9 20v-5H4",
  open: "M14 3h7v7m0-7L10 14M10 5H4v15h15v-6",
  file: "M5 3h9l5 5v13H5zM14 3v6h5",
  filter: "M3 5h18M6 12h12M9 19h6",
  refresh: "M20 10a8 8 0 1 0 0 5M20 4v6h-6",
  folder: "M3 7V5h7l2 2h9v12H3z",
  star: "m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",

  cite: "M10 6H5v6h4c0 3-1 4-4 6M20 6h-5v6h4c0 3-1 4-4 6",
  stop: "M6 6h12v12H6z",
  send: "M12 20V4m-7 7 7-7 7 7",
  copy: "M8 8h12v13H8zM5 16H3V3h12v2",
  code: "m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18",
  edit: "m4 16 11-11 4 4L8 20l-5 1zM13 7l4 4",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  search: "M15 15l6 6M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
  check: "m4 12 5 5L20 6",
  close: "m5 5 14 14M19 5 5 19",
  next: "M4 12h15m-6-6 6 6-6 6",
  latest: "M12 3v13m-5-5 5 5 5-5M5 21h14",
  expand: "m5 9 7 7 7-7",
  collapse: "m5 15 7-7 7 7",
  layers: "m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5",
  fork: "M7 5v14M7 12h6a4 4 0 0 0 4-4V6m-3 3 3-3 3 3",
  more: "M6 12h.01M12 12h.01M18 12h.01",

  "☰": "M4 6h16M4 12h16M4 18h16",
  "×": "m6 6 12 12M18 6 6 18",
  "＋": "M12 4v16M4 12h16",
  "◫": "M3 4h18v16H3zM12 4v16",
  "◧": "M3 4h18v16H3zM9 4v16",
  "⌄": "m6 9 6 6 6-6",
  "›": "m9 6 6 6-6 6",
  "▱": "M3 7V5h6l2 2h10v12H3z",
  "↶": "M4 12a8 8 0 1 1 3 6M4 6v6h6",
};
const ns = "http://www.w3.org/2000/svg";
export function icon(node, glyph) {
  if (!Object.hasOwn(shapes, glyph)) return;
  const id = "rpi-symbol-" + Object.keys(shapes).indexOf(glyph);
  let use = node.firstElementChild?.firstElementChild;
  if (use?.localName !== "use") {
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "ui-icon");
    svg.setAttribute("aria-hidden", "true");
    use = document.createElementNS(ns, "use");
    svg.append(use);
    node.replaceChildren(svg);
  }
  use.setAttribute("href", "#" + id);
}
export function iconLabel(node, glyph, label) {
  if (!label) {
    node.replaceChildren();
    return;
  }
  icon(node, glyph);
  if (node.textContent !== label) node.replaceChildren(node.firstElementChild, label);
}
const roleIcons = {
  leader: "leader", analysis: "layers", executor: "terminal", advisor: "compass",
  researcher: "search", environment: "model", "systems-optimizer": "pulse",
};
export function agentIcon(node, role) {
  icon(node, roleIcons[role] || "layers");
}
export function actionIcon(node, glyph, label) {
  node.title = label;
  node.setAttribute("aria-label", label);
  node.classList.add("icon-action");
  icon(node, glyph);
  return node;
}
export function mountIcons(root) {
  const sprite = document.createElementNS(ns, "svg");
  sprite.setAttribute("class", "icon-sprite");
  sprite.setAttribute("aria-hidden", "true");
  Object.values(shapes).forEach((d, i) => {
    const symbol = document.createElementNS(ns, "symbol"),
      path = document.createElementNS(ns, "path");
    symbol.id = "rpi-symbol-" + i;
    symbol.setAttribute("viewBox", "0 0 24 24");
    path.setAttribute("d", d);
    symbol.append(path);
    sprite.append(symbol);
  });
  (root.body || root).prepend(sprite);
  for (const b of root.querySelectorAll("button"))
    b.dataset.icon
      ? actionIcon(b, b.dataset.icon, b.title || b.getAttribute("aria-label"))
      : icon(b, b.textContent.trim());
}
