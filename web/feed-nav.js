import { actionIcon, iconLabel } from "./icons.js";
import { openPaneDialog } from "./pane-dialog.js";
import { element } from "./ui.js";

export function mountFeedNav(scroll, feed, signal, onResize) {
  const nav = document.createElement("nav");
  nav.className = "feed-nav";
  nav.ariaLabel = "Conversation navigation";
  scroll.after(nav);
  const turnsButton = element("button", "", "turn-index-button");
  turnsButton.hidden = true;
  turnsButton.setAttribute("aria-haspopup", "dialog");
  const mailButton = element("button", "", "turn-index-button");
  mailButton.hidden = true;
  mailButton.setAttribute("aria-haspopup", "dialog");
  const indexes = scroll.parentElement.querySelector(".feed-indexes");
  indexes.prepend(turnsButton, mailButton);
  const dialog = element("dialog", "", "turn-index-dialog");
  dialog.setAttribute("aria-label", "Conversation turns");
  const header = element("header");
  const close = actionIcon(element("button", "", "close"), "close", "Close conversation turns");
  close.type = "button";
  close.onclick = () => dialog.close();
  header.append(element("strong", "Conversation turns"), close);
  const turnList = element("div", "", "turn-index-list");
  const search = element("input");
  search.type = "search";
  const empty = element("p", "No matches", "index-empty");
  empty.hidden = true;
  dialog.append(header, search, turnList, empty);
  let records = [];
  function filter() {
    const query = search.value.trim().toLocaleLowerCase();
    let visible = 0;
    for (const {button, text} of records) {
      button.hidden = !text.includes(query);
      if (!button.hidden) visible++;
    }
    empty.hidden = visible > 0;
  }
  search.oninput = filter;
  dialog.addEventListener("close", () => { records = []; turnList.replaceChildren(); });
  scroll.closest(".tile-client").append(dialog);
  function openIndex(mail) {
    const heading = mail ? "Communications" : "Conversation turns";
    header.querySelector("strong").textContent = heading;
    dialog.setAttribute("aria-label", heading);
    const turns = [...feed.querySelectorAll(mail ? ":scope > [data-communication]" : ":scope > article.mine")];
    search.value = "";
    search.placeholder = mail ? "Search communications" : "Search turns";
    search.setAttribute("aria-label", search.placeholder);
    records = [];
    turnList.replaceChildren(...turns.map((turn, i) => {
      const text = (mail && (turn.querySelector(".event-excerpt")?.textContent || turn.communicationText)) ||
        turn.querySelector(".body")?.textContent.trim() || "User message";
      const button = element("button");
      button.dataset.turn = turn.id;
      const preview = element("span", text.slice(0, 220));
      if (mail) {
        const label = turn.querySelector(".event-title")?.cloneNode(true) ||
          element("b", turn.querySelector(".who")?.innerText);
        label.className = "mail-index-route";
        if (turn.dataset.kind) label.dataset.kind = turn.dataset.kind;
        preview.prepend(label);
      }
      button.append(element("small", String(i + 1)), preview);
      const fullRoute = turn.querySelector(".mail-route")?.title || "";
      records.push({button, text: [preview.textContent, fullRoute, turn.communicationText || text].join(" ").toLocaleLowerCase()});
      button.onclick = () => {
        dialog.close();
        const target = feed.getRootNode().getElementById(turn.id);
        if (mail && target?.tagName === "DETAILS") target.open = true;
        target?.scrollIntoView({block: "start"});
      };
      return button;
    }));
    filter();
    openPaneDialog(dialog);
    search.focus();
  }
  turnsButton.onclick = () => openIndex(false);
  mailButton.onclick = () => openIndex(true);
  let frame = 0,
    timer = 0,
    timerDelay = 0,
    lastNavTop = null,
    lastNavHeight = null;
  const itemTypes = new WeakMap();
  const markerNodes = new Map();
  const labels = {
    user: "User message",
    error: "Error",
    artifact: "Artifact",
  };

  function classify(item) {
    if (item.id === "stream") return "";
    if (itemTypes.has(item)) return itemTypes.get(item);
    const type = item.classList.contains("mine")
      ? "user"
      : item.matches(".turn-error,[data-error]") ||
          (!item.classList.contains("activity-group") && item.querySelector(".turn-error,[data-phase=failed]"))
        ? "error"
        : item.querySelector("a[data-project-file],img,video,.attachment")
          ? "artifact"
          : "";
    itemTypes.set(item, type);
    return type;
  }

  function isInsideStream(node) {
    const target = node?.nodeType === 1 ? node : node?.parentElement;
    return Boolean(target?.closest?.("#stream"));
  }

  function isStreaming() {
    const streamEl = feed.getRootNode?.()?.getElementById?.("stream");
    return Boolean(streamEl && feed.contains(streamEl));
  }

  function paint() {
    frame = 0;
    // Phase 1: perform all geometry reads before any style or DOM writes.
    const height = scroll.scrollHeight,
      clientHeight = scroll.clientHeight,
      scrollTop = scroll.scrollTop,
      feedTop = feed.offsetTop,
      feedParent = feed.offsetParent,
      sameOffsetParent = scroll.offsetParent === scroll.parentElement;
    let navTopPx,
      rectTop = 0,
      hasRectTop = false;
    if (sameOffsetParent) {
      navTopPx = scroll.offsetTop;
    } else {
      const rect = scroll.getBoundingClientRect(),
        host = scroll.parentElement.getBoundingClientRect();
      navTopPx = rect.top - host.top;
      rectTop = rect.top;
      hasRectTop = true;
    }
    const showNav = height > clientHeight + 32;
    let mailCount = 0;
    let turnsCount = 0;
    const marks = [];
    for (const item of feed.children) {
      if (item.hasAttribute("data-communication")) mailCount++;
      if (item.tagName === "ARTICLE" && item.classList.contains("mine")) turnsCount++;
      if (!showNav) continue;
      const type = classify(item);
      if (!type) continue;
      let offsetY;
      if (item.offsetParent === feedParent) {
        offsetY = item.offsetTop - feedTop;
      } else {
        if (!hasRectTop) {
          rectTop = scroll.getBoundingClientRect().top;
          hasRectTop = true;
        }
        offsetY = item.getBoundingClientRect().top - rectTop + scrollTop;
      }
      const raw = Math.min(99, Math.max(0, (100 * offsetY) / height));
      const quantized = Math.round(raw * 2) / 2; // 0.5% steps
      marks.push([item.id, quantized, type]);
    }

    // Phase 2: apply all style and DOM writes.
    if (lastNavTop !== navTopPx) {
      lastNavTop = navTopPx;
      nav.style.top = navTopPx + "px";
    }
    if (lastNavHeight !== clientHeight) {
      lastNavHeight = clientHeight;
      nav.style.height = clientHeight + "px";
    }
    mailButton.hidden = !mailCount;
    const mailLabel = mailCount + (mailCount === 1 ? " message" : " messages");
    if (mailButton.textContent !== mailLabel) iconLabel(mailButton, "message", mailLabel);
    turnsButton.hidden = turnsCount < 2;
    const label = turnsCount + " turns";
    if (turnsButton.textContent !== label) iconLabel(turnsButton, "turns", label);
    if (!showNav || !marks.length) {
      nav.hidden = true;
      return;
    }
    nav.hidden = false;
    const seen = new Set();
    const ordered = [];
    for (let i = 0; i < marks.length; i++) {
      const [id, y, type] = marks[i];
      let key = id || "__anon:" + i;
      while (seen.has(key)) key += "~";
      seen.add(key);
      let entry = markerNodes.get(key);
      if (!entry) {
        const b = document.createElement("button");
        b.title = b.ariaLabel = labels[type] || type;
        b.dataset.type = type;
        b.dataset.target = id;
        b.style.top = y + "%";
        b.onclick = () =>
          feed
            .getRootNode()
            .getElementById(b.dataset.target)
            ?.scrollIntoView({ block: "center" });
        entry = { button: b, top: y, type };
        markerNodes.set(key, entry);
      } else {
        if (entry.type !== type) {
          entry.type = type;
          entry.button.dataset.type = type;
          entry.button.title = entry.button.ariaLabel = labels[type] || type;
        }
        if (entry.top !== y) {
          entry.top = y;
          entry.button.style.top = y + "%";
        }
        if (entry.button.dataset.target !== id) entry.button.dataset.target = id;
      }
      ordered.push(entry);
    }
    for (const [key, entry] of markerNodes) {
      if (!seen.has(key)) {
        entry.button.remove();
        markerNodes.delete(key);
      }
    }
    let cursor = nav.firstChild;
    for (const entry of ordered) {
      if (entry.button === cursor) {
        cursor = cursor.nextSibling;
      } else {
        nav.insertBefore(entry.button, cursor);
      }
    }
  }
  const schedule = (delay = 180) => {
    if (frame) return;
    if (timer) {
      if (delay >= timerDelay) return;
      clearTimeout(timer);
    }
    timerDelay = delay;
    timer = setTimeout(() => {
      timer = 0;
      timerDelay = 0;
      frame = requestAnimationFrame(paint);
    }, delay);
  };
  const files = new MutationObserver((mutations) => {
    let relevant = false;
    for (const m of mutations) {
      if (isInsideStream(m.target)) continue;
      if (m.type === "childList") {
        if (m.target === feed) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && n.id !== "stream") {
              itemTypes.delete(n);
              relevant = true;
            }
          }
          for (const n of m.removedNodes) {
            if (n.nodeType === 1 && n.id !== "stream") relevant = true;
          }
        } else {
          const item = m.target.closest?.("#feed > *");
          if (item && item.id !== "stream") {
            itemTypes.delete(item);
            relevant = true;
          }
        }
      } else if (m.target?.nodeType === 1) {
        const item = m.target.closest?.("#feed > *");
        if (item && item.id !== "stream") {
          itemTypes.delete(item);
          relevant = true;
        }
      }
    }
    if (relevant) schedule(180);
  });
  files.observe(feed, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-project-file", "data-file-chip", "data-phase"],
  });
  const observer = new ResizeObserver((entries) => {
    const scrollResized = entries.some((entry) => entry.target === scroll);
    if (scrollResized) onResize();
    schedule(!scrollResized && isStreaming() ? 1000 : 180);
  });
  observer.observe(scroll);
  observer.observe(feed);
  signal.addEventListener(
    "abort",
    () => {
      files.disconnect();
      observer.disconnect();
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      markerNodes.clear();
      nav.remove();
      indexes.remove();
      dialog.remove();
    },
    { once: true },
  );
  return () => schedule(180);
}
