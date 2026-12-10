import {parseDelimited} from "./tabular.js";
import { imageBlob, releaseImages } from "./image-data.js";
import {
  copyToClipboard,
  codeLanguageForPath,
  decorateCodeBlocks,
  disposeCodeBlocks,
  renderAnsi,
} from "./code-blocks.js";
import { renderMarkdown } from "./render.js";
import { skeleton } from "./ui.js";
import { mountFileLinks } from "./file-links.js";
import { mountFileLayout } from "./file-layout.js";
import { mountArtifactDrawer } from "./artifact-drawer.js";
import { mountVideoPlayer, mediaUrl } from "./media-player.js";
import { openVideoCompare } from "./media-compare.js";
import { openImageCompare } from "./image-compare.js";
import { renderDiff } from "./diff-preview.js";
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

function renderDelimited(body, source, delimiter, lineStart, lineEnd) {
  const rows = parseDelimited(source, delimiter);
  const toolbar = body.ownerDocument.createElement("div");
  toolbar.className = "pi-csv-toolbar";
  const summary = body.ownerDocument.createElement("span");
  const maxRows = 500;
  const visibleRows = rows.slice(0, maxRows);
  summary.textContent = rows.length > maxRows ? `${maxRows} / ${rows.length} rows` : `${rows.length} rows`;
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
  if (rows.length > maxRows) {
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

function mountFileActions(root, getProject, api, signal, canReveal = true) {
  const menu = document.createElement("div");
  menu.className = "pi-file-actions";
  menu.popover = "auto";
  menu.setAttribute("role", "group");
  menu.setAttribute("aria-label", "Open with");
  const finder = document.createElement("button");
  finder.type = "button";
  finder.textContent = "Reveal in Finder";
  finder.hidden = !canReveal;
  const vscode = document.createElement("a");
  vscode.className = "pi-preview-vscode";
  vscode.textContent = "Open in VS Code";
  const error = document.createElement("small");
  error.setAttribute("role", "alert");
  menu.append(finder, vscode, error);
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
    finder.disabled = false;
    error.textContent = "";
    const bounds = (root.host || document.documentElement).getBoundingClientRect();
    const rect = trigger.getBoundingClientRect();
    menu.style.maxWidth = Math.max(0, bounds.width - 8) + "px";
    menu.showPopover();
    const x = point?.x ?? rect.right - menu.offsetWidth;
    const y = point?.y ?? rect.bottom;
    menu.style.left = Math.max(bounds.left + 4, Math.min(x, bounds.right - menu.offsetWidth - 4)) + "px";
    menu.style.top = Math.max(bounds.top + 4, Math.min(y, bounds.bottom - menu.offsetHeight - 4)) + "px";
    (canReveal ? finder : vscode).focus({ preventScroll: true });
  }
  finder.onclick = async () => {
    const current = target;
    finder.disabled = true;
    try {
      await api("/api/projects/" + encodeURIComponent(current.id) + "/reveal", { path: current.path });
      if (current === target) hide();
    } catch (e) {
      if (current === target) {
        error.textContent = e.message;
        finder.disabled = false;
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
  let trigger;
  let activeImage;
  let lightboxUrl;
  let gallery = [];
  let galleryIndex = -1;
  let zoom = 1;
  let drag;
  let videoPlayer;
  let diffView;
  let artifactDrawer;
  let fileLinksDispose;
  let comparison;
  let activePath = "";
  const ephemeralImages = new Set();
  const thumbnailUrls = new Set();
  const listeners = new AbortController();
  const { signal } = listeners;
  const fileActions = mountFileActions(root, getProject, api, signal, canReveal);

  const lightbox = documentRoot.createElement("dialog");
  lightbox.className = "pi-image-lightbox";
  lightbox.setAttribute("aria-label", "Image preview");
  const lightboxFrame = documentRoot.createElement("div");
  lightboxFrame.className = "pi-image-lightbox-frame";
  const lightboxToolbar = documentRoot.createElement("div");
  lightboxToolbar.className = "pi-image-lightbox-toolbar";
  const imageName = documentRoot.createElement("span");
  imageName.className = "pi-image-lightbox-name";
  const imagePosition = documentRoot.createElement("span");
  imagePosition.className = "pi-image-lightbox-position";
  const imageDimensions = documentRoot.createElement("span");
  imageDimensions.className = "pi-image-lightbox-dimensions";
  const previousImage = documentRoot.createElement("button");
  previousImage.type = "button";
  previousImage.className = "pi-image-lightbox-step";
  actionIcon(previousImage, "previous", "Previous image");
  const nextImage = documentRoot.createElement("button");
  nextImage.type = "button";
  nextImage.className = "pi-image-lightbox-step";
  actionIcon(nextImage, "next", "Next image");
  const zoomOut = documentRoot.createElement("button");
  zoomOut.type = "button";
  zoomOut.className = "pi-image-lightbox-zoom";
  zoomOut.title = "Zoom out";
  zoomOut.setAttribute("aria-label", "Zoom out");
  zoomOut.textContent = "−";
  const zoomFit = documentRoot.createElement("button");
  zoomFit.type = "button";
  zoomFit.className = "pi-image-lightbox-zoom";
  zoomFit.title = "Fit image to window";
  zoomFit.setAttribute("aria-label", "Fit image to window");
  zoomFit.textContent = "Fit";
  const zoomReadout = documentRoot.createElement("span");
  zoomReadout.className = "pi-image-lightbox-zoom-label";
  zoomReadout.textContent = "100%";
  const zoomActual = documentRoot.createElement("button");
  zoomActual.type = "button";
  zoomActual.className = "pi-image-lightbox-zoom";
  zoomActual.title = "View at original size";
  zoomActual.setAttribute("aria-label", "View at original size");
  zoomActual.textContent = "100%";
  const zoomIn = documentRoot.createElement("button");
  zoomIn.type = "button";
  zoomIn.className = "pi-image-lightbox-zoom";
  zoomIn.title = "Zoom in";
  zoomIn.setAttribute("aria-label", "Zoom in");
  zoomIn.textContent = "+";
  const saveImage = documentRoot.createElement("a");
  saveImage.className = "pi-image-lightbox-download";
  actionIcon(saveImage, "download", "Download image");
  saveImage.download = "image";
  const closeImage = documentRoot.createElement("button");
  closeImage.type = "button";
  closeImage.className = "pi-image-lightbox-close";
  actionIcon(closeImage, "close", "Close image preview");
  const lightboxError = documentRoot.createElement("div");
  lightboxError.className = "pi-image-lightbox-error";
  const fullImage = documentRoot.createElement("img");
  fullImage.alt = "";
  fullImage.hidden = true;
  const thumbnailStrip = documentRoot.createElement("div");
  thumbnailStrip.className = "pi-image-thumbnails";
  thumbnailStrip.hidden = true;
  lightboxToolbar.append(
    imageName,
    imagePosition,
    imageDimensions,
    previousImage,
    nextImage,
    zoomOut,
    zoomFit,
    zoomActual,
    zoomIn,
    zoomReadout,
    saveImage,
    closeImage,
  );
  lightboxFrame.append(lightboxToolbar, lightboxError, fullImage, thumbnailStrip);
  lightbox.append(lightboxFrame);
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

  function closeFilePreview() {
    request++;
    activePath = "";
    pane.hidden = true;
    surface.classList.remove("preview-open");
    videoPlayer?.dispose();
    videoPlayer = undefined;
    diffView?.dispose();
    diffView = undefined;
    disposeCodeBlocks(body);
    releaseImages(body);
    body.replaceChildren();
    download.hidden = true;
    download.removeAttribute("href");
    openWith.hidden = true;
    fileActions.hide();
    sourceToggle.hidden = true;
    compareHead.hidden = true;
    trigger?.focus();
  }

  function close() {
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
    const asSource = Boolean(options.source || (options.line && /\.html?$/i.test(path)));
    pane.hidden = false;
    surface.classList.add("preview-open");
    fileLayout.select("preview");
    heading.textContent = path.split("/").at(-1);
    heading.title = path;
    source.textContent = path;
    source.title = path;
    videoPlayer?.dispose();
    videoPlayer = undefined;
    diffView?.dispose();
    diffView = undefined;
    disposeCodeBlocks(body);
    releaseImages(body);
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
        sourceToggle.onclick = () => openProjectFile(file.path, { source: !asSource, trigger: options.trigger });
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
        const preview = documentRoot.createElement("img");
        if (file.width > 0 && file.height > 0) {
          preview.width = file.width;
          preview.height = file.height;
          preview.style.aspectRatio = `${file.width} / ${file.height}`;
        }
        preview.src = `/api/projects/${encodeURIComponent(project.id)}/image?path=${encodeURIComponent(file.path)}`;
        preview.alt = file.path.split("/").at(-1);
        preview.dataset.projectFile = file.path;
        body.append(preview);
      } else if (file.kind === "video") {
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
        renderDelimited(body, file.text, file.path.toLowerCase().endsWith(".tsv") ? "\t" : ",", lineStart, lineEnd);
      } else if (file.kind === "diff" && !lineStart) {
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
    videoPlayer?.dispose();
    body.replaceChildren();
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
    skeleton(body, 4);
    try {
      const diff = await api(`/api/projects/${encodeURIComponent(project.id)}/file?compare=head&path=${encodeURIComponent(path)}`);
      if (sequence !== request) return;
      heading.textContent = `${path.split("/").at(-1)} · HEAD`;
      body.replaceChildren();
      diffView?.dispose();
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
      !image.closest(".pi-image-lightbox, .pi-files-panel, .pi-image-compare-dialog, .pi-video-compare-dialog")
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
    onCompareImages: (items) => {
      comparison?.close?.();
      comparison = openImageCompare(root, items, getProject()?.id);
    },
    onCompareVideos: (items) => {
      comparison?.close?.();
      comparison = openVideoCompare(root, items, getProject()?.id);
    },
  });

  const fileLayout = mountFileLayout(surface, layoutKey);
  close.openFiles = () => artifactDrawer.open();
  close.openChangedFiles = () => artifactDrawer.openChanged();
  close.dispose = () => {
    close();
    fileLinksDispose?.();
    fileLayout.dispose();
    artifactDrawer?.dispose();
    comparison?.close?.();
    disposeCodeBlocks(root);
    listeners.abort();
    closeFileButton.onclick = null;
    compareHead.onclick = null;
    closeImage.onclick = null;
    lightbox.remove();
  };
  return close;
}
