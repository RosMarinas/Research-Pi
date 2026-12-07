import { randomUUID } from "node:crypto";
import {
  Container,
  Text,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { shareSession } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/session-share.js";
import { reportBug } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/bug-report.js";

// Receipts survive a bridge reconnect. Only the browser holding the unguessable
// request ID can answer. Credentials are passed to Core and never enter history.
export function createWebWorkflow(runtime, mode) {
  let active;
  function finish(op, error) {
    op.done = true;
    clearTimeout(op.timer);
    op.question = op.answer = op.cancelView = undefined;
    op.events = [];
    if (error)
      op.error = op.controller.signal.aborted ? "Cancelled" : error.message;
  }
  const snapshot = (op) => ({
    done: op.done,
    error: op.error,
    message: op.message,
    question: op.question,
    events: op.events,
  });
  function arm(op) {
    clearTimeout(op.timer);
    op.timer = setTimeout(() => cancel(op), 90000);
    op.timer.unref();
  }
  function cancel(op) {
    op.controller.abort();
    op.cancelView?.();
  }
  function question(op, value, deliver, dismiss) {
    op.question = { ...value, id: randomUUID() };
    op.answer = deliver;
    op.cancelView = dismiss;
  }
  function nativeContext(op) {
    const editor = new Container(),
      editorContainer = new Container();
    return {
      session: runtime.session,
      editor,
      editorContainer,
      keybindings: mode.keybindings,
      showStatus: (text) => {
        op.message = stripTerminalSequences(text);
      },
      showError: (text) => {
        op.error = stripTerminalSequences(text);
      },
      ui: {
        terminal: mode.ui.terminal,
        requestRender() {},
        setFocus(component) {
          op.question = op.answer = op.cancelView = undefined;
          if (component === editor) return;
          const description = component.children
            .filter((c) => c instanceof Text)
            .slice(0, -1)
            .flatMap((c) => c.render(100))
            .map(stripTerminalSequences)
            .join("\n")
            .trim();
          if (component.onSelectCallback) {
            question(
              op,
              {
                type: "select",
                message: description,
                options: component.options.map((s) => ({ id: s, label: s })),
              },
              (v) => component.onSelectCallback(v),
              () => component.onCancelCallback(),
            );
          } else if (component.onSubmitCallback) {
            question(
              op,
              {
                type: "editor",
                message: description,
                prefill: component.editor.getText(),
              },
              (v) => component.onSubmitCallback(v),
              () => component.onCancelCallback(),
            );
          } else {
            op.message = component.loader?.message || "Working…";
            op.cancelView = () => component.handleInput("\x1b");
          }
          if (op.controller.signal.aborted) op.cancelView?.();
        },
      },
    };
  }
  async function run(op, name, data) {
    const session = runtime.session;
    if (name === "share") {
      if (
        data.confirmed !== true ||
        data.destination !==
          session.settingsManager.getSessionShareDestination()
      )
        throw Error("Confirm the current share destination first");
      return shareSession(nativeContext(op));
    }
    if (name === "bug") return reportBug(nativeContext(op), data.hint);
    if (name === "compact") {
      op.message = "Compacting…";
      op.cancelView = () => session.abortCompaction();
      await session.compact(data.hint || undefined);
      op.message = "Context compacted";
      return;
    }
    if (name === "reload") {
      const showError = mode.showError;
      mode.showError = function (text, ...args) {
        op.error = String(text);
        return showError.call(this, text, ...args);
      };
      try {
        await mode.handleReloadCommand();
        op.message = "Reloaded";
      } finally {
        mode.showError = showError;
      }
      return;
    }
    if (name !== "login") throw Error("Unsupported workflow");
    const provider = mode
      .getLoginProviderOptions()
      .find((p) => p.id === data.provider && p.authType === data.method);
    if (!provider?.method?.login)
      throw Error("Provider does not offer this login method");
    await session.modelRuntime.login(
      provider.id,
      provider.authType,
      {
        signal: op.controller.signal,
        notify(event) {
          if (event.type === "progress") op.message = event.message;
          else op.events = [...op.events.slice(-7), event];
        },
        prompt(prompt) {
          const signal = prompt.signal
            ? AbortSignal.any([op.controller.signal, prompt.signal])
            : op.controller.signal;
          return new Promise((resolve, reject) => {
            const abort = () => {
              op.question = op.answer = undefined;
              reject(Error("Login cancelled"));
            };
            if (signal.aborted) return abort();
            signal.addEventListener("abort", abort, { once: true });
            const { signal: ignored, ...fields } = prompt;
            question(
              op,
              fields,
              (v) => {
                signal.removeEventListener("abort", abort);
                resolve(v);
              },
              abort,
            );
          });
        },
      },
      { getDeviceId: () => session.settingsManager.getOrCreateDeviceId() },
    );
    await mode.updateAvailableProviderCount();
    op.message = "Signed in to " + provider.name;
  }
  return {
    start(sessionId, id, name, data = {}) {
      if (
        runtime.session.sessionId !== sessionId ||
        !runtime.session.isIdle ||
        (active && !active.done)
      )
        throw Error("Finish the current operation first");
      const op = (active = {
        sessionId,
        id,
        controller: new AbortController(),
        events: [],
        done: false,
        message: "Working…",
      });
      arm(op);
      setImmediate(() =>
        run(op, name, data).then(
          () => finish(op),
          (error) => finish(op, error),
        ),
      );
      return { id };
    },
    action(sessionId, { id, action, questionId, value }) {
      const op = active;
      if (!op || op.id !== id || op.sessionId !== sessionId)
        throw Error("Workflow has ended");
      if (!op.done) arm(op);
      if (action === "cancel" && !op.done) cancel(op);
      if (action === "answer") {
        if (
          !op.question ||
          op.question.id !== questionId ||
          typeof value !== "string" ||
          value.length > 16000 ||
          (op.question.type === "select" &&
            !op.question.options.some((o) => o.id === value))
        )
          throw Error("Invalid or expired answer");
        const deliver = op.answer;
        op.question = op.answer = undefined;
        deliver(value);
      }
      return snapshot(op);
    },
    dispose() {
      if (active && !active.done) cancel(active);
    },
  };
}
