import { actionIcon } from "./icons.js";
import { bindListNav, h, reconcile } from "./ui.js";

const KIND_LABELS = {
  project: "project",
  agent: "agent",
  session: "session",
};

function isWordBoundary(text, index) {
  if (index <= 0) return true;
  const prev = text[index - 1];
  if (/[\s/_.:·\-()[\]]/.test(prev)) return true;
  const curr = text[index];
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function findBoundarySubstring(lower, raw, token) {
  let pos = lower.indexOf(token);
  let bestBoundary = -1;
  while (pos >= 0) {
    if (isWordBoundary(raw, pos)) {
      bestBoundary = pos;
      break;
    }
    pos = lower.indexOf(token, pos + 1);
  }
  return bestBoundary;
}

function scoreSubsequence(token, lower, raw) {
  const m = token.length;
  const n = Math.min(lower.length, 256);
  if (m === 0 || m > n) return -1;
  // Quick existence check before DP.
  let scan = 0;
  for (let i = 0; i < n && scan < m; i++) {
    if (lower[i] === token[scan]) scan++;
  }
  if (scan < m) return -1;

  // Optimal alignment DP preferring word boundaries and consecutive runs.
  const NEG = -1e9;
  let prev = new Float64Array(n).fill(NEG);
  for (let j = 0; j < n; j++) {
    if (lower[j] === token[0]) {
      prev[j] = 10 + (isWordBoundary(raw, j) ? 28 : 0) - j * 0.25;
    }
  }
  for (let i = 1; i < m; i++) {
    const curr = new Float64Array(n).fill(NEG);
    const ch = token[i];
    let bestPrior = NEG;
    let bestPriorIdx = -1;
    for (let j = i; j < n; j++) {
      const candidatePrior = prev[j - 1];
      if (candidatePrior > NEG / 2) {
        // Track best non-consecutive predecessor with gap penalty.
        const adjusted = candidatePrior - 0.5;
        if (bestPriorIdx < 0 || adjusted > bestPrior - (j - 1 - bestPriorIdx) * 0.5) {
          bestPrior = candidatePrior;
          bestPriorIdx = j - 1;
        }
      }
      if (lower[j] !== ch) continue;
      let score = NEG;
      if (prev[j - 1] > NEG / 2) {
        score = prev[j - 1] + 10 + 18 + (isWordBoundary(raw, j) ? 14 : 0);
      }
      if (bestPriorIdx >= 0 && bestPriorIdx < j - 1) {
        const gap = Math.min(16, j - 1 - bestPriorIdx);
        const jumped =
          bestPrior + 10 + (isWordBoundary(raw, j) ? 28 : 0) - gap * 0.5;
        if (jumped > score) score = jumped;
      }
      curr[j] = score - j * 0.1;
    }
    prev = curr;
  }
  let best = NEG;
  for (let j = m - 1; j < n; j++) {
    if (prev[j] > best) best = prev[j];
  }
  return best > NEG / 2 ? Math.max(1, best) : -1;
}

function scoreToken(token, raw) {
  const lower = raw.toLowerCase();
  if (lower === token) return 1000;
  if (lower.startsWith(token)) {
    return 750 - Math.min(200, (lower.length - token.length) * 1.5);
  }
  const boundaryIdx = findBoundarySubstring(lower, raw, token);
  if (boundaryIdx >= 0) {
    return 560 - Math.min(180, boundaryIdx * 2);
  }
  const subIdx = lower.indexOf(token);
  if (subIdx >= 0) {
    return 340 - Math.min(160, subIdx * 2);
  }
  return scoreSubsequence(token, lower, raw);
}

export function scoreQuickJumpMatch(query, searchText, label = searchText) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return 0;
  const rawLabel = String(label ?? "");
  const rawText = String(searchText ?? rawLabel);
  const tokens = q.split(/\s+/).filter(Boolean);
  let total = 0;
  for (const token of tokens) {
    const labelScore = scoreToken(token, rawLabel);
    const fullScore = rawText === rawLabel ? labelScore : scoreToken(token, rawText);
    if (labelScore < 0 && fullScore < 0) return -1;
    total += labelScore >= 0 ? labelScore * 1.25 : fullScore * 0.85;
  }
  if (tokens.length > 1) {
    const whole = scoreToken(q, rawLabel);
    if (whole > 0) total += whole * 0.35;
  }
  // Prefer slightly more concise labels on close ties.
  total -= Math.min(40, rawLabel.length * 0.2);
  return total;
}

export function mountQuickJump({
  trees,
  current,
  name,
  roster,
  sessions,
  open,
  resume,
  split,
}) {
  const titleEl = h("strong", null, "Quick jump");
  const close = actionIcon(
    h("button", { type: "button", className: "close", onclick: () => dlg.close() }),
    "close",
    "Close quick jump",
  );
  const input = h("input", { type: "search" });
  const list = h("div");
  const note = h("small", { role: "status" });
  const dlg = h(
    "dialog",
    { className: "quick-jump", "aria-label": "Quick jump" },
    h("header", null, titleEl, close),
    input,
    list,
    note,
  );
  document.body.append(dlg);

  let entries = [],
    visibleHits = [],
    emptyLabel = "",
    generation = 0,
    selected = 0,
    selectedKey = null,
    buttons = [];

  async function activateEntry(entry, useSplit = false) {
    if (!entry) return;
    try {
      await (useSplit && entry.splitRun ? entry.splitRun() : entry.run());
      dlg.close();
    } catch (err) {
      note.textContent = err.message;
    }
  }

  function buildButton(e) {
    const kindText = KIND_LABELS[e.kind] || e.kind || "";
    const parts = [e.label, e.meta, kindText].filter(Boolean);
    const row = h(
      "span",
      { className: "qj-row" },
      h("span", { className: "qj-label" }, e.label),
      e.meta ? h("span", { className: "qj-meta" }, e.meta) : null,
      kindText
        ? h("span", { className: "qj-kind", dataset: { kind: e.kind } }, kindText)
        : null,
    );
    const button = h(
      "button",
      {
        type: "button",
        dataset: e.kind ? { kind: e.kind } : undefined,
        title: e.splitRun
          ? parts.join(" · ") + " · Shift/⌘/Ctrl+Enter to split right"
          : parts.join(" · "),
        "aria-label": parts.join(" · "),
        onclick: (ev) => {
          const useSplit = Boolean(
            e.splitRun && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey),
          );
          void activateEntry(e, useSplit);
        },
      },
      row,
    );
    return button;
  }

  const draw = ({ resetSelection = false } = {}) => {
    const q = input.value.trim();
    let allHits;
    if (!q) {
      allHits = entries;
    } else {
      const scored = [];
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const score = scoreQuickJumpMatch(q, e.searchText || e.label, e.label);
        if (score >= 0) scored.push({ entry: e, score, index: i });
      }
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      allHits = scored.map((item) => item.entry);
    }
    const BASE_LIMIT = 80;
    let sliceLimit = BASE_LIMIT;
    let nextSelected = 0;
    if (!resetSelection && selectedKey) {
      const preservedIndex = allHits.findIndex(
        (item) => item.key === selectedKey,
      );
      if (preservedIndex >= 0) {
        nextSelected = preservedIndex;
        if (preservedIndex >= BASE_LIMIT) {
          sliceLimit = Math.min(120, Math.max(BASE_LIMIT, preservedIndex + 1));
        }
      } else {
        nextSelected = Math.max(
          0,
          Math.min(selected, Math.min(allHits.length, BASE_LIMIT) - 1),
        );
      }
    }
    const hits = allHits.slice(0, sliceLimit);
    if (
      !resetSelection &&
      selectedKey &&
      nextSelected >= hits.length &&
      nextSelected < allHits.length
    ) {
      hits.push(allHits[nextSelected]);
      nextSelected = hits.length - 1;
    }
    visibleHits = hits;
    selected = hits.length
      ? Math.max(0, Math.min(nextSelected, hits.length - 1))
      : 0;
    selectedKey = visibleHits[selected]?.key ?? null;
    buttons = hits.map((e, i) => {
      const b = (e.button ??= buildButton(e));
      b.classList.toggle("selected", i === selected);
      return b;
    });
    reconcile(list, buttons);
    note.textContent = hits.length
      ? ""
      : q
        ? "No matches for “" + q + "”."
        : emptyLabel;
  };

  async function show({ actorsOnly } = {}) {
    if (dlg.open) return;
    const turn = ++generation;
    selected = 0;
    selectedKey = null;
    const title = actorsOnly ? "Switch agent" : "Quick jump";
    titleEl.textContent = title;
    dlg.setAttribute("aria-label", title);
    close.setAttribute("aria-label", "Close " + title.toLowerCase());
    input.placeholder = actorsOnly
      ? "Find an agent in this worktree"
      : "Jump to project, worktree, actor, or session";
    input.setAttribute("aria-label", input.placeholder);
    input.value = "";
    note.textContent = "";
    emptyLabel = actorsOnly
      ? actorsOnly.connected
        ? "Loading actors…"
        : "No actors in this worktree"
      : "No projects to search.";
    const all = actorsOnly ? [actorsOnly] : trees();
    const activeProject = current();
    entries = actorsOnly
      ? actorsOnly.connected
        ? [
            {
              key: "agent:" + actorsOnly.id + ":leader",
              label: "Leader",
              kind: "agent",
              meta: "leader",
              searchText: "Leader leader agent",
              run: () => open(actorsOnly, "leader"),
              splitRun: split ? () => split(actorsOnly, "leader") : null,
            },
          ]
        : []
      : all.map((p) => {
          const projectLabel = name(p);
          const meta = p === activeProject ? "current" : p.connected ? "" : "offline";
          return {
            key: "project:" + p.id,
            label: projectLabel,
            kind: "project",
            meta,
            searchText: [projectLabel, p.cwd, meta, "project"].filter(Boolean).join(" "),
            run: () => open(p),
          };
        });
    draw({ resetSelection: true });
    dlg.showModal();
    input.focus();
    const queue = [...all.filter((p) => p.connected)].sort(
      (a, b) => Number(b === activeProject) - Number(a === activeProject),
    );
    async function load() {
      while (dlg.open && generation === turn && queue.length) {
        const p = queue.shift();
        const [actors, history] = await Promise.allSettled([
          roster(p),
          actorsOnly ? [] : sessions(p),
        ]);
        if (!dlg.open || generation !== turn) return;
        for (const a of actors.value || []) {
          const key = "agent:" + p.id + ":" + a.id;
          if (entries.some((item) => item.key === key)) continue;
          const agentName = a.label || a.id;
          const meta = [a.role, a.status].filter(Boolean).join(" · ");
          const label = actorsOnly ? agentName : name(p) + " · " + agentName;
          entries.push({
            key,
            label,
            kind: "agent",
            meta,
            searchText: [actorsOnly ? "" : name(p), agentName, a.id, a.role, a.status, "agent"]
              .filter(Boolean)
              .join(" "),
            run: () => open(p, a.id),
            splitRun: split ? () => split(p, a.id) : null,
          });
        }
        for (const s of history.value || []) {
          const key = "session:" + p.id + ":" + s.id;
          if (entries.some((item) => item.key === key)) continue;
          const shortId = s.id.slice(-8);
          const label = name(p) + " · " + s.name;
          entries.push({
            key,
            label,
            kind: "session",
            meta: shortId,
            searchText: [name(p), s.name, s.id, "session"].filter(Boolean).join(" "),
            run: () => resume(p, s.id),
          });
        }
        if (actorsOnly && !entries.length)
          emptyLabel =
            actors.status === "rejected"
              ? actors.reason.message
              : "No actors in this worktree";
        draw({ resetSelection: false });
        if (actorsOnly && actors.status === "rejected")
          note.textContent = actors.reason.message;
      }
    }
    await Promise.all([load(), load()]);
  }

  dlg.onclose = () => {
    generation++;
    selected = 0;
    selectedKey = null;
    entries = [];
    visibleHits = [];
    buttons = [];
    list.replaceChildren();
  };
  input.oninput = () => {
    selected = 0;
    selectedKey = null;
    draw({ resetSelection: true });
  };
  bindListNav(input, {
    count: () => buttons.length,
    getIndex: () => selected,
    setIndex: (i) => {
      selected = i;
      selectedKey = visibleHits[i]?.key ?? null;
    },
    onEscape: () => dlg.close(),
    onRender: (i) => {
      draw({ resetSelection: false });
      buttons[i]?.scrollIntoView?.({ block: "nearest" });
    },
    onSelect: (i) => {
      void activateEntry(visibleHits[i], false);
    },
  });
  const baseKeydown = input.onkeydown;
  input.onkeydown = (e) => {
    if (
      !e.isComposing &&
      e.key === "Enter" &&
      (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) &&
      visibleHits.length
    ) {
      const hit = visibleHits[selected];
      if (hit?.splitRun) {
        e.preventDefault();
        void activateEntry(hit, true);
        return;
      }
    }
    baseKeydown?.(e);
  };
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      dlg.open ? dlg.close() : show();
    }
  });
  return show;
}
