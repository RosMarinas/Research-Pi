const key = "rpi-appearance-v1";
// Role order: action, navigation, link, emphasis, reading surface, outline.
const themes = {
  ice: [
    "Ice Blue",
    ["#5586CB", "#9BBADF", "#8A8F96", "#C34759", "#766987", "#33466E"],
    [0, 1, 5, 3, 4, 2],
  ],
  crimson: [
    "Crimson Plum",
    ["#C74E4D", "#792C3D", "#49435F", "#DE9476", "#BCB6AF", "#D5B326"],
    [0, 2, 1, 5, 4, 3],
  ],
  mint: [
    "Mint Wind",
    ["#089275", "#216156", "#3B5A6E", "#949795", "#8FC2B0", "#C8B384"],
    [0, 4, 2, 5, 3, 1],
  ],
  ochre: [
    "Amber Stone",
    ["#B37C00", "#D3B46A", "#BBB6AC", "#6E7F72", "#4A4644", "#895829"],
    [0, 3, 5, 1, 2, 4],
  ],
  thunder: [
    "Thunder Violet",
    ["#886CD4", "#BDA5F0", "#B6B2BD", "#A16D8D", "#5C3F8E", "#484552"],
    [0, 1, 4, 3, 2, 5],
  ],
  harbor: [
    "Harbor Sunset",
    ["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9"],
    [0, 2, 1, 4, 5, 3],
  ],
  coral: [
    "Coral Reef",
    ["#E64B35", "#4DBBD5", "#00A087", "#3C5488", "#F39B7F", "#8491B4"],
    [0, 1, 3, 2, 4, 5],
  ],
  meadow: [
    "Spring Meadow",
    ["#66C2A5", "#FC8D62", "#8DA0CB", "#E78AC3", "#A6D854"],
    [0, 2, 3, 1, 4, 2],
  ],
  aurora: [
    "Lime Aurora",
    ["#440154", "#3B528B", "#21918C", "#5EC962", "#FDE725"],
    [1, 2, 0, 4, 3, 0],
  ],
  glacier: [
    "Glacier Glow",
    ["#CA0020", "#F4A582", "#F7F7F7", "#92C5DE", "#0571B0"],
    [0, 3, 4, 1, 2, 4],
  ],
};
const schemes = { system: "System", light: "Light", dark: "Dark" };
const legacy = {
  sage: "mint",
  ocean: "ice",
  teal: "mint",
  iris: "thunder",
  plum: "thunder",
  rose: "crimson",
  clay: "coral",
  amber: "ochre",
};
const media = matchMedia("(prefers-color-scheme:dark)");
function read() {
  const p = JSON.parse(localStorage.getItem(key) || "{}");
  return {
    mode: Object.hasOwn(schemes, p.mode) ? p.mode : "system",
    palette: Object.hasOwn(themes, p.palette)
      ? p.palette
      : legacy[p.palette] || "mint",
  };
}
const rgb = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
function mix(a, b, f) {
  const end = rgb(b);
  return (
    "#" +
    rgb(a)
      .map((v, i) =>
        Math.round(v * (1 - f) + end[i] * f)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
function luminance(c) {
  return rgb(c)
    .map((v) => v / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
}
function contrast(a, b) {
  const x = luminance(a) + 0.05,
    y = luminance(b) + 0.05;
  return Math.max(x / y, y / x);
}
function on(c) {
  return contrast(c, "#111318") >= 4.5
    ? "#111318"
    : contrast(c, "#ffffff") >= 4.5
      ? "#ffffff"
      : "#000000";
}
function legible(color, surface, minimum = 4.5) {
  const end = on(surface);
  for (let i = 0; i <= 20; i++) {
    const adjusted = mix(color, end, i / 20);
    if (contrast(adjusted, surface) >= minimum) return adjusted;
  }
  return end;
}
let prefs = read(),
  sync = () => {};
function paint() {
  const dark = prefs.mode === "system" ? media.matches : prefs.mode === "dark";
  const [, swatches, roles] = themes[prefs.palette],
    [action, nav, link, accent, paper, line] = roles.map((i) => swatches[i]);
  const root = document.documentElement;
  root.style.colorScheme = dark ? "dark" : "light";
  root.dataset.mode = dark ? "dark" : "light";
  root.dataset.palette = prefs.palette;
  const neutral = dark ? "#12131a" : "#ffffff";
  const surface = mix(neutral, paper, dark ? 0.065 : 0.034),
    drawer = mix(neutral, nav, dark ? 0.19 : 0.16);
  const selected = mix(neutral, nav, dark ? 0.35 : 0.34),
    primary = legible(action, surface, 4.5),
    fill = dark ? mix(action, "#ffffff", 0.27) : action;
  const composerSurface = mix(neutral, paper, dark ? 0.15 : 0.11);
  const tokens = {
    surface,
    "surface-low": drawer,
    "surface-container": mix(neutral, paper, dark ? 0.22 : 0.18),
    "surface-high": mix(neutral, nav, dark ? 0.31 : 0.26),
    ink: dark ? "#f2f1f4" : "#191b21",
    "notice-ink": legible(
      mix(dark ? "#a4a4a4" : "#747474", paper, 0.08),
      surface,
    ),
    muted: legible(mix(line, dark ? "#ecebf0" : "#24252b", 0.55), drawer),
    outline: legible(line, drawer, 3),
    line: mix(neutral, line, dark ? 0.43 : 0.43),
    primary,
    "on-primary": on(primary),
    "action-fill": fill,
    "on-action-fill": on(fill),
    "primary-container": mix(neutral, accent, dark ? 0.37 : 0.32),
    "on-primary-container": on(mix(neutral, accent, dark ? 0.37 : 0.32)),
    "secondary-container": selected,
    "on-secondary-container": on(selected),
    "ring-track": dark
      ? legible(mix(neutral, line, 0.8), composerSurface, 4.2)
      : mix(neutral, line, 0.34),
    "theme-link": legible(link, surface),
    "theme-emphasis": legible(accent, surface, 3),
    "theme-quote": mix(neutral, accent, dark ? 0.22 : 0.14),
    "theme-compose": composerSurface,
    "theme-header": mix(neutral, action, dark ? 0.16 : 0.095),
    error: dark ? "#ffb4a8" : "#aa3528",
    elevation: dark ? "0 4px 18px #0005" : "0 4px 16px #18212c22",
  };
  for (const [k, v] of Object.entries(tokens))
    root.style.setProperty("--" + k, v);
}
function update() {
  paint();
  sync();
  window.dispatchEvent(new Event("rpi-theme-change"));
}
export function setPaneTone(tone, root) {
  root.toggleAttribute("data-pane-tint", Number.isFinite(tone));
  if (Number.isFinite(tone)) {
    const swatches = themes[prefs.palette][1],
      dark = document.documentElement.dataset.mode === "dark";
    const surface =
        document.documentElement.style.getPropertyValue("--surface"),
      neutral = dark ? "#12131a" : "#ffffff";
    const index = Math.min(
        swatches.length - 1,
        Math.floor(tone * swatches.length),
      ),
      seed = swatches[index],
      fraction = tone * swatches.length - index;
    root.style.setProperty("--pane-strip", legible(seed, surface, 2.7));
    root.style.setProperty(
      "--pane-surface",
      mix(neutral, seed, (dark ? 0.24 : 0.19) + fraction * 0.1),
    );
  }
}
export function assignTones(nodes) {
  const count = themes[prefs.palette][1].length,
    actors = nodes.filter((n) => n.actor !== "leader"),
    usage = Array(count).fill(0);
  let changed = false;
  for (const n of actors) {
    const t = n.themeTones?.[prefs.palette];
    if (Number.isFinite(t)) usage[Math.min(count - 1, Math.floor(t * count))]++;
  }
  for (const n of actors) {
    n.themeTones ??= {};
    let t = n.themeTones[prefs.palette];
    if (!Number.isFinite(t)) {
      const min = Math.min(...usage),
        slots = usage.map((v, i) => (v === min ? i : -1)).filter((i) => i >= 0);
      const slot = slots[Math.floor(Math.random() * slots.length)];
      usage[slot]++;
      t = (slot + Math.random()) / count;
      n.themeTones[prefs.palette] = t;
    }
    if (n.tone !== t) {
      n.tone = t;
      changed = true;
    }
  }
  return changed;
}
media.addEventListener("change", update);
window.addEventListener("storage", (e) => {
  if (e.key === key) {
    prefs = read();
    update();
  }
});
paint();
export function mountAppearance() {
  const dlg = document.querySelector("#appearance");
  const pick = (group, id) => {
    prefs = { ...prefs, [group]: id };
    localStorage.setItem(key, JSON.stringify(prefs));
    update();
  };
  for (const [id, label] of Object.entries(schemes)) {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.value = id;
    b.textContent = label;
    b.onclick = () => pick("mode", id);
    dlg.querySelector('[data-options="mode"]').append(b);
  }
  Object.entries(themes).forEach(([id, [name, colors]], i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "palette-option";
    b.dataset.value = id;
    b.title = colors.join(" · ");
    const label = document.createElement("span");
    label.textContent = String(i + 1).padStart(2, "0") + " " + name;
    const strip = document.createElement("span");
    strip.className = "palette-strip";
    strip.ariaHidden = "true";
    for (const color of colors) {
      const dot = document.createElement("i");
      dot.style.backgroundColor = color;
      strip.append(dot);
    }
    b.append(label, strip);
    b.onclick = () => pick("palette", id);
    dlg.querySelector('[data-options="palette"]').append(b);
  });
  sync = () =>
    dlg
      .querySelectorAll("[data-options] button")
      .forEach((b) =>
        b.setAttribute(
          "aria-pressed",
          String(prefs[b.parentElement.dataset.options] === b.dataset.value),
        ),
      );
  sync();
  document.querySelector("#theme-open").onclick = () => dlg.showModal();
  dlg.querySelector(".close").onclick = () => dlg.close();
}
