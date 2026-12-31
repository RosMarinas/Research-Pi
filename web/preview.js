import { imageBlob, releaseImages } from "./image-data.js";
import {
  copyToClipboard,
  codeLanguageForPath,
  decorateCodeBlocks,
  disposeCodeBlocks,
  renderAnsi,
} from "./code-blocks.js";
import { renderMarkdown } from "./render.js";
import { h, skeleton } from "./ui.js";
import { mountFileLinks } from "./file-links.js";
import { mountFileLayout } from "./file-layout.js";
import { mountArtifactDrawer } from "./artifact-drawer.js";
import { actionIcon } from "./icons.js";

const previewableImageTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);

function formatImageSize(size) {
  return size >= 1024 * 1024
    ? `${(size / (1024 * 1024)).toFixed(1)} MiB`
    : `${Math.max(1, Math.round(size / 1024))} KiB`;
}

function mountInlineImageViewer(body, { src, alt, path, width, height, onOpenLightbox }) {
  const ac = new AbortController(), { signal } = ac;
  const makeZoomBtn = (text, label, onclick) =>
    h("button", { type: "button", className: "pi-inline-image-btn", title: label, "aria-label": label, onclick }, text);
  let scale = 1, fitScale = 1, fitMode = true, tx = 0, ty = 0;
  let natW = width || 0, natH = height || 0;
  let drag = null, suppressClickUntil = 0;
  const zoomOut = makeZoomBtn("−", "Zoom out", () => setZoom(scale / 1.25));
  const zoomFit = makeZoomBtn("Fit", "Fit image to preview", () => resetFit());
  const zoomActual = makeZoomBtn("100%", "View at 100%", () => setZoom(1));
  const zoomIn = makeZoomBtn("+", "Zoom in", () => setZoom(scale * 1.25));
  const zoomLabel = h("span", { className: "pi-inline-image-zoom-label" }, "Fit");
  const dimsLabel = h("span", { className: "pi-inline-image-dims" });
  const expandBtn = actionIcon(h("button", { type: "button", className: "pi-inline-image-expand", onclick: () => onOpenLightbox(img) }), "open", "Open full view");
  const img = h("img", {
    className: "pi-inline-image",
    draggable: false,
    width: width > 0 ? width : undefined,
    height: height > 0 ? height : undefined,
    src,
    alt,
    dataset: { projectFile: path },
  });
  const stage = h("div", { className: "pi-inline-image-stage" }, img);
  const viewer = h("div", { className: "pi-inline-image-viewer" },
    h("div", { className: "pi-inline-image-toolbar" }, zoomOut, zoomFit, zoomActual, zoomIn, zoomLabel, dimsLabel, expandBtn),
    stage,
  );
  body.append(viewer);

  const stageCenter = (clientX, clientY) => {
    const r = stage.getBoundingClientRect();
    return [clientX - (r.left + r.width / 2), clientY - (r.top + r.height / 2)];
  };
  const computeFitScale = () => {
    if (!natW || !natH) return (fitScale = 1);
    const sw = Math.max(40, stage.clientWidth - 16);
    const sh = Math.max(40, stage.clientHeight - 16);
    return (fitScale = Math.min(1, sw / natW, sh / natH));
  };
  const clampPan = () => {
    if (!natW || !natH) return;
    const sw = stage.clientWidth || 1, sh = stage.clientHeight || 1;
    const rw = natW * scale, rh = natH * scale;
    const maxX = Math.max(0, (rw - sw) / 2 + 24);
    const maxY = Math.max(0, (rh - sh) / 2 + 24);
    tx = Math.max(-maxX, Math.min(maxX, tx));
    ty = Math.max(-maxY, Math.min(maxY, ty));
  };
  const paint = () => {
    clampPan();
    if (img.classList.contains("is-ready")) {
      img.style.transform = `translate(calc(-50% + ${tx.toFixed(1)}px), calc(-50% + ${ty.toFixed(1)}px)) scale(${scale})`;
    }
    const zoomed = !fitMode || Math.abs(scale - fitScale) > 0.005;
    viewer.classList.toggle("is-zoomed", zoomed);
    zoomLabel.textContent = fitMode ? "Fit" : `${Math.round(scale * 100)}%`;
    zoomFit.setAttribute("aria-pressed", String(fitMode));
    zoomActual.setAttribute("aria-pressed", String(!fitMode && Math.abs(scale - 1) < 0.01));
  };
  function resetFit() {
    computeFitScale();
    scale = fitScale;
    fitMode = true;
    tx = 0;
    ty = 0;
    paint();
  }
  function setZoom(nextScale, px = 0, py = 0) {
    const minS = Math.min(0.1, fitScale * 0.5);
    const maxS = Math.max(8, fitScale * 8);
    const clamped = Math.max(minS, Math.min(maxS, nextScale));
    const ratio = scale > 0 ? clamped / scale : 1;
    tx = px - (px - tx) * ratio;
    ty = py - (py - ty) * ratio;
    scale = clamped;
    fitMode = false;
    paint();
  }
  img.addEventListener("load", () => {
    natW = img.naturalWidth || natW;
    natH = img.naturalHeight || natH;
    if (natW > 0 && natH > 0) {
      dimsLabel.textContent = `${natW} × ${natH}`;
      img.style.width = `${natW}px`;
      img.style.height = `${natH}px`;
      img.classList.add("is-ready");
      resetFit();
    }
  }, { signal });
  if (img.complete && img.naturalWidth > 0) {
    natW = img.naturalWidth;
    natH = img.naturalHeight;
    dimsLabel.textContent = `${natW} × ${natH}`;
    img.style.width = `${natW}px`;
    img.style.height = `${natH}px`;
    img.classList.add("is-ready");
    resetFit();
  }
  // expandBtn onclick attached via h() above
  stage.addEventListener("wheel", (event) => {
    if (!natW || !natH) return;
    event.preventDefault();
    const factor = event.ctrlKey
      ? Math.exp(-event.deltaY * 0.01)
      : event.deltaY < 0 ? 1.15 : 1 / 1.15;
    const [px, py] = stageCenter(event.clientX, event.clientY);
    setZoom(scale * factor, px, py);
  }, { passive: false, signal });
  stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest?.("button")) return;
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTx: tx,
      startTy: ty,
      moved: false,
    };
  }, { signal });
  stage.addEventListener("pointermove", (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    const canPan = !fitMode || natW * scale > stage.clientWidth || natH * scale > stage.clientHeight;
    if (!canPan) return;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
      stage.classList.add("is-panning");
      try { stage.setPointerCapture(event.pointerId); } catch {}
    }
    if (drag.moved) {
      tx = drag.startTx + dx;
      ty = drag.startTy + dy;
      paint();
    }
  }, { signal });
  const endDrag = (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) suppressClickUntil = performance.now() + 80;
    drag = null;
    stage.classList.remove("is-panning");
    if (stage.hasPointerCapture?.(event.pointerId)) {
      try { stage.releasePointerCapture(event.pointerId); } catch {}
    }
  };
  stage.addEventListener("pointerup", endDrag, { signal });
  stage.addEventListener("pointercancel", endDrag, { signal });
  img.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (performance.now() < suppressClickUntil) return;
    if (fitMode) onOpenLightbox(img);
  }, { signal });
  stage.addEventListener("dblclick", (event) => {
    event.preventDefault();
    if (!fitMode) resetFit();
  }, { signal });
  const ro = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => {
        if (!img.classList.contains("is-ready")) return;
        if (fitMode) resetFit();
        else paint();
      })
    : null;
  ro?.observe(stage);
  return {
    dispose() {
      ac.abort();
      ro?.disconnect();
    },
  };
}

function renderDelimited(body, source, delimiter, lineStart, lineEnd, parseDelimited) {
  const maxRows = 500;
  const rows = parseDelimited(source, delimiter, maxRows + 1);
  const truncated = rows.length > maxRows;
  const visibleRows = truncated ? rows.slice(0, maxRows) : rows;
  const toolbar = body.ownerDocument.createElement("div");
  toolbar.className = "pi-csv-toolbar";
  const summary = body.ownerDocument.createElement("span");
  summary.textContent = truncated ? `${maxRows}+ rows` : `${rows.length} rows`;
  const copy = body.ownerDocument.createElement("button");
  copy.type = "button";
  copy.className = "pi-csv-copy";
  actionIcon(copy, "copy", "Copy CSV");
  copy.onclick = async () => {
    const copied = await copyToClipboard(source);
    actionIcon(copy, copied ? "check" : "close", copied ? "Copied" : "Copy failed");
    window.setTimeout(() => actionIcon(copy, "copy", "Copy CSV"), 1400);
  };
  toolbar.append(summary, copy);
  const table = body.ownerDocument.createElement("table");
  table.className = "pi-csv-table";
  const head = body.ownerDocument.createElement("thead");
  const bodyRows = body.ownerDocument.createElement("tbody");
  const makeCell = (tag, value) => {
    const cell = body.ownerDocument.createElement(tag);
    cell.textContent = value;
    return cell;
  };
  if (visibleRows.length) {
    const headerRow = body.ownerDocument.createElement("tr");
    headerRow.dataset.line = "1";
    visibleRows[0].forEach((value) => headerRow.append(makeCell("th", value)));
    head.append(headerRow);
    visibleRows.slice(1).forEach((values, index) => {
      const tr = body.ownerDocument.createElement("tr");
      tr.dataset.line = String(index + 2);
      values.forEach((value) => tr.append(makeCell("td", value)));
      bodyRows.append(tr);
    });
  }
  table.append(head, bodyRows);
  if (lineStart && lineEnd) {
    table.querySelectorAll("tr").forEach((row) => {
      const line = Number(row.dataset.line);
      if (line >= lineStart && line <= lineEnd) row.classList.add("is-target-line");
    });
  }
  body.append(toolbar, table);
  if (lineStart) table.querySelector(`tr[data-line="${lineStart}"]`)?.scrollIntoView({ block: "center" });
  if (truncated) {
    const note = body.ownerDocument.createElement("small");
    note.className = "pi-preview-limit";
    note.textContent = `Showing the first ${maxRows} rows. Download the full file.`;
    body.append(note);
  }
}

function renderJsonTree(body, source) {
  let data;
  try {
    data = JSON.parse(source);
  } catch {
    return false;
  }
  const doc = body.ownerDocument;
  const toolbar = doc.createElement("div");
  toolbar.className = "pi-json-toolbar";
  const label = doc.createElement("span");
  label.textContent = "JSON";
  const copy = doc.createElement("button");
  copy.type = "button";
  actionIcon(copy, "copy", "Copy JSON");
  copy.onclick = async () => {
    const copied = await copyToClipboard(source);
    actionIcon(copy, copied ? "check" : "close", copied ? "Copied" : "Copy failed");
    window.setTimeout(() => actionIcon(copy, "copy", "Copy JSON"), 1400);
  };
  toolbar.append(label, copy);
  const tree = doc.createElement("div");
  tree.className = "pi-json-tree";

  const describe = (value) => {
    if (Array.isArray(value)) return `Array · ${value.length}`;
    if (value && typeof value === "object") return `Object · ${Object.keys(value).length}`;
    return ({ string: "String", number: "Number", boolean: "Boolean" })[typeof value] || "Null";
  };
  const appendValue = (parent, key, value, depth) => {
    if (value && typeof value === "object") {
      const details = doc.createElement("details");
      details.className = "pi-json-node";
      const summary = doc.createElement("summary");
      const name = doc.createElement("span");
      name.className = "pi-json-key";
      name.textContent = depth === 0 ? "Root" : key;
      const kind = doc.createElement("small");
      kind.className = "pi-json-type";
      kind.textContent = describe(value);
      summary.append(name, kind);
      details.append(summary);
      let populated = false;
      const populate = () => {
        if (populated) return;
        populated = true;
        const entries = Array.isArray(value)
          ? value.map((item, index) => [String(index), item])
          : Object.entries(value);
        const limit = 500;
        for (const [childKey, childValue] of entries.slice(0, limit))
          appendValue(details, childKey, childValue, depth + 1);
        if (entries.length > limit) {
          const note = doc.createElement("small");
          note.className = "pi-preview-limit";
          note.textContent = `${entries.length - limit} more items. Download the full file.`;
          details.append(note);
        }
      };
      details.addEventListener("toggle", () => {
        if (details.open) populate();
      });
      if (depth === 0) {
        details.open = true;
        populate();
      }
      parent.append(details);
      return;
    }
    const row = doc.createElement("div");
    row.className = "pi-json-scalar";
    const name = doc.createElement("span");
    name.className = "pi-json-key";
    name.textContent = depth === 0 ? "Root" : key;
    const valueNode = doc.createElement("span");
    const type = value === null ? "null" : typeof value;
    valueNode.className = "pi-json-value pi-json-" + type;
    valueNode.textContent = typeof value === "string" ? JSON.stringify(value) : String(value);
    row.append(name, valueNode);
    parent.append(row);
  };
  appendValue(tree, "root", data, 0);
  body.append(toolbar, tree);
  return true;
}

function appendMarkdownPreview(body, fragment) {
  body.classList.add("rich");
  const headings = [...fragment.querySelectorAll("h1, h2, h3, h4, h5, h6")];
  if (headings.length >= 2) {
    const doc = body.ownerDocument;
    const nav = doc.createElement("nav");
    nav.className = "pi-markdown-toc";
    nav.setAttribute("aria-label", "Table of contents");
    const details = doc.createElement("details");
    const summary = doc.createElement("summary");
    summary.textContent = "Contents";
    const list = doc.createElement("ol");
    headings.forEach((heading, index) => {
      if (!heading.id) {
        const slug = heading.textContent
          .trim()
          .toLowerCase()
          .normalize("NFKC")
          .replace(/[^\p{L}\p{N}]+/gu, "-")
          .replace(/^-|-$/g, "");
        heading.id = `preview-heading-${index + 1}-${slug || "section"}`;
      }
      const item = doc.createElement("li");
      const button = doc.createElement("button");
      const level = Number(heading.tagName.slice(1));
      button.type = "button";
      button.textContent = heading.textContent;
      button.style.paddingInlineStart = `${Math.max(0, level - 1) * 10}px`;
      button.onclick = () => heading.scrollIntoView({ block: "start", behavior: "smooth" });
      item.append(button);
      list.append(item);
    });
    details.append(summary, list);
    nav.append(details);
    body.append(nav);
  }
  body.append(fragment);
}

function mountFileActions(root, getProject, api, signal, canReveal, revealInFiles) {
  const reveal = h("button", { type: "button" }, canReveal ? "Reveal in Finder" : "Reveal in Files");
  const vscode = h("a", { className: "pi-preview-vscode" }, "Open in VS Code");
  const error = h("small", { role: "alert" });
  const menu = h("div", { className: "pi-file-actions", popover: "auto", role: "group", "aria-label": "Open with" }, reveal, vscode, error);
  (root.body || root).append(menu);
  let target;

  function hide() {
    if (menu.matches(":popover-open")) menu.hidePopover();
  }
  function show(path, line, trigger, point) {
    const project = getProject();
    if (!project || !path) return;
    const absolute = path.startsWith("/") ? path : project.cwd.replace(/\/$/, "") + "/" + path;
    const encoded = absolute.split("/").map(encodeURIComponent).join("/");
    vscode.href = "vscode://file" + encoded + (line ? ":" + line : "");
    target = { id: project.id, path, trigger };
    reveal.disabled = false;
    error.textContent = "";
    const bounds = (root.host || document.documentElement).getBoundingClientRect();
    const rect = trigger.getBoundingClientRect();
    menu.style.maxWidth = Math.max(0, bounds.width - 8) + "px";
    menu.showPopover();
    const x = point?.x ?? rect.right - menu.offsetWidth;
    const y = point?.y ?? rect.bottom;
    menu.style.left = Math.max(bounds.left + 4, Math.min(x, bounds.right - menu.offsetWidth - 4)) + "px";
    menu.style.top = Math.max(bounds.top + 4, Math.min(y, bounds.bottom - menu.offsetHeight - 4)) + "px";
    reveal.focus({ preventScroll: true });
  }
  reveal.onclick = async () => {
    const current = target;
    if (!canReveal) {
      hide();
      revealInFiles(current.path);
      return;
    }
    reveal.disabled = true;
    try {
      await api("/api/projects/" + encodeURIComponent(current.id) + "/reveal", { path: current.path });
      if (current === target) hide();
    } catch (e) {
      if (current === target) {
        error.textContent = e.message;
        reveal.disabled = false;
      }
    }
  };
  vscode.onclick = hide;
  root.addEventListener("contextmenu", event => {
    const row = event.target.closest?.(".pi-file-tree button[data-path]:enabled");
    if (!row) return;
    event.preventDefault();
    show(row.dataset.path, null, row, event.button === 2 ? { x: event.clientX, y: event.clientY } : null);
  }, { signal });
  menu.onkeydown = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      hide();
      target.trigger.focus({ preventScroll: true });
    }
  };
  signal.addEventListener("abort", () => { hide(); menu.remove(); }, { once: true });
  return { show, hide };
}

export function mountPreview({ root, surface, getProject, api, layoutKey, getHistoricalArtifacts = async () => [], canReveal = true }) {
  const pane = root.querySelector("#preview");
  const heading = pane.querySelector("strong");
  const source = pane.querySelector("small");
  const body = pane.querySelector("section");
  const download = pane.querySelector("a");
  const closeFileButton = pane.querySelector("button");
  const documentRoot = root.nodeType === 9 ? root : root.ownerDocument;
  const openWith = actionIcon(documentRoot.createElement("button"), "open", "Open with");
  openWith.hidden = true;
  const sourceToggle = documentRoot.createElement("button");
  sourceToggle.className = "pi-preview-source";
  sourceToggle.hidden = true;
  const compareHead = documentRoot.createElement("button");
  compareHead.type = "button";
  compareHead.className = "pi-preview-compare-head";
  actionIcon(compareHead, "compare", "Compare with HEAD");
  compareHead.hidden = true;
  pane.querySelector("header").insertBefore(openWith, download);
  pane.querySelector("header").insertBefore(sourceToggle, download);
  pane.querySelector("header").insertBefore(compareHead, download);
  actionIcon(download, "download", "Download original file");
  actionIcon(closeFileButton, "close", "Close file preview");
  let request = 0;
  let imageRequest = 0;
  let compareRequest = 0;
  let trigger;
  let activeImage;
  let lightboxUrl;
  let gallery = [];
  let galleryIndex = -1;
  let zoom = 1;
  let drag;
  let videoPlayer;
  let inlineImageViewer;
  let diffView;
  let artifactDrawer;
  let fileLinksDispose;
  let comparison;
  let activePath = "";
  const ephemeralImages = new Set();
  const thumbnailUrls = new Set();
  const listeners = new AbortController();
  const { signal } = listeners;
  const fileActions = mountFileActions(root, getProject, api, signal, canReveal, path => artifactDrawer.reveal(path));

  const imageName = h("span", { className: "pi-image-lightbox-name" });
  const imagePosition = h("span", { className: "pi-image-lightbox-position" });
  const imageDimensions = h("span", { className: "pi-image-lightbox-dimensions" });
  const stepBtn = (iconName, label) => actionIcon(h("button", { type: "button", className: "pi-image-lightbox-step" }), iconName, label);
  const zoomBtn = (text, label) => h("button", { type: "button", className: "pi-image-lightbox-zoom", title: label, "aria-label": label }, text);
  const previousImage = stepBtn("previous", "Previous image");
  const nextImage = stepBtn("next", "Next image");
  const zoomOut = zoomBtn("−", "Zoom out");
  const zoomFit = zoomBtn("Fit", "Fit image to window");
  const zoomReadout = h("span", { className: "pi-image-lightbox-zoom-label" }, "100%");
  const zoomActual = zoomBtn("100%", "View at original size");
  const zoomIn = zoomBtn("+", "Zoom in");
  const saveImage = actionIcon(h("a", { className: "pi-image-lightbox-download", download: "image" }), "download", "Download image");
  const closeImage = actionIcon(h("button", { type: "button", className: "pi-image-lightbox-close" }), "close", "Close image preview");
  const lightboxError = h("div", { className: "pi-image-lightbox-error" });
  const fullImage = h("img", { alt: "", hidden: true });
  const thumbnailStrip = h("div", { className: "pi-image-thumbnails", hidden: true });
  const lightboxToolbar = h("div", { className: "pi-image-lightbox-toolbar" },
    imageName, imagePosition, imageDimensions, previousImage, nextImage, zoomOut, zoomFit, zoomActual, zoomIn, zoomReadout, saveImage, closeImage);
  const lightbox = h("dialog", { className: "pi-image-lightbox", "aria-label": "Image preview" },
    h("div", { className: "pi-image-lightbox-frame" }, lightboxToolbar, lightboxError, fullImage, thumbnailStrip));
  (root.nodeType === 9 ? root.body : root).append(lightbox);

  function clearThumbnails() {
    for (const url of thumbnailUrls) URL.revokeObjectURL(url);
    thumbnailUrls.clear();
    thumbnailStrip.replaceChildren();
    thumbnailStrip.hidden = true;
  }

  function setZoom(value) {
    zoom = Math.max(0.1, Math.min(4, value));
    if (fullImage.naturalWidth && fullImage.naturalHeight) {
      fullImage.style.width = `${Math.round(fullImage.naturalWidth * zoom)}px`;
      fullImage.style.height = `${Math.round(fullImage.naturalHeight * zoom)}px`;
    }
    zoomReadout.textContent = `${Math.round(zoom * 100)}%`;
  }

  function fitImage() {
    if (!fullImage.naturalWidth || !fullImage.naturalHeight) return;
    const view = documentRoot.defaultView;
    const width = (view?.innerWidth || 1000) * 0.9;
    const height = (view?.innerHeight || 800) * 0.76;
    setZoom(Math.min(1, width / fullImage.naturalWidth, height / fullImage.naturalHeight));
  }

  function renderThumbnails() {
    clearThumbnails();
    if (gallery.length < 2) return;
    thumbnailStrip.hidden = false;
    gallery.forEach((image, index) => {
      const button = documentRoot.createElement("button");
      button.type = "button";
      button.className = "pi-image-thumbnail";
      button.setAttribute("aria-label", image.alt || `Image ${index + 1}`);
      button.title = image.alt || `Image ${index + 1}`;
      button.setAttribute("aria-current", index === galleryIndex ? "true" : "false");
      const thumb = documentRoot.createElement("img");
      thumb.alt = "";
      const blob = imageBlob(image);
      if (blob) {
        const url = URL.createObjectURL(blob);
        thumbnailUrls.add(url);
        thumb.src = url;
      } else thumb.src = image.currentSrc || image.src;
      button.append(thumb);
      button.onclick = () => showGalleryImage(index);
      thumbnailStrip.append(button);
    });
  }

  function updateGalleryControls() {
    imagePosition.textContent = gallery.length > 1 ? `${galleryIndex + 1} / ${gallery.length}` : "";
    previousImage.disabled = galleryIndex <= 0;
    nextImage.disabled = galleryIndex < 0 || galleryIndex >= gallery.length - 1;
    thumbnailStrip.querySelectorAll(".pi-image-thumbnail").forEach((button, index) => {
      button.setAttribute("aria-current", index === galleryIndex ? "true" : "false");
    });
  }

  function closeImagePreview() {
    imageRequest++;
    drag = undefined;
    fullImage.classList.remove("is-panning");
    if (lightbox.open) lightbox.close();
    if (lightboxUrl) URL.revokeObjectURL(lightboxUrl);
    lightboxUrl = undefined;
    fullImage.removeAttribute("src");
    fullImage.style.width = "";
    fullImage.style.height = "";
    fullImage.hidden = true;
    lightboxError.textContent = "";
    saveImage.removeAttribute("href");
    saveImage.hidden = true;
    imagePosition.textContent = "";
    imageDimensions.textContent = "";
    clearThumbnails();
    gallery = [];
    galleryIndex = -1;
    activeImage?.focus();
    activeImage = undefined;
    for (const image of ephemeralImages) {
      releaseImages(image);
      image.remove();
    }
    ephemeralImages.clear();
  }

  function clearPreviewBody() {
    inlineImageViewer?.dispose();
    inlineImageViewer = undefined;
    videoPlayer?.dispose();
    videoPlayer = undefined;
    diffView?.dispose();
    diffView = undefined;
    disposeCodeBlocks(body);
    releaseImages(body);
    body.classList.remove("rich");
    body.replaceChildren();
  }

  function closeFilePreview() {
    request++;
    activePath = "";
    pane.hidden = true;
    surface.classList.remove("preview-open");
    clearPreviewBody();
    download.hidden = true;
    download.removeAttribute("href");
    openWith.hidden = true;
    fileActions.hide();
    sourceToggle.hidden = true;
    compareHead.hidden = true;
    trigger?.focus();
  }

  function close() {
    compareRequest++;
    closeFilePreview();
    closeImagePreview();
    artifactDrawer?.close();
    comparison?.close?.();
    comparison = undefined;
  }

  function fileDownloadUrl(image) {
    const project = getProject();
    if (!project) return null;
    let path = image.dataset.projectFile;
    if (!path) {
      try {
        const url = new URL(image.currentSrc || image.src, documentRoot.location?.href);
        if (/\/api\/projects\/[a-f0-9]{24}(?:-analysis)?\/image$/.test(url.pathname)) {
          path = url.searchParams.get("path");
        }
      } catch {}
    }
    if (!path) return null;
    return "/api/projects/" + encodeURIComponent(project.id) + "/file?download=1&path=" + encodeURIComponent(path);
  }

  async function showGalleryImage(index) {
    if (index < 0 || index >= gallery.length) return;
    const sequence = ++imageRequest;
    galleryIndex = index;
    const image = gallery[index];
    activeImage = image;
    imageName.textContent = image.alt || image.dataset.projectFile?.split("/").at(-1) || "Image";
    imageDimensions.textContent = "";
    fullImage.alt = imageName.textContent;
    fullImage.hidden = true;
    fullImage.style.width = "";
    fullImage.style.height = "";
    lightboxError.textContent = "Loading…";
    saveImage.hidden = true;
    if (lightboxUrl) URL.revokeObjectURL(lightboxUrl);
    lightboxUrl = undefined;
    updateGalleryControls();
    if (!lightbox.open) lightbox.showModal();
    try {
      let blob = imageBlob(image);
      if (!blob) {
        const response = await fetch(image.currentSrc || image.src, { credentials: "same-origin" });
        if (!response.ok) throw new Error("Could not load image");
        blob = await response.blob();
      }
      if (sequence !== imageRequest) return;
      if (!previewableImageTypes.has(blob.type.toLowerCase())) throw new Error("Image format is not supported");
      lightboxUrl = URL.createObjectURL(blob);
      fullImage.onload = () => {
        if (sequence !== imageRequest) return;
        imageDimensions.textContent = `${fullImage.naturalWidth} × ${fullImage.naturalHeight} · ${formatImageSize(blob.size)}`;
        fitImage();
      };
      fullImage.src = lightboxUrl;
      fullImage.hidden = false;
      lightboxError.textContent = "";
      const original = fileDownloadUrl(image);
      saveImage.href = original || lightboxUrl;
      saveImage.download = imageName.textContent || "image";
      saveImage.hidden = false;
      updateGalleryControls();
      thumbnailStrip.querySelector(`[aria-current="true"]`)?.scrollIntoView({ block: "nearest", inline: "center" });
    } catch (error) {
      if (sequence === imageRequest) lightboxError.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  function openImage(image) {
    gallery = [...root.querySelectorAll("img")].filter((candidate) =>
      candidate !== fullImage &&
      !candidate.closest(".pi-code-block") &&
      !candidate.closest(".pi-image-lightbox") &&
      candidate.hasAttribute("src") &&
      candidate.getClientRects().length,
    );
    if (!gallery.includes(image)) gallery.push(image);
    galleryIndex = gallery.indexOf(image);
    renderThumbnails();
    return showGalleryImage(galleryIndex);
  }

  function setBreadcrumb(path, project, line) {
    const absolute = path.startsWith("/") ? path : `${String(project.cwd).replace(/\/$/, "")}/${path}`;
    source.replaceChildren();
    source.title = absolute;
    const crumbs = [project.name || project.contextName || String(project.cwd).split("/").at(-1), ...path.split("/").filter(Boolean)];
    crumbs.forEach((part, index) => {
      if (index) source.append(" / ");
      const span = documentRoot.createElement("span");
      span.textContent = part;
      if (index === crumbs.length - 1) span.className = "is-current";
      source.append(span);
    });
    openWith.hidden = false;
    openWith.onclick = () => fileActions.show(path, line, openWith);
  }

  function videoEvents(path) {
    return [...root.querySelectorAll("a[data-project-file][data-video-tick]")]
      .filter((link) => link.dataset.projectFile === path)
      .map((link) => ({
        tick: Number(link.dataset.videoTick),
        time: link.dataset.videoTime ? Number(link.dataset.videoTime) : undefined,
        label: link.dataset.videoLabel || link.textContent.trim(),
      }));
  }

  async function openProjectFile(path, options = {}) {
    const project = getProject();
    if (!project || !path) return;
    trigger = options.trigger || null;
    activePath = path;
    const sequence = ++request;
    const url = `/api/projects/${encodeURIComponent(project.id)}/file?path=${encodeURIComponent(path)}`;
    const asSource = Boolean(options.source);
    pane.hidden = false;
    surface.classList.add("preview-open");
    fileLayout.select("preview");
    heading.textContent = path.split("/").at(-1);
    heading.title = path;
    source.textContent = path;
    source.title = path;
    clearPreviewBody();
    skeleton(body, 4);
    download.hidden = openWith.hidden = sourceToggle.hidden = compareHead.hidden = true;
    fileActions.hide();
    try {
      const file = await api(asSource ? url + "&source=1" : url);
      if (sequence !== request) return;
      activePath = file.path;
      source.replaceChildren();
      body.replaceChildren();
      setBreadcrumb(file.path, project, options.line);
      download.href = url + "&download=1";
      download.download = file.path.split("/").at(-1);
      download.hidden = false;
      compareHead.hidden = !["text", "json", "csv", "markdown", "html", "diff"].includes(file.kind);
      if (file.kind === "html") {
        sourceToggle.hidden = false;
        actionIcon(sourceToggle, asSource ? "eye" : "code", asSource ? "Show preview" : "View source");
        sourceToggle.onclick = () => openProjectFile(file.path, { ...options, source: !asSource });
      }
      const lineStart = Number(options.line || 0);
      const lineEnd = Number(options.lineEnd || lineStart);
      const jsonTreeShown = file.kind === "json" && !lineStart && renderJsonTree(body, file.text);
      if (file.kind === "pdf" || (file.kind === "html" && !asSource)) {
        if (file.kind === "pdf" && navigator.pdfViewerEnabled === false) {
          body.textContent = "PDF preview is disabled in this browser. Use Download or Open with.";
        } else {
          const frame = documentRoot.createElement("iframe");
          frame.className = "pi-document-frame";
          frame.title = file.path.split("/").at(-1);
          frame.referrerPolicy = "no-referrer";
          if (file.kind === "html") frame.setAttribute("sandbox", "allow-same-origin");
          frame.src = file.kind === "pdf"
            ? url + "&inline=1"
            : "/api/projects/" + encodeURIComponent(project.id) + "/document/" +
              file.path.split("/").map(encodeURIComponent).join("/");
          body.append(frame);
        }
      } else if (file.kind === "image") {
        inlineImageViewer = mountInlineImageViewer(body, {
          src: `/api/projects/${encodeURIComponent(project.id)}/image?path=${encodeURIComponent(file.path)}`,
          alt: file.path.split("/").at(-1),
          path: file.path,
          width: file.width,
          height: file.height,
          onOpenLightbox: (img) => openImage(img),
        });
      } else if (file.kind === "video") {
        const { mountVideoPlayer, mediaUrl } = await import("./media-player.js");
        if (sequence !== request) return;
        videoPlayer = mountVideoPlayer(body, {
          src: mediaUrl(project.id, file.path),
          initialTime: options.videoTime,
          tick: options.videoTick,
          events: videoEvents(file.path),
          label: file.path.split("/").at(-1),
        });
      } else if (file.kind === "markdown" && !lineStart) {
        const markdown = renderMarkdown(file.text, {
          root,
          projectId: project.id,
          cwd: project.cwd,
        });
        appendMarkdownPreview(body, markdown);
      } else if (file.kind === "csv") {
        const { parseDelimited } = await import("./tabular.js");
        if (sequence !== request) return;
        renderDelimited(body, file.text, file.path.toLowerCase().endsWith(".tsv") ? "\t" : ",", lineStart, lineEnd, parseDelimited);
      } else if (file.kind === "diff" && !lineStart) {
        const { renderDiff } = await import("./diff-preview.js");
        if (sequence !== request) return;
        diffView = renderDiff(body, file.text);
      } else if (jsonTreeShown) {
        // JSON opens as a tree. Line references select source below.
      } else if (["text", "json", "ansi", "markdown", "html", "diff"].includes(file.kind)) {
        const pre = documentRoot.createElement("pre");
        const code = documentRoot.createElement("code");
        code.className = "language-" + (file.kind === "ansi" ? "ansi" : file.kind === "diff" ? "diff" : codeLanguageForPath(file.path));
        code.textContent = file.text;
        if (lineStart) {
          code.dataset.lineStart = String(lineStart);
          code.dataset.lineEnd = String(lineEnd || lineStart);
          code.addEventListener("pi-code-highlighted", () => {
            code.querySelector(`.pi-code-line[data-line="${lineStart}"]`)?.scrollIntoView({ block: "center", inline: "nearest" });
          }, { once: true });
        }
        pre.append(code);
        body.append(pre);
        decorateCodeBlocks(body);
        if (file.kind === "ansi") renderAnsi(code);
      } else body.textContent = "Preview unavailable. Download the file.";
      if (file.truncated && file.kind !== "image" && file.kind !== "video") {
        const note = documentRoot.createElement("small");
        note.textContent = "Showing the first 512 KiB.";
        body.append(note);
      }
    } catch (error) {
      if (sequence === request) body.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  function openArtifactImage(item) {
    if (item.path) return openProjectFile(item.path);
    if (item.element?.isConnected) return openImage(item.element);
    if (!item.url) return;
    const image = documentRoot.createElement("img");
    image.alt = item.label || "Image";
    image.src = item.url;
    image.style.cssText = "position:fixed;left:-2px;top:-2px;width:1px;height:1px;opacity:0;pointer-events:none";
    (root.nodeType === 9 ? root.body : root).append(image);
    ephemeralImages.add(image);
    return openImage(image);
  }

  async function openArtifactVideo(item) {
    if (item.path) return openProjectFile(item.path, { videoTime: item.videoTime, videoTick: item.videoTick });
    if (!item.url) return;
    const project = getProject();
    if (!project) return;
    request++;
    pane.hidden = false;
    surface.classList.add("preview-open");
    fileLayout.select("preview");
    heading.textContent = item.label || "Video";
    source.textContent = item.entryId || "Conversation artifact";
    openWith.hidden = sourceToggle.hidden = true;
    fileActions.hide();
    compareHead.hidden = true;
    download.hidden = true;
    clearPreviewBody();
    const seq = ++request;
    const { mountVideoPlayer } = await import("./media-player.js");
    if (seq !== request || signal.aborted) return;
    clearPreviewBody();
    videoPlayer = mountVideoPlayer(body, {
      src: item.url,
      initialTime: item.videoTime,
      tick: item.videoTick,
      events: videoEvents(item.path),
      label: item.label || "Video",
    });
  }

  function openArtifact(item) {
    if (item.kind === "image") return openArtifactImage(item);
    if (item.kind === "video") return openArtifactVideo(item);
    return openProjectFile(item.path);
  }

  compareHead.onclick = async () => {
    const project = getProject();
    if (!project || !activePath) return;
    const path = activePath;
    const sequence = ++request;
    clearPreviewBody();
    skeleton(body, 4);
    try {
      const [diff, { renderDiff }] = await Promise.all([
        api(`/api/projects/${encodeURIComponent(project.id)}/file?compare=head&path=${encodeURIComponent(path)}`),
        import("./diff-preview.js"),
      ]);
      if (sequence !== request) return;
      heading.textContent = `${path.split("/").at(-1)} · HEAD`;
      clearPreviewBody();
      diffView = renderDiff(body, diff.text);
    } catch (error) {
      if (sequence === request) body.textContent = error instanceof Error ? error.message : String(error);
    }
  };

  closeFileButton.onclick = closeFilePreview;
  closeImage.onclick = closeImagePreview;
  previousImage.onclick = () => showGalleryImage(galleryIndex - 1);
  nextImage.onclick = () => showGalleryImage(galleryIndex + 1);
  zoomOut.onclick = () => setZoom(zoom / 1.25);
  zoomFit.onclick = fitImage;
  zoomActual.onclick = () => setZoom(1);
  zoomIn.onclick = () => setZoom(zoom * 1.25);
  lightbox.addEventListener("click", (event) => {
    if (event.target === lightbox) closeImagePreview();
  }, { signal });
  lightbox.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeImagePreview();
  }, { signal });
  lightbox.addEventListener("wheel", (event) => {
    if (!lightbox.open || !event.target.closest?.(".pi-image-lightbox-frame > img")) return;
    event.preventDefault();
    setZoom(zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12));
  }, { passive: false, signal });
  fullImage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !lightbox.open) return;
    drag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: lightbox.scrollLeft,
      top: lightbox.scrollTop,
    };
    fullImage.setPointerCapture(event.pointerId);
    fullImage.classList.add("is-panning");
    event.preventDefault();
  }, { signal });
  fullImage.addEventListener("pointermove", (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    lightbox.scrollLeft = drag.left - (event.clientX - drag.x);
    lightbox.scrollTop = drag.top - (event.clientY - drag.y);
  }, { signal });
  const finishPan = (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag = undefined;
    fullImage.classList.remove("is-panning");
    if (fullImage.hasPointerCapture(event.pointerId)) fullImage.releasePointerCapture(event.pointerId);
  };
  fullImage.addEventListener("pointerup", finishPan, { signal });
  fullImage.addEventListener("pointercancel", finishPan, { signal });
  documentRoot.defaultView?.addEventListener("pagehide", closeImagePreview, { once: true, signal });

  root.addEventListener("keydown", (event) => {
    if (lightbox.open) {
      if (event.key === "ArrowLeft" && galleryIndex > 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        showGalleryImage(galleryIndex - 1);
        return;
      }
      if (event.key === "ArrowRight" && galleryIndex < gallery.length - 1) {
        event.preventDefault();
        event.stopImmediatePropagation();
        showGalleryImage(galleryIndex + 1);
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoom(zoom * 1.25);
        return;
      }
      if (event.key === "-") {
        event.preventDefault();
        setZoom(zoom / 1.25);
        return;
      }
      if (event.key === "0") {
        event.preventDefault();
        fitImage();
        return;
      }
    }
    if (
      !pane.hidden &&
      !surface.classList.contains("interacting") &&
      !event.target.closest?.(".pi-files-panel, .pi-file-actions") &&
      event.key === "Escape" &&
      !root.querySelector("dialog[open]")
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeFilePreview();
    }
  }, { capture: true, signal });

  root.addEventListener("click", async (event) => {
    const image = event.target.closest?.("img");
    if (
      image &&
      !image.closest(".pi-code-block") &&
      !image.closest(".pi-inline-image-viewer, .pi-image-lightbox, .pi-files-panel, .pi-image-compare-dialog, .pi-video-compare-dialog")
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      await openImage(image);
      return;
    }
    const link = event.target.closest?.("a[data-project-file]");
    if (!link || link.closest(".pi-files-panel")) return;
    event.preventDefault();
    await openProjectFile(link.dataset.projectFile, {
      line: link.dataset.line,
      lineEnd: link.dataset.lineEnd,
      videoTime: link.dataset.videoTime,
      videoTick: link.dataset.videoTick,
      trigger: link,
    });
  }, { signal });

  fileLinksDispose = mountFileLinks(root, getProject);
  artifactDrawer = mountArtifactDrawer(root, {
    getProject, api, onFile: openProjectFile,
    revealTree: () => fileLayout.select("files"),
    getHistoricalArtifacts,
    onOpen: openArtifact,
    onCompareImages: async (items) => {
      const seq = ++compareRequest;
      comparison?.close?.();
      comparison = undefined;
      const { openImageCompare } = await import("./image-compare.js");
      if (!signal.aborted && seq === compareRequest)
        comparison = openImageCompare(root, items, getProject()?.id);
    },
    onCompareVideos: async (items) => {
      const seq = ++compareRequest;
      comparison?.close?.();
      comparison = undefined;
      const { openVideoCompare } = await import("./media-compare.js");
      if (!signal.aborted && seq === compareRequest)
        comparison = openVideoCompare(root, items, getProject()?.id);
    },
  });

  const fileLayout = mountFileLayout(surface, layoutKey);
  close.openFiles = () => artifactDrawer.open();
  close.toggleFiles = artifactDrawer.toggle;
  close.openChangedFiles = () => artifactDrawer.openChanged();
  close.resetSession = () => artifactDrawer?.resetSession();
  close.dispose = () => {
    close();
    fileLinksDispose?.();
    fileLayout.dispose();
    artifactDrawer?.dispose();
    comparison?.close?.();
    comparison = undefined;
    disposeCodeBlocks(root);
    listeners.abort();
    closeFileButton.onclick = null;
    compareHead.onclick = null;
    closeImage.onclick = null;
    lightbox.remove();
  };
  return close;
}
