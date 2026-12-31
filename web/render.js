import { annotateRollouts, unwrapFileUri } from "./rollout-links.js";
export { unwrapFileUri };
import { setImageData } from "./image-data.js";
import { diagrams } from "./diagrams.js";
import { decorateCodeBlocks } from "./code-blocks.js";
import { decorateProjectFiles } from "./file-links.js";
import { marked } from "./marked.js";
import markedCjkFriendly from "./vendor/marked-cjk-friendly.mjs";
import "./purify.js";

const mathSelector = ".pi-inline-math, .pi-display-math";
let mathEngine;
let mathCssLink;
let mathStyleSheet = null;
const pendingMathRoots = new Set();
const trackedMathRoots = new WeakSet();
const listenedMathLinks = new WeakSet();

function buildMathStyleSheet(link) {
  if (mathStyleSheet) return mathStyleSheet;
  if (
    !link?.sheet ||
    typeof CSSStyleSheet === "undefined" ||
    typeof CSSStyleSheet.prototype.replaceSync !== "function"
  ) {
    return null;
  }
  try {
    const rules = link.sheet.cssRules;
    const sheet = new CSSStyleSheet({ baseURL: link.href });
    sheet.replaceSync(Array.from(rules, (rule) => rule.cssText).join("\n"));
    mathStyleSheet = sheet;
    return mathStyleSheet;
  } catch {
    return null;
  }
}

function applyMathStyleToShadowRoot(root, sheet) {
  const current = Array.from(root.adoptedStyleSheets || []);
  if (!current.includes(sheet)) {
    root.adoptedStyleSheets = [...current, sheet];
  }
  for (const fallback of root.querySelectorAll?.("link[data-math-style]") || []) {
    fallback.remove();
  }
}

function promoteMathStyleSheet() {
  const sheet = buildMathStyleSheet(mathCssLink);
  if (!sheet) return;
  for (const ref of pendingMathRoots) {
    const root = ref.deref();
    if (root && root.isConnected !== false) {
      applyMathStyleToShadowRoot(root, sheet);
    }
  }
  pendingMathRoots.clear();
}

function ensureMathCssLink() {
  if (mathCssLink?.isConnected) return mathCssLink;
  const existing = document.querySelector?.("link[data-math-style]");
  if (existing) {
    mathCssLink = existing;
  } else {
    const css = document.createElement("link");
    css.dataset.mathStyle = "";
    css.rel = "stylesheet";
    css.href = new URL("./vendor/katex.min.css", import.meta.url).href;
    document.head.append(css);
    mathCssLink = css;
  }
  if (
    !mathCssLink.sheet &&
    !listenedMathLinks.has(mathCssLink) &&
    typeof mathCssLink.addEventListener === "function"
  ) {
    listenedMathLinks.add(mathCssLink);
    mathCssLink.addEventListener("load", promoteMathStyleSheet, { once: true });
  }
  return mathCssLink;
}

function ensureShadowMathStyle(root) {
  if (typeof ShadowRoot === "undefined" || !(root instanceof ShadowRoot)) return;
  const link = ensureMathCssLink();
  const sheet = buildMathStyleSheet(link);
  if (sheet) {
    applyMathStyleToShadowRoot(root, sheet);
    return;
  }
  if (!root.querySelector?.("link[data-math-style]")) {
    root.prepend(link.cloneNode());
  }
  if (!trackedMathRoots.has(root)) {
    trackedMathRoots.add(root);
    pendingMathRoots.add(
      typeof WeakRef === "function" ? new WeakRef(root) : { deref: () => root },
    );
  }
}

function typeset(nodes, root) {
  if (!nodes.length) return;
  if (!mathEngine) {
    ensureMathCssLink();
    mathEngine = import("./vendor/katex.mjs");
  }
  ensureShadowMathStyle(root);
  mathEngine
    .then(({ default: katex }) => {
      for (const node of nodes) {
        node.dataset.tex = node.textContent;
        katex.render(node.dataset.tex, node, {
          displayMode: node.classList.contains("pi-display-math"),
          throwOnError: false,
          trust: false,
        });
      }
    })
    .catch(() => {}); // The TeX source stays readable if the engine cannot load.
}
function mathPlaceholder(text, display) {
  const safe = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return display
    ? '<div class="pi-display-math">' + safe + "</div>"
    : '<span class="pi-inline-math">' + safe + "</span>";
}

marked.use(markedCjkFriendly());

const mathExtensions = [
  {
    name: "displayMath",
    level: "block",
    start(source) {
      const dollar = source.indexOf("$$");
      const bracket = source.indexOf("\\[");
      if (dollar < 0) return bracket < 0 ? undefined : bracket;
      return bracket < 0 ? dollar : Math.min(dollar, bracket);
    },
    tokenizer(source) {
      let match = source.match(/^\$\$[ \t]*\n([\s\S]*?)\n\$\$[ \t]*(?:\n|$)/);
      if (!match) match = source.match(/^\$\$([^\n]+?)\$\$[ \t]*(?:\n|$)/);
      if (!match) match = source.match(/^\\\[([\s\S]*?)\\\][ \t]*(?:\n|$)/);
      if (!match) return undefined;
      return { type: "displayMath", raw: match[0], text: match[1] };
    },
    renderer(token) {
      return mathPlaceholder(token.text, true);
    },
  },
  {
    name: "inlineMath",
    level: "inline",
    start(source) {
      const dollar = source.indexOf("$");
      const paren = source.indexOf("\\(");
      if (dollar < 0) return paren < 0 ? undefined : paren;
      return paren < 0 ? dollar : Math.min(dollar, paren);
    },
    tokenizer(source) {
      let match;
      if (!source.startsWith("\\")) {
        match = source.match(/^\$(?!\s)([^$\n]*?\S)\$(?!\d)/);
      }
      if (!match) match = source.match(/^\\\((.+?)\\\)/);
      if (!match || match[0].startsWith("\\$")) return undefined;
      return { type: "inlineMath", raw: match[0], text: match[1] };
    },
    renderer(token) {
      return mathPlaceholder(token.text, false);
    },
  },
];

let activeRenderCwd = "";

function workspaceRelativeFromFileUri(raw, cwd) {
  if (!cwd) return null;
  const unwrapped = unwrapFileUri(raw);
  if (!unwrapped) return null;
  const encodedPath = unwrapped.pathname
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const resolved = resolveWorkspacePath(encodedPath, cwd);
  const root = cwd.replace(/\/$/, "");
  if (!resolved || !resolved.startsWith(root + "/")) return null;
  const relativePath = resolved.slice(root.length + 1);
  if (!relativePath) return null;
  const encodedRelative = relativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return encodedRelative + unwrapped.hash;
}

function decodeBasicEntities(value) {
  return String(value).replace(/&(?:amp|#38|#x26);/gi, "&");
}

function escapeHtmlAttr(value) {
  return String(value).replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch],
  );
}

function rewriteWorkspaceFileUris(html, cwd) {
  if (!cwd || !/file:/i.test(html)) return html;
  return html.replace(
    /<(a|img|video|source)\b([^>]*)>/gi,
    (fullTag, tagName, attrs) => {
      if (!/file:/i.test(attrs)) return fullTag;
      const rewrittenAttrs = attrs.replace(
        /(\b(?:href|src)\s*=\s*)(["'])(file:\/\/[^"']*)\2/gi,
        (fullAttr, prefix, quote, rawUrl) => {
          const rewritten = workspaceRelativeFromFileUri(
            decodeBasicEntities(rawUrl),
            cwd,
          );
          if (!rewritten) return fullAttr;
          return `${prefix}${quote}${escapeHtmlAttr(rewritten)}${quote}`;
        },
      );
      return `<${tagName}${rewrittenAttrs}>`;
    },
  );
}

marked.use({
  extensions: mathExtensions,
  renderer: {
    html(token) {
      // Preserve just the source of an authored rollout. Never copy arbitrary
      // HTML attributes or media elements from the message into the page.
      if(/^\s*<video(?:\s|>)/i.test(token.text)){
        const template=document.createElement("template");template.innerHTML=token.text;
        const video=template.content?.firstElementChild;
        const rawSrc=video?.getAttribute("src")||video?.querySelector?.("source[src]")?.getAttribute("src");
        const src = rawSrc && activeRenderCwd && /^file:/i.test(rawSrc.trim())
          ? workspaceRelativeFromFileUri(rawSrc, activeRenderCwd)
          : rawSrc;
        if(video?.localName==="video" && src && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(src) &&
          /\.(mp4|m4v|webm|mov|ogv|mkv)(?:#.*)?$/i.test(src)){
          const safe=document.createElement("video");safe.setAttribute("src",src);return safe.outerHTML;
        }
        return "";
      }
      return token.text.replace(
        /[&<>"']/g,
        (character) =>
          ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;",
          })[character],
      );
    },
  },
});

const allowedImageTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const imageDimensionsRequests = new Map();
const imageDimensionsTtlMs = 30000;
const pendingImageMeta = new WeakMap();
const observedImages = new Set();
let imageMetaObserver;
let imageMetaPruneTimer = 0;

function cleanupImageMetaObserver() {
  if (!observedImages.size && imageMetaObserver) {
    imageMetaObserver.disconnect();
    imageMetaObserver = undefined;
  }
}

function pruneObservedImages() {
  if (!observedImages.size) {
    cleanupImageMetaObserver();
    return;
  }
  for (const img of observedImages) {
    if (!img.isConnected) {
      pendingImageMeta.delete(img);
      imageMetaObserver?.unobserve(img);
      observedImages.delete(img);
    }
  }
  cleanupImageMetaObserver();
}

function fetchImageDimensions(projectId, path) {
  const key = projectId + ":" + path;
  const cached = imageDimensionsRequests.get(key);
  if (cached && Date.now() - cached.at <= imageDimensionsTtlMs)
    return cached.request;
  const entry = { at: Date.now(), request: null };
  const request = fetch(
    "/api/projects/" + encodeURIComponent(projectId) + "/file?meta=1&path=" + encodeURIComponent(path),
    { credentials: "same-origin" },
  )
    .then((response) => {
      if (!response.ok) {
        if (imageDimensionsRequests.get(key) === entry)
          imageDimensionsRequests.delete(key);
        return null;
      }
      return response.json();
    })
    .then((file) => {
      if (file?.width > 0 && file?.height > 0) return file;
      if (imageDimensionsRequests.get(key) === entry)
        imageDimensionsRequests.delete(key);
      return null;
    })
    .catch(() => {
      if (imageDimensionsRequests.get(key) === entry)
        imageDimensionsRequests.delete(key);
      return null;
    });
  entry.request = request;
  imageDimensionsRequests.set(key, entry);
  while (imageDimensionsRequests.size > 256)
    imageDimensionsRequests.delete(imageDimensionsRequests.keys().next().value);
  return request;
}

function applyImageDimensions(image, projectId, path) {
  if (!image.isConnected || (image.complete && image.naturalWidth > 0)) return;
  fetchImageDimensions(projectId, path).then((file) => {
    if (!file || !image.isConnected) return;
    image.width = file.width;
    image.height = file.height;
    image.style.aspectRatio = `${file.width} / ${file.height}`;
  });
}

function scheduleImageDimensions(image, projectId, path) {
  const key = projectId + ":" + path;
  const cached = imageDimensionsRequests.get(key);
  if (cached && Date.now() - cached.at <= imageDimensionsTtlMs) {
    cached.request.then((file) => {
      if (!file) return;
      image.width = file.width;
      image.height = file.height;
      image.style.aspectRatio = `${file.width} / ${file.height}`;
    });
    return;
  }
  if (
    typeof IntersectionObserver === "undefined" ||
    typeof requestAnimationFrame === "undefined"
  ) {
    applyImageDimensions(image, projectId, path);
    return;
  }
  pendingImageMeta.set(image, { projectId, path });
  requestAnimationFrame(() => {
    const info = pendingImageMeta.get(image);
    if (!info) return;
    if (!image.isConnected) {
      pendingImageMeta.delete(image);
      return;
    }
    if (!imageMetaObserver) {
      imageMetaObserver = new IntersectionObserver(
        (entries, observer) => {
          for (const entry of entries) {
            if (!entry.target.isConnected) {
              pendingImageMeta.delete(entry.target);
              observer.unobserve(entry.target);
              observedImages.delete(entry.target);
              continue;
            }
            if (!entry.isIntersecting) continue;
            const queued = pendingImageMeta.get(entry.target);
            pendingImageMeta.delete(entry.target);
            observer.unobserve(entry.target);
            observedImages.delete(entry.target);
            if (queued)
              applyImageDimensions(entry.target, queued.projectId, queued.path);
          }
          cleanupImageMetaObserver();
        },
        { rootMargin: "320px 0px" },
      );
    }
    observedImages.add(image);
    imageMetaObserver.observe(image);
    if (!imageMetaPruneTimer) {
      imageMetaPruneTimer = setTimeout(() => {
        imageMetaPruneTimer = 0;
        pruneObservedImages();
      }, 2000);
    }
  });
}

function safeMathMarkdown(source) {
  return marked.parse(source, { gfm: true, breaks: true });
}

function mathSource(node) {
  const tex = node.dataset.tex ?? node.textContent;
  return node.classList.contains("pi-display-math") ? "\n$$\n" + tex + "\n$$\n" : "$" + tex + "$";
}

// A rendered equation contains both MathML and positioned glyphs. Treat even
// a partial selection inside it as a single expression in the outgoing prompt.
export function citationText(selection, body) {
  const range = selection.getRangeAt(0).cloneRange();
  if (![...body.querySelectorAll(mathSelector)].some(node => range.intersectsNode(node)))
    return selection.toString();
  const equation = node => (node.nodeType === 1 ? node : node.parentElement)?.closest(mathSelector);
  const start = equation(range.startContainer);
  const end = equation(range.endContainer);
  if (start) range.setStartBefore(start);
  if (end) range.setEndAfter(end);
  const copy = range.cloneContents();
  for (const node of copy.querySelectorAll(mathSelector)) node.replaceWith(mathSource(node));
  for (const toolbar of copy.querySelectorAll(".pi-code-toolbar")) toolbar.remove();
  for (const code of copy.querySelectorAll("code")) {
    const text = code.textContent;
    const block = code.closest("pre");
    let width = block ? 3 : 1;
    for (const [ticks] of text.matchAll(/`+/g)) width = Math.max(width, ticks.length + 1);
    const fence = "`".repeat(width);
    code.replaceWith(block ? "\n" + fence + "\n" + text + "\n" + fence + "\n" : fence + text + fence);
  }
  for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
  for (const block of copy.querySelectorAll("li,tr")) block.append("\n");
  return copy.textContent.trim();
}

// Older selections stored two rendered layers. Only repair a complete match
// against the referenced equation, without changing the session record.
export async function restoreMathCitation(button, citation, root) {
  if (!mathEngine || !/\n\S\n\S\n/u.test(citation.text)) return;
  if (!await mathEngine.catch(() => null)) return;
  const hasAdoptedMath =
    typeof ShadowRoot !== "undefined" &&
    root instanceof ShadowRoot &&
    mathStyleSheet &&
    Array.from(root.adoptedStyleSheets || []).includes(mathStyleSheet);
  if (!hasAdoptedMath) {
    const css =
      root?.querySelector?.("link[data-math-style]") ||
      mathCssLink ||
      document.querySelector?.("link[data-math-style]");
    if (css && !css.sheet && typeof css.addEventListener === "function") {
      await new Promise((resolve) => {
        css.addEventListener("load", resolve, { once: true });
        css.addEventListener("error", resolve, { once: true });
      });
    }
  }
  const source = root.getElementById("msg-" + citation.key);
  if (!button.isConnected || !source) return;
  const normalize = text => text.replace(/\u200b/g, "").split("\n").map(line => line.trim()).filter(Boolean).join("\n");
  const original = normalize(citation.text);
  let text = original;
  for (const node of source.querySelectorAll(mathSelector)) {
    const glyphs = normalize(node.innerText.trim());
    if (glyphs.includes("\n")) text = text.replace(glyphs, () => mathSource(node));
  }
  if (text === original) return;
  const preview = mathCitation(text, root);
  if (preview) {
    button.classList.add("rich");
    button.replaceChildren(preview);
  }
}

// Citation previews live inside a jump button. Keep links, media and code
// actions out of that control, and leave ordinary selected text verbatim.
export function mathCitation(text, root) {
  if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) return null;
  const fragment = window.DOMPurify.sanitize(safeMathMarkdown(text), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["p", "br", "div", "span", "strong", "em", "code", "pre", "ul", "ol", "li", "blockquote"],
    ALLOWED_ATTR: ["class"],
  });
  const equations = fragment.querySelectorAll(mathSelector);
  if (!equations.length) return null;
  typeset(equations, root);
  return fragment;
}

function decodedPath(source) {
  try {
    return decodeURIComponent(source);
  } catch {
    return null;
  }
}

export function resolveWorkspacePath(source, cwd) {
  const decoded = decodedPath(source);
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) return null;
  const root = cwd.replace(/\/$/, "");
  const components = decoded.startsWith("/")
    ? []
    : root.split("/").filter(Boolean);
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (components.length) components.pop();
      continue;
    }
    components.push(part);
  }
  const resolved = "/" + components.join("/");
  if (resolved !== root && !resolved.startsWith(root + "/")) return null;
  return resolved;
}

function projectImageURL(path, projectId) {
  if (!projectId || !path) return null;
  return (
    "/api/projects/" +
    encodeURIComponent(projectId) +
    "/image?path=" +
    encodeURIComponent(path)
  );
}

function useProjectImage(image, projectId, cwd) {
  const source = image.getAttribute("src") ?? "";
  if (/^data:/i.test(source)) {
    const match = source.match(
      /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z0-9+/=]+)$/i,
    );
    if (
      match &&
      match[2].length <= 12_000_000 &&
      allowedImageTypes.has(match[1].toLowerCase())
    ) {
      if (!setImageData(image, match[2], match[1])) {
        image.remove();
        return;
      }
      image.loading = "lazy";
      image.decoding = "async";
      return;
    }
    image.remove();
    return;
  }

  const path = resolveWorkspacePath(source, cwd);
  if (!path || !/\.(?:png|jpe?g|webp|gif)$/i.test(path)) {
    image.remove();
    return;
  }
  const resolved = projectImageURL(path, projectId);
  if (!resolved) {
    image.remove();
    return;
  }
  image.dataset.projectFile = path;
  scheduleImageDimensions(image, projectId, path);
  image.src = resolved;
  image.loading = "lazy";
  image.decoding = "async";
}

export function renderMarkdown(
  source,
  { projectId, cwd, showDiagrams = true, root } = {},
) {
  const safeSource = String(source ?? "");
  let rawHtml;
  const previousCwd = activeRenderCwd;
  activeRenderCwd = cwd || "";
  try {
    rawHtml = safeMathMarkdown(safeSource);
  } finally {
    activeRenderCwd = previousCwd;
  }
  const html = cwd ? rewriteWorkspaceFileUris(rawHtml, cwd) : rawHtml;
  const fragment = window.DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOW_DATA_ATTR: false,
    ADD_TAGS: ["annotation", "semantics"],
    FORBID_TAGS: [
      "form",
      "input",
      "style",
      "iframe",

      "audio",

      "object",
      "embed",
    ],
    FORBID_ATTR: ["srcset"],
    ADD_ATTR: [
      "aria-hidden",
      "xmlns",
      "display",
      "encoding",
      "mathvariant",
      "stretchy",
      "fence",
      "separator",
      "accent",
      "accentunder",
      "columnalign",
      "rowalign",
      "width",
      "height",
      "depth",
      "lspace",
      "rspace",
      "voffset",
    ],
  });
  annotateRollouts(fragment,{projectId,cwd,resolvePath:resolveWorkspacePath});
  fragment
    .querySelectorAll("img")
    .forEach((image) => useProjectImage(image, projectId, cwd));
  decorateProjectFiles(fragment, { projectId, cwd, resolvePath: resolveWorkspacePath });
  fragment.querySelectorAll('a[href^="https:"],a[href^="http:"],a[href^="mailto:"]').forEach((link) => {
    link.rel = "noopener noreferrer";
    link.target = "_blank";
  });
  typeset(fragment.querySelectorAll(mathSelector), root);
  if (showDiagrams) diagrams(fragment);
  for (const table of fragment.querySelectorAll("table")) {
    const wrap = table.ownerDocument.createElement("div");
    wrap.className = "pi-table-wrap";
    table.replaceWith(wrap);
    wrap.append(table);
  }
  decorateCodeBlocks(fragment);
  return fragment;
}

export const markdownMathExtensions = mathExtensions;
