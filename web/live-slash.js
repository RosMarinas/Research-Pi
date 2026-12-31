import { copyToClipboard } from "./clipboard.js";
import { hasDraft } from "./drafts.js";
import { api, bridgeStarting } from "./api.js";
import { isPaneCommand, webCoreCommands } from "./commands.js";
import { waitFor } from "./ui.js";

/**
 * Create the slash-command executor and model/usage dialog launchers for a live conversation pane.
 */
export function createSlashController({
  $,
  root,
  surface,
  signal,
  input,
  liveEvents,
  memory,
  uploads,
  draft,
  save,
  notice,
  canSend,
  showQuote,
  command,
  refresh,
  send,
  notifyShell,
  getHistoryUI,
  state,
}) {
  async function showModels(focusWindow = false) {
    const session = state.session;
    if (!session) return;
    const turn = state.epoch,
      owner = session.sessionId;
    const { openModelPanel } = await import("./models-panel.js");
    await openModelPanel({
      root,
      project: state.project,
      session,
      role: state.actor === "leader" ? "leader" : state.actorInfo?.role || "general",
      hostEvents: liveEvents,
      focusWindow,
      api,
      command,
      valid: () => turn === state.epoch && owner === state.session?.sessionId,
      refresh: () => refresh(turn),
    }).catch((e) => notice(e.message, "error"));
  }

  async function openUsage() {
    const session = state.session;
    if (!session) return;
    const { showUsage } = await import("./usage.js");
    return showUsage(
      root,
      session,
      state.actor,
      () => showModels(true),
      state.actorUsage,
      state.nativeHistoryQuery
        ? () => api("/api/projects/" + state.project.id + "/usage?" + state.nativeHistoryQuery)
        : null,
    );
  }

  async function executeSlash(op) {
    if (!state.currentKey || state.busy || input.disabled) return;
    if (
      (draft().files?.length || uploads.get(state.currentKey)) &&
      !op.fromToolbar &&
      op.kind !== "conversation-message" && op.action !== "tree"
    ) {
      notice("Send or remove attachments before running a command");
      return;
    }
    if (uploads.get(state.currentKey)) return;
    if (op.kind === "conversation-message") {
      if (op.actorId !== state.actor) throw Error("Actor switched");
      return send(op);
    }
    const turn = state.epoch,
      key = state.currentKey,
      old = input.value,
      snapshot = JSON.stringify(draft()),
      owner = state.session.sessionId;

    async function finishSwitch(message, destination) {
      const source = memory.drafts[key];
      if (!op.fromToolbar && source?.text === old) {
        source.text = "";
        if (!hasDraft(source)) delete memory.drafts[key];
        save();
      }
      if (turn === state.epoch) {
        await refresh(turn);
        if (destination && state.session?.sessionId !== destination) {
          const ready = await waitFor(async () => {
            if (turn !== state.epoch) return true;
            await refresh(turn);
            return state.session?.sessionId === destination;
          }, { signal, events: liveEvents, interval: 400, timeout: 15000 });
          if (turn !== state.epoch) return;
          if (!ready) throw Error("The Host switched sessions. Refresh to reconnect this pane.");
        }
        notice(message);
      }
    }

    async function newThroughTerminal() {
      await command("terminal.command", { command: "/new" });
      const switched = await waitFor(async () => {
        if (turn !== state.epoch) return true;
        try {
          const current = await command("state", { view: "actor" });
          return current?.ready && current.sessionId && current.sessionId !== owner;
        } catch (error) {
          if (!bridgeStarting(error)) throw error;
          return false;
        }
      }, { signal, events: liveEvents, interval: 400, timeout: 30000 });
      if (turn !== state.epoch) return;
      if (!switched) throw Error("The Host did not confirm a new session. Check the Pi terminal.");
      await finishSwitch("New session started");
    }

    state.busy = true;
    notice("");
    $(".send").disabled = true;
    try {
      const commandName = op.name || op.action;
      const arg =
        op.kind === "semantic-action"
          ? op.args.trim()
          : op.command.slice(commandName.length + 1).trim();
      if (state.actor !== "leader" && !isPaneCommand(commandName, arg))
        throw Error("This Actor supports pane controls without arguments; use its model panel to configure the role.");
      if (!state.session.webCatalogId && webCoreCommands.some((cmd) => cmd.name === commandName) &&
          ["settings", "login", "logout", "share", "bug", "reload", "trust", "scoped-models", "hotkeys", "changelog", "export", "import"].includes(commandName)) {
        throw Error("Restart this worktree’s Host to use /" + commandName);
      }
      if (!state.session.webCatalogId && commandName === "compact") {
        await command("terminal.command", { command: op.command });
        await finishSwitch("Command sent");
        return;
      }
      if (op.source === "skill" || op.source === "prompt") {
        await command("catalog.command", { command: op.command });
      } else if (op.source === "extension" && commandName === "runtime" && (!arg || arg === "board")) {
        notifyShell("runtime");
      } else if (op.source === "extension" && commandName === "watch") {
        const selector = arg.replace(/(?:^|\s)--here(?=\s|$)/g, " ").trim();
        if (selector) {
          const view = await command("actor.read", { actorId: selector });
          if (turn !== state.epoch) return;
          notifyShell("watch", view.actor.id);
        } else notifyShell("watch");
      } else if ((["model", "thinking"].includes(commandName) || (op.source === "extension" && commandName === "models")) && !arg) {
        await showModels();
      } else if (commandName === "model") {
        const list = await command("models");
        if (turn !== state.epoch) return;
        const id = arg;
        if (!id || turn !== state.epoch) return;
        if (owner !== state.session.sessionId) throw Error("Session changed");
        const m =
          list.find((x) => x.provider + "/" + x.id === id) ||
          list.find((x) => x.id === id);
        if (!m) throw Error("Model unavailable");
        await command("model.set", { id: m.id, provider: m.provider });
      } else if (commandName === "thinking") {
        const level = arg;
        if (!level || turn !== state.epoch) return;
        if (owner !== state.session.sessionId) throw Error("Session changed");
        await command("thinking.set", { level });
      } else if (commandName === "name") {
        const result = arg ? await command("session.name", { name: arg }) : null;
        if (turn === state.epoch) notice(result?.name || state.session.name || "Usage: /name <name>");
      } else if (commandName === "usage" || (commandName === "session" && state.actor !== "leader")) {
        if (arg) throw Error("/" + commandName + " takes no arguments");
        await openUsage();
      } else if (commandName === "copy") {
        if (!state.lastReply) throw Error("No reply to copy");
        if (!(await copyToClipboard(state.lastReply))) throw Error("Copy failed");
        notice("Copied");
      } else if (commandName === "tree") {
        if (arg) throw Error("/tree takes no arguments");
        if (input.value.trim() === "/tree") {
          input.value = "";
          input.dispatchEvent(new Event("input"));
        }
        await getHistoryUI().open();
        return;
      } else if (["login", "logout", "reload", "share", "bug", "compact"].includes(commandName)) {
        if (arg && !["login", "bug", "compact"].includes(commandName)) throw Error("/" + commandName + " takes no arguments");
        const valid = () => turn === state.epoch && owner === state.session?.sessionId;
        let params = { hint: arg };
        const { controlDialog } = await import("./session-controls.js");
        if (["login", "logout", "share"].includes(commandName)) {
          let data = await command("session.controls", { name: commandName });
          if (!valid()) return;
          if (commandName === "login" && arg) data = data.filter((p) => p.id.toLowerCase() === arg.toLowerCase());
          params = await controlDialog(surface, commandName, data);
          if (!params || !valid()) return;
        }
        if (commandName === "logout") notice((await command("session.controls", { name: commandName, change: params })).message);
        else {
          const { runSessionWorkflow } = await import("./session-workflow.js");
          const result = await runSessionWorkflow(surface, command, commandName, params, valid);
          if (!valid()) return;
          if (commandName === "reload" || commandName === "login") state.catalogSession = null;
          notice(result);
        }
      } else if (["session", "settings", "trust", "scoped-models", "hotkeys", "changelog"].includes(commandName)) {
        if (arg) throw Error("/" + commandName + " takes no arguments");
        if (commandName === "session" && !state.session.webCatalogId) {
          notice([state.session.name, state.session.sessionId, state.session.model?.id].filter(Boolean).join(" · "));
          return;
        }
        const { controlDialog } = await import("./session-controls.js");
        const params = { name: commandName };
        const data = await command("session.controls", params);
        if (turn !== state.epoch || owner !== state.session.sessionId) return;
        const change = await controlDialog(surface, commandName, data);
        if (change) {
          if (turn !== state.epoch || owner !== state.session.sessionId) throw Error("Session changed");
          notice((await command("session.controls", { ...params, change })).message);
          if (commandName === "settings") state.catalogSession = null;
        }
      } else if (["export", "import"].includes(commandName) && op.source !== "extension") {
        const { chooseSessionFile, transferSession } = await import("./session-files.js");
        const selected = await chooseSessionFile(surface, commandName, arg);
        if (!selected) return;
        if (turn !== state.epoch || owner !== state.session.sessionId) throw Error("Active session changed");
        const result = await transferSession(state.project, owner, commandName, selected);
        if (turn !== state.epoch) return;
        if (commandName === "import") {
          if (result.cancelled) { notice("Import cancelled"); return; }
          await finishSwitch("Session imported", result.sessionId);
          return;
        }
        notice("Session exported");
      } else if (["fork", "clone", "new"].includes(commandName)) {
        if (arg) throw Error("/" + commandName + " takes no arguments");
        if (commandName === "new" && !state.session.treeNavigation) return await newThroughTerminal();
        const clone = commandName === "clone";
        let entryId = op.entryId;
        if (commandName === "fork" && !entryId) {
          const { selectSession } = await import("./resume.js");
          const choices = command("session.fork.choices").then((rows) => rows.map((row) => ({ id: row.entryId, name: row.text })));
          entryId = await selectSession(root, choices, null, { fork: true });
          if (!entryId) return;
        }
        if (turn !== state.epoch || owner !== state.session.sessionId) throw Error("Active session changed");
        const id = crypto.randomUUID();
        try { await command(commandName === "new" ? "session.new" : "session.fork", { entryId, clone }, id); }
        catch (error) {
          // Older Hosts reuse this rejection for several pre-dispatch checks.
          // Their terminal endpoint independently checks dialogs and drafts.
          if (commandName === "new" && error.message === "Finish the current dialog or terminal draft first")
            return await newThroughTerminal();
          if (error.message !== "Native bridge disconnected") throw error;
        }
        let result;
        const confirmed = await waitFor(async () => {
          if (turn !== state.epoch) return true;
          try { result = await command("session.fork.status", { id }); }
          catch (error) { if (!bridgeStarting(error)) throw error; }
          return result && !result.pending;
        }, { signal, events: liveEvents, interval: 400, timeout: 30000 });
        if (turn !== state.epoch) return;
        if (!confirmed) throw Error("Session change unconfirmed. Refresh before retrying.");
        if (result.error) throw Error(result.error);
        if (result.cancelled) { notice("Cancelled"); return; }
        const targetKey = JSON.stringify([state.project.id, state.actor, result.destination]);
        if (result.editorText && !hasDraft(memory.drafts[targetKey] || {})) {
          memory.drafts[targetKey] = { text: result.editorText };
          if (state.currentKey === targetKey) input.value = result.editorText;
          save();
        }
        await finishSwitch(commandName === "new" ? "New session started" : clone ? "Session cloned" : "Session forked", result.destination);
        return;
      } else if (commandName === "resume") {
        const { selectSession } = await import("./resume.js");
        const base = "/api/projects/" + state.project.id;
        const sessions = api(base + "/sessions");
        if (turn !== state.epoch || state.session.sessionId !== owner) return;
        const selected = await selectSession(root, sessions, owner, {
          search: (query) => api(base + "/sessions", { query }),
        });
        if (!selected) return;
        if (turn !== state.epoch || state.session.sessionId !== owner)
          throw Error("Active session changed");
        notice("Resuming session…");
        await api(base + "/resume", {
          instance: state.project.instance,
          sessionId: owner,
          target: selected,
        });
        await finishSwitch("Session resumed", selected);
        return;
      } else if (op.source === "extension") {
        state.runtimeNoticePending = commandName === "runtime";
        try {
          await command("catalog.command", { command: op.command });
        } catch (error) {
          state.runtimeNoticePending = false;
          throw error;
        }
      } else await command("terminal.command", { command: op.command });

      if (!op.fromToolbar && turn === state.epoch && input.value === old && JSON.stringify(draft()) === snapshot) {
        delete memory.drafts[key];
        save();
        input.value = "";
        showQuote();
        input.dispatchEvent(new Event("input"));
      }
      if (turn === state.epoch) await refresh(turn);
    } catch (e) {
      if (turn === state.epoch) notice(e.message, "error");
    } finally {
      if (turn === state.epoch) {
        state.busy = false;
        $(".send").disabled = input.disabled || !canSend();
      }
    }
  }

  return { executeSlash, showModels, openUsage };
}
