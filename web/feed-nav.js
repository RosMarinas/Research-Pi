export function mountFeedNav(scroll, feed, signal) {
  const nav = document.createElement("nav");
  nav.className = "feed-nav";
  nav.ariaLabel = "Conversation navigation";
  scroll.after(nav);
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
          item.querySelector(".turn-error,[data-phase=failed]")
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
  const observer = new ResizeObserver(schedule);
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
    },
    { once: true },
  );
  return schedule;
}
