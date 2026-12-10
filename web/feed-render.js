import { messageCopyButton } from "./clipboard.js";
import { parseMessage } from "./drafts.js";
import { addFileChip } from "./file-links.js";
import { actionIcon } from "./icons.js";
import { decorateResearch } from "./research-cards.js";
import { activityInfo, activitySummary } from "./tool-activity.js";
import { setImageData } from "./image-data.js";
import { renderMarkdown } from "./render.js";
export function createFeedRenderer({
  root,
  el,
  input,
  getProject,
  name,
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
    setImageData(img, block.data, block.mimeType);
    return img;
  }
  function messageText(text, opts, user) {
    const { citations, text: bodyText } = parseMessage(text);
    if (citations.length) {
      const fragment = document.createDocumentFragment();
      for (const citation of citations) {
        const b = el("button", "cite", "↳ " + citation.text);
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
    for (const path of paths) {
      const file = el("a", "attachment", path.split("/").at(-1));
      file.href =
        "/api/projects/" +
        opts.projectId +
        "/download?path=" +
        encodeURIComponent(path);
      file.download = path.split("/").at(-1);
      addFileChip(file, { path });
      fragment.append(file, " ");
      if (!opts.embeddedImages && /\.(png|jpe?g|gif|webp)$/i.test(path)) {
        const image = el("img");
        image.loading = "lazy";
        image.alt = file.download;
        image.dataset.projectFile = path;
        image.src = "/api/projects/" + opts.projectId + "/image?path=" + encodeURIComponent(path);
        fragment.append(image);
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
  function activityList(rows, offset, expanded) {
    function buildList() {
      const list = el("div", "activity-list");
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const info = activityInfo(row);
        const detail = el("details", "activity-row");
        detail.id = "msg-" + activityKey(row, offset + i);
        const summary = el("summary", "activity-line");
        const mark = el(
          "span",
          "activity-mark",
          { running: "", completed: "✓", failed: "!", unconfirmed: "·" }[
            info.phase
          ] || "·",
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
        list.append(detail);
        fillOnOpen(detail, expanded.has(detail.id), () => {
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
        if (!row.isError) appendImages(list, row.blocks);
      }
      return list;
    }
    if (rows.length === 1) return buildList();
    const group = el("details", "activity-group");
    group.id = "group-" + activityKey(rows[0], offset);
    if (rows.some((r) => r.isError)) group.dataset.error = "";
    const summary = el(
      "summary",
      "activity-group-label",
      activitySummary(rows),
    );
    const running = rows.some((r) => r.phase === "running");
    const phase = running ? "running"
      : rows.some((r) => r.isError) ? "failed"
      : rows.every((r) => r.kind === "tool" && r.phase !== "unconfirmed") ? "completed"
      : "recorded";
    const mark = el("span", "activity-mark", { completed: "✓", failed: "!" }[phase] || "");
    mark.dataset.phase = phase;
    summary.prepend(mark);
    group.append(summary);
    fillOnOpen(group, expanded.has(group.id), () => group.append(buildList()));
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
    root.querySelectorAll(".mail-route").forEach(paintRoute);
  }
  const clock = new Intl.DateTimeFormat(undefined, {hour: "2-digit", minute: "2-digit", hourCycle: "h23"});
  function messageArticle(m, key, expanded) {
    if (m.event) {
      const card = m.event, box = el("details", "research-event");
      box.id = "msg-" + key;
      const head = el("summary");
      const symbol = {experiment:"◇", analysis:"⇢", dispatch:"↗", message:"↔", result:"↩"}[card.kind];
      const title = el("span", "event-title", [card.label, card.title].filter(Boolean).join(" · "));
      if (card.from || card.to) {
        title.replaceChildren(el("strong", "mail-purpose", intentName[card.messageType] || card.label), routeNode(card.from, card.to));
        box.dataset.communication = "";
      } else if (["dispatch", "message", "result", "analysis"].includes(card.kind)) box.dataset.communication = "";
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
      } else head.append(el("span", "event-icon", symbol));
      head.append(title, excerpt);
      if (card.status) head.append(el("small", "mail-status", card.status));
      if (m.phase === "running" || m.isError)
        head.append(el("small", "event-state", m.isError ? "Failed" : "Running"));
      box.append(head);
      fillOnOpen(box, expanded.has(box.id), () => {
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
            ["queued", "delivered"].includes(card.status)) {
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
      const project = getProject();
      const opts = { root, projectId: project.id, cwd: project.cwd, embeddedImages:m.blocks?.some(b => b.type === "image") };
      if (m.mail?.from === "user") {
        article.dataset.communication = "";
        const receipt = el("div", "who");
        receipt.append(el("strong", "mail-purpose", intentName[m.mail.type] || "Message"),
          routeNode(m.mail.from, m.mail.to), el("small", "mail-status", m.mail.status || m.label));
        article.append(receipt);
      } else if (m.kind !== "user" || m.label)
        article.append(el("div", "who", m.label || name()));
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
    }
    return article;
  }
  return { messageText, activityKey, isActivity, activityList, messageArticle, refreshRoutes };
}
