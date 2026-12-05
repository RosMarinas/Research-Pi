import { imageBlob } from "./image-data.js";
import { actionIcon } from "./icons.js";

function imageSource(item, projectId) {
  const blob = item.blob || (item.element ? imageBlob(item.element) : null);
  if (blob) return { url: URL.createObjectURL(blob), owned: true };
  if (item.url) return { url: item.url, owned: false };
  if (item.src) return { url: item.src, owned: false };
  if (item.path && projectId)
    return {
      url: `/api/projects/${encodeURIComponent(projectId)}/image?path=${encodeURIComponent(item.path)}`,
      owned: false,
    };
  return null;
}

export function openImageCompare(root, items, projectId) {
  const documentRoot = root.nodeType === 9 ? root : root.ownerDocument;
  const sources = items.slice(0, 2).map((item) => imageSource(item, projectId));
  if (sources.length !== 2 || sources.some((s) => !s)) {
    for (const s of sources) if (s?.owned) URL.revokeObjectURL(s.url);
    return null;
  }
  const dialog = documentRoot.createElement("dialog");
  dialog.className = "pi-image-compare-dialog";
  const header = documentRoot.createElement("header");
  header.className = "pi-compare-toolbar";
  const title = documentRoot.createElement("strong");
  title.textContent = "Image comparison";
  const view = documentRoot.createElement("button");
  view.type = "button";
  view.className = "pi-compare-view";
  actionIcon(view, "compare", "Blend images");
  view.setAttribute("aria-pressed", "false");
  const close = documentRoot.createElement("button");
  close.type = "button";
  actionIcon(close, "close", "Close comparison");
  header.append(title, view, close);
  const stage = documentRoot.createElement("div");
  stage.className = "pi-image-compare-stage";
  const first = documentRoot.createElement("img");
  first.src = sources[0].url;
  first.alt = items[0].label || "First image";
  first.className = "pi-image-compare-first";
  const second = documentRoot.createElement("img");
  second.src = sources[1].url;
  second.alt = items[1].label || "Second image";
  second.className = "pi-image-compare-second";
  stage.append(first, second);
  const controls = documentRoot.createElement("div");
  controls.className = "pi-image-compare-controls";
  const reveal = documentRoot.createElement("input");
  reveal.type = "range";
  reveal.min = "0";
  reveal.max = "100";
  reveal.value = "50";
  reveal.setAttribute("aria-label", "Reveal second image");
  controls.append(reveal);
  dialog.append(header, stage, controls);
  (root.nodeType === 9 ? root.body : root).append(dialog);

  const modes = ["wipe", "blend", "side by side"];
  let mode = 0;
  function update() {
    const value = Number(reveal.value),
      split = mode === 2;
    stage.classList.toggle("is-side-by-side", split);
    reveal.hidden = split;
    reveal.setAttribute(
      "aria-label",
      mode === 1 ? "Second image opacity" : "Reveal second image",
    );
    second.style.clipPath =
      mode === 0 ? "inset(0 " + (100 - value) + "% 0 0)" : "none";
    second.style.opacity = mode === 1 ? String(value / 100) : "1";
    const next = (mode + 1) % modes.length;
    actionIcon(
      view,
      next === 0 ? "compare" : next === 1 ? "layers" : "◫",
      ["Wipe images", "Blend images", "Side by side"][next],
    );
    view.dataset.mode = modes[mode];
  }
  reveal.oninput = update;
  view.onclick = () => {
    mode = (mode + 1) % modes.length;
    update();
  };
  update();
  close.onclick = () => dialog.close();
  dialog.addEventListener(
    "close",
    () => {
      for (const source of sources)
        if (source.owned) URL.revokeObjectURL(source.url);
      dialog.remove();
    },
    { once: true },
  );
  dialog.showModal();
  return {
    dialog,
    close: () => {
      if (dialog.open) dialog.close();
    },
  };
}
