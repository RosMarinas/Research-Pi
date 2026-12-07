import { openPaneDialog } from "./pane-dialog.js";
const titles = {
  session: "Session info",
  login: "Sign in",
  logout: "Remove a saved credential",
  settings: "Session settings",
  share: "Share this session",
  trust: "Project trust",
  "scoped-models": "Model scope",
  changelog: "Pi Core changelog",
  hotkeys: "Keyboard shortcuts",
};
function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function option(label, checked) {
  const field = element("input");
  field.type = "checkbox";
  field.checked = checked;
  const row = element("label");
  row.append(field, document.createTextNode(label));
  return [row, field];
}
export function controlDialog(surface, name, data) {
  const dlg = element("dialog"),
    title = element("strong", titles[name]),
    list = element("section");
  const header = element("header"),
    footer = element("footer"),
    close = element("button", "×");
  close.setAttribute("aria-label", "Close");
  close.onclick = () => dlg.close();
  header.append(title, close);
  dlg.className = "session-controls-dialog";
  dlg.append(header, list, footer);
  let change;
  if (name === "session") {
    const tokens = data.tokens,
      prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const rows = [
      ["Name", data.name],
      ["ID", data.sessionId],
      ["File", data.sessionFile || "In-memory"],
      ["Model", data.model],
      ["Messages", data.totalMessages],
      ["User", data.userMessages],
      ["Assistant", data.assistantMessages],
      ["Tools", data.toolCalls + " calls · " + data.toolResults + " results"],
      ["Input tokens", prompt],
      [
        "Cached",
        tokens.cacheRead +
          " · " +
          (prompt ? (100 * tokens.cacheRead) / prompt : 0).toFixed(1) +
          "%",
      ],
      ["Uncached", tokens.input + tokens.cacheWrite],
      ["Cache writes", tokens.cacheWrite],
      ["Output tokens", tokens.output],
      ["Total tokens", tokens.total],
      ["Cache warming", data.warmingMode + " · " + data.warming],
      ["Total cost", "$" + data.cost.toFixed(3)],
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
        data.cacheWaste.missedTokens +
          " tokens · " +
          data.cacheWaste.missCount +
          " misses · $" +
          data.cacheWaste.missedCost.toFixed(3),
      ]);
    const grid = element("dl");
    for (const [key, val] of rows)
      if (val != null)
        grid.append(
          element("dt", key),
          element("dd", typeof val === "number" ? val.toLocaleString() : val),
        );
    list.append(grid);
  } else if (name === "login" || name === "logout") {
    if (!data.length)
      list.textContent =
        name === "logout" ? "No stored credentials" : "No matching provider";
    const select = element("select");
    select.setAttribute("aria-label", "Provider");
    for (const [i, p] of data.entries())
      select.add(new Option(p.label, String(i)));
    if (data.length) list.append(select);
    const b = element(
      "button",
      name === "login" ? "Sign in" : "Remove stored credential",
    );
    b.disabled = !data.length;
    b.onclick = () => {
      const p = data[Number(select.value)];
      if (name === "login" && !p.interactive) {
        list.append(
          element(
            "p",
            "Configure this provider through its environment credentials.",
          ),
        );
        return;
      }
      change = { provider: p.id, method: p.method };
      dlg.close();
    };
    footer.append(b);
  } else if (name === "settings") {
    for (const item of data) {
      const row = element("label", item.label),
        select = element("select");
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
        "Publish the current conversation, including tool calls, results and file contents, to " +
          destination +
          "? Radius uploads also include the system prompt and tool schemas.",
      ),
    );
    const b = element("button", "Publish");
    b.onclick = () => {
      change = { confirmed: true, destination: data.destination };
      dlg.close();
    };
    footer.append(b);
  } else if (name === "trust") {
    list.append(
      element("p", data.cwd),
      element(
        "p",
        "Current session: " + (data.trusted ? "Trusted" : "Untrusted"),
      ),
      element(
        "p",
        data.saved
          ? "Saved: " +
              (data.saved.decision ? "Trusted" : "Untrusted") +
              " · " +
              data.saved.path
          : "No saved decision",
      ),
    );
    for (const choice of data.choices) {
      const b = element("button", choice);
      b.onclick = () => {
        change = { choice };
        dlg.close();
      };
      list.append(b);
    }
  } else if (name === "scoped-models") {
    const selected = new Set(data.selected);
    const search = element("input");
    search.type = "search";
    search.placeholder = "Search models";
    header.after(search);
    const draw = () => {
      list.replaceChildren();
      for (const id of data.ids.filter((id) =>
        id.toLowerCase().includes(search.value.toLowerCase()),
      )) {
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
    const all = element("button", "Select all");
    all.onclick = () => {
      for (const id of data.ids) selected.add(id);
      draw();
    };
    footer.append(all);
    for (const [label, persist] of [
      ["Apply", false],
      ["Save default", true],
    ]) {
      const b = element("button", label);
      b.onclick = () => {
        change = { ids: [...selected], persist };
        dlg.close();
      };
      footer.append(b);
    }
  } else if (name === "hotkeys") {
    const items = (heading, rows) => {
      list.append(element("h4", heading));
      for (const { label, value } of rows)
        if (value) {
          const row = element("div");
          row.append(element("kbd", value), " ", element("span", label));
          list.append(row);
        }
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
    items("Pi terminal bindings", data);
  } else {
    for (const entry of data) {
      const details = element("details");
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
