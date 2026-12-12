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
    signature = "";
  const itemTypes = new WeakMap();
  const labels = {
    user: "User message",
    error: "Error",
    artifact: "Artifact",
  };

  function classify(item) {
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

  function paint() {
    frame = 0;
    const height = scroll.scrollHeight,
      clientHeight = scroll.clientHeight,
      feedTop = feed.offsetTop,
      feedParent = feed.offsetParent;
    let rectTop = 0,
      hostTop = 0;
    if (scroll.offsetParent === scroll.parentElement) {
      nav.style.top = scroll.offsetTop + "px";
    } else {
      const rect = scroll.getBoundingClientRect(),
        host = scroll.parentElement.getBoundingClientRect();
      nav.style.top = rect.top - host.top + "px";
      rectTop = rect.top;
      hostTop = host.top;
    }
    nav.style.height = clientHeight + "px";
    const mailCount = feed.querySelectorAll(":scope > [data-communication]").length;
    mailButton.hidden = !mailCount;
    const mailLabel = mailCount + (mailCount === 1 ? " message" : " messages");
    if (mailButton.textContent !== mailLabel) iconLabel(mailButton, "message", mailLabel);
    const count = feed.querySelectorAll(":scope > article.mine").length;
    turnsButton.hidden = count < 2;
    const label = count + " turns";
    if (turnsButton.textContent !== label) iconLabel(turnsButton, "turns", label);
    if (height <= clientHeight + 32) {
      nav.hidden = true;
      return;
    }
    const marks = [];
    for (const item of feed.children) {
      const type = classify(item);
      if (!type) continue;
      let offsetY;
      if (item.offsetParent === feedParent) {
        offsetY = item.offsetTop - feedTop;
      } else {
        if (!rectTop && !hostTop) rectTop = scroll.getBoundingClientRect().top;
        offsetY = item.getBoundingClientRect().top - rectTop + scroll.scrollTop;
      }
      const position = Math.min(99, Math.max(0, (100 * offsetY) / height));
      marks.push([item.id, position.toFixed(2), type]);
    }
    nav.hidden = !marks.length;
    const key = JSON.stringify(marks);
    if (key === signature) return;
    signature = key;
    nav.replaceChildren(
      ...marks.map(([id, y, type]) => {
        const b = document.createElement("button");
        b.title = b.ariaLabel = labels[type] || type;
        b.dataset.type = type;
        b.style.top = y + "%";
        b.onclick = () =>
          feed
            .getRootNode()
            .getElementById(id)
            ?.scrollIntoView({ block: "center" });
        return b;
      }),
    );
  }
  const schedule = () => {
    if (timer || frame) return;
    timer = setTimeout(() => {
      timer = 0;
      frame = requestAnimationFrame(paint);
    }, 180);
  };
  const files = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "childList") {
        for (const n of m.addedNodes) {
          if (n.nodeType === 1) itemTypes.delete(n);
        }
      } else if (m.target?.nodeType === 1) {
        const item = m.target.closest?.("#feed > *");
        if (item) itemTypes.delete(item);
      }
    }
    schedule();
  });
  files.observe(feed, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-project-file", "data-file-chip", "data-phase"],
  });
  const observer = new ResizeObserver(entries => {
    if (entries.some(entry => entry.target === scroll)) onResize();
    schedule();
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
      nav.remove();
      indexes.remove();
      dialog.remove();
    },
    { once: true },
  );
  return schedule;
}
