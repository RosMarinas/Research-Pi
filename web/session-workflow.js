import { actionIcon } from "./icons.js";
import { openPaneDialog } from "./pane-dialog.js";
import { bridgeStarting } from "./api.js";

export async function runSessionWorkflow(
  surface,
  command,
  name,
  params,
  valid,
) {
  const dlg = document.createElement("dialog"),
    header = document.createElement("header"),
    heading = document.createElement("strong"),
    closeIcon = actionIcon(document.createElement("button"), "close", "Close"),
    body = document.createElement("section"),
    statusRow = document.createElement("div"),
    spinner = document.createElement("span"),
    message = document.createElement("p"),
    events = document.createElement("div"),
    question = document.createElement("div"),
    footer = document.createElement("footer"),
    cancel = document.createElement("button");

  dlg.className = "session-controls-dialog";
  closeIcon.type = "button";
  closeIcon.classList.add("close");
  heading.textContent = "/" + name;
  header.append(heading, closeIcon);

  body.className = "workflow-body";
  statusRow.className = "workflow-status";
  spinner.className = "workflow-spinner";
  spinner.ariaHidden = "true";
  statusRow.append(spinner, message);
  events.className = "workflow-events";
  question.className = "workflow-question";
  body.append(statusRow, events, question);

  cancel.type = "button";
  cancel.className = "ui-btn ui-btn-ghost";
  cancel.textContent = "Cancel";
  footer.append(cancel);

  dlg.append(header, body, footer);
  surface.append(dlg);

  const id = crypto.randomUUID();
  let ended = false,
    error,
    previousEvents,
    previousQuestion;
  const action = (type, extra = {}) =>
    command("workflow.action", { id, action: type, ...extra });

  function addLink(url, label) {
    try {
      const target = new URL(url);
      if (!["https:", "http:"].includes(target.protocol)) return;
      const a = document.createElement("a");
      a.className = "ui-btn ui-btn-sm";
      a.href = target.href;
      a.textContent = label || target.host;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      events.append(a);
    } catch {}
  }

  function draw(state) {
    message.textContent = state.error || state.message || "Running…";
    const serial = JSON.stringify(state.events);
    if (previousEvents !== serial) {
      previousEvents = serial;
      events.replaceChildren();
      for (const event of state.events || []) {
        const text = event.message || event.instructions || event.userCode || "";
        if (text) {
          const p = document.createElement("p");
          p.textContent = text;
          events.append(p);
        }
        if (event.url) addLink(event.url, "Open sign-in page");
        if (event.verificationUri)
          addLink(event.verificationUri, "Verify device");
        for (const link of event.links || []) addLink(link.url, link.label);
      }
    }
    const q = state.question;
    if (previousQuestion === q?.id) return;
    previousQuestion = q?.id;
    question.replaceChildren();
    if (!q) return;
    const label = document.createElement("label");
    label.textContent = q.message;
    question.append(label);
    const select = q.type === "select",
      field = document.createElement(
        select ? "select" : q.type === "editor" ? "textarea" : "input",
      );
    if (select) for (const o of q.options) field.add(new Option(o.label, o.id));
    else {
      if (field.tagName === "INPUT")
        field.type = ["manual_code", "secret"].includes(q.type)
          ? "password"
          : "text";
      if (field.tagName === "TEXTAREA") field.rows = 4;
      field.autocomplete = "off";
      field.placeholder = q.placeholder || "";
      field.value = q.prefill || "";
    }
    label.append(field);
    const submit = document.createElement("button");
    submit.type = "button";
    submit.className = "ui-btn ui-btn-primary";
    submit.textContent = "Continue";
    question.append(submit);
    submit.onclick = async () => {
      submit.disabled = true;
      const value = field.value;
      try {
        await action("answer", { questionId: q.id, value });
        if (previousQuestion === q.id) question.replaceChildren();
      } catch (e) {
        message.textContent = e.message;
        submit.disabled = false;
      }
    };
    field.focus();
  }

  closeIcon.onclick = cancel.onclick = () => dlg.close();
  openPaneDialog(dlg);
  try {
    try {
      await command("workflow.start", { name, ...params }, id);
    } catch (e) {
      if (name !== "reload" || !bridgeStarting(e)) throw e;
    }
    let lastContact = Date.now();
    while (dlg.open && dlg.isConnected && valid()) {
      let state;
      try {
        state = await action("status");
        lastContact = Date.now();
      } catch (e) {
        if (!bridgeStarting(e) || Date.now() - lastContact > 30000) throw e;
      }
      if (state) {
        draw(state);
        if (state.done) {
          ended = true;
          spinner.hidden = true;
          error = state.error;
          message.textContent = error || state.message || "Done";
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    if (error) throw Error(error);
    return ended ? message.textContent : "Cancelled";
  } finally {
    if (!ended && valid()) await action("cancel").catch(() => {});
    if (dlg.open) dlg.close();
    // openPaneDialog restores the owning pane when the queued close event fires.
    dlg.remove();
  }
}
