import { actionIcon } from "./icons.js";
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

function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function option(label, checked) {
  const field = element("input");
  field.type = "checkbox";
  field.checked = checked;
  const row = element("label", undefined, "check-row");
  row.append(field, element("span", label));
  return [row, field];
}

function btn(text, variant = "") {
  const b = element("button", text, "ui-btn" + (variant ? " ui-btn-" + variant : ""));
  b.type = "button";
  return b;
}

export function controlDialog(surface, name, data) {
  const dlg = element("dialog", undefined, "session-controls-dialog"),
    title = element("strong", titles[name] || name),
    list = element("section");
  const header = element("header"),
    footer = element("footer"),
    close = actionIcon(element("button", undefined, "close"), "close", "Close");
  close.type = "button";
  close.onclick = () => dlg.close();
  header.append(title, close);
  dlg.append(header, list, footer);

  let change;
  if (name === "session") {
    const tokens = data.tokens,
      prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const hitRate = prompt ? ((100 * tokens.cacheRead) / prompt).toFixed(1) + "%" : "0%";
    const kpiGrid = element("div", undefined, "kpi-grid");
    for (const [label, value] of [
      ["Total tokens", tokens.total.toLocaleString()],
      ["Cache hit", hitRate],
      ["Cost", "$" + data.cost.toFixed(3)],
      ["Messages", data.totalMessages.toLocaleString()],
    ]) {
      const card = element("div", undefined, "kpi-card");
      card.append(element("span", label, "kpi-label"), element("strong", value, "kpi-value"));
      kpiGrid.append(card);
    }
    list.append(kpiGrid);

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
      ...data.breakdown.map((m) => [
        m.key,
        "$" + m.cost.toFixed(3) + " · " + m.tokens.toLocaleString() + " tokens",
      ]),
    ];
    if (data.economics)
      rows.push(
        ["Miss penalty", "$" + data.economics.miss.toFixed(3)],
        ["Refresh cost", "$" + data.economics.warm.toFixed(3)],
      );
    if (data.cacheWaste.missCount)
      rows.push([
        "Cache re-billed",
        data.cacheWaste.missedTokens.toLocaleString() +
          " tokens · " +
          data.cacheWaste.missCount +
          " misses · $" +
          data.cacheWaste.missedCost.toFixed(3),
      ]);
    const grid = element("dl", undefined, "meta-grid");
    for (const [key, val] of rows)
      if (val != null)
        grid.append(
          element("dt", key),
          element("dd", typeof val === "number" ? val.toLocaleString() : val),
        );
    list.append(grid);

    const detailRows = [
      ["Session ID", data.sessionId],
      ["File", data.sessionFile || "In-memory"],
      ["Cache warming", data.warmingMode + " · " + data.warming],
    ].filter(([, val]) => val != null);
    if (detailRows.length) {
      const details = element("details", undefined, "ui-disclosure");
      details.append(element("summary", "Details"));
      const subGrid = element("dl", undefined, "meta-grid");
      for (const [key, val] of detailRows)
        subGrid.append(element("dt", key), element("dd", String(val)));
      details.append(subGrid);
      list.append(details);
    }
  } else if (name === "login" || name === "logout") {
    if (!data.length) {
      list.append(
        element(
          "p",
          name === "logout" ? "No stored credentials" : "No matching provider",
          "dialog-empty",
        ),
      );
    }
    const select = element("select");
    select.setAttribute("aria-label", "Provider");
    for (const [i, p] of data.entries())
      select.add(new Option(p.label, String(i)));
    if (data.length) list.append(select);

    const cancel = btn("Cancel", "ghost");
    cancel.onclick = () => dlg.close();
    const b = btn(
      name === "login" ? "Sign in" : "Remove stored credential",
      name === "login" ? "primary" : "danger",
    );
    b.disabled = !data.length;
    b.onclick = () => {
      const p = data[Number(select.value)];
      if (name === "login" && !p.interactive) {
        if (!list.querySelector(".dialog-note"))
          list.append(
            element(
              "p",
              "Configure this provider through environment credentials.",
              "dialog-note",
            ),
          );
        return;
      }
      change = { provider: p.id, method: p.method };
      dlg.close();
    };
    footer.append(cancel, b);
  } else if (name === "settings") {
    for (const item of data) {
      const row = element("label", undefined, "setting-row"),
        select = element("select");
      row.append(element("span", item.label));
      if (!item.choices.includes(item.value))
        select.add(new Option(item.value || "Not set", "", true, true));
      for (const [i, v] of item.choices.entries())
        select.add(new Option(String(v), String(i), false, v === item.value));
      select.onchange = () => {
        change = {
          label: item.label,
          value: item.choices[Number(select.value)],
        };
        dlg.close();
      };
      row.append(select);
      list.append(row);
    }
  } else if (name === "share") {
    const destination =
      {
        gist: "a secret GitHub gist (anyone with the link can read it)",
        radius: "your Radius organization",
        auto: "your Radius organization, or a secret GitHub gist if Radius is unavailable",
      }[data.destination] || data.destination;
    list.append(
      element(
        "p",
        "Upload the conversation, tool calls, and file contents to " +
          destination +
          "." +
          (data.destination !== "gist"
            ? " Radius uploads include system prompt and tool schemas."
            : ""),
        "dialog-note",
      ),
    );
    const cancel = btn("Cancel", "ghost");
    cancel.onclick = () => dlg.close();
    const b = btn("Publish", "primary");
    b.onclick = () => {
      change = { confirmed: true, destination: data.destination };
      dlg.close();
    };
    footer.append(cancel, b);
  } else if (name === "trust") {
    list.append(element("code", data.cwd, "code-pill"));
    const badges = element("div", undefined, "status-badges");
    const current = element(
      "span",
      data.trusted ? "Trusted" : "Untrusted",
      "status-badge",
    );
    if (data.trusted) current.dataset.tone = "ok";
    badges.append(current);
    badges.append(
      element(
        "span",
        data.saved
          ? (data.saved.decision ? "Saved: Trusted" : "Saved: Untrusted") +
              " · " +
              data.saved.path
          : "Unsaved",
        "status-badge",
      ),
    );
    list.append(badges);
    const choices = element("div", undefined, "choice-row");
    for (const choice of data.choices) {
      const b = btn(choice, choice === "Trust" ? "primary" : "");
      b.onclick = () => {
        change = { choice };
        dlg.close();
      };
      choices.append(b);
    }
    list.append(choices);
  } else if (name === "scoped-models") {
    const selected = new Set(data.selected);
    const searchWrap = element("div", undefined, "dialog-search-bar");
    const search = element("input");
    search.type = "search";
    search.placeholder = "Search models";
    search.setAttribute("aria-label", "Search models");
    searchWrap.append(search);
    header.after(searchWrap);
    const draw = () => {
      list.replaceChildren();
      const matches = data.ids.filter((id) =>
        id.toLowerCase().includes(search.value.toLowerCase()),
      );
      if (!matches.length) {
        list.append(element("p", "No matching models", "dialog-empty"));
        return;
      }
      for (const id of matches) {
        const [row, field] = option(id, selected.has(id));
        field.onchange = () => {
          if (field.checked) selected.add(id);
          else selected.delete(id);
        };
        list.append(row);
      }
    };
    search.oninput = draw;
    draw();
    const all = btn("Select all", "ghost dialog-spacer");
    all.onclick = () => {
      for (const id of data.ids) selected.add(id);
      draw();
    };
    footer.append(all);
    for (const [label, persist] of [
      ["Apply", false],
      ["Save default", true],
    ]) {
      const b = btn(label, persist ? "primary" : "");
      b.onclick = () => {
        change = { ids: [...selected], persist };
        dlg.close();
      };
      footer.append(b);
    }
  } else if (name === "hotkeys") {
    const items = (heading, rows) => {
      const section = element("div", undefined, "hotkey-section");
      section.append(element("h4", heading));
      for (const { label, value } of rows)
        if (value) {
          const row = element("div", undefined, "hotkey-row");
          row.append(element("span", label), element("kbd", value));
          section.append(row);
        }
      list.append(section);
    };
    items("Web", [
      { label: "Send", value: "Enter" },
      { label: "New line", value: "Shift Enter" },
      { label: "History (empty composer)", value: "Esc Esc" },
      { label: "Quick jump", value: "⌘/Ctrl K" },
      { label: "Toggle sidebar", value: "⌘/Ctrl B" },
      { label: "Select command", value: "↑ / ↓" },
      { label: "Complete command", value: "Tab" },
    ]);
    items("Terminal", data);
  } else {
    for (const entry of data) {
      const details = element("details", undefined, "changelog-entry");
      details.append(element("summary", entry.label));
      details.ontoggle = () => {
        if (details.open && details.childElementCount === 1)
          details.append(element("pre", entry.value));
      };
      list.append(details);
    }
    if (list.firstElementChild) list.firstElementChild.open = true;
  }

  surface.append(dlg);
  return new Promise((resolve) => {
    dlg.addEventListener(
      "close",
      () => {
        dlg.remove();
        resolve(change);
      },
      { once: true },
    );
    openPaneDialog(dlg);
    close.focus();
  });
}
