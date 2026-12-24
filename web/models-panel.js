import { compactionLimits, validCompactionPolicy } from "./compaction-limits.js";
import { iconLabel } from "./icons.js";
import { openPaneDialog } from "./pane-dialog.js";
import { h, reconcile, skeleton, waitFor } from "./ui.js";
const configs = new Map();
const catalogs = new Map(),
  pending = new Map();
const prefs = (key) => JSON.parse(localStorage.getItem(key) || "[]");
const store = (key, items) => localStorage.setItem(key, JSON.stringify(items));
export async function openModelPanel({
  root,
  project,
  session,
  role,
  command,
  api,
  valid,
  refresh,
  hostEvents,
  focusWindow = false,
}) {
  const dlg = root.querySelector("#models-panel"),
    fields = dlg.querySelector(".model-body"),
    roles = dlg.querySelector(".roles"),
    list = dlg.querySelector(".models"),
    efforts = dlg.querySelector(".efforts"),
    visibility = dlg.querySelector(".show-hidden"),
    search = dlg.querySelector("input"),
    note = dlg.querySelector(".apply-note"),
    save = dlg.querySelector(".apply"),
    closeBtn = dlg.querySelector(".close"),
    windowBox = dlg.querySelector(".window-settings"),
    limit = dlg.querySelector("#window-limit"),
    hint = dlg.querySelector("#window-hint"),
    mode = dlg.querySelector("#compact-mode"),
    hard = dlg.querySelector("#compact-hard"),
    soft = dlg.querySelector("#compact-soft"),
    preview = dlg.querySelector("#compact-preview");
  if (dlg.open) return;
  const lifecycle = new AbortController(),
    signal = lifecycle.signal;
  dlg.addEventListener(
    "close",
    () => {
      lifecycle.abort();
      for (const parent of [list, roles, efforts]) parent.replaceChildren();
      rows.clear();
      headings.clear();
      effortNodes.clear();
      roleNodes.clear();
      visibleModels = [];
      dlg.onclick =
        dlg.onkeydown =
        save.onclick =
        closeBtn.onclick =
        visibility.onclick =
        search.oninput =
        limit.oninput =
        limit.onkeydown =
        mode.onchange =
        hard.oninput =
        soft.oninput =
          null;
      dlg.querySelector(".reset-window").onclick = null;
      fields.inert = roles.inert = false;
    },
    { once: true },
  );
  const active = () => dlg.open && !signal.aborted && valid();
  const summary = dlg.querySelector(".changes");
  let loading = true,
    applying = false,
    saved = false,
    menuId = null;
  function labelSave() {
    iconLabel(save, "check", role === "leader" ? "Apply & close" : "Save");
  }
  const rows = new Map(),
    headings = new Map(),
    effortNodes = new Map(),
    roleNodes = new Map();
  const favoriteKey = "rpi-favorite-models-v1",
    recentKey = "rpi-recent-models-v1";
  dlg.querySelector(".window-settings").hidden = true;
  skeleton(list);
  roles.replaceChildren();
  efforts.replaceChildren();
  summary.textContent = "";
  summary.classList.remove("saved");
  save.disabled = true;
  labelSave();
  search.value = "";
  note.textContent = "";
  openPaneDialog(dlg);
  search.focus();
  let config = {},
    catalog = [],
    model = "",
    thinking = "",
    original = {},
    version = 0;
  const defaults = () => api("/api/projects/" + project.id + "/roles");
  const setNote = (t) => (note.textContent = t);
  function showScope() {
    const scope = role === "leader" ? "Current Leader session"
      : original.backend + " · Install default for new jobs" +
        (original.backend === "pi" ? "" : " · Window managed by backend");
    setNote(scope + (session.idle ? "" : " · Leader busy"));
  }
  const btn = (text, selected, onclick) =>
    h("button", { type: "button", className: selected ? "selected" : "", onclick }, text);

  const number = new Intl.NumberFormat("en-US");
  const policyValue = () => ({ mode: mode.value, hard: hard.valueAsNumber, softPercent: soft.valueAsNumber });
  function policyChanged(item) {
    if (windowBox.hidden || !item?.compaction) return false;
    const current = policyValue();
    return Object.keys(current).some((key) => current[key] !== item.compaction[key]);
  }
  mode.onchange = () => {
    const item = contextItem();
    const size = windowValue() ?? item.catalogWindow ?? item.contextWindow;
    hard.value = mode.value === "adaptive" ? 90 : Math.floor(size * hard.valueAsNumber / 100);
    if (item.compaction.legacy && soft.valueAsNumber === item.compaction.softPercent) soft.value = 90;
    updateWindow();
  };
  hard.oninput = soft.oninput = updateWindow;
  let contextId = null;
  const contextItem = () =>
    catalog.find(
      (x) =>
        x.id ===
        (model === "inherit"
          ? session.model?.provider + "/" + session.model?.id
          : model),
    );
  function windowValue() {
    if (!limit.value.trim()) return null;
    const m = limit.value.trim().match(/^(\d+(?:\.\d+)?)\s*([km]?)$/i);
    const value = m
      ? Number(m[1]) * { "": 1, k: 1000, m: 1000000 }[m[2].toLowerCase()]
      : NaN;
    return Number.isSafeInteger(value) && value > 0 ? value : NaN;
  }
  function updateWindow() {
    const item = contextItem();
    windowBox.hidden = original.backend !== "pi" || !item;
    if (!windowBox.hidden) {
      if (contextId !== role + "|" + item.id) {
        contextId = role + "|" + item.id;
        mode.value = item.compaction.mode;
        hard.value = item.compaction.hard;
        soft.value = item.compaction.softPercent;
        limit.value = item.windowOverride ?? "";
        limit.placeholder = item.catalogWindow
          ? number.format(item.catalogWindow) + " (default)"
          : "Catalog default";
      }
      const value = windowValue(),
        invalid = Number.isNaN(value);
      limit.setAttribute("aria-invalid", String(invalid));
      dlg.querySelector("#hard-unit").textContent = mode.value === "adaptive" ? "% of window" : "tokens";
      const policy = policyChanged(item) ? policyValue() : item.compaction;
      const size = value ?? item.catalogWindow;
      const limits = size && validCompactionPolicy(policy) && compactionLimits(policy, size);
      preview.textContent = !validCompactionPolicy(policy)
        ? "Use a positive hard limit (up to 100% or at least 2 tokens) and a soft percentage between 0 and 100."
        : limits ? "Soft " + number.format(limits.softTokens) + " · Hard " + number.format(limits.hardTokens) + " tokens" +
          (policy.legacy && limits.hardTokens < policy.hard ? " · Existing safety margin" : "")
        : "Apply the window to see effective thresholds.";
      if (limits && item.coreCompaction?.enabled) {
        const boundary = Math.max(0, size - item.coreCompaction.reserveTokens);
        if (boundary < limits.hardTokens)
          preview.textContent += " · Pi Core may compact earlier above " + number.format(boundary);
      }
      const info = item.contextWindow
        ? "Current " + number.format(item.contextWindow) + " tokens"
        : "";
      hint.textContent = invalid
        ? "Enter a positive integer, 128k, or 1m"
        : (info ? info + " · " : "") +
          (item.windowOverride != null && item.catalogWindow
            ? "Catalog default " + number.format(item.catalogWindow) + " · "
            : "") +
          "Shared across Pi roles using this model; server limits still apply";
    }
    const value = windowValue(),
      changed = !windowBox.hidden && value !== (item?.windowOverride ?? null);
    save.disabled =
      loading ||
      applying ||
      !active() ||
      !session.idle ||
      !catalog.some((x) => x.id === model) ||
      (!windowBox.hidden && (Number.isNaN(value) || !validCompactionPolicy(policyValue()))) ||
      (!changed && !policyChanged(item) && original.model === model && original.thinking === thinking);
    const changes = [];
    if (model !== original.model)
      changes.push((original.model || "default") + " → " + model);
    if (thinking !== original.thinking)
      changes.push((original.thinking || "default") + " → " + thinking);
    if (changed && !Number.isNaN(value))
      changes.push("Window " + (value ?? "default"));
    if (policyChanged(item)) changes.push("Compaction " + mode.value);
    if (changes.length) saved = false;
    summary.classList.toggle("saved", saved);
    summary.textContent = saved ? "Saved · " + role : changes.join(" · ");
  }
  limit.oninput = updateWindow;
  limit.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing && !save.disabled) {
      e.preventDefault();
      save.click();
    }
  };
  dlg.querySelector(".reset-window").onclick = () => {
    limit.value = "";
    updateWindow();
  };
  const hiddenKey = "rpi-hidden-models-v1";
  let showHidden = false;
  visibility.hidden = true;
  visibility.onclick = () => {
    showHidden = !showHidden;
    draw();
  };
  const labelFor = (id) =>
    id === "inherit"
      ? "Inherit"
      : id.includes("/")
        ? id.slice(id.indexOf("/") + 1)
        : id;
  let visibleModels = [];
  const compactNumber = new Intl.NumberFormat("en", { notation: "compact" });
  function moveIndicator(group) {
    const selected = group.querySelector(".selected");
    if (!selected) return;
    if (group === roles) {
      const left = selected.offsetLeft;
      const right = left + selected.offsetWidth;
      if (left < roles.scrollLeft) roles.scrollLeft = left;
      else if (right > roles.scrollLeft + roles.clientWidth)
        roles.scrollLeft = right - roles.clientWidth;
    }
    for (const [name, value] of Object.entries({
      x: selected.offsetLeft,
      y: selected.offsetTop,
      w: selected.offsetWidth,
      h: selected.offsetHeight,
    }))
      group.style.setProperty("--mark-" + name, value + "px");
  }
  const indicators = new ResizeObserver(() => {
    moveIndicator(roles);
    moveIndicator(efforts);
  });
  indicators.observe(roles);
  indicators.observe(efforts);
  signal.addEventListener("abort", () => indicators.disconnect(), {
    once: true,
  });

  function draw() {
    const hidden = new Set(prefs(hiddenKey)),
      favorites = new Set(prefs(favoriteKey)),
      recent = prefs(recentKey);
    const keyFor = (id) => original.backend + ":" + id;
    const hiddenCount = catalog.filter((x) => hidden.has(keyFor(x.id))).length;
    visibility.hidden = !hiddenCount;
    visibility.textContent = showHidden
      ? "Hide hidden models"
      : "Hidden · " + hiddenCount;
    visibility.setAttribute("aria-pressed", String(showHidden));
    const groups = new Map();
    const query = search.value.trim().toLowerCase();
    for (const x of catalog) {
      const key = keyFor(x.id),
        pinned = x.id === model || x.id === original.model;
      if (hidden.has(key) && !showHidden && !pinned) continue;
      if (!x.id.toLowerCase().includes(query)) continue;
      const provider = x.id.includes("/")
        ? x.id.split("/")[0]
        : original.backend;
      const group = favorites.has(key)
        ? "Favorites"
        : recent.includes(key)
          ? "Recent"
          : provider;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(x);
    }
    const ordered = [...groups.keys()].sort(
      (a, b) => rank(a) - rank(b) || a.localeCompare(b),
    );
    function rank(v) {
      return v === "Favorites" ? 0 : v === "Recent" ? 1 : 2;
    }
    const children = [];
    visibleModels = [];
    for (const group of ordered) {
      if (!headings.has(group)) headings.set(group, h("div", { className: "provider-heading" }, group));
      children.push(headings.get(group));
      const items = groups.get(group);
      if (group === "Recent")
        items.sort((a, b) => recent.indexOf(keyFor(a.id)) - recent.indexOf(keyFor(b.id)));
      for (const x of items) {
        const key = keyFor(x.id);
        let row = rows.get(key);
        if (!row) {
          const pick = h("button", {
            type: "button",
            className: "model-pick",
            role: "option",
            onclick: () => {
              const previous = model;
              model = x.id;
              if (menuId || prefs(hiddenKey).includes(keyFor(previous))) {
                menuId = null;
                draw();
                return;
              }
              for (const id of [previous, model]) {
                const item = rows.get(keyFor(id));
                if (!item) continue;
                const [option, , menu] = item.children;
                option.classList.toggle("selected", id === model);
                option.setAttribute("aria-selected", String(id === model));
                menu.lastElementChild.disabled = id === model || id === original.model;
              }
              paintEfforts();
            },
          }, h("strong", null, labelFor(x.id)), h("span", { className: "model-meta" }));
          const more = h("button", {
            type: "button",
            className: "model-more",
            "aria-label": x.id + " options",
            onclick: () => {
              menuId = menuId === key ? null : key;
              draw();
            },
          }, "⋯");
          const menu = h("div", { className: "model-menu" },
            btn("", false, () => {
              const set = new Set(prefs(favoriteKey));
              set.has(key) ? set.delete(key) : set.add(key);
              store(favoriteKey, [...set]);
              menuId = null;
              draw();
              more.focus();
            }),
            btn("", false, () => {
              const set = new Set(prefs(hiddenKey));
              set.has(key) ? set.delete(key) : set.add(key);
              store(hiddenKey, [...set]);
              menuId = null;
              draw();
              search.focus();
            }),
          );
          row = h("div", { className: "model-row" }, pick, more, menu);
          rows.set(key, row);
        }
        const [pick, more, menu] = row.children;
        pick.classList.toggle("selected", x.id === model);
        pick.setAttribute("aria-selected", String(x.id === model));
        const provider = x.id.includes("/") ? x.id.split("/")[0] : original.backend;
        const tags = [
          x.contextWindow ? compactNumber.format(x.contextWindow) : "",
          x.reasoning ? "Reasoning" : "",
          x.vision ? "Vision" : "",
        ].filter(Boolean).join(" · ");
        const meta = pick.lastChild;
        if (meta.dataset.tags !== provider + "|" + tags) {
          meta.dataset.tags = provider + "|" + tags;
          meta.replaceChildren(
            h("span", { className: "model-provider" }, provider),
            ...tags.split(" · ").filter(Boolean).map((tag) => h("small", { className: "capability" }, tag)),
          );
        }
        more.hidden = x.id === "inherit";
        more.setAttribute("aria-expanded", String(menuId === key));
        menu.hidden = menuId !== key;
        menu.children[0].textContent = favorites.has(key) ? "Unfavorite" : "Favorite";
        menu.children[1].textContent = hidden.has(key) ? "Show" : "Hide";
        menu.children[1].disabled = !hidden.has(key) && (x.id === model || x.id === original.model);
        visibleModels.push(pick);
        children.push(row);
      }
    }
    if (!children.length) children.push(h("p", null, "No matching models"));
    reconcile(list, children);
    paintEfforts();
  }
  function paintEfforts() {
    const supported =
      (model === "inherit"
        ? contextItem()
        : catalog.find((x) => x.id === model)
      )?.efforts ?? (original.backend === "pi" ? [] : [thinking].filter(Boolean));
    const all = [
      ...new Set([...(role === "leader" ? [] : ["inherit"]), ...supported]),
    ];
    if (!all.includes(thinking)) thinking = all[0] || "inherit";
    reconcile(
      efforts,
      all.map((v) => {
        if (!effortNodes.has(v))
          effortNodes.set(
            v,
            btn(v, false, () => {
              thinking = v;
              paintEfforts();
            }),
          );
        const n = effortNodes.get(v);
        n.classList.toggle("selected", v === thinking);
        n.setAttribute("aria-pressed", String(v === thinking));
        return n;
      }),
    );
    moveIndicator(efforts);
    updateWindow();
  }
  async function select(r) {
    role = r;
    saved = false;
    summary.classList.remove("saved");
    summary.textContent = "";
    setNote("");
    labelSave();
    fields.scrollTop = 0;
    contextId = null;
    menuId = null;
    showHidden = false;
    search.value = "";
    const token = ++version;
    reconcile(
      roles,
      ["leader", ...Object.keys(config)].map((k) => {
        if (!roleNodes.has(k))
          roleNodes.set(
            k,
            btn(k, false, () => select(k)),
          );
        const n = roleNodes.get(k);
        n.classList.toggle("selected", k === r);
        n.setAttribute("role", "tab");
        n.tabIndex = k === r ? 0 : -1;
        n.setAttribute("aria-selected", String(k === r));
        return n;
      }),
    );
    moveIndicator(roles);
    const meta =
      r === "leader"
        ? {
            backend: "pi",
            model: session.model
              ? session.model.provider + "/" + session.model.id
              : "",
            thinking: session.thinking,
          }
        : config[r];
    if (!meta) {
      loading = false;
      save.disabled = true;
      list.replaceChildren();
      efforts.replaceChildren();
      windowBox.hidden = true;
      setNote("No model defaults configured for role " + r);
      return;
    }
    original = meta;
    model = meta.model;
    thinking = meta.thinking;
    const key = JSON.stringify([project.id, project.instance, meta.backend]);
    const display = (items) => {
      catalog =
        r !== "leader" && (meta.backend !== "codex" || r === "internal")
          ? [{ id: "inherit" }, ...items]
          : items;
      draw();
    };
    const warm = meta.backend !== "pi" && catalogs.has(key);
    loading = !warm;
    list.setAttribute("aria-busy", "true");
    save.disabled = true;
    if (warm) display(catalogs.get(key));
    else {
      catalog = [];
      skeleton(list);
      efforts.replaceChildren();
      windowBox.hidden = true;
    }
    const fetchCatalog = async () => {
      let items;
      if (meta.backend === "pi") {
        const models = await command("models");
        if (models.some((x) => !x.compaction || !x.efforts))
          throw Error("Restart the Research Pi Host to load the updated model settings.");
        items = models.map((x) => ({ ...x, id: x.provider + "/" + x.id }));
      } else
        items = (
          await api(
            "/api/projects/" + project.id + "/roles?backend=" + meta.backend,
          )
        ).choices;
      return items;
    };
    try {
      if (!pending.has(key))
        pending.set(
          key,
          fetchCatalog().finally(() => pending.delete(key)),
        );
      const items = await pending.get(key);
      if (meta.backend !== "pi") catalogs.set(key, items);
      if (catalogs.size > 32) catalogs.delete(catalogs.keys().next().value);
      if (token !== version || !active()) return;
      loading = false;
      list.removeAttribute("aria-busy");
      contextId = null;
      display(items);
      if (!search.value) revealSelection();
      showScope();
    } catch (e) {
      if (token === version && active()) {
        list.removeAttribute("aria-busy");
        if (!catalog.length) list.replaceChildren();
        setNote(e.message);
      }
    }
  }
  function revealSelection() {
    const selected = list.querySelector(".model-pick.selected");
    if (!selected) return;
    const offset = selected.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset < 24 || offset + selected.offsetHeight > list.clientHeight)
      list.scrollTop += offset - (list.clientHeight - selected.offsetHeight) / 2;
  }
  dlg.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (!save.disabled) save.click();
      return;
    }
    if (roles.contains(root.activeElement)) {
      const tabs = [...roles.children];
      const current = tabs.indexOf(root.activeElement);
      const target = {
        ArrowLeft: (current - 1 + tabs.length) % tabs.length,
        ArrowRight: (current + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[e.key];
      if (target !== undefined) {
        e.preventDefault();
        tabs[target].focus({ preventScroll: true });
        tabs[target].click();
        return;
      }
    }
    const index = visibleModels.indexOf(root.activeElement);
    if (
      (root.activeElement === search || index >= 0) &&
      ["ArrowUp", "ArrowDown"].includes(e.key)
    ) {
      e.preventDefault();
      visibleModels[
        Math.max(
          0,
          Math.min(
            visibleModels.length - 1,
            index + (e.key === "ArrowDown" ? 1 : -1),
          ),
        )
      ]?.focus();
    } else if (root.activeElement === search && e.key === "Enter") {
      e.preventDefault();
      visibleModels[0]?.click();
    }
  };
  dlg.onclick = (e) => {
    if (menuId && !e.target.closest(".model-more,.model-menu")) {
      menuId = null;
      draw();
    }
  };
  search.oninput = draw;
  closeBtn.onclick = () => dlg.close();
  save.onclick = async () => {
    const r = role;
    // A cached catalog can still be refreshing when the user saves.
    ++version;
    list.removeAttribute("aria-busy");
    applying = true;
    save.textContent = "Saving…";
    fields.inert = roles.inert = true;
    save.disabled = true;
    try {
      const switchingLeader = r === "leader" && model !== original.model;
      for (const field of ["model", "thinking"]) {
        if (!valid()) throw Error("Session changed; reopen settings");
        const value = field === "model" ? model : thinking;
        if (value === original[field] && !(field === "thinking" && switchingLeader)) continue;
        if (r === "leader") {
          if (field === "model") {
            const i = value.indexOf("/");
            await command("model.set", {
              provider: value.slice(0, i),
              id: value.slice(i + 1),
            });
          } else await command("thinking.set", { level: value });
        } else {
          if (!/^[a-zA-Z0-9._:/-]+$/.test(value)) throw Error("Unsupported setting value");
          await command("terminal.command", {
            command: "/models " + r + " " + field + " " + value,
          });
          const applied = await waitFor(
            async () => (await defaults()).roles[r]?.[field] === value,
            { signal, events: hostEvents, interval: 2000 },
          );
          if (!applied)
            throw Error("Host did not confirm " + field + "; reload role settings");
        }
        original = { ...original, [field]: value };
        if (r !== "leader") config[r] = original;
      }
      const item = contextItem(),
        value = windowValue();
      if (
        !windowBox.hidden &&
        item &&
        (value !== (item.windowOverride ?? null) || policyChanged(item))
      ) {
        if (!valid() || Number.isNaN(value)) throw Error("Check context window value");
        const live = await command("state");
        const leaderId = live.model?.provider + "/" + live.model?.id;
        const runner = r === "leader" ? null : (await defaults()).roles[r];
        const target =
          r === "leader" || runner?.model === "inherit"
            ? leaderId
            : runner?.model;
        if (
          live.sessionId !== session.sessionId ||
          !live.idle ||
          target !== item.id ||
          (runner && runner.backend !== "pi")
        )
          throw Error("Model or session changed; reopen settings");
        const activeModel = async () => (await command("models")).find(
          (x) => x.provider + "/" + x.id === item.id,
        );
        if (value !== (item.windowOverride ?? null)) {
          await command("terminal.command", {
            command: "/models " + r + " context " + (value ?? "inherit"),
          });
          const applied = await waitFor(async () => {
            const current = await activeModel();
            const expected = value ?? item.catalogWindow;
            if (!current || current.windowOverride !== value || (expected && current.contextWindow !== expected)) return false;
            item.windowOverride = current.windowOverride;
            item.contextWindow = current.contextWindow;
            return true;
          }, { signal, events: hostEvents, interval: 2000 });
          if (!applied) throw Error("Host did not confirm the new context window");
        }
        if (policyChanged(item)) {
          const policy = policyValue();
          if (!validCompactionPolicy(policy)) throw Error("Check compaction settings");
          await command("terminal.command", {
            command: "/models " + r + " compaction " + [policy.mode, policy.hard, policy.softPercent].join(":"),
          });
          const applied = await waitFor(async () => {
            const current = (await activeModel())?.compaction;
            if (!current || !Object.keys(policy).every((k) => current[k] === policy[k])) return false;
            item.compaction = current;
            return true;
          }, { signal, events: hostEvents, interval: 2000 });
          if (!applied) throw Error("Host did not confirm compaction settings");
        }
      }
      const recent = original.backend + ":" + model;
      store(
        recentKey,
        [recent, ...prefs(recentKey).filter((k) => k !== recent)].slice(0, 20),
      );
      if (r === "leader") dlg.close();
      else if (active()) {
        saved = true;
        showScope();
        draw();
        revealSelection();
      }
      await refresh();
    } catch (e) {
      if (!signal.aborted) {
        draw();
        setNote(e.message);
      }
    } finally {
      applying = false;
      if (signal.aborted) return;
      labelSave();
      fields.inert = roles.inert = false;
      if (active()) {
        updateWindow();
        if (saved) roleNodes.get(r)?.focus({ preventScroll: true });
      }
    }
  };
  try {
    const owner = project.id + ":" + project.instance;
    if (configs.has(owner)) {
      config = configs.get(owner);
      void select(role);
    }
    const initialVersion = version;
    const fresh = (await defaults()).roles;
    if (!active()) return;
    if (version !== initialVersion) return;
    const same = JSON.stringify(config) === JSON.stringify(fresh);
    config = fresh;
    configs.set(owner, config);
    if (configs.size > 32) configs.delete(configs.keys().next().value);
    if (initialVersion && same && !focusWindow) return;
    if (!active()) return;
    await select(role);
    if (focusWindow && !windowBox.hidden) limit.focus();
  } catch (e) {
    if (active()) setNote(e.message);
  }
}
