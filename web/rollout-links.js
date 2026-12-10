const videoPath = /\.(?:mp4|m4v|webm|mov)$/i;
export function annotateRollouts(fragment, { projectId, cwd, resolvePath }) {
  if (!cwd || !projectId) {
    fragment.querySelectorAll("video,source").forEach((n) => n.remove());
    return;
  }
  const byNode = new Map();
  const normalize = (raw) => {
    const path = raw?.split("#")[0];
    if (
      !path ||
      /^(?:[a-z][\w+.-]*:|\/\/)/i.test(path) ||
      !videoPath.test(path)
    )
      return null;
    const absolute = resolvePath(path, cwd);
    return absolute ? absolute.slice(cwd.replace(/\/$/, "").length + 1) : null;
  };
  for (const a of fragment.querySelectorAll("a[href]")) {
    const path = normalize(a.getAttribute("href"));
    if (path) byNode.set(a, path);
  }
  for (const el of fragment.querySelectorAll("video,img")) {
    const raw =
      el.getAttribute("src") ||
      el.querySelector("source[src]")?.getAttribute("src");
    const path = normalize(raw);
    if (!path) {
      if (el.tagName === "VIDEO") el.remove();
      continue;
    }
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "none";
    video.className = "inline-rollout";
    video.src =
      "/api/projects/" +
      encodeURIComponent(projectId) +
      "/media?path=" +
      encodeURIComponent(path);
    const link = document.createElement("a");
    link.href = path;
    link.textContent = el.getAttribute("alt") || path.split("/").at(-1);
    el.replaceWith(video, link);
    byNode.set(link, path);
  }
  fragment.querySelectorAll("source").forEach((n) => n.remove());
  if (!byNode.size) return;
  const known = [...new Set(byNode.values())],
    walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT),
    nodes = [];
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (
      /\btick\s*[:#]?\s*\d+/i.test(n.data) &&
      !n.parentElement?.closest("a,pre,button,svg,math")
    )
      nodes.push(n);
  }
  for (const n of nodes) {
    const scope = n.parentElement?.closest("li,p,tr");
    const local = scope
      ? [
          ...new Set(
            [...byNode].filter(([a]) => scope.contains(a)).map(([, v]) => v),
          ),
        ]
      : [];
    const path =
      local.length === 1 ? local[0] : known.length === 1 ? known[0] : null;
    if (!path) continue;
    const f = document.createDocumentFragment();
    let start = 0;
    for (const m of n.data.matchAll(/\btick\s*[:#]?\s*(\d+)/gi)) {
      const a = document.createElement("a");
      a.href = path + "#tick=" + m[1];
      a.textContent = m[0];
      a.dataset.videoLabel = n.data
        .slice(m.index + m[0].length)
        .trim()
        .split(/[。；;，,\n]/)[0]
        .slice(0, 64);
      f.append(n.data.slice(start, m.index), a);
      start = m.index + m[0].length;
    }
    f.append(n.data.slice(start));
    n.replaceWith(f);
  }
}
