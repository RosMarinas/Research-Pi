import {leaf, leaves, change, geometry, moveLeaf, dropSide, splitHandle, describeHandle, placeBounds} from "./tiles.js";
import {actionIcon} from "./icons.js";

const labels = {chat:"Chat", preview:"Preview", files:"Files"};
function defaults() {
  return {id:"rail",axis:"x",ratio:.75,
    a:{id:"document",axis:"x",ratio:.52,a:leaf("chat","chat"),b:leaf("preview","preview")},
    b:leaf("files","files")};
}

export function mountFileLayout(surface, storageKey) {
  const panels = {chat:surface.querySelector("main"), preview:surface.querySelector("#preview"), files:surface.querySelector(".pi-files-panel")};
  let tree = defaults();
  if (storageKey) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (saved && leaves(saved).map(n=>n.id).sort().join() === "chat,files,preview") tree = saved;
    } catch {}
  }
  const save = () => { if (storageKey) localStorage.setItem(storageKey, JSON.stringify(tree)); };
  const events = new AbortController();  const bars = new Map(), controls = new Map();
  const tabs = document.createElement("nav");
  tabs.className = "file-layout-tabs";
  tabs.ariaLabel = "Pane views";
  let focused = "chat", maximized = false, layout, dragged;
  const hint = document.createElement("div");
  hint.className = "tile-hint file-layout-hint";
  hint.hidden = true;
  surface.append(tabs, hint);
  function select(id) { focused = id; draw(); }
  function clearDrag() {
    dragged = null; hint.hidden = true;
    surface.classList.remove("moving-file-pane");
  }
  function move(source, target, side) {
    if (source === target) return;
    tree = moveLeaf(tree, source, target, side);
    save(); draw();
  }

  for (const [id,panel] of Object.entries(panels)) {
    const header = panel.querySelector("header"), title = header.querySelector("strong");
    const tab = document.createElement("button");
    tab.textContent = labels[id]; tab.onclick = () => select(id); tabs.append(tab);
    const focus = document.createElement("button");
    focus.classList.add("file-layout-focus");
    focus.onclick = () => { maximized = !maximized; select(id); };
    // All three headers end with their own close action.
    header.lastElementChild.before(focus);
    controls.set(id,{tab,focus,title});
    title.title ||= labels[id];
    title.ondragstart = e => {
      dragged = id; surface.classList.add("moving-file-pane");
      e.dataTransfer.setData("application/x-research-pi-pane",id);
      e.dataTransfer.effectAllowed = "move"; e.stopPropagation();
    };
    title.ondragend = clearDrag;
    panel.addEventListener("dragover", e => {
      if (!dragged || dragged === id) return;
      e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = "move";
      const rect = panel.getBoundingClientRect(), base = surface.getBoundingClientRect();
      const side = dropSide(rect,e.clientX,e.clientY);
      const horizontal = side === "left" || side === "right", vertical = side === "top" || side === "bottom";
      placeBounds(hint,{x:rect.left-base.left+(side==="right"?rect.width/2:0), y:rect.top-base.top+(side==="bottom"?rect.height/2:0),
        w:rect.width/(horizontal?2:1), h:rect.height/(vertical?2:1)});
      hint.hidden = false;
    }, {signal:events.signal});
    panel.addEventListener("drop", e => {
      if (!dragged) return;
      e.preventDefault(); e.stopPropagation();
      move(dragged,id,dropSide(panel.getBoundingClientRect(),e.clientX,e.clientY)); clearDrag();
    }, {signal:events.signal});
  }

  function draw() {
    const visible = Object.keys(panels).filter(id => id==="chat" || !panels[id].hidden);
    const active = visible.length > 1;
    if (!visible.includes(focused)) focused = visible.at(-1);
    if (!active) maximized = false;
    let current = tree;
    for (const id of Object.keys(panels)) if (!visible.includes(id)) current = change(current,id,()=>null);
    const w = surface.clientWidth, h = surface.clientHeight;
    layout = geometry(current,w,h);
    const minSplitWidth = visible.length >= 3 ? 920 : 620;
    const narrow = w < minSplitWidth || layout.w > w || layout.h > h;
    const single = active && (narrow || maximized);
    surface.classList.toggle("file-layout",active);
    tabs.hidden = !single;
    const tabH = single ? tabs.offsetHeight : 0;
    for (const [id,panel] of Object.entries(panels)) {
      const {tab,focus,title} = controls.get(id);
      tab.hidden = !visible.includes(id); tab.setAttribute("aria-pressed",String(id === focused));
      focus.hidden = !active || narrow;
      actionIcon(focus, maximized ? "restore" : "maximize", maximized ? "Restore split" : "Focus pane");
      title.draggable = active && !single;
      panel.classList.toggle("inactive-file-view",single && id!==focused);
      if (active && visible.includes(id)) {
        placeBounds(panel,single ? {x:0,y:tabH,w,h:h-tabH} : layout.panes.find(p=>p.n.id===id));
      } else for (const prop of ["left","top","width","height"]) panel.style.removeProperty(prop);
    }
    const wanted = active && !single ? layout.bars : [];
    for (const [id,bar] of bars) if (!wanted.some(r=>r.n.id===id)) { bar.dispose();bar.remove();bars.delete(id); }
    for (const r of wanted) {
      let bar=bars.get(r.n.id);
      if (!bar) {
        const id=r.n.id;
        bar = splitHandle(surface, () => layout.bars.find(b => b.n.id === id), (ratio, persist) => {
          tree = change(tree, id, node => ({...node, ratio}));
          draw();
          if (persist) save();
        }, "Resize file panes");
        surface.append(bar);bars.set(id,bar);
      }
      describeHandle(bar,r);
    }
  }
  const resize = new ResizeObserver(() => {
    if (!panels.files.hidden || !panels.preview.hidden) draw();
  });
  const flags = new MutationObserver(draw);
  for (const panel of [panels.files,panels.preview]) flags.observe(panel,{attributes:true,attributeFilter:["hidden"]});
  resize.observe(surface);
  draw();
  return {select,dispose() {
    resize.disconnect();flags.disconnect();events.abort();clearDrag();
    for (const bar of bars.values()) {bar.dispose();bar.remove();}
    for (const {focus,title} of controls.values()) {focus.remove();title.ondragstart=title.ondragend=null;title.draggable=false;}
    tabs.remove();hint.remove();
  }};
}
