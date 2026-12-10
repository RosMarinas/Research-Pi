import { createDialogChrome, h } from "./ui.js";
import { openPaneDialog } from "./pane-dialog.js";
import { bridgeStarting } from "./api.js";

export async function runSessionWorkflow(surface, command, name, params, valid) {
  const { dlg, closeBtn, body, footer } = createDialogChrome({
    className: "session-controls-dialog",
    title: "/" + name,
  });
  const spinner = h("span", { className: "workflow-spinner", "aria-hidden": "true" });
  const message = h("p");
  const events = h("div", { className: "workflow-events" });
  const question = h("div", { className: "workflow-question" });
  const cancel = h("button", { type: "button", className: "ui-btn ui-btn-ghost", onclick: () => dlg.close() }, "Cancel");
  body.className = "workflow-body";
  body.append(h("div", { className: "workflow-status" }, spinner, message), events, question);
  footer.append(cancel);
  closeBtn.onclick = () => dlg.close();
  surface.append(dlg);

  const id = crypto.randomUUID();
  let ended = false, error, previousEvents, previousQuestion;
  const action = (type, extra = {}) => command("workflow.action", { id, action: type, ...extra });

  function addLink(url, label) {
    try {
      const target = new URL(url);
      if (target.protocol === "https:" || target.protocol === "http:")
        events.append(h("a", { className: "ui-btn ui-btn-sm", href: target.href, target: "_blank", rel: "noopener noreferrer" }, label || target.host));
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
        if (text) events.append(h("p", null, text));
        if (event.url) addLink(event.url, "Open sign-in page");
        if (event.verificationUri) addLink(event.verificationUri, "Verify device");
        for (const link of event.links || []) addLink(link.url, link.label);
      }
    }
    const q = state.question;
    if (previousQuestion === q?.id) return;
    previousQuestion = q?.id;
    question.replaceChildren();
    if (!q) return;
    const isSelect = q.type === "select";
    const field = isSelect
      ? h("select", null, q.options.map((o) => new Option(o.label, o.id)))
      : h(q.type === "editor" ? "textarea" : "input", {
          type: q.type === "editor" ? undefined : ["manual_code", "secret"].includes(q.type) ? "password" : "text",
          rows: q.type === "editor" ? 4 : undefined,
          autocomplete: "off",
          placeholder: q.placeholder || "",
          value: q.prefill || "",
        });
    const submit = h("button", {
      type: "button",
      className: "ui-btn ui-btn-primary",
      onclick: async () => {
        submit.disabled = true;
        try {
          await action("answer", { questionId: q.id, value: field.value });
          if (previousQuestion === q.id) question.replaceChildren();
        } catch (e) {
          message.textContent = e.message;
          submit.disabled = false;
        }
      },
    }, "Continue");
    question.append(h("label", null, q.message, field), submit);
    field.focus();
  }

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
    dlg.remove();
  }
}
