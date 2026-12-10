import { createDialogChrome, h } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";

export async function chooseSessionFile(surface, action, argument) {
  const importing = action === "import",
    arg = argument.replace(/^(['"])(.*)\1$/, "$2");
  if (!importing && arg && !/^(?:html|jsonl|[^/\\]+\.(?:html|jsonl))$/i.test(arg))
    throw Error("Choose an HTML or JSONL download filename");

  const { dlg: dialog, closeBtn, body, footer } = createDialogChrome({
    className: "session-file-dialog",
    title: importing ? "Import session" : "Export branch",
  });
  closeBtn.onclick = () => dialog.close("");
  body.className = "file-transfer-body";

  const field = importing
    ? h("input", { type: "file", accept: ".jsonl", required: !arg, hidden: !!arg, "aria-label": "Pi session file" })
    : h("select", { "aria-label": "Export format" }, new Option("HTML", "html"), new Option("JSONL", "jsonl"));
  if (!importing) field.value = arg.toLowerCase().endsWith("jsonl") ? "jsonl" : "html";

  const noteText = importing ? "Open a trusted JSONL file as a new session." + (arg ? " File: " + arg : "") : "";
  body.append(field, h("small", { className: "dialog-note", hidden: !noteText }, noteText));

  const ok = h("button", {
    type: "button",
    className: "ui-btn ui-btn-primary",
    disabled: importing && !arg,
    onclick: () => dialog.close("ok"),
  }, importing ? "Import" : "Download");
  field.onchange = () => { ok.disabled = importing && !arg && !field.files?.length; };
  footer.append(h("button", { type: "button", className: "ui-btn ui-btn-ghost", onclick: () => dialog.close("") }, "Cancel"), ok);

  surface.append(dialog);
  const result = new Promise((resolve) =>
    dialog.addEventListener("close", () => {
      const format = field.value;
      resolve(
        dialog.returnValue !== "ok"
          ? null
          : importing
            ? { file: field.files[0], path: arg }
            : { format, name: (arg.includes(".") ? arg.replace(/\.[^.]+$/, "") : "session") + "." + format },
      );
      dialog.remove();
    }, { once: true }),
  );
  openPaneDialog(dialog);
  (field.hidden ? ok : field).focus();
  return result;
}

export async function transferSession(project, owner, action, selected) {
  const query = new URLSearchParams({ instance: project.instance, session: owner });
  if (selected.format) query.set("format", selected.format);
  if (selected.path) query.set("path", selected.path);
  const response = await fetch("/api/projects/" + project.id + "/session-" + action + "?" + query, {
    method: "POST",
    body: selected.file,
  });
  if (!response.ok) throw Error((await response.json()).error || "Session transfer failed");
  if (action === "import") return response.json();
  const url = URL.createObjectURL(await response.blob());
  const link = h("a", { href: url, download: selected.name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
