import { bindWebTree } from "./web-tree.mjs";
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
      { name: "squeue", description: "Send after the current task finishes" },
      { name: "steer", description: "Guide the active task now" },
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
      if (!body) { mode.showStatus(`Usage: /${command[1]} <message>`); return; }
      const behavior = command?.[1] === "steer" ? "steer" : "followUp";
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
  desktop = await createDesktopTerminal({path:terminalSocket,instance,
    terminal:{write:(data,socket)=>{inputSocket=socket;terminal.input(data)},resize:(c,r)=>terminal.resize(c,r),capabilities:({kitty})=>{terminal.kittyProtocolActive=kitty},snapshot:()=>terminal.snapshot()},onObserversChanged:setObserved,state,stop:()=>void close()});
  terminal.requestAction = (action, params) => desktop.requestAction(inputSocket, action, params);
  terminal.captureActionClient = () => {
    const socket = inputSocket;
    return (action, params) => desktop.requestAction(socket, action, params);
  };
  const externalEdit = async (editor, command) => {
    const epoch = runtime.session.sessionId, revision = editor.getText();
    try { const result = await desktop.requestAction(inputSocket, 'external-editor', { command, content: editor.getExpandedText?.() ?? revision });
      if (result?.status === 'complete' && epoch === runtime.session.sessionId && editor.getText() === revision) editor.setText(result.content);
    } catch(error) { mode.showError(error.message); } finally { mode.ui.requestRender(true); }
  };
  mode.handleOpenExternalEditor = () => externalEdit(mode.editor, mode.settingsManager.getExternalEditorCommand());
  mode.handleCtrlZ = () => { void desktop.requestAction(inputSocket,'suspend').catch(e=>mode.showError(e.message)); };
  const showEditor = mode.showExtensionEditor.bind(mode);
  mode.showExtensionEditor = (...args) => { const pending = showEditor(...args), view = mode.extensionEditor; if (view) view.handleOpenExternalEditor = () => externalEdit(view.editor, view.externalEditorCommand); return pending; };
  if (process.platform !== "win32") await chmod(terminalSocket,0o600);
  configureMode({ mode, terminal, navigate: target => desktop.broadcast({ type: "navigate", target }) });
  const releaseWebTree = bindWebTree(runtime, mode);
  const ready = mode.init();
  await ready;
  // Original input/command loop: no replicated slash parser or substitute editor.
  const run = mode.run().catch(error=>{if (!closing) { console.error('Native presentation: '+error.message);void close();}});
  if (runtime.startupResume) void mode.defaultEditor.onSubmit("/resume");
  async function close() {
    if (closing) return; closing = true;
    releaseWebTree();
    mode.shutdown = nativeShutdown; mode.stop();
    await runtime.dispose(); await disposeAllSubagentRegistries(); await disposeAllRunSupervisors(); await desktop.close(); terminal.dispose();
    if (process.platform !== "win32") await unlink(terminalSocket).catch(e=>{if(e.code!=='ENOENT')throw e});
    await onShutdown();
  }
  return {runtime,mode,terminal,state,close,run,get observed(){return observed},get observers(){return observerCount},
    canHibernate: () => !closing && observerCount === 0 && runtime.session.isIdle && !runtime.session.isCompacting
      && mode.extensionDialogs.length === 0 && mode.pendingUserInputs.length === 0 && mode.compactionQueuedMessages.length === 0
      && !mode.bashComponent && mode.pendingBashComponents.length === 0 && mode.pendingTools.size === 0};
}
