import { createDialogChrome, h } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";

const titles = {
  session: "Session",
  login: "Sign in",
  logout: "Credentials",
  settings: "Settings",
  share: "Share",
  trust: "Trust",
  "scoped-models": "Model scope",
  changelog: "Changelog",
  hotkeys: "Shortcuts",
};

const btn = (text, variant, onclick) =>
  h("button", { type: "button", className: "ui-btn" + (variant ? " ui-btn-" + variant : ""), onclick }, text);

export function controlDialog(surface, name, data) {
  const { dlg, header, closeBtn, body: list, footer } = createDialogChrome({
    className: "session-controls-dialog",
    title: titles[name] || name,
  });

  let change;
  if (name === "session") {
    const tokens = data.tokens,
      prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite,
      hitRate = prompt ? ((100 * tokens.cacheRead) / prompt).toFixed(1) + "%" : "0%";
    list.append(
      h("div", { className: "kpi-grid" }, [
        ["Total tokens", tokens.total.toLocaleString()],
        ["Cache hit", hitRate],
        ["Cost", "$" + data.cost.toFixed(3)],
        ["Messages", data.totalMessages.toLocaleString()],
      ].map(([l, v]) => h("div", { className: "kpi-card" }, h("span", { className: "kpi-label" }, l), h("strong", { className: "kpi-value" }, v)))),
    );
    const rows = [
      ["Name", data.name],
      ["Model", data.model],
      ["Turns", data.userMessages + " user · " + data.assistantMessages + " assistant"],
      ["Tools", data.toolCalls + " calls · " + data.toolResults + " results"],
      ["Input", prompt],
      ["Cached", tokens.cacheRead + " · " + hitRate],
      ["Uncached", tokens.input + tokens.cacheWrite],
      ["Cache writes", tokens.cacheWrite],
      ["Output", tokens.output],
      ...data.breakdown.map((m) => [m.key, "$" + m.cost.toFixed(3) + " · " + m.tokens.toLocaleString() + " tokens"]),
      ...(data.economics ? [["Miss penalty", "$" + data.economics.miss.toFixed(3)], ["Refresh cost", "$" + data.economics.warm.toFixed(3)]] : []),
      ...(data.cacheWaste.missCount ? [["Cache re-billed", data.cacheWaste.missedTokens.toLocaleString() + " tokens · " + data.cacheWaste.missCount + " misses · $" + data.cacheWaste.missedCost.toFixed(3)]] : []),
    ];
    list.append(
      h("dl", { className: "meta-grid" }, rows.filter(([, v]) => v != null).flatMap(([k, v]) =>
        [h("dt", null, k), h("dd", null, typeof v === "number" ? v.toLocaleString() : v)])),
    );
    const detailRows = [
      ["Session ID", data.sessionId],
      ["File", data.sessionFile || "In-memory"],
      ["Cache warming", data.warmingMode + " · " + data.warming],
    ].filter(([, v]) => v != null);
    if (detailRows.length)
      list.append(
        h("details", { className: "ui-disclosure" },
          h("summary", null, "Details"),
          h("dl", { className: "meta-grid" }, detailRows.flatMap(([k, v]) => [h("dt", null, k), h("dd", null, String(v))]))),
      );
  } else if (name === "login" || name === "logout") {
    if (!data.length)
      list.append(h("p", { className: "dialog-empty" }, name === "logout" ? "No stored credentials" : "No matching provider"));
    const select = h("select", { "aria-label": "Provider" });
    data.forEach((p, i) => select.add(new Option(p.label, String(i))));
    if (data.length) list.append(select);
    footer.append(
      btn("Cancel", "ghost", () => dlg.close()),
      h("button", {
        type: "button",
        className: "ui-btn " + (name === "login" ? "ui-btn-primary" : "ui-btn-danger"),
        disabled: !data.length,
        onclick: () => {
          const p = data[Number(select.value)];
          if (name === "login" && !p.interactive) {
            if (!list.querySelector(".dialog-note"))
              list.append(h("p", { className: "dialog-note" }, "Configure this provider through environment credentials."));
            return;
          }
          change = { provider: p.id, method: p.method };
          dlg.close();
        },
      }, name === "login" ? "Sign in" : "Remove stored credential"),
    );
  } else if (name === "settings") {
    for (const item of data) {
      const select = h("select", {
        onchange: () => { change = { label: item.label, value: item.choices[Number(select.value)] }; dlg.close(); },
      });
      if (!item.choices.includes(item.value)) select.add(new Option(item.value || "Not set", "", true, true));
      item.choices.forEach((v, i) => select.add(new Option(String(v), String(i), false, v === item.value)));
      list.append(h("label", { className: "setting-row" }, h("span", null, item.label), select));
    }
  } else if (name === "share") {
    const dest = { gist: "a secret GitHub gist (anyone with the link can read it)", radius: "your Radius organization", auto: "your Radius organization, or a secret GitHub gist if Radius is unavailable" }[data.destination] || data.destination;
    list.append(h("p", { className: "dialog-note" },
      "Upload the conversation, tool calls, and file contents to " + dest + "." + (data.destination !== "gist" ? " Radius uploads include system prompt and tool schemas." : "")));
    footer.append(
      btn("Cancel", "ghost", () => dlg.close()),
      btn("Publish", "primary", () => { change = { confirmed: true, destination: data.destination }; dlg.close(); }),
    );
  } else if (name === "trust") {
    list.append(
      h("code", { className: "code-pill" }, data.cwd),
      h("div", { className: "status-badges" },
        h("span", { className: "status-badge", dataset: data.trusted ? { tone: "ok" } : {} }, data.trusted ? "Trusted" : "Untrusted"),
        h("span", { className: "status-badge" }, data.saved ? (data.saved.decision ? "Saved: Trusted" : "Saved: Untrusted") + " · " + data.saved.path : "Unsaved")),
      h("div", { className: "choice-row" }, data.choices.map((c) => btn(c, c === "Trust" ? "primary" : "", () => { change = { choice: c }; dlg.close(); }))),
    );
  } else if (name === "scoped-models") {
    const selected = new Set(data.selected);
    const search = h("input", { type: "search", placeholder: "Search models", "aria-label": "Search models", oninput: () => draw() });
    header.after(h("div", { className: "dialog-search-bar" }, search));
    const draw = () => {
      const matches = data.ids.filter((id) => id.toLowerCase().includes(search.value.toLowerCase()));
      list.replaceChildren(...(matches.length
        ? matches.map((id) => h("label", { className: "check-row" },
            h("input", { type: "checkbox", checked: selected.has(id), onchange: (e) => e.target.checked ? selected.add(id) : selected.delete(id) }),
            h("span", null, id)))
        : [h("p", { className: "dialog-empty" }, "No matching models")]));
    };
    draw();
    footer.append(
      btn("Select all", "ghost dialog-spacer", () => { data.ids.forEach((id) => selected.add(id)); draw(); }),
      btn("Apply", "", () => { change = { ids: [...selected], persist: false }; dlg.close(); }),
      btn("Save default", "primary", () => { change = { ids: [...selected], persist: true }; dlg.close(); }),
    );
  } else if (name === "hotkeys") {
    const addSec = (heading, rows) =>
      list.append(h("div", { className: "hotkey-section" }, h("h4", null, heading),
        rows.filter((r) => r.value).map((r) => h("div", { className: "hotkey-row" }, h("span", null, r.label), h("kbd", null, r.value)))));
    addSec("Web", [
      { label: "Send", value: "Enter" },
      { label: "New line", value: "Shift Enter" },
      { label: "History (empty composer)", value: "Esc Esc" },
      { label: "Quick jump", value: "⌘/Ctrl K" },
      { label: "Toggle sidebar", value: "⌘/Ctrl B" },
      { label: "Select command", value: "↑ / ↓" },
      { label: "Complete command", value: "Tab" },
    ]);
    addSec("Terminal", data);
  } else {
    for (const entry of data) {
      const details = h("details", { className: "changelog-entry" }, h("summary", null, entry.label));
      details.ontoggle = () => { if (details.open && details.childElementCount === 1) details.append(h("pre", null, entry.value)); };
      list.append(details);
    }
    if (list.firstElementChild) list.firstElementChild.open = true;
  }

  surface.append(dlg);
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => { dlg.remove(); resolve(change); }, { once: true });
    openPaneDialog(dlg);
    closeBtn.focus();
  });
}
