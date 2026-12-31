import { unwrapFileUri } from "./rollout-links.js";

const existence = new Map();
const hoverDetails = new Map();
const MAX_INLINE_VIDEO_EMBEDS = 3;
const extensions = new Map([
  ["py", "PY"],
  ["js", "JS"],
  ["jsx", "JS"],
  ["ts", "TS"],
  ["tsx", "TS"],
  ["json", "{}"],
  ["jsonl", "{}"],
  ["csv", "CSV"],
  ["tsv", "TSV"],
  ["md", "MD"],
  ["markdown", "MD"],
  ["html", "HTML"],
  ["htm", "HTML"],
  ["diff", "Δ"],
  ["patch", "Δ"],
  ["png", "IMG"],
  ["jpg", "IMG"],
  ["jpeg", "IMG"],
  ["gif", "IMG"],
  ["webp", "IMG"],
  ["mp4", "VID"],
  ["m4v", "VID"],
  ["webm", "VID"],
  ["mov", "VID"],
  ["ogv", "VID"],
  ["mkv", "VID"],
  ["pdf", "PDF"],
]);

function trimCache(cache, limit = 256) {
  while (cache.size > limit) cache.delete(cache.keys().next().value);
}

function localFileURL(projectId, path, query = "") {
  return `/api/projects/${encodeURIComponent(projectId)}/file?${query ? query + "&" : ""}path=${encodeURIComponent(path)}`;
}

const resolveBatches = new Map();

function flushResolveBatch(projectId) {
  const batch = resolveBatches.get(projectId);
  if (!batch) return;
  resolveBatches.delete(projectId);
  const entries = [...batch.values()];
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    fetch(`/api/projects/${encodeURIComponent(projectId)}/files/resolve`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: chunk.map(({ path, mode }) => ({
          path,
          basename: mode === "basename",
        })),
      }),
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        const results = Array.isArray(payload?.results) ? payload.results : null;
        chunk.forEach((entry, index) => {
          const item = results?.[index] ?? null;
          if (!item && existence.get(entry.key)?.request === entry.promise) {
            existence.delete(entry.key);
          }
          entry.resolve(item);
        });
      })
      .catch(() => {
        for (const entry of chunk) {
          if (existence.get(entry.key)?.request === entry.promise) {
            existence.delete(entry.key);
          }
          entry.resolve(null);
        }
      });
  }
}

function batchResolve(projectId, path, mode) {
  const key = projectId + "\0" + mode + "\0" + path;
  const saved = existence.get(key);
  if (saved && Date.now() - saved.at <= 15000) return saved.request;

  let batch = resolveBatches.get(projectId);
  if (!batch) {
    batch = new Map();
    resolveBatches.set(projectId, batch);
    setTimeout(() => flushResolveBatch(projectId), 16);
  }
  const existing = batch.get(key);
  if (existing) return existing.promise;

  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  batch.set(key, { key, path, mode, promise, resolve: resolvePromise });
  existence.set(key, { request: promise, at: Date.now() });
  trimCache(existence);
  return promise;
}

async function fetchFileInfo(projectId, path, mode) {
  if (mode !== "hover") return batchResolve(projectId, path, mode);
  const key = projectId + "\0" + mode + "\0" + path;
  const saved = hoverDetails.get(key);
  if (!saved || Date.now() - saved.at > 4000) {
    const request = fetch(localFileURL(projectId, path, "hover=1"), {
      credentials: "same-origin",
    })
      .then((response) => {
        if (!response.ok) {
          if (hoverDetails.get(key)?.request === request)
            hoverDetails.delete(key);
          return null;
        }
        return response.json();
      })
      .catch(() => {
        if (hoverDetails.get(key)?.request === request)
          hoverDetails.delete(key);
        return null;
      });
    hoverDetails.set(key, { request, at: Date.now() });
    trimCache(hoverDetails);
  }
  return hoverDetails.get(key).request;
}

function fileType(path, kind) {
  if (["image", "video", "pdf", "diff", "csv", "json"].includes(kind))
    return {
      image: "IMG",
      video: "VID",
      pdf: "PDF",
      diff: "Δ",
      csv: "CSV",
      json: "{}",
    }[kind];
  const extension = String(path).split(".").at(-1).toLowerCase();
  return extensions.get(extension) || "FILE";
}

export function addFileChip(
  link,
  { path, kind = "text", inline = false } = {},
) {
  if (link.dataset.fileChip === "1") return;
  link.dataset.fileChip = "1";
  link.dataset.projectFile = path;
  link.dataset.projectKind = kind;
  link.classList.add(inline ? "pi-inline-file-chip" : "pi-project-file-link");
  const icon = link.ownerDocument.createElement("span");
  icon.className = "pi-file-type-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = fileType(path, kind);
  link.prepend(icon);
  link.dataset.hoverReady = "";
}

function showDiffCount(link, diff) {
  let badge = link.querySelector(".pi-file-diffstat");
  if (!diff) {
    badge?.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "pi-file-diffstat";
    link.append(badge);
  }
  badge.textContent = "+" + diff.added + " −" + diff.removed;
}

function referenceTarget(source) {
  let target = source;
  const media = target.match(
    /^(.*)#(?:t=(\d+(?:\.\d+)?)|tick=(\d+)|frame=(\d+))$/i,
  );
  let seek;
  if (media) {
    target = media[1];
    seek = media[2]
      ? { videoTime: media[2] }
      : { videoTick: media[3] || media[4] };
  }
  const line = target.match(
    /^(.*?)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?)?$/,
  );
  if (!line) return null;
  const path = line[1];
  const start = line[2] || line[4];
  const end = line[3] || line[5] || start;
  // DOMStringMap converts missing values to the literal string "undefined".
  return { path, ...(start ? { line: start, lineEnd: end } : {}), ...seek };
}

function typeCandidate(text) {
  const value = String(text ?? "").trim();
  return /^(?:[\w.-]+\/)*[\w.-]+\.(?:py|pyi|js|jsx|mjs|cjs|ts|tsx|json|jsonl|ya?ml|toml|csv|tsv|md|markdown|diff|patch|html?|css|rs|go|java|c|h|cc|cpp|cxx|hpp|swift|rb|kt|jl|cu|pt|pth|ckpt|pdf|png|jpe?g|gif|webp|mp4|m4v|webm|mov|ogv|mkv)$/i.test(
    value,
  );
}

function messageContainer(node) {
  const known = node.closest?.("article, .event-detail, .body, #preview section");
  if (known) return known;
  let cur = node.parentElement;
  while (
    cur?.parentElement &&
    cur.parentElement.tagName !== "BODY" &&
    cur.parentElement.tagName !== "HTML"
  ) {
    cur = cur.parentElement;
  }
  return cur || node.parentElement || null;
}

function maybeEmbedInlineVideo(anchor, projectId, resolvedPath, reference) {
  if (!anchor?.isConnected || !projectId || !resolvedPath) return;
  if (
    anchor.closest?.(
      "table, pre, .pi-inline-video-card, .pi-file-hover-preview, .cite",
    )
  )
    return;
  const container = messageContainer(anchor);
  if (!container) return;
  const existingPaths = new Set();
  for (const video of container.querySelectorAll("video[data-project-file]")) {
    if (video.dataset?.projectFile) existingPaths.add(video.dataset.projectFile);
  }
  if (
    existingPaths.has(resolvedPath) ||
    existingPaths.size >= MAX_INLINE_VIDEO_EMBEDS
  )
    return;

  const doc = anchor.ownerDocument || document;
  const card = doc.createElement("figure");
  card.className = "pi-inline-video-card";
  const video = doc.createElement("video");
  video.controls = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.className = "inline-rollout";
  video.dataset.projectFile = resolvedPath;
  const timeFragment = reference?.videoTime ? `#t=${reference.videoTime}` : "";
  video.src =
    "/api/projects/" +
    encodeURIComponent(projectId) +
    "/media?path=" +
    encodeURIComponent(resolvedPath) +
    timeFragment;

  const bar = doc.createElement("figcaption");
  bar.className = "pi-inline-video-bar";
  const filename = resolvedPath.split("/").at(-1) || resolvedPath;
  const nameEl = doc.createElement("span");
  nameEl.className = "pi-inline-video-name";
  nameEl.textContent = filename;
  const openLink = doc.createElement("a");
  openLink.className = "pi-inline-video-open";
  openLink.href = localFileURL(projectId, resolvedPath, "download=1");
  openLink.dataset.projectFile = resolvedPath;
  openLink.dataset.projectKind = "video";
  openLink.dataset.artifactLabel = filename;
  if (reference?.videoTime)
    openLink.dataset.videoTime = String(reference.videoTime);
  if (reference?.videoTick)
    openLink.dataset.videoTick = String(reference.videoTick);
  openLink.textContent = "Open in player";
  bar.append(nameEl, openLink);
  card.append(video, bar);

  const block = anchor.closest?.("p, li, blockquote");
  let target = block && block.parentNode ? block : anchor;
  while (target.nextElementSibling?.classList?.contains("pi-inline-video-card")) {
    target = target.nextElementSibling;
  }
  if (typeof target.after === "function") target.after(card);
  else target.parentNode?.insertBefore(card, target.nextSibling ?? null);
}

function relativeFallback(path, cwd) {
  const rootDir = String(cwd || "").replace(/\/$/, "");
  if (rootDir && path.startsWith(rootDir + "/"))
    return path.slice(rootDir.length + 1);
  return path;
}

function decoratePathAnchor(anchor, projectId, path, cwd, parsedReference) {
  const reference =
    parsedReference || referenceTarget(anchor.getAttribute("href") || "");
  if (!reference || !reference.path || !projectId) return;
  anchor.classList.add("pi-file-pending");
  anchor.removeAttribute("href");
  anchor.setAttribute("aria-disabled", "true");
  fetchFileInfo(projectId, path, "exists").then((file) => {
    if (!file?.exists || !anchor.isConnected) {
      anchor.replaceWith(...anchor.childNodes);
      return;
    }
    const resolvedPath = file.path || relativeFallback(path, cwd);
    anchor.removeAttribute("aria-disabled");
    anchor.classList.remove("pi-file-pending");
    anchor.href = localFileURL(projectId, resolvedPath, "download=1");
    Object.assign(anchor.dataset, reference, {
      projectFile: resolvedPath,
      projectKind: file.kind || "text",
      hoverReady: "",
    });
    addFileChip(anchor, {
      path: resolvedPath,
      kind: file.kind,
      inline: false,
    });
    showDiffCount(anchor, file.diff);
    if (reference.videoTime || reference.videoTick)
      anchor.dataset.projectKind = "video";
    if (file.kind === "video") {
      maybeEmbedInlineVideo(anchor, projectId, resolvedPath, reference);
    }
  });
}

export function decorateProjectFiles(
  fragment,
  { projectId, cwd, resolvePath },
) {
  if (!projectId || !cwd || !resolvePath) return;
  for (const anchor of fragment.querySelectorAll("a[href]")) {
    const rawHref = anchor.getAttribute("href") || "";
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("//"))
      continue;
    let href = rawHref;
    if (/^file:/i.test(rawHref.trim())) {
      const unwrapped = unwrapFileUri(rawHref);
      if (!unwrapped) continue;
      const encodedPathname = unwrapped.pathname
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      href = encodedPathname + unwrapped.hash;
    } else if (/^[a-z][a-z\d+.-]*:/i.test(rawHref)) {
      continue;
    }
    const reference = referenceTarget(href);
    const path = resolvePath(reference?.path || href, cwd);
    if (path) decoratePathAnchor(anchor, projectId, path, cwd, reference);
  }
  for (const code of fragment.querySelectorAll("code:not(pre code)")) {
    if (code.closest?.("a")) continue;
    const text = code.textContent.trim();
    if (!typeCandidate(text)) continue;
    const path = resolvePath(text, cwd);
    if (!path) continue;
    fetchFileInfo(
      projectId,
      path,
      text.includes("/") ? "exists" : "basename",
    ).then((file) => {
      if (!file?.exists || !code.isConnected) return;
      const resolvedPath = file.path || relativeFallback(path, cwd);
      const anchor = code.ownerDocument.createElement("a");
      anchor.href = localFileURL(projectId, resolvedPath, "download=1");
      const label = code.cloneNode(false);
      label.textContent = text;
      anchor.append(label);
      addFileChip(anchor, {
        path: resolvedPath,
        kind: file.kind,
        inline: true,
      });
      showDiffCount(anchor, file.diff);
      code.replaceWith(anchor);
      if (file.kind === "video") {
        maybeEmbedInlineVideo(anchor, projectId, resolvedPath, null);
      }
    });
  }
}

function showHover(root, link, projectId) {
  const path = link.dataset.projectFile;
  if (!path || !projectId) return;
  const popover = root.querySelector(".pi-file-hover-preview");
  const rect = link.getBoundingClientRect();
  popover.hidden = false;
  popover.style.left = `${Math.max(8, Math.min(innerWidth - 340, rect.left))}px`;
  popover.style.top = `${Math.min(innerHeight - 180, rect.bottom + 7)}px`;
  popover.querySelector("strong").textContent = path.split("/").at(-1);
  popover.querySelector("small").textContent = "Loading 20-line preview…";
  popover.querySelector("pre").textContent = "";
  fetchFileInfo(projectId, path, "hover").then((file) => {
    if (!file || popover.hidden || popover.dataset.path !== path) return;
    popover.dataset.path = path;
    popover.querySelector("small").textContent = file.kind || "File";
    popover.querySelector("pre").textContent =
      file.preview || "No text preview";
    showDiffCount(link, file.diff);
  });
  popover.dataset.path = path;
}

export function mountFileLinks(root, getProject) {
  const documentRoot = root.nodeType === 9 ? root : root.ownerDocument;
  const popover = documentRoot.createElement("aside");
  popover.className = "pi-file-hover-preview";
  popover.hidden = true;
  const title = documentRoot.createElement("strong");
  const meta = documentRoot.createElement("small");
  const content = documentRoot.createElement("pre");
  popover.append(title, meta, content);
  root.append(popover);
  let showTimer;
  let hideTimer;
  let pendingLink = null;
  const listeners = new AbortController();
  const { signal } = listeners;
  function candidate(target) {
    const link = target.closest?.("a[data-project-file]");
    return link && link.closest(".pi-image-lightbox") ? null : link;
  }
  function cancelShow() {
    clearTimeout(showTimer);
    showTimer = 0;
    pendingLink = null;
  }
  root.addEventListener(
    "pointerover",
    (event) => {
      const link = candidate(event.target);
      if (!link) return;
      clearTimeout(hideTimer);
      if (!popover.hidden && popover.dataset.path === link.dataset.projectFile)
        return;
      if (pendingLink === link && showTimer) return;
      cancelShow();
      pendingLink = link;
      showTimer = setTimeout(() => {
        showTimer = 0;
        if (pendingLink === link && link.isConnected)
          showHover(root, link, getProject()?.id);
      }, 180);
    },
    { signal },
  );
  root.addEventListener(
    "pointerout",
    (event) => {
      const link = candidate(event.target);
      if (!link || link.contains(event.relatedTarget)) return;
      if (pendingLink === link) cancelShow();
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        popover.hidden = true;
      }, 180);
    },
    { signal },
  );
  root.addEventListener(
    "focusin",
    (event) => {
      const link = candidate(event.target);
      if (link) {
        cancelShow();
        clearTimeout(hideTimer);
        showHover(root, link, getProject()?.id);
      }
    },
    { signal },
  );
  root.addEventListener(
    "focusout",
    (event) => {
      if (candidate(event.target)) {
        cancelShow();
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
          popover.hidden = true;
        }, 180);
      }
    },
    { signal },
  );

  return () => {
    cancelShow();
    clearTimeout(hideTimer);

    listeners.abort();
    popover.remove();
  };
}
