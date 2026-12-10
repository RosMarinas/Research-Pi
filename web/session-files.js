import { openPaneDialog } from "./pane-dialog.js";

export async function chooseSessionFile(surface, action, argument) {
  const importing = action === "import",
    arg = argument.replace(/^(['"])(.*)\1$/, "$2");
  if (
    !importing &&
    arg &&
    !/^(?:html|jsonl|[^/\\]+\.(?:html|jsonl))$/i.test(arg)
  )
    throw Error("Choose an HTML or JSONL download filename");
  const dialog = document.createElement("dialog");
  dialog.className = "session-file-dialog";
  const form = document.createElement("section");
  const title = document.createElement("strong");
  title.textContent = importing ? "Import session" : "Export current branch";
  const field = document.createElement(importing ? "input" : "select");
  if (importing) {
    field.type = "file";
    field.accept = ".jsonl";
    field.required = !arg;
    field.hidden = !!arg;
  } else {
    for (const [value, label] of [
      ["html", "HTML"],
      ["jsonl", "JSONL"],
    ])
      field.add(new Option(label, value));
    field.value = arg.toLowerCase().endsWith("jsonl") ? "jsonl" : "html";
  }
  field.setAttribute(
    "aria-label",
    importing ? "Pi session file" : "Export format",
  );
  const note = document.createElement("small");
  note.textContent = importing
    ? "Open a trusted session as a new copy in this worktree." +
      (arg ? " File: " + arg : "")
    : "";
  const ok = document.createElement("button"),
    cancel = document.createElement("button");
  ok.type = "button";
  ok.disabled = importing && !arg;
  field.onchange = () => {
    ok.disabled = importing && !arg && !field.files?.length;
  };
  ok.onclick = () => dialog.close("ok");
  ok.textContent = importing ? "Import" : "Download";
  cancel.type = "button";
  cancel.textContent = "Cancel";
  cancel.onclick = () => dialog.close("");
  form.append(title, field, note, ok, cancel);
  dialog.append(form);
  surface.append(dialog);
  const result = new Promise((resolve) =>
    dialog.addEventListener(
      "close",
      () => {
        const format = field.value;
        resolve(
          dialog.returnValue !== "ok"
            ? null
            : importing
              ? { file: field.files[0], path: arg }
              : {
                  format,
                  name:
                    (arg.includes(".")
                      ? arg.replace(/\.[^.]+$/, "")
                      : "session") +
                    "." +
                    format,
                },
        );
        dialog.remove();
      },
      { once: true },
    ),
  );
  openPaneDialog(dialog);
  (field.hidden ? ok : field).focus();
  return result;
}

export async function transferSession(project, owner, action, selected) {
  const query = new URLSearchParams({
    instance: project.instance,
    session: owner,
  });
  if (selected.format) query.set("format", selected.format);
  if (selected.path) query.set("path", selected.path);
  const response = await fetch(
    "/api/projects/" + project.id + "/session-" + action + "?" + query,
    {
      method: "POST",
      body: selected.file,
    },
  );
  if (!response.ok)
    throw Error((await response.json()).error || "Session transfer failed");
  if (action === "import") return response.json();
  const url = URL.createObjectURL(await response.blob()),
    link = document.createElement("a");
  link.href = url;
  link.download = selected.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
