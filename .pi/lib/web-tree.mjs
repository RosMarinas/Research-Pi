import { queuedTurns, changeQueuedTurn } from "./turn-queue.mjs";
import {createWebWorkflow} from "./web-workflows.mjs";
import {webControls} from "./web-controls.mjs";
// The native host owns the live AgentSession. Extensions may be loaded through
// a separate module cache, so expose only these session-scoped operations.
const slot = Symbol.for("research-pi.web-tree");
export const webTree = () => globalThis[slot];

export function bindWebTree(runtime, mode, hasInteractiveTerminal) {
  const operations = new Map();
  let running;
  function lookup(sessionId, id) {
    const op = operations.get(id);
    if (!op || op.sessionId !== sessionId) throw Error("Navigation no longer available");
    return op;
  }
  const workflow = createWebWorkflow(runtime,mode);
  const tree = {
    workflow,
    hasInteractiveTerminal,
    prompt(text, options, onError) {
      const session = runtime.session;
      return new Promise((resolve, reject) => {
        let acknowledged = false;
        session.prompt(text, {...options, source:"extension", preflightResult: status => {
          acknowledged = true;
          resolve({accepted:true, status});
        }}).then(() => {
          if (!acknowledged) {
            acknowledged = true;
            resolve({accepted:false});
          }
        }, error => {
          if (!acknowledged) {
            acknowledged = true;
            reject(error);
          } else if (runtime.session === session) onError(error);
        });
      });
    },
    turnState() {
      const session = runtime.session;
      const items = queuedTurns(session, mode);
      const preview = messages => messages.map(text => text.slice(0, 200));
      const steering = [...session.getSteeringMessages(), ...(mode.compactionQueuedMessages || []).filter(m => m.mode === "steer").map(m => m.text)];
      return {
        streaming: session.isStreaming, compacting: session.isCompacting, retrying: session.isRetrying,
        queue: { count: steering.length + items.length, steering: preview(steering),
          followUp: preview(items.map(item => item.text)), followUpIds: items.map(item => item.id) },
      };
    },
    clearQueue() {
      const session = runtime.session;
      if (typeof session?.clearQueue !== "function") {
        return { steering: [], followUp: [], cleared: 0 };
      }
      const cleared = mode.clearAllQueues?.() ?? session.clearQueue() ?? {};
      const steering = Array.isArray(cleared.steering) ? cleared.steering : [];
      const followUp = Array.isArray(cleared.followUp) ? cleared.followUp : [];
      return {
        steering,
        followUp,
        cleared: steering.length + followUp.length,
      };
    },
    observeTurn(changed) {
      const events = new Set(["queue_update", "compaction_start", "compaction_end", "auto_retry_start", "auto_retry_end"]);
      return runtime.session.subscribe(event => { if (events.has(event.type)) changed(); });
    },
    captureEditorCancel() {
      const dialog = mode.extensionDialogs.at(-1);
      if (!dialog?.component.onCancelCallback) return;
      return () => { if (mode.extensionDialogs.includes(dialog)) dialog.component.onCancelCallback(); };
    },
    forkChoices: () => runtime.session.getUserMessagesForForking().reverse(),
    exportFile(file, format) {
      return format === "jsonl" ? runtime.session.exportToJsonl(file) : runtime.session.exportToHtml(file);
    },
    replaceSession(sessionId, id, change) {
      const session = runtime.session;
      if (session.sessionId !== sessionId || !session.isIdle || running)
        throw Error("Wait for the active session to become idle");
      const target = change.clone === true ? session.sessionManager.getLeafId() : change.entryId;
      if (!change.importFile && !change.resumeFile && !change.newSession && !target) throw Error("There is no entry to branch from");
      if (operations.size >= 8) operations.delete(operations.keys().next().value);
      const op = {id, sessionId, pending:true, kind:"fork"};
      operations.set(id, op);
      running = op;
      // Session replacement closes the requesting extension's socket. Retain
      // the receipt in the Host so the next connection can read the result.
      setImmediate(async () => {
        try {
          if (runtime.session !== session || !session.isIdle) throw Error("Active session changed");
          let result;
          if (change.importFile) result = await runtime.importFromJsonl(change.importFile);
          else if (change.resumeFile) result = await runtime.switchSession(change.resumeFile, {
            projectTrustContextFactory: cwd => mode.createProjectTrustContext(cwd),
          });
          else if (change.newSession) result = await runtime.newSession();
          else result = await runtime.fork(target, change.clone === true ? {position:"at"} : undefined);
          op.cancelled = result.cancelled;
          if (!result.cancelled) {
            op.destination = runtime.session.sessionId;
            op.editorText = result.selectedText;
          }
        } catch (error) { op.error = error.message; }
        finally { op.pending = false; running = undefined; }
      });
      return {id};
    },
    forkStatus(id) {
      const op = operations.get(id);
      if (op?.kind !== "fork" || (!op.pending && ![op.sessionId, op.destination].includes(runtime.session.sessionId)))
        throw Error("Session fork receipt is no longer available");
      return op;
    },
    controls(name, change) {
      if (name === "queue.clear") return tree.clearQueue();
      if (name === "queue.item") return changeQueuedTurn(runtime.session, mode, change);
      return webControls(runtime, mode, name, change);
    },
    compactionSettings: model => runtime.session.settingsManager.getCompactionSettings(model),
    preferences: () => ({doubleEscape:runtime.session.settingsManager.getDoubleEscapeAction(), historyFilter:runtime.session.settingsManager.getTreeFilterMode()}),
    stats: () => runtime.session.getSessionStats(),
    get skipPrompt() { return mode.settingsManager.getBranchSummarySkipPrompt(); },
    start(sessionId, id, params, changed) {
      const session = runtime.session, manager = session.sessionManager;
      if (session.sessionId !== sessionId || manager.getLeafId() !== params.leaf)
        throw Error("History changed. Reopen the tree to continue.");
      if (running || session.isCompacting) throw Error("A summary or navigation is in progress");
      if (!manager.getEntry(params.target)) throw Error("History entry unavailable");
      if (operations.size >= 8) operations.delete(operations.keys().next().value);
      const op = {id, sessionId, pending:true};
      operations.set(id, op);
      running = op;
      (async () => {
        if (params.target === params.leaf) return;
        if (session.isStreaming) {
          mode.restoreQueuedMessagesToEditor();
          await session.abort();
        }
        if (op.cancelled) return;
        if (runtime.session !== session || session.isCompacting) throw Error("Session changed during navigation");
        const result = await session.navigateTree(params.target, {
          summarize: params.summarize === true, customInstructions: params.customInstructions,
        });
        op.cancelled = result.cancelled;
        if (result.cancelled) return;
        op.editorText = result.editorText;
        mode.chatContainer.clear();
        mode.renderInitialMessages();
        mode.ui.requestRender();
        void mode.flushCompactionQueue({willRetry:false});
      })().catch(error => { op.error = error.message; }).finally(() => {
        op.pending = false;
        running = undefined;
        changed();
      });
      return {id};
    },
    status: lookup,
    cancel(sessionId, id) {
      const op = lookup(sessionId, id);
      if (op === running) {
        op.cancelled = true;
        runtime.session.abortBranchSummary();
      }
    },
  };
  globalThis[slot] = tree;
  return () => { workflow.dispose(); if (globalThis[slot] === tree) delete globalThis[slot]; };
}
