let sheets = null;
const pendingRoots = new Set();
const trackedRoots = new WeakSet();
const listenedLinks = new WeakSet();

function buildSharedSheets(links) {
  if (
    !links.length ||
    typeof CSSStyleSheet === "undefined" ||
    typeof CSSStyleSheet.prototype.replaceSync !== "function"
  ) {
    return null;
  }
  const built = [];
  for (const link of links) {
    if (!link.sheet) return null;
    let rules;
    try {
      rules = link.sheet.cssRules;
    } catch {
      return null;
    }
    const sheet = new CSSStyleSheet({ baseURL: link.href });
    sheet.replaceSync(Array.from(rules, (rule) => rule.cssText).join("\n"));
    built.push(sheet);
  }
  return built;
}

function applyAdopted(root, paneSheets) {
  const existing = Array.from(root.adoptedStyleSheets || []);
  const extras = existing.filter((sheet) => !paneSheets.includes(sheet));
  root.adoptedStyleSheets = [...paneSheets, ...extras];
  for (const fallback of root.querySelectorAll?.(
    "link[data-pane-style-fallback]",
  ) || []) {
    fallback.remove();
  }
}

function appendFallbacks(root, links) {
  const existingHrefs = new Set(
    Array.from(
      root.querySelectorAll?.("link[data-pane-style-fallback]") || [],
      (node) => node.href || node.getAttribute("href"),
    ),
  );
  const fragment = document.createDocumentFragment();
  for (const link of links) {
    const href = link.href || link.getAttribute("href");
    if (!href || existingHrefs.has(href)) continue;
    const clone = document.createElement("link");
    clone.dataset.paneStyleFallback = "";
    clone.rel = "stylesheet";
    clone.href = href;
    fragment.append(clone);
    existingHrefs.add(href);
  }
  if (fragment.childNodes.length) root.prepend(fragment);
}

function onPaneStyleLoad() {
  if (!sheets) {
    const links = Array.from(
      document.querySelectorAll("link[data-pane-style]"),
    );
    sheets = buildSharedSheets(links);
  }
  if (!sheets) return;
  for (const ref of pendingRoots) {
    const root = ref.deref();
    if (root && root.isConnected !== false) {
      applyAdopted(root, sheets);
    }
  }
  pendingRoots.clear();
}

export function adoptPaneStyles(root) {
  if (sheets) {
    applyAdopted(root, sheets);
    return;
  }
  const links = Array.from(document.querySelectorAll("link[data-pane-style]"));
  if (!links.length) return;
  const built = buildSharedSheets(links);
  if (built) {
    sheets = built;
    applyAdopted(root, sheets);
    return;
  }
  appendFallbacks(root, links);
  if (!trackedRoots.has(root)) {
    trackedRoots.add(root);
    pendingRoots.add(
      typeof WeakRef === "function" ? new WeakRef(root) : { deref: () => root },
    );
  }
  for (const link of links) {
    if (listenedLinks.has(link)) continue;
    listenedLinks.add(link);
    if (typeof link.addEventListener === "function") {
      link.addEventListener("load", onPaneStyleLoad, { once: true });
    }
  }
}
