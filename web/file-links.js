const existence = new Map();
const hoverDetails = new Map();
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
  return /^(?:[\w.-]+\/)*[\w.-]+\.(?:py|pyi|js|jsx|mjs|cjs|ts|tsx|json|jsonl|ya?ml|toml|csv|tsv|md|markdown|diff|patch|html?|css|rs|go|java|c|h|cc|cpp|cxx|hpp|swift|rb|kt|jl|cu|pt|pth|ckpt|pdf|png|jpe?g|gif|webp|mp4|m4v|webm|mov)$/i.test(
    value,
  );
}

function decoratePathAnchor(anchor, projectId, path) {
  const reference = referenceTarget(anchor.getAttribute("href") || "");
  if (!reference || !reference.path || !projectId) return;
  anchor.classList.add("pi-file-pending");
  anchor.removeAttribute("href");
  anchor.setAttribute("aria-disabled", "true");
  fetchFileInfo(projectId, path, "exists").then((file) => {
    if (!file?.exists || !anchor.isConnected) {
      anchor.replaceWith(...anchor.childNodes);
      return;
    }
    anchor.removeAttribute("aria-disabled");
    anchor.classList.remove("pi-file-pending");
    anchor.href = localFileURL(projectId, file.path || path, "download=1");
    Object.assign(anchor.dataset, reference, {
      projectFile: file.path || path,
      projectKind: file.kind || "text",
      hoverReady: "",
    });
    addFileChip(anchor, {
      path: file.path || path,
      kind: file.kind,
      inline: false,
    });
    showDiffCount(anchor, file.diff);
    if (reference.videoTime || reference.videoTick)
      anchor.dataset.projectKind = "video";
  });
}

export function decorateProjectFiles(
  fragment,
  { projectId, cwd, resolvePath },
) {
  if (!projectId || !cwd || !resolvePath) return;
  for (const anchor of fragment.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href") || "";
    if (
      !href ||
      href.startsWith("#") ||
      href.startsWith("//") ||
      /^[a-z][a-z\d+.-]*:/i.test(href)
    )
      continue;
    const reference = referenceTarget(href);
    const path = resolvePath(reference?.path || href, cwd);
    if (path) decoratePathAnchor(anchor, projectId, path);
  }
  for (const code of fragment.querySelectorAll("code:not(pre code)")) {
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
      const anchor = code.ownerDocument.createElement("a");
      anchor.href = localFileURL(projectId, file.path || path, "download=1");
      const label = code.cloneNode(false);
      label.textContent = text;
      anchor.append(label);
      addFileChip(anchor, {
        path: file.path || path,
        kind: file.kind,
        inline: true,
      });
      showDiffCount(anchor, file.diff);
      code.replaceWith(anchor);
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
