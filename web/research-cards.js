import { api } from "./api.js";
import { element } from "./ui.js";
import { metricChart, metricRows } from "./charts.js";

const pattern =
  /\bexp-[a-z\d][a-z\d-]{2,}|\bstep[-_]\d+(?:\.(?:pt|pth|ckpt))?|(?:\b(?:slurm(?:\s+job)?|job(?:\s*id)?)\s*[:#]?\s*|\u4f5c\u4e1a\s*[\u53f7#\uff1a:]?\s*)\d{2,}/gi;
export function decorateResearch(body) {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let n;
  while ((n = walker.nextNode()))
    if (!n.parentElement.closest("pre,a,button,textarea,math,svg,figure,video"))
      nodes.push(n);
  for (const node of nodes) {
    const text = node.data;
    let matches = [...text.matchAll(pattern)];
    const td = node.parentElement.closest("td");
    if (!matches.length && td && /^\d{2,}$/.test(text.trim())) {
      const title = td.closest("table")?.querySelector("tr")?.cells[
        td.cellIndex
      ]?.textContent;
      if (/slurm|job|\u4f5c\u4e1a/i.test(title || ""))
        matches = [{ 0: text.trim(), index: text.indexOf(text.trim()) }];
    }
    if (!matches.length) continue;
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const m of matches) {
      const label = m[0],
        key = /^(exp-|step[-_])/i.test(label) ? label : label.match(/\d+$/)[0];
      const chip = element("button", label, "entity-chip");
      chip.dataset.entity = key;
      chip.dataset.kind = /^exp-/i.test(key)
        ? "experiment"
        : /^step/i.test(key)
          ? "checkpoint"
          : "job";
      frag.append(text.slice(pos, m.index), chip);
      pos = m.index + label.length;
    }
    frag.append(text.slice(pos));
    node.replaceWith(frag);
  }
  for (const code of body.querySelectorAll("pre code")) {
    const cls = [...code.classList].find((c) => c.startsWith("language-"));
    const chart = metricChart(metricRows(code.textContent, cls?.slice(9)));
    if (chart)
      (code.closest(".pi-code-block") || code.parentElement).after(chart);
  }
  for (const a of body.querySelectorAll("a[href]")) {
    const url = new URL(a.href, location.href);
    if (
      !["wandb.ai", "swanlab.cn"].includes(url.hostname) ||
      !/^\/@?[\w.-]+\/[\w.-]+\/runs\/[\w.-]+\/?/.test(url.pathname)
    )
      continue;
    const details = element("details", "", "cloud-chart"),
      panel = element("div"),
      key = element("input"),
      button = element("button", "Load curve"),
      out = element("div");
    key.value = "loss";
    key.ariaLabel = "Metric name";
    panel.append(key, button, out);
    details.append(element("summary", "Metric curve"), panel);
    a.after(details);
    button.onclick = async () => {
      button.disabled = true;
      out.textContent = "Loading…";
      try {
        const rows = await api("/api/run-metrics", {
          url: url.href,
          key: key.value.trim(),
        });
        out.replaceChildren(
          metricChart(rows) || element("small", "Not enough data points for this metric"),
        );
      } catch (e) {
        out.textContent = e.message;
      } finally {
        button.disabled = false;
      }
    };
  }
}
export function mountResearchCards(root, getProject, signal) {
  const card = element("section", "", "entity-card");
  card.popover = "auto";
  card.setAttribute("aria-label", "Research record");
  root.querySelector(".tile-client").append(card);
  let observations = [],
    timer,
    version = 0,
    active,
    cache;
  function close() {
    clearTimeout(timer);
    version++;
    active = null;
    if (card.matches(":popover-open")) card.hidePopover();
  }
  const relevant = (text, key) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      "(^|[^a-zA-Z0-9])" + escaped + "(?![a-zA-Z0-9])",
      "i",
    ).test(text);
  };
  function place(b) {
    const r = b.getBoundingClientRect();
    card.style.left =
      Math.max(4, Math.min(r.left, innerWidth - card.offsetWidth - 8)) + "px";
    card.style.top =
      (r.bottom + card.offsetHeight + 8 < innerHeight
        ? r.bottom + 4
        : Math.max(4, r.top - card.offsetHeight - 4)) + "px";
  }
  async function open(b) {
    const turn = ++version;
    active = b;
    const { kind, entity } = b.dataset,
      p = getProject();
    if (!p) return;
    card.replaceChildren(element("strong", b.textContent));
    card.showPopover();
    place(b);
    const rows = [];
    const evidence = observations
      .flatMap((r) => {
        if (!r.text || !r.text.includes(entity)) return [];
        const lines = r.text.split("\n");
        const line = lines.find((l) => relevant(l, entity));
        for (const l of lines)
          if (l.startsWith("{") && l.includes(entity)) {
            try {
              const v = JSON.parse(l);
              if (
                [
                  v.experimentId,
                  v.experiment,
                  v.jobId,
                  v.job_id,
                  v.checkpoint,
                ].some((k) => String(k) === entity)
              )
                rows.push(
                  Object.fromEntries(
                    Object.entries(v).filter(
                      ([k]) => !["jobId", "job_id", "experimentId"].includes(k),
                    ),
                  ),
                );
            } catch {}
          }
        return line ? [line.trim().slice(0, 380)] : [];
      })
      .slice(-3);
    for (const line of new Set(evidence)) card.append(element("p", line));
    const plot = metricChart(rows);
    if (plot) card.append(plot);
    try {
      if (!cache || cache.id !== p.id || Date.now() - cache.at > 15000) {
        const entry = {
          id: p.id,
          at: Date.now(),
          read: null,
        };
        entry.read = api("/api/worktrees/" + p.id + "/experiments").catch(
          (err) => {
            if (cache === entry) cache = null;
            throw err;
          },
        );
        cache = entry;
      }
      const [records, watch] = await Promise.all([
        cache.read,
        kind === "job"
          ? api(
              "/api/worktrees/" +
                p.id +
                "/watch-job?id=" +
                encodeURIComponent(entity),
            )
          : null,
      ]);

      if (turn !== version || !b.isConnected) return;
      const matched = records
        .filter((r) =>
          kind === "experiment"
            ? r.id === entity || r.id.startsWith(entity)
            : relevant(
                [r.title, ...r.fields.map(([, v]) => v)].join(" "),
                entity,
              ),
        )
        .slice(0, 4);
      for (const r of matched) {
        card.append(element("h4", r.title));
        for (const [label, v] of r.fields.filter(([k]) =>
          ["Conclusion", "Observation"].includes(k),
        ))
          card.append(element("p", label + " · " + v));
        for (const path of r.fields.find(([k]) => k === "Artifacts")?.[1] || []) {
          if (typeof path !== "string" || !path) continue;
          if (/^https?:\/\//.test(path)) {
            const a = element("a", path);
            a.href = path;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            card.append(a);
            continue;
          }
          const a = element("a", path.split("/").at(-1), "attachment");
          a.dataset.projectFile = path;
          a.href = "#";
          a.onclick = () => close();
          card.append(a, " ");
        }

        if (Object.keys(r.metrics || {}).length)
          card.append(
            element(
              "p",
              Object.entries(r.metrics)
                .map(([k, v]) => k + " " + v)
                .join(" · "),
            ),
          );
      }
      if (watch)
        card.append(
          element(
            "p",
            "Runtime · " +
              watch.status +
              " · " +
              new Date(watch.updatedAt).toLocaleString(),
          ),
        );
      if (!matched.length && !evidence.length && !watch)
        card.append(element("p", "No linked records in this worktree"));
      if (kind === "checkpoint" && b.parentElement?.tagName === "CODE") {
        const path = b.parentElement.textContent.trim();
        if (/^[\w./-]+$/.test(path)) {
          const check = await fetch(
            "/api/projects/" +
              p.id +
              "/file?exists=1&path=" +
              encodeURIComponent(path),
          );
          if (turn !== version) return;
          if (check.ok) {
            const a = element("a", "Open checkpoint");
            a.href = "#";
            a.dataset.projectFile = path;
            a.onclick = () => close();
            card.append(a);
          }
        }
      }
      if (kind === "job") {
        const update = element("button", "Check local Slurm");
        card.append(update);
        update.onclick = async () => {
          update.disabled = true;
          try {
            const v = await api("/api/slurm-job", { id: entity });
            update.replaceWith(element("p", v));
          } catch (e) {
            update.replaceWith(element("p", e.message));
          }
        };
      }
      place(b);
    } catch (e) {
      if (turn === version) card.append(element("p", e.message));
    }
  }
  function target(e) {
    return e.target.closest?.(".entity-chip");
  }
  root.addEventListener(
    "pointerover",
    (e) => {
      const b = target(e);
      if (b && active !== b) {
        clearTimeout(timer);
        timer = setTimeout(() => open(b), 220);
      } else if (card.contains(e.target)) clearTimeout(timer);
    },
    { signal },
  );
  root.addEventListener(
    "pointerout",
    (e) => {
      if (
        (target(e) || card.contains(e.target)) &&
        !card.contains(e.relatedTarget) &&
        !target(e)?.contains(e.relatedTarget)
      ) {
        clearTimeout(timer);
        timer = setTimeout(close, 320);
      }
    },
    { signal },
  );
  root.addEventListener(
    "click",
    (e) => {
      const b = target(e);
      if (b) {
        clearTimeout(timer);
        open(b);
      }
    },
    { signal },
  );
  root.addEventListener(
    "focusin",
    (e) => {
      const b = target(e);
      if (b) open(b);
    },
    { signal },
  );
  signal.addEventListener("abort", close, { once: true });
  return (rows) => {
    observations = rows.filter(
      (r) => r.kind === "tool" || r.kind === "runtime",
    );
    if (active && !active.isConnected) close();
  };
}
