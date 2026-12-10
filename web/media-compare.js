import { actionIcon } from "./icons.js";
import { mountSynchronizedVideos } from "./media-player.js";

function sourceFor(item, projectId) {
  const src = item.url || item.src || item.path && `/api/projects/${encodeURIComponent(projectId)}/media?path=${encodeURIComponent(item.path)}`;
  if (!src) return null;
  return {
    src,
    label: item.label || item.path?.split("/").at(-1) || "Rollout",
    time: item.videoTime,
    tick: item.videoTick,
  };
}

export function openVideoCompare(root, items, projectId) {
  const sources = items.slice(0, 2).map((item) => sourceFor(item, projectId));
  if (sources.length !== 2 || sources.some((source) => !source)) return null;
  const documentRoot = root.nodeType === 9 ? root : root.ownerDocument;
  const dialog = documentRoot.createElement("dialog");
  dialog.className = "pi-video-compare-dialog";
  const header = documentRoot.createElement("header");
  header.className = "pi-compare-toolbar";
  const title = documentRoot.createElement("strong");
  title.textContent = "Synchronized rollouts";
  const close = documentRoot.createElement("button");
  close.type = "button";
  actionIcon(close, "close", "Close comparison");
  header.append(title, close);
  const content = documentRoot.createElement("div");
  content.className = "pi-video-compare-content";
  dialog.append(header, content);
  (root.nodeType === 9 ? root.body : root).append(dialog);
  const player = mountSynchronizedVideos(content, sources);
  close.onclick = () => dialog.close();
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dialog.close();
  });
  dialog.addEventListener("close", () => {
    player.dispose();
    dialog.remove();
  }, { once: true });
  dialog.showModal();
  return { dialog, close: () => { if (dialog.open) dialog.close(); } };
}
