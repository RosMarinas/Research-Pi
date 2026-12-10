// @ts-check
import { actionIcon } from "./icons.js";

/** @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag @param {string} [text] @param {string} [cls]
 * @returns {HTMLElementTagNameMap[T]}
 */
export function element(tag, text = "", cls = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

const domProps = new Set([
  "hidden", "disabled", "draggable", "type", "value", "checked", "placeholder",
  "title", "href", "download", "alt", "src", "role", "tabIndex", "popover",
]);

/** Compact DOM builder supporting props, events, styles, dataset, and nested children.
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag @param {Record<string, any> | null} [props] @param {...any} children
 * @returns {HTMLElementTagNameMap[T]}
 */
export function h(tag, props = null, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null) continue;
      if (k === "class" || k === "className") {
        if (v) node.className = v;
      } else if (k === "dataset") Object.assign(node.dataset, v);
      else if (k === "style") {
        if (typeof v === "string") node.style.cssText = v;
        else Object.assign(node.style, v);
      } else if (k.startsWith("on") && typeof v === "function") node[k.toLowerCase()] = v;
      else if (domProps.has(k)) node[k] = v;
      else if (v !== false) node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  const add = (item) => {
    if (Array.isArray(item)) item.forEach(add);
    else if (item !== undefined && item !== null && item !== false) node.append(item);
  };
  add(children);
  return node;
}

/** Standard dialog header/body/footer shell matching dialogs styling. */
export function createDialogChrome({
  className = "",
  title = "",
  closeLabel = "Close",
  onClose = null,
  ariaLabel = "",
} = {}) {
  const closeBtn = actionIcon(h("button", { type: "button", className: "close", onclick: () => { onClose?.(); dlg.close(); } }), "close", closeLabel);
  const titleEl = h("strong", null, title);
  const header = h("header", null, titleEl, closeBtn);
  const body = h("section");
  const footer = h("footer");
  const dlg = h("dialog", { className, "aria-label": ariaLabel || undefined }, header, body, footer);
  return { dlg, header, titleEl, closeBtn, body, footer };
}

/** Shared ArrowUp/ArrowDown/Enter/Escape keyboard navigation for filtered pickers. */
export function bindListNav(input, { count, getIndex, setIndex, onSelect, onEscape, onRender }) {
  input.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      if (onEscape) {
        e.preventDefault();
        e.stopPropagation();
        onEscape(e);
      }
      return;
    }
    const n = count();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!n) return;
      const next = (getIndex() + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      setIndex(next);
      onRender?.(next);
    } else if (e.key === "Enter" && n) {
      e.preventDefault();
      onSelect(getIndex());
    }
  };
}
/** @param {Element} node @param {string} value */
export function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}
/** @param {Element} parent @param {Element[]} nodes */
export function reconcile(parent, nodes) {
  let cursor = parent.firstElementChild;
  for (const node of nodes) {
    if (node !== cursor) parent.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  }
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
}
/** @param {HTMLElement} parent @param {number} [count] */
export function skeleton(parent, count = 5) {
  const box = element("div", "", "loading-lines");
  box.setAttribute("role", "status");
  box.setAttribute("aria-label", "Loading");
  for (let i = 0; i < count; i++) box.append(element("i"));
  parent.replaceChildren(box);
}
/** @param {()=>Promise<boolean>} check @param {{timeout?:number,interval?:number,signal?:AbortSignal,events?:EventTarget}} options */
export async function waitFor(
  check,
  { timeout = 24000, interval = 300, signal, events } = {},
) {
  const end = Date.now() + timeout;
  do {
    signal?.throwIfAborted();
    if (await check()) return true;
    await new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        for (const event of ["changed", "notice"])
          events?.removeEventListener(event, wake);
        signal?.removeEventListener("abort", wake);
        resolve(undefined);
      };
      const timer = setTimeout(wake, interval);
      for (const event of ["changed", "notice"])
        events?.addEventListener(event, wake, { once: true });
      signal?.addEventListener("abort", wake, { once: true });
      if (signal?.aborted) wake();
    });
  } while (Date.now() < end);
  return false;
}
