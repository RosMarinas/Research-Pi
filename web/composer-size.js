export function mountComposerSize(host, composer, input, grip, sizeKey) {
  let composerSize = JSON.parse(localStorage.getItem(sizeKey) || "{}");
  let drag = null;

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
  grip.onpointerdown = (event) => {
    if (event.button !== 0) return;
    drag = { y: event.clientY, height: input.offsetHeight, moved: false };
    grip.setPointerCapture(event.pointerId);
  };
  grip.onpointermove = (event) => {
    if (!drag) return;
    const dy = drag.y - event.clientY;
    if (!drag.moved && Math.abs(dy) < 4) return;
    drag.moved = true;
    resizeComposer(drag.height + dy);
  };
  let suppressClick = false;
  grip.onpointerup = () => {
    suppressClick = !!drag?.moved;
    drag = null;
    storeComposer();
  };
  grip.onpointercancel = () => {
    drag = null;
  };
  grip.onclick = (event) => {
    if (!(event.detail && suppressClick)) {
      composerSize[sizeClass()] = !composer.classList.contains("compact");
      fitComposer();
      storeComposer();
    }
    suppressClick = false;
  };
  grip.ondblclick = () => {
    delete composerSize.manual;
    delete composerSize.height;
    composerSize[sizeClass()] = false;
    fitComposer();
    storeComposer();
  };
  grip.onkeydown = (event) => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    resizeComposer(input.offsetHeight + (event.key === "ArrowUp" ? 24 : -24));
    storeComposer();
  };
  input.addEventListener("input", fitComposer);
  const observer = new ResizeObserver(fitComposer);
  observer.observe(host);
  const origDisconnect = observer.disconnect.bind(observer);
  observer.disconnect = () => {
    origDisconnect();
    input.removeEventListener("input", fitComposer);
  };
  fitComposer();
  return { fitComposer, observer };
}
