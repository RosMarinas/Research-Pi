import { actionIcon } from "./icons.js";
import { stage, imageURL } from "./attachments.js";

/** Format attached project file paths for prompt delivery. */
export function fileReferences(files) {
  return files.length
    ? "\n\nAttachments (project paths)\n" + files.map((f) => f.path).join("\n")
    : "";
}

/**
 * Manage composer file/image/video attachment chips, drag-and-drop, paste, and file picker.
 */
export function createAttachmentController({
  $,
  el,
  input,
  box,
  draft,
  uploads,
  getContext,
  save,
  notice,
  canSend,
}) {
  function drawFiles() {
    const { currentKey, project, busy } = getContext();
    const node = $("#attachments");
    node.replaceChildren();
    for (const f of draft().files || []) {
      const chip = el("span", "attachment");
      chip.title = f.path;
      if (f.mime) {
        const img = el("img");
        img.src = imageURL(project.id, f.path);
        img.alt = "";
        chip.append(img);
      }
      chip.append(f.name);
      const remove = actionIcon(el("button"), "close", "Remove attachment");
      remove.title = remove.ariaLabel = "Remove " + f.name;
      remove.onclick = () => {
        draft().files = draft().files.filter((x) => x.id !== f.id);
        save();
        drawFiles();
        $(".send").disabled = !canSend() || getContext().busy;
      };
      chip.append(remove);
      node.append(chip);
    }
    if (uploads.get(currentKey)) node.append(el("small", "", "Uploading…"));
    void busy;
  }

  async function addFiles(files) {
    const { currentKey, project } = getContext();
    if (!currentKey || input.disabled || !files.length) return;
    const key = currentKey,
      target = project.id,
      d = draft();
    uploads.set(key, (uploads.get(key) || 0) + 1);
    drawFiles();
    $(".send").disabled = true;
    try {
      for (const f of files) {
        const item = await stage(target, f);
        (d.files ??= []).push(item);
        save();
      }
    } catch (e) {
      notice(e.message, "error");
    } finally {
      uploads.set(key, uploads.get(key) - 1);
      const latest = getContext();
      if (latest.currentKey === key) {
        drawFiles();
        $(".send").disabled = latest.busy || !canSend();
      }
    }
  }

  $("#attach").onclick = () => $("#files").click();
  $("#files").onchange = (e) => {
    addFiles([...e.target.files]);
    e.target.value = "";
  };
  box.ondragover = (e) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      box.classList.add("drag");
    }
  };
  box.ondragleave = () => box.classList.remove("drag");
  box.ondrop = (e) => {
    box.classList.remove("drag");
    if (e.dataTransfer.files.length) {
      e.preventDefault();
      addFiles([...e.dataTransfer.files]);
    }
  };
  input.onpaste = (e) => {
    if (e.clipboardData.files.length) {
      e.preventDefault();
      addFiles([...e.clipboardData.files]);
    }
  };

  return { drawFiles, addFiles };
}
