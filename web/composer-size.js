export function mountComposerSize(host, composer, input, grip, sizeKey, signal) {
  const composerSize = JSON.parse(localStorage.getItem(sizeKey) || "{}");
  let drag = null;
  let moved = false;
  let pendingToggle;

  const sizeClass = () =>
    host.clientWidth <= 440 || host.clientHeight <= 300 ? "narrow" : "wide";
  function fitComposer() {
    const compact =
      composerSize[sizeClass()] ??
      (host.clientWidth <= 440 || host.clientHeight <= 300);
    composer.classList.toggle("compact", compact);
    if (compact) {
      input.style.height = "26px";
    } else if (composerSize.manual && composerSize.height) {
      input.style.height =
        Math.min(composerSize.height, Math.max(60, host.clientHeight * 0.42)) + "px";
    } else {
      input.style.height = "auto";
      const maxH = Math.min(240, Math.max(80, host.clientHeight * 0.42));
      input.style.height =
        Math.max(40, Math.min(input.scrollHeight || 40, maxH)) + "px";
    }
    input.placeholder = compact
      ? "Message…"
      : input.dataset.destination || "Message…";
    grip.setAttribute("aria-expanded", String(!compact));
    grip.setAttribute(
      "aria-label",
      compact ? "Expand input and tools" : "Collapse input",
    );
  }
  function storeComposer() {
    localStorage.setItem(sizeKey, JSON.stringify(composerSize));
  }
  function resizeComposer(height) {
    composerSize[sizeClass()] = height < 35;
    if (height >= 35) {
      composerSize.manual = true;
      composerSize.height = Math.min(height, Math.max(80, host.clientHeight * 0.42));
    }
    fitComposer();
  }
  function finishDrag(event) {
    if (!drag || (event.pointerId != null && event.pointerId !== drag.pointerId)) return;
    const { pointerId } = drag;
    drag = null;
    if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
    if (moved) storeComposer();
  }
  grip.onpointerdown = (event) => {
    if (drag || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    clearTimeout(pendingToggle);
    grip.setPointerCapture(event.pointerId);
    moved = false;
    drag = { pointerId: event.pointerId, y: event.clientY, height: input.offsetHeight };
  };
  grip.onpointermove = (event) => {
    if (event.pointerId !== drag?.pointerId) return;
    // A release outside the window may never send pointerup to this grip.
    if (!(event.buttons & 1) || !grip.hasPointerCapture(event.pointerId)) return finishDrag(event);
    const dy = drag.y - event.clientY;
    if (!moved && Math.abs(dy) < 4) return;
    moved = true;
    resizeComposer(drag.height + dy);
  };
  grip.onpointerup = grip.onpointercancel = grip.onlostpointercapture = finishDrag;
  window.addEventListener("blur", finishDrag, { signal });
  function toggleCompact() {
    composerSize[sizeClass()] = !composer.classList.contains("compact");
    fitComposer();
    storeComposer();
  }
  grip.onclick = (event) => {
    clearTimeout(pendingToggle);
    if (!event.detail) return toggleCompact();
    // Collapsing immediately would move the grip away from the second click.
    if (!moved && event.detail === 1) pendingToggle = setTimeout(toggleCompact, 280);
  };
  grip.ondblclick = () => {
    if (moved) return;
    delete composerSize.manual;
    delete composerSize.height;
    composerSize[sizeClass()] = false;
    fitComposer();
    storeComposer();
  };
  grip.onkeydown = (event) => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    clearTimeout(pendingToggle);
    resizeComposer(input.offsetHeight + (event.key === "ArrowUp" ? 24 : -24));
    storeComposer();
  };
  input.addEventListener("input", fitComposer, { signal });
  const observer = new ResizeObserver(fitComposer);
  observer.observe(host);
  signal.addEventListener("abort", () => {
    clearTimeout(pendingToggle);
    observer.disconnect();
  }, { once: true });
  fitComposer();
  return fitComposer;
}
