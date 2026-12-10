// Branch ratios describe the share of usable space before each divider.
export const gap = 7;
export function leaf(actor, id = crypto.randomUUID()) {
  return { id, actor };
}
export function leaves(n) {
  return n.axis ? [...leaves(n.a), ...leaves(n.b)] : [n];
}
export function change(n, id, fn) {
  if (n.id === id) return fn(n);
  if (!n.axis) return n;
  const a = change(n.a, id, fn),
    b = change(n.b, id, fn);
  return !a ? b : !b ? a : { ...n, a, b };
}
export function insert(tree, id, side, actor) {
  const added = leaf(actor);
  if (side === "center")
    return { tree: change(tree, id, (n) => ({ ...n, actor })), selected: id };
  return { tree: splitAt(tree, id, side, added), selected: added.id };
}

function splitAt(tree, id, side, added) {
  const before = side === "left" || side === "top";
  return change(tree, id, target => ({
    id: crypto.randomUUID(), axis: side === "top" || side === "bottom" ? "y" : "x",
    ratio: 0.5, a: before ? added : target, b: before ? target : added,
  }));
}

export function moveLeaf(tree, sourceId, targetId, side) {
  if (sourceId === targetId) return tree;
  const nodes = leaves(tree);
  const source = nodes.find(n => n.id === sourceId), target = nodes.find(n => n.id === targetId);
  if (!source || !target) return tree;
  if (side === "center") {
    const placeholder = leaf(null);
    tree = change(tree, sourceId, () => placeholder);
    tree = change(tree, targetId, () => source);
    return change(tree, placeholder.id, () => target);
  }
  return splitAt(change(tree, sourceId, () => null), targetId, side, source);
}
function minimum(n) {
  if (!n.axis) return { w: 210, h: 158 };
  const a = minimum(n.a),
    b = minimum(n.b);
  return n.axis === "x"
    ? { w: a.w + b.w + gap, h: Math.max(a.h, b.h) }
    : { w: Math.max(a.w, b.w), h: a.h + b.h + gap };
}
export function geometry(tree, width, height) {
  const bounds = minimum(tree),
    w = Math.max(width, bounds.w),
    h = Math.max(height, bounds.h),
    panes = [],
    bars = [];
  function walk(n, x, y, w, h) {
    if (!n.axis) {
      panes.push({ n, x, y, w, h });
      return;
    }
    const horizontal = n.axis === "x",
      size = (horizontal ? w : h) - gap;
    const min = minimum(n.a)[horizontal ? "w" : "h"],
      max = size - minimum(n.b)[horizontal ? "w" : "h"];
    const first = Math.max(min, Math.min(max, Math.round(size * n.ratio)));
    bars.push({
      n,
      x: x + (horizontal ? first : 0),
      y: y + (horizontal ? 0 : first),
      w: horizontal ? gap : w,
      h: horizontal ? h : gap,
      start: horizontal ? x : y,
      size,
      min,
      max,
    });
    if (horizontal) {
      walk(n.a, x, y, first, h);
      walk(n.b, x + first + gap, y, size - first, h);
    } else {
      walk(n.a, x, y, w, first);
      walk(n.b, x, y + first + gap, w, size - first);
    }
  }
  walk(tree, 0, 0, w, h);
  return { w, h, panes, bars };
}
export function dropSide(rect, x, y) {
  const dx = (x - rect.left) / rect.width,
    dy = (y - rect.top) / rect.height;
  if (Math.min(dx, 1 - dx, dy, 1 - dy) > 0.26) return "center";
  return [
    [dx, "left"],
    [1 - dx, "right"],
    [dy, "top"],
    [1 - dy, "bottom"],
  ].sort((a, b) => a[0] - b[0])[0][1];
}

// Apply geometry once per animation frame and persist only when the gesture finishes.
export function splitHandle(container, getBar, applyRatio, label) {
  const handle = document.createElement("div");
  handle.className = "tile-divider";
  handle.tabIndex = 0;
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-label", label);
  let drag, frame, moved = false;
  function stop() {
    if (!drag) return;
    const { pointerId } = drag;
    drag = null;
    cancelAnimationFrame(frame);
    frame = 0;
    container.classList.remove("interacting");
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
  }
  function bounded(bar, ratio) {
    return Math.max(bar.min, Math.min(bar.max, ratio * bar.size)) / bar.size;
  }
  handle.onpointerdown = e => {
    if (e.button !== 0 || !e.isPrimary || drag) return;
    moved = false;
    const bar = getBar();
    if (!bar) return;
    e.preventDefault();
    handle.focus({preventScroll:true});
    const x = bar.n.axis === "x";
    drag = {pointerId:e.pointerId, bar, x, original:bar.n.ratio, start:x ? e.clientX : e.clientY,
      first:(x ? bar.x : bar.y) - bar.start};
    handle.setPointerCapture(e.pointerId);
    container.classList.add("interacting");
  };
  function ratio(e) {
    return bounded(drag.bar, (drag.first + (drag.x ? e.clientX : e.clientY) - drag.start) / drag.bar.size);
  }
  handle.onpointermove = e => {
    if (drag?.pointerId !== e.pointerId) return;
    drag.value = ratio(e);
    moved ||= Math.abs((drag.x ? e.clientX : e.clientY) - drag.start) > 3;
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (drag) applyRatio(drag.value, false);
    });
  };
  handle.onpointerup = e => {
    if (drag?.pointerId !== e.pointerId) return;
    const value = ratio(e);
    stop();
    applyRatio(value, true);
  };
  handle.onlostpointercapture = handle.onpointercancel = e => {
    if (drag?.pointerId !== e.pointerId) return;
    const value = drag.value;
    stop();
    if (value !== undefined) applyRatio(value, true);
  };
  handle.ondblclick = () => {
    if (!moved) applyRatio(bounded(getBar(), .5), true);
  };
  handle.onkeydown = e => {
    if (e.key === "Escape" && drag) {
      const original = drag.original;
      stop();
      applyRatio(original, false);
      return;
    }
    const bar = getBar(), x = bar.n.axis === "x";
    const direction = e.key === (x ? "ArrowLeft" : "ArrowUp") ? -1 : e.key === (x ? "ArrowRight" : "ArrowDown") ? 1 : 0;
    if (!direction) return;
    e.preventDefault();
    const current = ((x ? bar.x : bar.y) - bar.start) / bar.size;
    applyRatio(bounded(bar, current + direction * .04), true);
  };
  handle.dispose = stop;
  return handle;
}

export function placeBounds(el, r) {
  Object.assign(el.style, {left:r.x+"px", top:r.y+"px", width:r.w+"px", height:r.h+"px"});
}

export function describeHandle(handle, bar) {
  handle.dataset.axis = bar.n.axis;
  handle.setAttribute("aria-orientation", bar.n.axis === "x" ? "vertical" : "horizontal");
  handle.setAttribute("aria-valuenow", Math.round(100*((bar.n.axis === "x" ? bar.x : bar.y)-bar.start)/bar.size));
  placeBounds(handle, bar);
}
