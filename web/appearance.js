import { icon } from "./icons.js";
import { h } from "./ui.js";

const key = "rpi-appearance-v1";
const notifyKey = "rpi-notify-v1";
export function notificationsEnabled() {
  return localStorage.getItem(notifyKey) === "on";
}
// Keep persisted palette IDs. Each pair is an ink on paper and its dark-mode counterpart.
const themes = {
  ice:     ["Cobalt",     "#315FCE", "#95B7FF"],
  ochre:   ["Amber",      "#A05B08", "#FFC166"],
  mint:    ["Jade",       "#14745F", "#79DBBB"],
  thunder: ["Iris",       "#714DB6", "#BDA5FF"],
  harbor:  ["Lagoon",     "#076E88", "#71D2E5"],
  crimson: ["Mulberry",   "#AA3F65", "#F4A0BE"],
  coral:   ["Terracotta", "#B14930", "#FFAB90"],
  meadow:  ["Olive",      "#5E7028", "#BDD882"],
  aurora:  ["Indigo",     "#5153B8", "#AAAFFF"],
  glacier: ["Graphite",   "#495666", "#BDC9D8"],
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
      : legacy[p.palette] || "ice",
  };
}
// Mermaid and the CSS components share the same six-digit theme colors.
function mix(base, tint, amount) {
  const channel = (hex, i) => parseInt(hex.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map(i => {
    const value = channel(base, i) * (1 - amount) + channel(tint, i) * amount;
    return Math.round(value).toString(16).padStart(2, "0");
  }).join("");
}

let prefs = read();
function paint() {
  const dark = prefs.mode === "system" ? media.matches : prefs.mode === "dark";
  const [name, lightInk, darkInk] = themes[prefs.palette];
  const primary = dark ? darkInk : lightInk;
  const pigment = prefs.palette === "ochre" && !dark ? "#E69B26" : primary;
  const tint = (day, night, amount) => mix(dark ? night : day, pigment, amount);
  const root = document.documentElement;
  root.dataset.mode = dark ? "dark" : "light";
  root.style.colorScheme = root.dataset.mode;
  root.dataset.palette = prefs.palette;
  const surface = tint("#ffffff", "#131416", dark ? 0.033 : 0.008);
  const line = tint("#e8e8e9", "#303135", 0.052);
  const tokens = {
    primary,
    ink: tint("#202126", "#eeeeef", 0.04),
    muted: tint("#60636b", "#abb0ba", 0.08),
    surface,
    "surface-low": tint("#fafafa", "#1b1c1f", 0.043),
    "surface-container": tint("#f3f3f4", "#242528", 0.055),
    "surface-high": tint("#ececee", "#303136", 0.075),
    line,
    "line-strong": "color-mix(in srgb, var(--outline) 34%, var(--line))",
    "primary-container": tint("#ffffff", "#17181d", dark ? 0.19 : 0.115),
    "secondary-container": tint("#ffffff", "#202126", dark ? 0.11 : 0.065),
    "theme-compose": tint("#ffffff", "#202124", dark ? 0.04 : 0),
    "theme-header": "var(--surface)",
    "shadow-sm": "0 1px 2px var(--shadow)",
    "shadow-card": "0 4px 16px color-mix(in srgb, var(--shadow) 60%, transparent)",
  };
  for (const [key, value] of Object.entries(tokens)) root.style.setProperty("--" + key, value);
  const themeName = document.querySelector("#theme-open .theme-name");
  if (themeName) themeName.textContent = name;
  for (const button of document.querySelectorAll("#appearance [data-options] button")) {
    const group = button.parentElement.dataset.options;
    const selected = group === "notify" ? (notificationsEnabled() ? "on" : "off") : prefs[group];
    button.setAttribute("aria-pressed", String(selected === button.dataset.value));
  }
}
function update() {
  paint();
  window.dispatchEvent(new Event("rpi-theme-change"));
}
media.addEventListener("change", () => {
  if (prefs.mode === "system") update();
});
window.addEventListener("storage", event => {
  if (event.key !== key && event.key !== notifyKey) return;
  prefs = read();
  update();
});

export function mountAppearance() {
  const dlg = document.querySelector("#appearance");
  function option(group, id, label, glyph) {
    const button = h("button", { type: "button", dataset: { value: id } });
    if (glyph) icon(button, glyph);
    button.append(label);
    dlg.querySelector('[data-options="' + group + '"]').append(button);
    return button;
  }
  for (const [id, label] of Object.entries(schemes)) option("mode", id, label, id);
  for (const [id, [name, day, night]] of Object.entries(themes)) {
    const b = option("palette", id, name);
    b.className = "palette-option";
    b.style.setProperty("--day", day);
    b.style.setProperty("--night", night);
    const check = h("span");
    icon(check, "check");
    b.append(check);
  }
  option("notify", "off", "Off");
  option("notify", "on", "On");
  dlg.addEventListener("click", async event => {
    const button = event.target.closest("[data-options] button");
    if (!button) return;
    const group = button.parentElement.dataset.options;
    const value = button.dataset.value;
    if (group === "notify") {
      if (value === "on" && typeof Notification !== "undefined") {
        const permission = Notification.permission === "default"
          ? await Notification.requestPermission().catch(() => "denied")
          : Notification.permission;
        if (permission !== "granted") {
          localStorage.setItem(notifyKey, "off");
          paint();
          return;
        }
      }
      localStorage.setItem(notifyKey, value);
      paint();
      return;
    }
    prefs[group] = value;
    localStorage.setItem(key, JSON.stringify(prefs));
    update();
  });
  const launcher = document.querySelector("#theme-open");
  icon(launcher.firstElementChild, "palette");
  launcher.onclick = () => dlg.showModal();
  dlg.querySelector(".close").onclick = () => dlg.close();
  paint();
}
