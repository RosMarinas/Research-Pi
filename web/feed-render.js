import { messageCopyButton } from "./clipboard.js";
import { disposeCodeBlocks } from "./code-blocks.js";
import { parseMessage } from "./drafts.js";
import { addFileChip } from "./file-links.js";
import { actionIcon, icon, iconLabel } from "./icons.js";
import { decorateResearch } from "./research-cards.js";
import { activityInfo, activitySummary } from "./tool-activity.js";
import { releaseImages, setImageData } from "./image-data.js";
import { mathCitation, renderMarkdown, restoreMathCitation } from "./render.js";
import { reconcile } from "./ui.js";

function resolveMailboxCardState(box, mailboxStates, retiredSet) {
  const messageId = box?.dataset?.messageId || "";
  const actorId = box?.dataset?.actorId || "";
  const mailType = box?.dataset?.mailType || "";
  const entry = messageId && mailboxStates ? mailboxStates[messageId] : null;
  const status = entry?.status || "";
  const reason = entry?.reason || "";
  const isRetiredActor = Boolean(actorId && retiredSet?.has(actorId));
  const isRetiredReason =
    reason === "actor_retired" || reason === "actor_retired_outbound";

  if (mailType === "ask") {
    if (status === "superseded") {
      if (isRetiredReason || isRetiredActor) {
        return { state: "retired", label: "Retired", reason: reason || "actor_retired" };
      }
      return { state: "superseded", label: "Superseded", reason };
    }
    if (status === "consumed") {
      return { state: "consumed", label: "Answered", reason };
    }
    if (isRetiredActor) {
      return { state: "retired", label: "Retired", reason: "actor_retired" };
    }
    return null;
  }
  if (status === "superseded") {
    return { state: "superseded", label: "Superseded", reason };
  }
  return null;
}

function applyMailboxCardState(box, mailboxStates, retiredSet) {
  if (!box) return;
  const resolved = resolveMailboxCardState(box, mailboxStates, retiredSet);
  const head = box.querySelector?.("summary") || box.firstElementChild || null;
  let badge = head?.querySelector?.(".mail-status") || null;

  if (!resolved) {
    if (box.dataset?.mailState) delete box.dataset.mailState;
    if (badge?.dataset?.reconciled === "1") {
      if (badge.dataset.baseStatus) {
        badge.textContent = badge.dataset.baseStatus;
        delete badge.dataset.reconciled;
        badge.title = "";
      } else {
        badge.remove?.();
      }
    }
    return;
  }

  const nextTitle = resolved.reason
    ? resolved.label + " · " + String(resolved.reason).replace(/_/g, " ")
    : resolved.label;
  if (
    box.dataset.mailState === resolved.state &&
    badge?.dataset?.reconciled === "1" &&
    badge.textContent === resolved.label &&
    badge.title === nextTitle
  ) {
    return;
  }

  box.dataset.mailState = resolved.state;
  if (!badge && head) {
    const doc = box.ownerDocument || document;
    badge = Object.assign(doc.createElement("small"), {
      className: "mail-status",
    });
    const stateEl = head.querySelector?.(".event-state");
    if (stateEl?.before) stateEl.before(badge);
    else head.append(badge);
  }
  if (badge) {
    badge.dataset.reconciled = "1";
    badge.textContent = resolved.label;
    badge.title = nextTitle;
  }
}

const rowVersionDigests = new WeakMap();

export function rowVersionKey(row) {
  if (!row || typeof row !== "object") return String(row ?? "");
  if (row.rowVersion) {
    return [row.rowVersion, row.phase, row.durationMs].join(":");
  }
  let digest = rowVersionDigests.get(row);
  if (digest === undefined) {
    digest = JSON.stringify(row);
    rowVersionDigests.set(row, digest);
  }
  return digest;
}

export function syncMailboxCardStates(feedEl, state = {}) {
  if (!feedEl) return;
  const mailboxStates = state?.mailboxStates || {};
  const retiredSet = new Set(
    Array.isArray(state?.retiredActorIds) ? state.retiredActorIds : [],
  );
  const cards = feedEl.querySelectorAll?.("details.research-event") || [];
  for (const box of cards) {
    applyMailboxCardState(box, mailboxStates, retiredSet);
  }
}

export function createFeedRenderer({
  root,
  el,
  input,
  getProject,
  getMailboxState,
  name,
  formatElapsed,
  actorLabel,
  currentActor,
  reply,
  openHistory,
  openActor,
  notice,
  setQuote,
  forkFrom,
  retryTurn,
}) {
  function nativeImage(block) {
    const img = el("img");
    img.alt = "Message image";
    if (block.sessionImage) img.dataset.sessionImage = block.sessionImage;
    img.loading = "lazy";
    if (block.data) {
      setImageData(img, block.data, block.mimeType);
    } else if (block.blobRef) {
      const p = getProject?.();
      if (p?.id) {
        img.src =
          "/api/projects/" +
          encodeURIComponent(p.id) +
          "/media-blob/" +
          encodeURIComponent(block.blobRef);
      }
    }
    return img;
  }
  function messageText(text, opts, user) {
    const { citations, text: bodyText } = parseMessage(text);
    if (citations.length) {
      const fragment = document.createDocumentFragment();
      for (const citation of citations) {
        const b = el("button", "cite");
        const preview = mathCitation(citation.text, root);
        if (preview) b.classList.add("rich");
        b.append(preview || citation.text);
        if (!preview) void restoreMathCitation(b, citation, root);
        b.onclick = () => {
          const src = root.getElementById("msg-" + citation.key);
          if (src) {
            src.scrollIntoView({
              block: "center",
              behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
                ? "instant"
                : "smooth",
            });
            src.classList.remove("flash");
            void src.offsetWidth;
            src.classList.add("flash");
          } else openHistory(citation.key);
        };
        fragment.append(b);
        if (citation.comment) {
          const comment = el("div", "rich citation-comment");
          comment.append(renderMarkdown(citation.comment, opts));
          fragment.append(comment);
        }
      }
      fragment.append(renderBody(bodyText, opts, user));
      return fragment;
    }
    return renderBody(text, opts, user);
  }
  function renderBody(text, opts, user) {
    const markers = ["Attachments (project paths)\n", "附件（项目内路径）\n"];
    let pos = -1,
      marker = "";
    if (user) {
      for (const candidate of markers) {
        const index = text.lastIndexOf(candidate);
        if (index > pos) {
          pos = index;
          marker = candidate;
        }
      }
    }
    if (pos < 0) return renderMarkdown(text, opts);
    const paths = text.slice(pos + marker.length).split("\n");
    if (
      !paths.every((p) =>
        /^tmp\/research-pi-uploads\/[0-9a-f-]{36}\/[^/]+$/.test(p),
      )
    )
      return renderMarkdown(text, opts);
    const fragment = renderMarkdown(text.slice(0, pos), opts);
    const encodedProjectId = encodeURIComponent(opts.projectId);
    for (const path of paths) {
      const filename = path.split("/").at(-1);
      const isVideo = /\.(mp4|m4v|webm|mov|ogv|mkv)$/i.test(path);
      const file = el("a", "attachment", filename);
      file.href =
        "/api/projects/" +
        encodedProjectId +
        "/download?path=" +
        encodeURIComponent(path);
      file.download = filename;
      addFileChip(file, { path, ...(isVideo ? { kind: "video" } : {}) });
      fragment.append(file, " ");
      if (!opts.embeddedImages && /\.(png|jpe?g|gif|webp)$/i.test(path)) {
        const image = el("img");
        image.loading = "lazy";
        image.alt = file.download;
        image.dataset.projectFile = path;
        image.src = "/api/projects/" + encodedProjectId + "/image?path=" + encodeURIComponent(path);
        fragment.append(image);
      } else if (isVideo) {
        const card = el("figure", "pi-inline-video-card");
        const video = el("video", "inline-rollout");
        video.controls = true;
        video.playsInline = true;
        video.preload = "metadata";
        video.dataset.projectFile = path;
        video.src =
          "/api/projects/" +
          encodedProjectId +
          "/media?path=" +
          encodeURIComponent(path);
        const bar = el("figcaption", "pi-inline-video-bar");
        const nameEl = el("span", "pi-inline-video-name", filename);
        const openLink = el("a", "pi-inline-video-open", "Open in player");
        openLink.href =
          "/api/projects/" +
          encodedProjectId +
          "/file?download=1&path=" +
          encodeURIComponent(path);
        openLink.dataset.projectFile = path;
        openLink.dataset.projectKind = "video";
        openLink.dataset.artifactLabel = filename;
        bar.append(nameEl, openLink);
        card.append(video, bar);
        fragment.append(card);
      }
    }
    return fragment;
  }
  function isActivity(row) {
    return ["tool", "thinking", "runtime"].includes(row.kind);
  }
  function activityKey(row, index) {
    return (
      row.id ||
      [
        row.kind,
        row.timestamp || index,
        row.turn,
        row.toolCallId || row.label || "",
      ].join("-")
    );
  }
  function toolTimer(row) {
    const timer = el("small", "tool-elapsed");
    const stamp = row.started ?? row.timestamp;
    const start = typeof stamp === "number" ? stamp : Date.parse(stamp);
    timer.dataset.toolStart = String(Number.isFinite(start) ? start : Date.now());
    timer.textContent = formatElapsed(Date.now() - Number(timer.dataset.toolStart));
    return timer;
  }
  function errorSummary(row) {
    const text = String(row.output || row.text || "").trim();
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return lines.find(line => /error|failed|denied|not found/i.test(line)) ||
      lines.at(-1) || (row.exitCode != null ? "Exit " + row.exitCode : "Tool failed");
  }
  function keepOpen(detail, phase, expanded) {
    detail.toggleAttribute("data-running", phase === "running");
    return expanded.has(detail.id) && !(phase === "completed" && expanded.get(detail.id));
  }
  const listRowCache = new WeakMap();
  const groupUpdaters = new WeakMap();

  function buildActivityRow(row, index, expanded, detailId) {
    const info = activityInfo(row);
    const detail = el("details", "activity-row");
    detail.id = detailId;
    const summary = el("summary", "activity-line");
    if ((row.tool || row.label) === "watch_run" && info.extra) summary.classList.add("watch-line");
    const mark = el(
      "span",
      "activity-mark",
      { running: "", completed: "✓", failed: "!", unconfirmed: "·" }[
        info.phase
      ] ?? "·",
    );
    mark.dataset.phase = info.phase;
    mark.title =
      {
        running: "Running",
        completed: "Completed",
        failed: "Failed",
        unconfirmed: "No result yet",
      }[info.phase] || "Recorded";
    summary.append(
      mark,
      el("span", "activity-verb", info.verb),
      el("span", "activity-object", info.object),
      el("small", "activity-meta", info.extra),
    );
    if (info.phase === "running") summary.append(toolTimer(row));
    if (info.phase === "failed") {
      detail.dataset.error = "";
      const error = el("span", "tool-failure", errorSummary(row));
      error.title = error.textContent;
      summary.querySelector(".activity-object").after(error);
    }
    if (row.resultId && row.resultId !== row.id)
      summary.id = "msg-" + row.resultId;
    const path =
      row.args?.path || row.args?.filePath || row.args?.file_path;
    if (path && ["edit", "write", "read"].includes(row.tool || row.label)) {
      const file = el("a", "activity-object", info.object);
      file.href =
        "/api/projects/" +
        getProject().id +
        "/file?download=1&path=" +
        encodeURIComponent(path);
      addFileChip(file, { path, inline: true });
      summary.querySelector(".activity-object").replaceWith(file);
    }
    summary.title = [info.verb, info.object, info.extra, mark.title]
      .filter(Boolean)
      .join(" · ");
    detail.append(summary);
    fillOnOpen(detail, keepOpen(detail, info.phase, expanded), () => {
      if (row.args?.action === "resume" && row.args.followUp) {
        if (row.args.jobId) detail.append(el("small", "tool-meta", row.args.jobId));
        detail.append(el("pre", "body tool-output", row.args.followUp));
      }
      const command = row.command || row.args?.command;
      if (command)
        detail.append(el("code", "tool-command", "$ " + command));
      const stats = [
        row.exitCode != null ? "Exit code " + row.exitCode : "",
        row.durationMs != null ? row.durationMs + " ms" : "",
      ].filter(Boolean);
      if (stats.length)
        detail.append(el("small", "tool-meta", stats.join(" · ")));
      const outputText = row.diff || row.output || row.text || "";
      const output = el("pre", "body tool-output", outputText);
      if (row.diff) {
        output.replaceChildren();
        for (const line of row.diff.split("\n"))
          output.append(
            el(
              "span",
              line.startsWith("+")
                ? "diff-add"
                : line.startsWith("-")
                  ? "diff-del"
                  : "",
              "" + line + "\n",
            ),
          );
      }
      if (row.hits?.length) {
        for (const hit of row.hits)
          detail.append(
            el(
              "p",
              "memory-snippet",
              [hit.id, hit.text].filter(Boolean).join(" · "),
            ),
          );
        const raw = el("details", "activity-raw");
        raw.append(el("summary", "", "Raw output"), output);
        detail.append(raw);
      } else if (outputText) detail.append(output);
      if (
        outputText.split("\n").length > 12 || outputText.length > 1200
      ) {
        const more = actionIcon(
          el("button", "tool-expand"),
          "expand",
          "Expand output",
        );
        output.classList.add("clipped");
        more.onclick = () => {
          const clipped = output.classList.toggle("clipped");
          actionIcon(
            more,
            clipped ? "expand" : "collapse",
            clipped ? "Expand output" : "Collapse output",
          );
        };
        detail.append(more);
      }
      if (row.isError) appendImages(detail, row.blocks);
    });
    return detail;
  }

  function buildRowImages(row) {
    if (row.isError || !row.blocks?.length) return [];
    const imgs = [];
    for (const block of row.blocks) {
      if (block.type === "image") imgs.push(nativeImage(block));
    }
    if (imgs.length <= 1) return imgs;
    const grid = el("div", "native-image-grid");
    grid.append(...imgs);
    return [grid];
  }

  function reconcileActivityList(list, rows, offset, expanded) {
    const prevCache = listRowCache.get(list) || new Map();
    const nextCache = new Map();
    const nextNodes = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const baseId = "msg-" + activityKey(row, offset + i);
      const cacheKey = nextCache.has(baseId) ? baseId + ":" + i : baseId;
      const version = rowVersionKey(row);
      const cached = prevCache.get(cacheKey);
      let entry;
      if (cached && cached.version === version) {
        entry = cached;
      } else {
        if (cached) {
          disposeCodeBlocks(cached.detail);
          releaseImages(cached.detail);
          for (const imgNode of cached.images) releaseImages(imgNode);
        }
        entry = {
          version,
          detail: buildActivityRow(row, offset + i, expanded, baseId),
          images: buildRowImages(row),
        };
      }
      nextCache.set(cacheKey, entry);
      nextNodes.push(entry.detail, ...entry.images);
    }
    for (const [id, old] of prevCache) {
      if (!nextCache.has(id)) {
        disposeCodeBlocks(old.detail);
        releaseImages(old.detail);
        for (const imgNode of old.images) releaseImages(imgNode);
      }
    }
    reconcile(list, nextNodes);
    listRowCache.set(list, nextCache);
  }

  function buildGroupSummary(rows) {
    const { label, phase, running, failure, count } = activitySummary(rows);
    const summary = el("summary", "activity-group-label");
    const mark = el("span", "activity-mark", { completed: "✓", failed: "!" }[phase] || "");
    mark.dataset.phase = phase;
    if (phase === "mixed") icon(mark, "layers");
    summary.append(mark, el("span", "activity-object", label));
    if (count) summary.append(el("small", "activity-count", count));
    if (running) summary.append(toolTimer(running));
    else if (rows.every(row => Number.isFinite(row.durationMs))) {
      const total = rows.reduce((sum, row) => sum + row.durationMs, 0);
      const duration = el("small", "activity-meta", (total / 1000).toFixed(1) + "s");
      duration.title = "Combined tool time";
      summary.append(duration);
    }
    if (failure) summary.append(el("span", "tool-failure", errorSummary(failure)));
    return { summary, phase, failure };
  }

  function activityList(rows, offset, expanded, existingNode) {
    if (rows.length === 1) {
      const list = existingNode?.classList.contains("activity-list")
        ? existingNode
        : el("div", "activity-list");
      reconcileActivityList(list, rows, offset, expanded);
      return list;
    }
    const { summary, phase, failure } = buildGroupSummary(rows);
    const reuse = Boolean(existingNode?.classList.contains("activity-group"));
    const group = reuse ? existingNode : el("details", "activity-group");
    group.id = "group-" + activityKey(rows[0], offset);
    if (failure) group.dataset.error = "";
    else delete group.dataset.error;
    if (reuse) {
      const oldSummary = group.querySelector(":scope > summary");
      if (oldSummary) oldSummary.replaceWith(summary);
      else group.prepend(summary);
    } else {
      group.append(summary);
      group.addEventListener("toggle", () => {
        if (group.open) groupUpdaters.get(group)?.();
      });
    }
    const syncChildren = (exp) => {
      let list = group.querySelector(":scope > .activity-list");
      if (!list) {
        list = el("div", "activity-list");
        group.append(list);
      }
      reconcileActivityList(list, rows, offset, exp);
    };
    groupUpdaters.set(group, () => syncChildren(new Map()));
    const shouldOpen = keepOpen(group, phase, expanded);
    if (group.open !== shouldOpen) group.open = shouldOpen;
    if (group.open) syncChildren(expanded);
    return group;
  }
  function fillOnOpen(detail, open, fill) {
    detail.open = open;
    if (open) fill();
    else
      detail.addEventListener("toggle", function populate() {
        if (!detail.open) return;
        detail.removeEventListener("toggle", populate);
        fill();
      });
  }
  function groupImages(container) {
    let previous, grid;
    for (const child of [...container.children]) {
      if (child.tagName !== "IMG") {
        previous = grid = null;
        continue;
      }
      if (grid) grid.append(child);
      else if (previous) {
        grid = el("div", "native-image-grid");
        previous.before(grid);
        grid.append(previous, child);
      }
      previous = child;
    }
  }
  function appendImages(container, blocks = []) {
    for (const block of blocks)
      if (block.type === "image") container.append(nativeImage(block));
    groupImages(container);
  }
  const intentName = {ask: "Question", reply: "Reply", steer: "Steer", notify: "Message", result: "Result"};
  function routeLabel(id) {
    if (id === "research-leader") return "Leader";
    if (id === "user") return "You";
    return (actorLabel?.(id) || id || "").replace(/^(pi|codex|antigravity) · /i, "");
  }
  function paintRoute(node) {
    const actors = [node.dataset.from, node.dataset.to].filter(Boolean);
    node.textContent = actors.map(id => id === currentActor?.() && id !== "leader" ? "This agent" : routeLabel(id)).join(" → ");
    node.title = actors.map(routeLabel).join(" → ");
  }
  function routeNode(from, to) {
    const node = el("span", "mail-route");
    node.dataset.from = from || "";
    node.dataset.to = to || "";
    paintRoute(node);
    return node;
  }
  function refreshRoutes() {
    root.querySelectorAll(".mail-route[data-from]").forEach(paintRoute);
  }
  const clock = new Intl.DateTimeFormat(undefined, {hour: "2-digit", minute: "2-digit", hourCycle: "h23"});
  function messageArticle(m, key, expanded) {
    if (m.event) {
      const card = m.event, box = el("details", "research-event");
      box.id = "msg-" + key;
      const head = el("summary");
      box.dataset.kind = card.kind;
      if (card.kind === "frontier") box.open = true;
      const messageId =
        card.messageId ||
        m.messageId ||
        m.mail?.messageId ||
        (card.key?.startsWith("mail:") ? card.key.slice(5) : "");
      const actorId = card.actorId || m.actorId || card.from || m.mail?.from || "";
      const mailType = card.messageType || m.mail?.type || "";
      if (messageId) box.dataset.messageId = messageId;
      if (actorId) box.dataset.actorId = actorId;
      if (mailType) box.dataset.mailType = mailType;
      const title = el("span", "event-title");
      const routed = card.from || card.to;
      const badge = card.kind === "dispatch" || card.kind === "message";
      if (badge || routed) {
        const purpose = el("strong", "mail-purpose", intentName[card.messageType] || card.label);
        if (badge) iconLabel(purpose, card.kind, purpose.textContent);
        const route = routed ? routeNode(card.from, card.to) : el("span", "mail-route", card.title);
        title.append(purpose, " ", route);
        box.dataset.communication = "";
      } else {
        title.textContent = [card.label, card.title].filter(Boolean).join(" · ");
        if (card.kind === "result" || card.kind === "analysis") box.dataset.communication = "";
      }
      title.title = title.textContent;
      const excerpt = el("span", "event-excerpt", card.summary);
      const stamp = m.timestamp ? new Date(m.timestamp) : null;
      if (box.hasAttribute("data-communication")) {
        box.communicationText = card.body;
        if (stamp && Number.isFinite(stamp.getTime())) {
          const time = el("time", "event-time", clock.format(stamp));
          time.dateTime = stamp.toISOString();
          time.title = stamp.toLocaleString();
          head.append(time);
        }
      } else {
        const symbol = el("span", "event-icon");
        icon(symbol, "pulse");
        head.append(symbol);
      }
      head.append(title);
      if (card.receipt) box.dataset.receipt = "";
      else head.append(excerpt);
      if (card.status) {
        const statusBadge = el("small", "mail-status", card.status);
        statusBadge.dataset.baseStatus = card.status;
        head.append(statusBadge);
      }
      if (m.phase === "running" || m.isError)
        head.append(el("small", "event-state", m.isError ? "Failed" : "Running"));
      if (m.phase === "running") head.querySelector(".event-state")?.append(toolTimer(m));
      if (m.isError) {
        excerpt.classList.add("tool-failure");
        excerpt.textContent = errorSummary(m);
      }
      box.append(head);
      const mailboxState = getMailboxState?.();
      if (mailboxState) {
        applyMailboxCardState(
          box,
          mailboxState.mailboxStates || {},
          new Set(
            Array.isArray(mailboxState.retiredActorIds)
              ? mailboxState.retiredActorIds
              : [],
          ),
        );
      }
      box.toggleAttribute("data-running", m.phase === "running");
      fillOnOpen(box, card.kind === "frontier" || expanded.has(box.id), () => {
        const body = el("div", "body rich event-detail"), project = getProject();
        body.dataset.key = key;
        body.append(messageText(card.body || card.summary, {root, projectId:project.id, cwd:project.cwd}, false));
        appendImages(body, m.blocks);
        if (m.isError && m.text && !card.body.includes(m.text)) body.append(el("p", "turn-error", m.text));
        decorateResearch(body);
        const actions = el("div", "event-actions");
        const cite = actionIcon(el("button"), "cite", "Cite");
        cite.onclick = () => setQuote({key, text:card.body || card.summary});
        actions.append(messageCopyButton(() => card.body || card.summary), cite);
        const current = currentActor?.() === "leader" ? "research-leader" : currentActor?.();
        const peer = m.eventActor || (card.from === current ? card.to : card.from);
        if (peer && peer !== "user" && peer !== current && (peer === "research-leader" || actorLabel?.(peer))) {
          const open = el("button", "mail-action", "Open " + routeLabel(peer));
          open.onclick = () => openActor(peer);
          actions.append(open);
        }
        if (card.messageType === "ask" && card.from === current && card.to === "user" &&
            ["queued", "delivered"].includes(card.status) && !box.dataset.mailState) {
          const answer = el("button", "mail-action", "Reply to agent");
          answer.onclick = reply;
          actions.append(answer);
        }
        box.append(body, actions);
      });
      return box;
    }
    const article = el("article", m.kind === "user" ? "mine" : "");
    article.id = "msg-" + key;
    if (m.isError || m.kind === "error") {
      article.append(
        el(
          "div",
          "turn-error",
          (m.tool || m.label || "Error") + " · " + (m.text || "Execution failed"),
        ),
      );
      for (const block of m.blocks || []) {
        if (block.type === "image") article.append(nativeImage(block));
      }
      const errorText = article.querySelector(".turn-error").textContent;
      const errActions = el("div", "error-actions");
      if (retryTurn) {
        const retry = actionIcon(el("button", "message-retry ui-btn ui-btn-sm"), "refresh", "Retry");
        retry.type = "button";
        retry.append(document.createTextNode("Retry"));
        retry.onclick = () => retryTurn();
        errActions.append(retry);
      }
      errActions.append(messageCopyButton(() => errorText));
      article.append(errActions);
      return article;
    }
    {
      const original = m.text || "";
      const copyText =
        original ||
        (m.blocks || [])
          .filter((b) => b.type !== "image" && b.text)
          .map((b) => b.text)
          .join("\n\n");
      const project = getProject();
      const opts = { root, projectId: project.id, cwd: project.cwd, embeddedImages:m.blocks?.some(b => b.type === "image") };
      if (m.mail?.from === "user") {
        article.dataset.communication = "";
        const receipt = el("div", "who");
        receipt.append(el("strong", "mail-purpose", intentName[m.mail.type] || "Message"),
          routeNode(m.mail.from, m.mail.to), el("small", "mail-status", m.mail.status || m.label));
        article.append(receipt);
      } else if (m.kind !== "user" || m.label) {
        const who = el("div", "who");
        const label = (m.label || name()).replace(/^(pi|codex|antigravity) · /i, "");
        const mark = m.kind === "assistant" ? root.querySelector?.(".agent-mark") : null;
        if (mark) who.append(mark.cloneNode(true));
        who.append(el("span", "author", label));
        const stamp = new Date(m.timestamp);
        if (m.timestamp && Number.isFinite(stamp.getTime())) {
          const time = el("time", "", clock.format(stamp));
          time.dateTime = stamp.toISOString();
          time.title = stamp.toLocaleString();
          who.append(time);
        }
        article.append(who);
      }
      const body = el("div", "body rich");
      body.dataset.key = key;
      if (m.blocks?.some((b) => b.type === "image")) {
        for (const block of m.blocks) {
          if (block.type === "image") body.append(nativeImage(block));
          else
            body.append(
              messageText(
                block.text || "",
                opts,
                m.kind === "user",
              ),
            );
        }
      } else
        body.append(
          messageText(original, opts, m.kind === "user"),
        );
      for (const table of body.querySelectorAll("table")) {
        const wrap = table.closest(".pi-table-wrap");
        if (wrap) {
          wrap.tabIndex = 0;
          wrap.ariaLabel = "Table";
        }
      }
      groupImages(body);
      if (m.kind !== "user") decorateResearch(body);
      article.append(body);
      if (m.error) {
        const errWrap = el("div", "turn-error-wrap");
        errWrap.append(el("div", "turn-error", m.error));
        if (retryTurn) {
          const retry = actionIcon(el("button", "message-retry ui-btn ui-btn-sm"), "refresh", "Retry");
          retry.type = "button";
          retry.append(document.createTextNode("Retry"));
          retry.onclick = () => retryTurn();
          errWrap.append(retry);
        }
        article.append(errWrap);
      }
      if (original) {
        const ref = actionIcon(el("button"), "cite", "Cite reply");
        ref.onclick = () => setQuote({ key, text: original });
        const actions = el("div", "message-actions");
        const edit = actionIcon(el("button"), "edit", "Edit in composer");
        edit.onclick = () => {
          input.setRangeText(
            original,
            input.selectionStart,
            input.selectionEnd,
            "end",
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
        };
        actions.append(ref, edit);
        if (m.kind === "user" && m.id && currentActor?.() === "leader" && forkFrom) {
          const fork = actionIcon(el("button"), "fork", "Fork from here");
          fork.onclick = () => forkFrom(m.id);
          actions.append(fork);
        }
        actions.append(messageCopyButton(() => original));
        (article.querySelector(":scope > .who") || article).append(actions);
        if (m.timestamp) article.title = new Date(m.timestamp).toLocaleString();
      }
      if (m.kind !== "user" && m.mail?.from !== "user" && copyText.trim()) {
        const replyActions = el("div", "reply-actions");
        replyActions.setAttribute("role", "toolbar");
        replyActions.setAttribute("aria-label", "Response actions");
        replyActions.append(
          messageCopyButton(() => copyText, {
            labeled: true,
            title: "Copy Markdown response",
          }),
        );
        if (setQuote) {
          const quoteBtn = el("button", "reply-action-btn");
          quoteBtn.type = "button";
          quoteBtn.title = "Quote in reply";
          quoteBtn.setAttribute("aria-label", "Quote in reply");
          const quoteGlyph = el("span");
          icon(quoteGlyph, "cite");
          quoteBtn.append(quoteGlyph, el("span", "", "Quote"));
          quoteBtn.onclick = () => setQuote({ key, text: copyText });
          replyActions.append(quoteBtn);
        }
        article.append(replyActions);
      }
    }
    return article;
  }
  return { messageText, activityKey, isActivity, activityList, messageArticle, refreshRoutes };
}
