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
    input.style.height = compact
      ? "26px"
      : Math.min(composerSize.height || 46, host.clientHeight * 0.42) + "px";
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
    if (height >= 35)
      composerSize.height = Math.min(height, host.clientHeight * 0.42);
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
  grip.onkeydown = (event) => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    resizeComposer(input.offsetHeight + (event.key === "ArrowUp" ? 24 : -24));
    storeComposer();
  };
  const observer = new ResizeObserver(fitComposer);
  observer.observe(host);
  fitComposer();
  return { fitComposer, observer };
}
