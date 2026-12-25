import { mountWorktreeTree } from "./worktree-tree.js";
import { element } from "./ui.js";
import { imageBlob } from "./image-data.js";
import { actionIcon } from "./icons.js";

const videoExtensions = new Set(["mp4", "m4v", "webm", "mov"]);
const imageExtensions = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

function inferKind(path, hint) {
  if (["image", "video"].includes(hint)) return hint;
  const extension = String(path || "")
    .split(".")
    .at(-1)
    .toLowerCase();
  if (imageExtensions.has(extension)) return "image";
  if (videoExtensions.has(extension)) return "video";
  return "file";
}

function artifactKey(item) {
  return `${item.kind}\0${item.sessionImage || item.path || item.url || item.entryId || item.label}`;
}

function currentArtifacts(surface) {
  const root = surface.querySelector("#feed") || surface;
  const items = new Map();
  for (const link of root.querySelectorAll("a[data-project-file]")) {
    if (
      link.closest(
        ".pi-file-hover-preview, .pi-image-lightbox, .pi-image-compare-dialog, .pi-video-compare-dialog",
      )
    )
      continue;
    const path = link.dataset.projectFile;
    const kind = inferKind(path, link.dataset.projectKind);
    const item = {
      kind,
      path,
      label:
        link.dataset.artifactLabel ||
        link.querySelector("code")?.textContent ||
        link.textContent
          .replace(
            link.querySelector(".pi-file-type-icon")?.textContent || "",
            "",
          )
          .replace(
            link.querySelector(".pi-file-diffstat")?.textContent || "",
            "",
          )
          .trim(),
      entryId:
        link.closest("article")?.dataset.entryId ||
        link.closest("article")?.id ||
        "",
      element: link,
      videoTime: link.dataset.videoTime,
      videoTick: link.dataset.videoTick,
    };
    if (
      !item.label ||
      item.label === link.querySelector(".pi-file-type-icon")?.textContent
    )
      item.label = path.split("/").at(-1);
    items.set(artifactKey(item), item);
  }
  for (const image of root.querySelectorAll("img")) {
    if (
      image.closest(
        ".pi-code-block, .pi-image-lightbox, .pi-image-compare-dialog, .pi-video-compare-dialog",
      )
    )
      continue;
    const path = image.dataset.projectFile || "";
    const item = {
      kind: "image",
      path,
      url: path ? "" : image.currentSrc || image.src,
      label: image.alt || path.split("/").at(-1) || "Image",
      entryId:
        image.closest("article")?.dataset.entryId ||
        image.closest("article")?.id ||
        "",
      sessionImage: image.dataset.sessionImage || "",
      element: image,
    };
    items.set(artifactKey(item), item);
  }
  return [...items.values()];
}

function mergeArtifacts(current, historical) {
  const merged = new Map();
  for (const raw of [
    ...current,
    ...(Array.isArray(historical) ? historical : []),
  ]) {
    if (!raw || !["file", "image", "video"].includes(raw.kind)) continue;
    const item = {
      ...raw,
      path: raw.path || "",
      label: raw.label || raw.path?.split("/").at(-1) || raw.kind,
      kind: inferKind(raw.path, raw.kind),
      sessionImage: raw.sessionImage || "",
    };
    const key = artifactKey(item);
    const old = merged.get(key);
    merged.set(key, old ? { ...item, ...old, ...raw } : item);
  }
  return [...merged.values()];
}

export function mountArtifactDrawer(
  root,
  { getProject, api, getHistoricalArtifacts, onOpen, onFile, revealTree, onCompareImages, onCompareVideos },
) {
  const surface = root.querySelector(".tile-client");
  const documentRoot = surface.ownerDocument;
  const button = surface.querySelector(".pi-artifact-button");

  const panel = element("section", "", "pi-files-panel");
  panel.id = "worktree-files";
  panel.setAttribute("aria-label", "Worktree files");
  panel.hidden = true;
  const title = element("header", "", "pi-artifact-header");
  const heading = element("strong", "Files");
  const control = (glyph, label) => actionIcon(element("button"), glyph, label);
  const changed = control("filter", "Changes only");
  const refresh = control("refresh", "Refresh files");
  const compareImageButton = control("compare", "Compare selected images");
  const compareVideoButton = control("compare", "Sync selected rollouts");
  const close = control("close", "Close files");
  title.append(heading, changed, compareImageButton, compareVideoButton, refresh, close);
  const tabs = element("nav", "", "pi-artifact-tabs");
  tabs.setAttribute("aria-label", "File views");
  const treeBox = element("div", "", "pi-file-tree");
  const grid = element("div", "", "pi-artifact-grid");
  panel.append(title, tabs, treeBox, grid);
  surface.append(panel);

  const tree = mountWorktreeTree(treeBox, dir => {
    const id = getProject()?.id;
    if (!id) throw Error("Open a worktree to view files");
    return api("/api/projects/" + encodeURIComponent(id) + "/file-tree?dir=" + encodeURIComponent(dir));
  }, onFile);

  let items = [], historical = [];
  let historyRead;
  let activeKind = "worktree";
  let changesOnly = false;
  const selected = new Set();
  const thumbnailUrls = new Set();
  let request = 0;
  let lastMediaSignature = null;

  for (const [kind, label] of Object.entries({worktree: "Files", chat: "In chat", image: "Images", video: "Videos"})) {
    const tab = element("button", label);
    tab.dataset.kind = kind;
    tab.onclick = () => show(kind);
    tabs.append(tab);
  }

  function clearThumbs() {
    for (const url of thumbnailUrls) URL.revokeObjectURL(url);
    thumbnailUrls.clear();
  }

  function choose(key) {
    if (selected.has(key)) selected.delete(key);
    else selected.add(key);
    renderMedia();
  }

  function thumbFor(item) {
    if (item.element && imageBlob(item.element)) {
      const url = URL.createObjectURL(imageBlob(item.element));
      thumbnailUrls.add(url);
      return url;
    }
    if (item.url) return item.url;
    if (item.path && item.kind === "image") {
      const project = getProject();
      return `/api/projects/${encodeURIComponent(project.id)}/image?path=${encodeURIComponent(item.path)}`;
    }
    return "";
  }

  function renderMedia(force = false) {
    const visible = items.filter(item => item.kind === activeKind);
    const sig =
      activeKind +
      "\0" +
      visible
        .map((item) => {
          const key = artifactKey(item);
          return [
            key,
            item.label || "",
            item.url || "",
            item.path || "",
            item.element && imageBlob(item.element) ? "1" : "0",
            selected.has(key) ? "1" : "0",
          ].join("\x1f");
        })
        .join("\0");
    if (!force && sig === lastMediaSignature) return;
    lastMediaSignature = sig;
    clearThumbs();
    grid.replaceChildren();
    for (const item of visible) {
      const key = artifactKey(item);
      const card = documentRoot.createElement("article");
      card.className = "pi-artifact-card";
      const preview = documentRoot.createElement("button");
      preview.type = "button";
      preview.className = "pi-artifact-preview";
      preview.title = `Open ${item.label}`;
      const thumbnail = item.kind === "image" ? thumbFor(item) : "";
      if (thumbnail) {
        const image = documentRoot.createElement("img");
        image.src = thumbnail;
        image.loading = "lazy";
        image.alt = "";
        preview.append(image);
      } else {
        const icon = documentRoot.createElement("span");
        icon.className = "pi-artifact-kind";
        icon.textContent =
          item.kind === "video"
            ? "VID"
            : item.kind === "image"
              ? "IMG"
              : "FILE";
        preview.append(icon);
      }
      preview.onclick = () => {
        onOpen(item);
      };
      const name = documentRoot.createElement("span");
      name.className = "pi-artifact-name";
      name.textContent = item.label;
      const select = documentRoot.createElement("button");
      select.type = "button";
      select.className = "pi-artifact-select";
      select.setAttribute("aria-pressed", String(selected.has(key)));
      actionIcon(
        select,
        selected.has(key) ? "check" : "compare",
        selected.has(key) ? "Remove selection" : "Select for comparison",
      );
      select.onclick = () => choose(key);
      card.append(preview, name, select);
      grid.append(card);
    }
    if (!visible.length) {
      const empty = documentRoot.createElement("p");
      empty.className = "pi-artifact-empty";
      empty.textContent = activeKind === "image" ? "No images in this chat" : "No videos in this chat";
      grid.append(empty);
    }
    const picked = items.filter((item) => selected.has(artifactKey(item)));
    const images = picked.filter((item) => item.kind === "image");
    const videos = picked.filter((item) => item.kind === "video");
    compareImageButton.disabled = images.length !== 2;
    compareVideoButton.disabled = videos.length !== 2;
  }

  const feed = root.querySelector("#feed");
  let redraw = 0;
  function stopWatching() {
    observer.disconnect();
    cancelAnimationFrame(redraw);
    redraw = 0;
  }
  function hasMediaNode(nodes) {
    for (const node of nodes) {
      if (node.nodeType !== 1) continue;
      if (
        node.matches?.("img, video, a[data-project-file]") ||
        node.querySelector?.("img, video, a[data-project-file]")
      )
        return true;
    }
    return false;
  }
  function hasElementNode(nodes) {
    for (const node of nodes) {
      if (node.nodeType === 1) return true;
    }
    return false;
  }
  const observer = new MutationObserver((mutations) => {
    if (redraw || panel.hidden || grid.hidden) return;
    const relevant = mutations.some((m) => {
      const target = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
      if (target?.closest?.("#stream")) {
        return hasMediaNode(m.addedNodes) || hasMediaNode(m.removedNodes);
      }
      if (m.type === "childList" && !target?.closest?.("a[data-project-file]")) {
        return hasElementNode(m.addedNodes) || hasElementNode(m.removedNodes);
      }
      return true;
    });
    if (!relevant) return;
    redraw = requestAnimationFrame(() => {
      redraw = 0;
      if (panel.hidden || grid.hidden) return;
      items = mergeArtifacts(currentArtifacts(root), historical);
      renderMedia();
    });
  });

  async function show(kind, revealPath) {
    const turn = ++request;
    activeKind = kind;
    lastMediaSignature = null;
    stopWatching();
    tree.suspend();
    refresh.title = "Refresh files";
    grid.removeAttribute("aria-busy");
    clearThumbs();
    grid.replaceChildren();
    const files = kind === "worktree" || kind === "chat";
    grid.hidden = files;
    treeBox.hidden = !files;
    compareImageButton.hidden = kind !== "image";
    compareVideoButton.hidden = kind !== "video";
    compareImageButton.disabled = compareVideoButton.disabled = true;
    changed.hidden = kind !== "worktree";
    changed.setAttribute("aria-pressed", String(changesOnly));
    for (const tab of tabs.children)
      tab.setAttribute("aria-pressed", String(tab.dataset.kind === kind));
    if (kind === "worktree") {
      tree.show({ changed: changesOnly, revealPath });
      return;
    }
    const target = files ? treeBox : grid;
    target.setAttribute("aria-busy", "true");
    let history;
    try {
      historyRead ??= getHistoricalArtifacts();
      history = await historyRead;
    } catch (error) {
      if (turn !== request) return;
      historyRead = undefined;
      history = [];
      refresh.title = "Retry loading history · " + error.message;
    }
    if (turn !== request) return;
    historical = history;
    target.removeAttribute("aria-busy");
    items = mergeArtifacts(currentArtifacts(root), historical);
    if (kind === "chat") tree.show({ items, cwd: getProject()?.cwd });
    else {
      renderMedia();
      observer.observe(feed, { childList: true, subtree: true });
    }
  }

  function open(revealPath) {
    if (!panel.hidden && !revealPath) { revealTree(); return; }
    const project = getProject();
    heading.textContent = project?.treeLabel || project?.name || "Files";
    heading.title = project?.cwd || "";
    panel.hidden = false;
    surface.classList.add("files-open");
    revealTree();
    button.setAttribute("aria-expanded", "true");
    show("worktree", revealPath);
    tabs.firstElementChild.focus({ preventScroll: true });
  }
  function hide(restoreFocus = false) {
    if (panel.hidden) return;
    request++;
    stopWatching();
    tree.clear();
    clearThumbs();
    lastMediaSignature = null;
    grid.replaceChildren();
    grid.removeAttribute("aria-busy");
    items = [];
    historical = [];
    historyRead = undefined;
    selected.clear();
    panel.hidden = true;
    surface.classList.remove("files-open");
    button.setAttribute("aria-expanded", "false");
    if (restoreFocus) button.focus();
  }
  function resetSession() {
    request++;
    historyRead = undefined;
    historical = [];
    items = [];
    selected.clear();
    lastMediaSignature = null;
    if (!panel.hidden && activeKind !== "worktree") {
      void show(activeKind);
    }
  }
  changed.onclick = () => {
    changesOnly = !changesOnly;
    show("worktree");
  };
  refresh.onclick = () => {
    historyRead = undefined;
    show(activeKind);
  };
  close.onclick = () => hide(true);
  panel.onkeydown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      hide(true);
    }
  };
  compareImageButton.onclick = () => {
    const chosen = items.filter(
      (item) => selected.has(artifactKey(item)) && item.kind === "image",
    );
    if (chosen.length === 2) onCompareImages?.(chosen);
  };
  compareVideoButton.onclick = () => {
    const chosen = items.filter(
      (item) => selected.has(artifactKey(item)) && item.kind === "video",
    );
    if (chosen.length === 2) onCompareVideos?.(chosen);
  };
  return {
    open,
    reveal(path) {
      changesOnly = false;
      open(path);
    },
    toggle() {
      if (panel.checkVisibility()) hide(true);
      else open();
    },
    openChanged() {
      changesOnly = true;
      if (panel.hidden) open();
      else show("worktree");
    },
    resetSession,
    close: hide,
    dispose() {
      hide();
      panel.remove();
    },
  };
}
