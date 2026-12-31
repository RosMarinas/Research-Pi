const videoPath = /\.(?:mp4|m4v|webm|mov|ogv|mkv)$/i;

export function unwrapFileUri(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.trim().match(/^file:\/\/(?:localhost)?(\/[^#\s]*)(#.*)?$/i);
  if (!match) return null;
  let pathname;
  try {
    pathname = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!pathname || pathname.includes("\0") || pathname.includes("\\")) return null;
  return { pathname, hash: match[2] || "" };
}

export function annotateRollouts(fragment, { projectId, cwd, resolvePath }) {
  if (!cwd || !projectId) {
    fragment.querySelectorAll("video,source").forEach((n) => n.remove());
    return;
  }
  const rootDir = cwd.replace(/\/$/, "");
  const byNode = new Map();
  const parseTarget = (raw) => {
    if (typeof raw !== "string" || !raw) return null;
    let pathPart;
    let hash = "";
    if (/^file:/i.test(raw.trim())) {
      const unwrapped = unwrapFileUri(raw);
      if (!unwrapped) return null;
      pathPart = unwrapped.pathname
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      hash = unwrapped.hash;
    } else {
      const hashIdx = raw.indexOf("#");
      pathPart = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
      hash = hashIdx >= 0 ? raw.slice(hashIdx) : "";
      if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(pathPart)) return null;
    }
    if (!pathPart) return null;
    const absolute = resolvePath(pathPart, cwd);
    if (!absolute || !absolute.startsWith(rootDir + "/")) return null;
    const path = absolute.slice(rootDir.length + 1);
    if (!path || !videoPath.test(path)) return null;
    const tMatch = hash.match(/^#t=(\d+(?:\.\d+)?)$/i);
    const mediaFragment = tMatch ? `#t=${tMatch[1]}` : "";
    return { path, hash, mediaFragment };
  };
  for (const a of fragment.querySelectorAll("a[href]")) {
    const parsed = parseTarget(a.getAttribute("href"));
    if (parsed) byNode.set(a, parsed.path);
  }
  for (const el of fragment.querySelectorAll("video,img")) {
    const raw =
      el.getAttribute("src") ||
      el.querySelector("source[src]")?.getAttribute("src");
    const parsed = parseTarget(raw);
    if (!parsed) {
      if (el.tagName === "VIDEO") el.remove();
      continue;
    }
    const { path, hash, mediaFragment } = parsed;
    const doc = el.ownerDocument || document;
    const card = doc.createElement("figure");
    card.className = "pi-inline-video-card";
    const video = doc.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.className = "inline-rollout";
    video.dataset.projectFile = path;
    video.src =
      "/api/projects/" +
      encodeURIComponent(projectId) +
      "/media?path=" +
      encodeURIComponent(path) +
      mediaFragment;
    const bar = doc.createElement("figcaption");
    bar.className = "pi-inline-video-bar";
    const link = doc.createElement("a");
    const encodedPath = path
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    link.href = encodedPath + hash;
    link.textContent = el.getAttribute("alt") || path.split("/").at(-1);
    bar.append(link);
    card.append(video, bar);
    el.replaceWith(card);
    byNode.set(link, path);
  }
  fragment.querySelectorAll("source").forEach((n) => n.remove());
  if (!byNode.size) return;
  const known = [...new Set(byNode.values())],
    walkerDoc = fragment.ownerDocument || document,
    walker = walkerDoc.createTreeWalker(
      fragment,
      typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4,
    ),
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
    const doc = n.ownerDocument || document;
    const f = doc.createDocumentFragment();
    let start = 0;
    for (const m of n.data.matchAll(/\btick\s*[:#]?\s*(\d+)/gi)) {
      const a = doc.createElement("a");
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
