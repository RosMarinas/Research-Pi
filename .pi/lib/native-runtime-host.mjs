import { manageQueuedTurns } from "./turn-queue.mjs";
import { bindWebTree, webTree } from "./web-tree.mjs";
import { runtimePerformance } from "./runtime-performance.mjs";
import { chmod, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { InteractiveMode } from '../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js';
import { NativeTerminal } from './native-terminal.mjs';
import { createDesktopTerminal } from './web-terminal.mjs';
import { installPresentationWindow } from './runtime-memory.mjs';
import { disposeAllSubagentRegistries } from './subagent-registry.mjs';
import { disposeAllRunSupervisors } from './run-supervisor.mjs';

export async function createNativeRuntimeHost({ runtime, terminalSocket, instance, tuiMode = runtime.startupTuiMode ?? "fullscreen", configureMode = () => {}, suspendUnobserved = false, onShutdown = async()=>{} }) {
  let desktop, closing = false, inputSocket, observerCount = 0, observed = !suspendUnobserved;
  const terminal = new NativeTerminal({output: event => desktop?.broadcast(event)});
  const mode = new InteractiveMode(runtime, { terminal, tuiMode,
    startupDiagnostics: runtime.diagnostics, initialThemeSetting: runtime.services.settingsManager.getTheme(),
    initialMessage: runtime.startupInput?.initialMessage, initialImages: runtime.startupInput?.initialImages,
    initialMessages: runtime.startupMessages,
  });
  // The native Leader and attached Pi workers share this editor. Keep ordinary
  // native commands (including the explicitly addressed /steer @actor form).
  const baseAutocomplete = mode.createBaseAutocompleteProvider.bind(mode);
  mode.createBaseAutocompleteProvider = () => {
    const provider = baseAutocomplete();
    provider.commands = [
      { name: "steer", description: "Guide the active task now (default)" },
      { name: "squeue", description: "Queue a message or manage pending messages" },
      ...provider.commands.filter(cmd => !["steer", "squeue"].includes(cmd.name)),
    ];
    return provider;
  };
  const setupSubmit = mode.setupEditorSubmitHandler.bind(mode);
  mode.setupEditorSubmitHandler = () => {
    setupSubmit();
    const submit = mode.defaultEditor.onSubmit;
    mode.defaultEditor.onSubmit = async raw => {
      const text = raw.trim();
      const command = /^\/(squeue|steer)(?:\s+([\s\S]*))?$/.exec(text);
      if (command?.[1] === "steer" && /^(?:--preempt\s+)?@\S+\s/.test(command[2] ?? "")) return submit(raw);
      if (!command && (!text || /^[!/]/.test(text) || (!runtime.session.isStreaming && !runtime.session.isCompacting))) return submit(raw);
      const body = command ? command[2]?.trim() : text;
      if (!body && command?.[1] === "squeue") {
        try { await manageQueuedTurns(runtime.session, mode); }
        catch (error) { mode.showError(error.message); }
        return;
      }
      if (!body) { mode.showStatus(`Usage: /${command[1]} <message>`); return; }
      const behavior = command?.[1] === "squeue" ? "followUp" : "steer";
      if (runtime.session.isCompacting) { mode.queueCompactionMessage(body, behavior); return; }
      mode.editor.addToHistory?.(text);
      mode.editor.setText("");
      try {
        await runtime.session.prompt(body, { streamingBehavior: behavior, expandPromptTemplates: false });
      } catch (error) {
        if (!mode.editor.getText()) mode.editor.setText(raw);
        mode.showError(error.message);
      }
      mode.updatePendingMessagesDisplay();
      mode.ui.requestRender();
    };
  };
  if (runtime.memoryControl) {
    runtime.memoryControl.presentationObserved = false;
    runtime.memoryControl.presentation = installPresentationWindow(mode);
    runtime.memoryControl.blocked = () => mode.extensionDialogs.length > 0 || !runtime.session.isIdle || runtime.session.isCompacting
      || mode.pendingUserInputs.length > 0 || mode.compactionQueuedMessages.length > 0 || Boolean(mode.bashComponent) || mode.pendingBashComponents.length > 0 || mode.pendingTools.size > 0;
  }
  const setProgress = terminal.setProgress.bind(terminal);
  terminal.setProgress = active => setProgress(active && observed);
  const requestRender = mode.ui.requestRender.bind(mode.ui);
  mode.ui.requestRender = (...args) => {
    if (!observed) { runtimePerformance.count('rendersSuppressed'); return; }
    runtimePerformance.count('renderRequests'); requestRender(...args);
  };
  const setObserved = count => {
    observerCount = count;
    if (runtime.memoryControl) runtime.memoryControl.presentationObserved = count > 0;
    const next = !suspendUnobserved || count > 0;
    if (next === observed) return;
    observed = next;
    if (observed) mode.ui.renderNow(true);
    else terminal.setProgress(false);
  };
  const state = () => ({ready: !closing && mode.isInitialized, cwd: runtime.cwd, sessionId:runtime.session.sessionId,
    emptyUnpersistedSession: !runtime.session.messages.some(message => message.role === 'user' || message.role === 'assistant')
      && (!runtime.session.sessionFile || !existsSync(runtime.session.sessionFile)),
    idle:runtime.session.isIdle, model:runtime.session.model && {id:runtime.session.model.id,provider:runtime.session.model.provider}});
  // Native quit is a presentation detach. Runtime disposal is only explicit stop.
  const nativeShutdown = mode.shutdown.bind(mode);
  mode.shutdown = async options => {
    if (options?.fromSignal) return close();
    mode.shutdownRequested = false; mode.isShuttingDown = false; desktop?.detach();
  };
  const trackedSockets = new WeakSet();
  const activeInputSockets = new Set();
  const recordInputSocket = socket => {
    if (!socket || socket.destroyed || socket.observer) return;
    activeInputSockets.delete(socket);
    activeInputSockets.add(socket);
    inputSocket = socket;
    if (!trackedSockets.has(socket)) {
      trackedSockets.add(socket);
      socket.once('close', () => {
        activeInputSockets.delete(socket);
        if (inputSocket === socket) {
          const remaining = [...activeInputSockets].filter(s => !s.destroyed && !s.observer);
          inputSocket = remaining.at(-1);
        }
      });
    }
  };
  const currentActionSocket = () => {
    if (inputSocket && !inputSocket.destroyed && !inputSocket.observer) return inputSocket;
    const remaining = [...activeInputSockets].filter(s => !s.destroyed && !s.observer);
    inputSocket = remaining.at(-1);
    return inputSocket ?? desktop?.activeClient?.();
  };
  desktop = await createDesktopTerminal({path:terminalSocket,instance,
    reconnectWeb: () => webTree()?.reconnectWeb?.(),
    terminal:{
      write:(data,socket)=>{recordInputSocket(socket);terminal.input(data)},
      resize:(c,r,socket)=>{if(socket)recordInputSocket(socket);terminal.resize(c,r)},
      capabilities:({kitty},socket)=>{if(socket)recordInputSocket(socket);terminal.kittyProtocolActive=kitty},
      snapshot:(socket)=>{if(socket)recordInputSocket(socket);return terminal.snapshot()},
    },onObserversChanged:setObserved,state,stop:()=>void close()});
  terminal.requestAction = (action, params) => desktop.requestAction(currentActionSocket(), action, params);
  terminal.captureActionClient = () => {
    const socket = currentActionSocket();
    return (action, params) => desktop.requestAction(socket, action, params);
  };
  const externalEdit = async (editor, command) => {
    const epoch = runtime.session.sessionId, revision = editor.getText();
    try { const result = await desktop.requestAction(currentActionSocket(), 'external-editor', { command, content: editor.getExpandedText?.() ?? revision });
      if (result?.status === 'complete' && epoch === runtime.session.sessionId && editor.getText() === revision) editor.setText(result.content);
    } catch(error) { mode.showError(error.message); } finally { mode.ui.requestRender(true); }
  };
  mode.handleOpenExternalEditor = () => externalEdit(mode.editor, mode.settingsManager.getExternalEditorCommand());
  mode.handleCtrlZ = () => { void desktop.requestAction(currentActionSocket(),'suspend').catch(e=>mode.showError(e.message)); };
  const showEditor = mode.showExtensionEditor.bind(mode);
  mode.showExtensionEditor = (...args) => { const pending = showEditor(...args), view = mode.extensionEditor; if (view) view.handleOpenExternalEditor = () => externalEdit(view.editor, view.externalEditorCommand); return pending; };
  if (process.platform !== "win32") await chmod(terminalSocket,0o600);
  configureMode({ mode, terminal, navigate: target => desktop.broadcast({ type: "navigate", target }) });
  const releaseWebTree = bindWebTree(runtime, mode, () => Boolean(desktop.activeClient()));
  const ready = mode.init();
  await ready;
  // Original input/command loop: no replicated slash parser or substitute editor.
  const run = mode.run().catch(error=>{if (!closing) { console.error('Native presentation: '+error.message);void close();}});
  if (runtime.startupResume) void mode.defaultEditor.onSubmit("/resume");
  async function close() {
    if (closing) return; closing = true;
    const errors = [];
    const runStep = async fn => { try { await fn(); } catch (error) { errors.push(error); } };
    await runStep(() => releaseWebTree());
    await runStep(() => { mode.shutdown = nativeShutdown; mode.stop(); });
    await runStep(() => runtime.dispose());
    await runStep(() => disposeAllSubagentRegistries());
    await runStep(() => disposeAllRunSupervisors());
    await runStep(() => desktop?.close());
    await runStep(() => terminal.dispose());
    if (process.platform !== "win32") await runStep(() => unlink(terminalSocket).catch(e => { if (e?.code !== 'ENOENT') throw e; }));
    await runStep(() => onShutdown());
    if (errors.length) {
      console.error('Native Runtime close error: ' + errors.map(e => e?.message ?? String(e)).join('; '));
    }
  }
  return {runtime,mode,terminal,state,close,run,get observed(){return observed},get observers(){return observerCount},
    canHibernate: () => !closing && observerCount === 0 && runtime.session.isIdle && !runtime.session.isCompacting
      && mode.extensionDialogs.length === 0 && mode.pendingUserInputs.length === 0 && mode.compactionQueuedMessages.length === 0
      && !mode.bashComponent && mode.pendingBashComponents.length === 0 && mode.pendingTools.size === 0};
}
