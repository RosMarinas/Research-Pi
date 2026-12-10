// @ts-check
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
