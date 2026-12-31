import { copyToClipboard } from "./clipboard.js";
import { mountResearchCards } from "./research-cards.js";
import { mountFeedNav } from "./feed-nav.js";
import { mountWatchTimes } from "./watch-times.js";
import { starterCards, takeStarter } from "./starter-cards.js";
import { statusLabel, leaderStatus, sidebarLeaderStatus, isWorking } from "./status.js";
import { mountIcons, actionIcon, agentIcon, icon, iconLabel } from "./icons.js";
import { mountComposerSize } from "./composer-size.js";
import { disposeCodeBlocks } from "./code-blocks.js";
import { createDialogChrome, setText, waitFor } from "./ui.js";
import { messages } from "./feed-rows.js";
import { adoptPaneStyles } from "./pane-styles.js";
import {
  createFeedRenderer,
  rowVersionKey,
  syncMailboxCardStates,
} from "./feed-render.js";
import { releaseImages } from "./image-data.js";
import { createStreamView } from "./stream-view.js";
import { composeMessage, hasDraft } from "./drafts.js";
import { api, bridgeStarting, createHostCommand } from "./api.js";
import { createCommands, isPaneCommand, webCoreCommands } from "./commands.js";
import { createMentionPicker } from "./mention-picker.js";
import { activityInfo } from "./tool-activity.js";
import { researchEventRows } from "./research-events.js";
import { citationText, mathCitation, renderMarkdown } from "./render.js";
import { stage, imageURL, visionAttachments } from "./attachments.js";

export function mountConversation(
  host,
  { workspace, actorId, paneId, notifyShell, poller, actorLabel, canReveal = true },
) {
  const analysis = workspace.id.endsWith("-analysis");
  const companion = workspace.companion === true;
  const secondary = analysis || companion;
  const secondaryLabel = companion ? "Companion" : "Analysis";
  let analysisDisconnectedAt = 0;
  const root = host.attachShadow({ mode: "open" });
  adoptPaneStyles(root);
  root.append(
    document.querySelector("#conversation-template").content.cloneNode(true),
  );
  mountIcons(root);
  const $ = (selector) => root.querySelector(selector);
  const surface = $(".tile-client");
  function showRole(role) {
    if (host.dataset.role === role) return;
    host.dataset.role = role;
    agentIcon($(".agent-mark"), role);
  }
  showRole(companion ? "researcher" : analysis ? "analysis" : actorId === "leader" ? "leader" : "general");
  const abort = new AbortController(),
    signal = abort.signal;
  const getSelection = () => root.getSelection?.() || window.getSelection();
  const el = (tag, cls = "", text = "") =>
    Object.assign(document.createElement(tag), {
      className: cls,
      textContent: text,
    });
  const input = $("textarea"),
    feed = $("#feed"),
    scroll = $("#scroll");
  const setObservations = mountResearchCards(root, () => project, signal);
  const refreshNav = mountFeedNav(scroll, feed, signal, () => {
    if (following) scroll.scrollTop = scroll.scrollHeight;
  });
  const setWatches = mountWatchTimes(root, { actorId, actorLabel, poller, signal });
  const storageKey =
    paneId === "main" ? "rpi-live-v1" : "rpi-live-pane-" + paneId;
  const composer = $("#composer");
  const grip = $("#composer-grip");
  const model = $("#model");
  icon(model, "model");
  const modelText = el("span");
  model.append(modelText);

  const sizeKey = storageKey + ":composer:" + workspace.id;
  const fitComposer = mountComposerSize(
    host,
    composer,
    input,
    grip,
    sizeKey,
    signal,
  );
  const streamView = createStreamView(feed, syncReadingPosition, (value) =>
    renderMarkdown(value, {
      root,
      projectId: project.id,
      cwd: project.cwd,
      showDiagrams: false,
    }),
  );
  root.addEventListener("pointerdown", () => notifyShell("focus"), true);
  root.addEventListener("focusin", () => notifyShell("focus"), true);
  $("#runtime-count").onclick = () => notifyShell("runtime");
  if (companion) {
    $("#crumb").dataset.static = "true";
    $("#crumb").removeAttribute("aria-haspopup");
  }
  if (!secondary) {
    $("#crumb").onclick = () => notifyShell("watch");
  }
  const analysisButton = $("#open-analysis");
  icon(analysisButton.querySelector(".analysis-icon"), "layers");
  analysisButton.hidden = secondary || actorId !== "leader" || !workspace.connected;
  analysisButton.onclick = async () => {
    analysisButton.disabled = true;
    analysisButton.setAttribute("aria-busy", "true");
    analysisButton.title = "Opening Analysis…";
    try { await notifyShell("analysis"); }
    catch (error) { notice(error.message, "error"); }
    finally {
      analysisButton.disabled = false;
      analysisButton.removeAttribute("aria-busy");
      analysisButton.title = "Analysis";
    }
  };
  if (companion) {
    const splitBtn = $("#split");
    splitBtn.dataset.companion = "true";
    iconLabel(splitBtn, "◫", "Inspector");
    splitBtn.title = splitBtn.ariaLabel = "Toggle Companion Inspector";
  }
  $("#split").onclick = () => notifyShell("split");
  $(".mobile").onclick = () => notifyShell("menu");
  const sessionMenuBtn = $("#session-menu");
  const sessionMenuList = $("#session-menu-list");
  actionIcon(sessionMenuBtn, "more", "Session actions");
  const closeSessionMenu = () => {
    if (!sessionMenuList.hidden) {
      sessionMenuList.hidden = true;
      sessionMenuBtn.setAttribute("aria-expanded", "false");
    }
  };
  sessionMenuBtn.onclick = (e) => {
    e.stopPropagation();
    const opening = sessionMenuList.hidden;
    sessionMenuList.hidden = !opening;
    sessionMenuBtn.setAttribute("aria-expanded", String(opening));
  };
  for (const [label, run] of [
    ["New session", () => executeSlash({ kind: "host-command", name: "new", command: "/new", source: "builtin", fromToolbar: true })],
    ["Resume session", () => executeSlash({ kind: "host-command", name: "resume", command: "/resume", source: "builtin", fromToolbar: true })],
    ["Session info", () => executeSlash({ kind: "semantic-action", action: "session", args: "", source: "builtin", fromToolbar: true })],
    ["Usage", () => openUsage()],
    ["Settings", () => executeSlash({ kind: "semantic-action", action: "settings", args: "", source: "builtin", fromToolbar: true })],
    ["Shortcuts", () => executeSlash({ kind: "semantic-action", action: "hotkeys", args: "", source: "builtin", fromToolbar: true })],
  ]) {
    const item = el("button", "", label);
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.onclick = () => {
      closeSessionMenu();
      void run();
    };
    sessionMenuList.append(item);
  }
  root.addEventListener("pointerdown", (e) => {
    if (!sessionMenuList.hidden && !e.target.closest?.("#session-menu, #session-menu-list"))
      closeSessionMenu();
  }, { signal });
  document.addEventListener("pointerdown", (e) => {
    if (!sessionMenuList.hidden && !host.contains(e.target))
      closeSessionMenu();
  }, { signal });
  host.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !sessionMenuList.hidden) {
      e.preventDefault();
      e.stopPropagation();
      closeSessionMenu();
      sessionMenuBtn.focus();
    }
  }, { capture: true, signal });
  const liveEvents = new EventTarget();
  function layout(data) {
    host.layout = data;
    surface.toggleAttribute("data-split", data.multiple);
    $("#projectName").title = data.contextName;
    $("#projectName").textContent = [data.contextName, actorInfo?.backend, actorInfo?.role].filter(Boolean).join(" · ");
    $(".mobile").hidden = !data.drawer;
    if (companion) {
      const splitBtn = $("#split");
      splitBtn.setAttribute("aria-pressed", String(Boolean(data.multiple)));
      splitBtn.title = splitBtn.ariaLabel = data.multiple
        ? "Hide Companion Inspector"
        : "Show Companion Inspector";
    }
  }
  const memory = JSON.parse(localStorage.getItem(storageKey) || "{}");
  memory.drafts ??= {};
  // Empty, read-only panes should never allocate a persistent record.
  let draftTimer;
  function save() {
    clearTimeout(draftTimer);
    draftTimer = 0;
    const drafts = Object.fromEntries(
      Object.entries(memory.drafts).filter(([, d]) => hasDraft(d)),
    );
    if (paneId !== "main" && !Object.keys(drafts).length)
      localStorage.removeItem(storageKey);
    else
      localStorage.setItem(storageKey, JSON.stringify({ ...memory, drafts }));
  }
  let project,
    actor = "leader",
    actorInfo,
    nativeHistoryQuery,
    acceptsImages,
    lastReply,
    stopTarget,
    session,
    currentKey,
    epoch = 0,
    events,
    timer,
    catalogSession = null;
  const liveTools = new Map();
  let pendingToolPaint = false;
  let toolRenderFrame = 0;
  let transcriptVersion = "",
    renderedCount = 0,
    rendered = new Map(),
    hasInitialRender = false,
    stateCheckedAt = 0,
    dialogSignature = "",
    busy = false,
    runtimeNoticePending = false,
    refreshing = false,
    restarting = false,
    hostRevision = 0,
    emptySessionDraft = null,
    dirty = false;
  const workingPollId = paneId + ":working";
  let commandUI,
    mentionUI,
    scopeSignature = "",
    deliveryMode = "steer",
    canSteer = true,
    lastQueue = null,
    runtimeMailbox = {
      mailboxStates: {},
      retiredActorIds: [],
      pendingMailbox: [],
      autoSupersededCount: 0,
    },
    expandedMailboxIds = new Set(),
    clearingQueue = false,
    workingSince = 0,
    workingTimerActive = false,
    hasRunningToolTimers = false,
    changesRequest = 0,
    recallIndex = -1,
    recallDraft = "",
    recalling = false;
  function formatElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }
  function paintWorking(status = previousStatus) {
    const running = [...liveTools.values()].findLast((t) => t.phase === "running");
    if (running || hasRunningToolTimers) {
      const timers = feed.querySelectorAll("[data-tool-start]");
      if (timers.length) {
        const now = Date.now();
        for (const timer of timers)
          setText(timer, formatElapsed(now - Number(timer.dataset.toolStart)));
      } else if (!running) {
        hasRunningToolTimers = false;
      }
    }
    const workingNode = $("#working");
    if (!isWorking(status)) {
      workingNode.hidden = true;
      return;
    }
    workingNode.hidden = false;
    let label =
      ({ compacting: "Compacting", retrying: "Retrying", starting: "Starting", cancelling: "Cancelling" })[status] ||
      "Working";
    if (running) {
      const info = activityInfo(running);
      const toolLabel = [info.verb, info.object].filter(Boolean).join(" ");
      if (toolLabel) label = toolLabel;
    }
    const acp = actor === "leader" && status === "running" && session?.model?.provider === "antigravity-acp";
    const activity = acp && session.acpActivity;
    const now = Date.now();
    if (acp && !running) {
      if (activity) {
        const age = formatElapsed(now - activity.at);
        label = "ACP · " + activity.label + " · " + age + " ago";
      } else label = "ACP · Working";
    }
    const elapsed = activity ? "total " + formatElapsed(now - activity.started)
      : workingSince ? formatElapsed(now - workingSince) : "";
    setText($("#working span"), elapsed ? label + " · " + elapsed : label + "…");
  }
  function scheduleWorkingTick() {
    if (!workingTimerActive || signal.aborted) return;
    poller.schedule(
      workingPollId,
      workingPollId,
      () => {
        if (!workingTimerActive || signal.aborted) return;
        paintWorking();
        scheduleWorkingTick();
      },
      1000,
    );
  }
  function startWorkingTimer() {
    if (workingTimerActive) return;
    workingTimerActive = true;
    scheduleWorkingTick();
  }
  function stopWorkingTimer() {
    workingTimerActive = false;
    poller.cancel(workingPollId);
    workingSince = 0;
  }
  function syncDeliveryMode() {
    for (const b of $("#delivery-mode").querySelectorAll("button[data-mode]"))
      b.setAttribute("aria-pressed", String(b.dataset.mode === deliveryMode));
  }
  for (const b of $("#delivery-mode").querySelectorAll("button[data-mode]")) {
    b.onclick = () => {
      deliveryMode = b.dataset.mode;
      syncDeliveryMode();
      input.focus();
    };
  }
  async function refreshChanges(turn) {
    const p = project;
    const bar = $("#changes-bar");
    if (!p?.connected || actor !== "leader") {
      bar.hidden = true;
      return;
    }
    const req = ++changesRequest;
    try {
      const summary = await api("/api/projects/" + p.id + "/changes");
      if (turn !== epoch || req !== changesRequest || project !== p) return;
      if (!summary?.git || !summary.count) {
        bar.hidden = true;
        return;
      }
      bar.replaceChildren(
        el("span", "", summary.count + (summary.count === 1 ? " file" : " files")),
      );
      if (summary.added) bar.append(el("span", "diff-add", "+" + summary.added));
      if (summary.deleted) bar.append(el("span", "diff-del", "-" + summary.deleted));
      bar.title = "Review changed files";
      bar.hidden = false;
    } catch {
      if (turn === epoch && req === changesRequest) bar.hidden = true;
    }
  }
  $("#changes-bar").onclick = async () => (await ensurePreview())?.openChangedFiles();
  function notice(message, kind = "info") {
    const element = $("#notice");
    delete element.dataset.source;
    element.dataset.kind = kind;
    element.textContent = message || "";
  }
  const draft = () => (memory.drafts[currentKey] ??= { text: "" });
  const name = () =>
    companion ? "Companion" : analysis ? "Analysis" : actor === "leader"
      ? session?.name && !["Research Pi", "Leader"].includes(session.name)
        ? session.name
        : "Leader"
      : actorInfo?.label || actor;
  const command = createHostCommand(
    () => ({ project, actor, session }),
    poller,
  );
  const { messageText, activityKey, isActivity, activityList, messageArticle, refreshRoutes } =
    createFeedRenderer({
      root,
      el,
      input,
      getProject: () => project,
      getMailboxState: () => runtimeMailbox,
      name,
      formatElapsed,
      actorLabel,
      currentActor: () => actor,
      reply: () => input.focus(),
      openActor: id => notifyShell("actor", id),
      openHistory: (key) => historyUI.open(key),
      notice,
      setQuote,
      forkFrom: (entryId) => {
        if (!session?.treeNavigation) {
          notice("Fork is unavailable in this session");
          return;
        }
        if (busy || input.disabled || isWorking(previousStatus)) {
          notice("Wait for the active task to finish before forking");
          return;
        }
        void executeSlash({
          kind: "semantic-action",
          action: "fork",
          args: "",
          entryId,
          fromToolbar: true,
        });
      },
      retryTurn: () => {
        if (input.disabled || busy || isWorking(previousStatus)) return;
        const latest = sentMessages().at(-1);
        if (!latest) return;
        if (!input.value.trim()) {
          input.value = latest;
          input.dispatchEvent(new Event("input"));
        }
        void send();
      },
    });
  let historyCtrl = null, historyPromise = null, escapeAt = 0;
  const getDoubleEscape = () => {
    const action = session?.preferences?.doubleEscape ?? "tree";
    return actor !== "leader" && action === "fork" ? "tree" : action;
  };
  const openForkFromShortcut = () =>
    executeSlash({ kind: "semantic-action", action: "fork", args: "", fromToolbar: true });
  function ensureHistory() {
    if (signal.aborted) return Promise.resolve(null);
    if (historyCtrl) return Promise.resolve(historyCtrl);
    historyPromise ??= import("./history.js").then(({ createHistory }) => {
      if (signal.aborted) return null;
      return (historyCtrl = createHistory({
        surface,
        input,
        renderContent: (text, row) =>
          messageText(
            text,
            { root, projectId: project.id, cwd: project.cwd },
            row.role === "user",
          ),
        doubleEscape: getDoubleEscape,
        openFork: openForkFromShortcut,
        loadHistory: async () => {
          if (!currentKey) throw Error("Not connected");
          if (actor === "leader") {
            const state = await command("state");
            if (state.sessionId !== session?.sessionId) throw Error("Session changed");
            const history = await api("/api/projects/" + project.id + "/history?session=" +
              encodeURIComponent(state.sessionId) + "&leaf=" + encodeURIComponent(("leafId" in state ? state.leafId : state.entries?.at(-1)?.id) ?? ""));
            return {...history, filterMode:state.preferences?.historyFilter, canNavigate: state.treeNavigation, skipPrompt: state.skipBranchSummaryPrompt};
          }
          const view = await command("actor.read", { actorId: actor, knownTranscript: "" });
          return {
            filterMode: session?.preferences?.historyFilter,
            entries: view.rows.map((row, i) => ({
              ...row,
              id: activityKey(row, i),
              role:
                row.kind === "user" && row.label && !/^You\b/.test(row.label)
                  ? "activity"
                  : row.kind,
            })),
          };
        },
        onNavigate: async ({sessionId, target, leaf, summarize, customInstructions}, cancel) => {
          const turn = epoch, key = currentKey;
          const valid = () => turn === epoch && key === currentKey && sessionId === session?.sessionId;
          if (!valid()) throw Error("Session changed. Reopen history.");
          const {id} = await command("tree.navigate", {target, leaf, summarize, customInstructions});
          let result, cancelSent = false;
          const stop =
            typeof AbortSignal.any === "function"
              ? AbortSignal.any([signal, cancel])
              : signal;
          const sendCancel = () => {
            if (cancelSent) return Promise.resolve();
            cancelSent = true;
            return command("tree.cancel", { id }).catch(() => {});
          };
          try {
            await waitFor(async () => {
              if (!valid()) return true;
              if (cancel.aborted) {
                await sendCancel();
                return true;
              }
              result = await command("tree.status", {id});
              return !result.pending;
            }, {signal: stop, events:liveEvents, interval:1000, timeout:Infinity});
          } catch (error) {
            if (!cancel.aborted || signal.aborted) throw error;
            await sendCancel();
            return false;
          }
          if (cancel.aborted) {
            await sendCancel();
            return false;
          }
          if (!valid()) return false;
          if (result.error) throw Error(result.error);
          if (result.cancelled) return false;
          if (result.editorText && !hasDraft(draft())) {
            input.value = result.editorText;
            input.dispatchEvent(new Event("input"));
          }
          await refresh(turn);
          return true;
        },
        onQuote: (text, row) => setQuote({ key: row.id, text }),
        onReuse: (text) => {
          input.value = input.value ? input.value + "\n" + text : text;
          input.dispatchEvent(new Event("input"));
          input.focus();
        },
      }));
    });
    return historyPromise;
  }
  const historyUI = {
    open: async (key) => (await ensureHistory())?.open(key),
    close: () => historyCtrl?.close(),
    isOpen: () => Boolean(historyCtrl?.isOpen()),
    handleShortcut(event) {
      if (historyCtrl) return historyCtrl.handleShortcut(event);
      if (input.disabled || event.defaultPrevented || event.isComposing || input.value.trim() ||
          event.key !== "Escape" || surface.querySelector("dialog[open], :popover-open, #picker:not([hidden]), #mention-picker:not([hidden])") ||
          event.composedPath().some(node => node !== input && node.matches?.("input, textarea, select, [contenteditable=true], #pending, #preview, #worktree-files"))) {
        escapeAt = 0;
        return;
      }
      if (event.repeat) return;
      const now = performance.now();
      if (escapeAt && now - escapeAt <= 500) {
        event.preventDefault();
        event.stopPropagation();
        escapeAt = 0;
        const action = getDoubleEscape();
        if (action === "fork") void openForkFromShortcut();
        else if (action === "tree") void ensureHistory().then((h) => h?.open());
        return;
      }
      escapeAt = now;
    },
  };
  host.addEventListener("keydown", historyUI.handleShortcut, { signal });
  $("#history").onclick = () => void historyUI.open();

  let previewCtrl = null, previewPromise = null;
  function ensurePreview() {
    if (signal.aborted) return Promise.resolve(null);
    if (previewCtrl) return Promise.resolve(previewCtrl);
    previewPromise ??= import("./preview.js").then(({ mountPreview }) => {
      if (signal.aborted) return null;
      return (previewCtrl = mountPreview({
        layoutKey: "rpi-file-layout:" + workspace.id + ":" + paneId,
        getHistoricalArtifacts: () =>
          nativeHistoryQuery ? api("/api/projects/" + project.id + "/session-artifacts?" + nativeHistoryQuery) : Promise.resolve([]),
        root,
        surface,
        getProject: () => project,
        api,
        canReveal,
      }));
    });
    return previewPromise;
  }
  const closePreview = () => previewCtrl?.();
  $(".pi-artifact-button").onclick = async () => {
    try { (await ensurePreview())?.toggleFiles(); }
    catch (error) { notice(error.message, "error"); }
  };
  root.addEventListener("click", (event) => {
    if (previewCtrl) return;
    const img = event.target.closest?.("img");
    if (img && !img.closest(".pi-code-block, .pi-inline-image-viewer, .pi-image-lightbox, .pi-files-panel, .pi-image-compare-dialog, .pi-video-compare-dialog")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void ensurePreview().then((p) => p && img.isConnected && img.click());
      return;
    }
    const link = event.target.closest?.("a[data-project-file]");
    if (link && !link.closest(".pi-files-panel")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void ensurePreview().then((p) => p && link.isConnected && link.click());
    }
  }, { signal });
  root.addEventListener("pointerover", (event) => {
    if (previewCtrl) return;
    const link = event.target.closest?.("a[data-project-file], .pi-inline-file-chip");
    if (link && !link.closest(".pi-files-panel")) {
      void ensurePreview().then((p) => {
        if (p && link.isConnected && link.matches(":hover")) {
          link.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: event.clientX, clientY: event.clientY }));
        }
      });
    }
  }, { signal });
  async function choose(p, id) {
    if (historyUI.isOpen()) historyUI.close();
    if (surface.matches(".preview-open, .files-open")) closePreview();
    const turn = ++epoch;
    analysisDisconnectedAt = 0;

    clearTimeout(timer);
    timer = null;
    cancelAnimationFrame(toolRenderFrame);
    toolRenderFrame = 0;
    stopWorkingTimer();
    closeSessionMenu();
    previewCtrl?.resetSession?.();
    poller.cancel(paneId);
    transcriptVersion = "";
    resetEarlier();
    project = p;
    actor = id;
    currentKey = null;
    liveTools.clear();
    hasRunningToolTimers = false;
    actorInfo = null;
    nativeHistoryQuery = "";
    lastReply = "";
    stopTarget = null;
    session = null;
    catalogSession = null;
    busy = false;
    runtimeNoticePending = false;
    refreshing = false;
    dirty = false;
    rendered = new Map();
    hasInitialRender = false;
    dialogSignature = "";
    surface.querySelector(".queue-editor")?.close();
    canSteer = true;
    deliveryMode = "steer";
    syncDeliveryMode();
    recallIndex = -1;
    recallDraft = "";
    streamView.reset();
    input.disabled = true;
    input.value = "";
    $("#stop-turn").hidden = true;
    $("#delivery-mode").hidden = true;
    $("#changes-bar").hidden = true;
    sessionMenuBtn.hidden = true;
    $(".send").disabled = true;
    $(".selection").hidden = true;
    $("#quote").replaceChildren();
    $("#attachments").replaceChildren();
    $("#attach").disabled = true;
    $("#pending").replaceChildren();
    lastQueue = null;
    clearingQueue = false;
    expandedMailboxIds.clear();
    runtimeMailbox = {
      mailboxStates: {},
      retiredActorIds: [],
      pendingMailbox: [],
      autoSupersededCount: 0,
    };
    $("#turn-queue").hidden = true;
    $("#turn-queue").open = false;
    delete $("#turn-queue").dataset.urgency;
    delete $("#turn-queue").dataset.signature;
    for (const item of $(".session-metrics").children) item.textContent = "";
    modelText.textContent = "";
    scopeSignature = "";
    commandUI?.updateCommands([]);
    commandUI?.updateContextUsage(null);

    if (!$("#projectName").title) $("#projectName").textContent = p.name;
    $("#crumb").textContent = secondary ? secondaryLabel : id === "leader" ? "Leader" : id;
    $("#to").textContent = "";
    statusLabel($("#status"), "connecting");
    disposeCodeBlocks(feed);
    releaseImages(feed);
    feed.replaceChildren();
    starters.hidden = true;
    $("#working").hidden = true;
    previousStatus = null;
    notice("");

    if (!p.connected && !secondary) {
      statusLabel($("#status"), "offline");
      $("footer").hidden = true;
      const start = el("button", "start-offline-chat", p.running ? "Connect to chat" : "Start chat");
      start.onclick = () => notifyShell("start");
      feed.append(start);
      return;
    }
    try {
      events = liveEvents;
      events.addEventListener("speed", e => {
        if (turn === epoch && actor === "leader") showSpeed(JSON.parse(e.data));
      }, { signal });
      let eventState;
      events.addEventListener("changed", (e) => {
        if (turn !== epoch) return;
        if (document.hidden) {
          const changed = JSON.parse(e.data);
          if (actor === "leader" && changed.sessionId === session?.sessionId) {
            const status =
              changed.dialogs?.length || changed.nativePrompt
                ? "waiting"
                : changed.idle
                  ? "ready"
                  : "running";
            if (
              previousStatus &&
              status !== previousStatus &&
              status !== "running"
            )
              notifyShell("attention");
            previousStatus = status;
          }
          return;
        }
        if (actor !== "leader") {
          if (
            ["completed", "failed", "cancelled"].includes(previousStatus) &&
            e.data !== "{}"
          )
            return;
          const next = JSON.parse(e.data);
          eventState = next.sessionId && next.ready ? next : undefined;
        }
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          refresh(turn, false, eventState, true);
          eventState = undefined;
        }, 500);
      });
      events.addEventListener("notice", (e) => {
        if (turn !== epoch) return;
        const payload = JSON.parse(e.data);
        if (runtimeNoticePending) {
          runtimeNoticePending = false;
          notifyShell("refresh-runtime");
        }
        if (typeof payload === "string") notice(payload);
        else notice(payload.message, payload.kind);
      });
      events.addEventListener("model-error", (e) => {
        if (turn !== epoch || actor !== "leader") return;
        notifyShell("attention");
        notice(JSON.parse(e.data), "error");
        $("#notice").dataset.source = "model";
      });
      events.addEventListener("tool", (e) => {
        if (turn !== epoch || actor !== "leader" || !session) return;
        const t = JSON.parse(e.data);
        if (!t.id) return;
        if (t.phase === "completed" && (t.tool === "watch_run" || t.tool === "subagent"))
          notifyShell("refresh-runtime");
        const earlier = liveTools.get(t.id);
        const liveSeq = (earlier?._liveSeq || 0) + 1;
        liveTools.set(t.id, {
          ...earlier,
          _liveSeq: liveSeq,
          rowVersion: "live:" + t.id + ":" + liveSeq,
          toolCallId: t.id,
          id: "call-" + t.id,
          kind: "tool",
          label: t.tool || earlier?.label,
          args: t.phase === "running" ? t.args : earlier?.args,
          phase: t.phase,
          isError: t.phase === "failed",
          started: t.phase === "running" ? t.at : earlier?.started,
          durationMs:
            t.phase !== "running" && earlier?.started != null
              ? Math.max(0, t.at - earlier.started)
              : undefined,
        });
        if (liveTools.size > 256)
          liveTools.delete(liveTools.keys().next().value);
        if (document.hidden) {
          pendingToolPaint = true;
          paintWorking();
        } else if (!toolRenderFrame) {
          toolRenderFrame = requestAnimationFrame(() => {
            toolRenderFrame = 0;
            if (turn !== epoch || actor !== "leader" || !session) return;
            pendingToolPaint =
              document.hidden || !render(leaderRows(session, true));
            paintWorking();
          });
        }
      });
      events.addEventListener("delta", (e) => {
        if (turn !== epoch || actor !== "leader") return;
        const delta = JSON.parse(e.data);
        if (typeof delta === "string") streamView.append(delta);
        else streamView.append(delta.text, delta.timestamp);
      });
      await refresh(turn);
    } catch (e) {
      if (turn === epoch) {
        notice(e.message, "error");
        statusLabel($("#status"), "disconnected");
      }
    }
  }
  const latest = actionIcon(
    el("button", "jump-latest"),
    "latest",
    "Jump to latest",
  );
  const unreadCount = el("span", "unread-count");
  latest.append(unreadCount);
  latest.hidden = true;
  $("footer").prepend(latest);
  let unread = 0;
  let readRevision = 0;
  let following = true;
  let previousMessages = new Set();
  const earlier = el("button", "feed-earlier");
  earlier.type = "button";
  earlier.hidden = true;
  feed.before(earlier);
  let historyRequest = null, historyError = "";

  function resetEarlier() {
    historyRequest = null;
    historyError = "";
    earlier.hidden = true;
  }

  function showEarlier() {
    earlier.hidden = actor !== "leader" || !(session?.canPageBack || session?.paged);
    earlier.disabled = !!historyRequest || !session?.canPageBack;
    earlier.title = historyError;
    setText(earlier, historyRequest ? "Loading earlier messages…" :
      historyError ? "Couldn’t load history · Retry" :
      session?.canPageBack ? "Load earlier messages" : "Beginning of conversation");
  }

  // Retain the part above a rolling Host snapshot only if its first entry is
  // on our current path. That entry has a single immutable chain of ancestors.
  function acceptSnapshot(next, unchanged) {
    if (unchanged && session?.sessionId === next.sessionId) {
      next.entries = session.entries;
      next.canPageBack = session.canPageBack;
      next.paged = session.paged;
      return;
    }
    const first = next.entries?.[0];
    if (next.canPageBack && first && session?.sessionId === next.sessionId &&
        (session.paged || historyRequest || !following)) {
      const overlap = session.entries.findIndex(entry => entry.id === first.id);
      if (overlap >= 0) {
        next.entries = session.entries.slice(0, overlap).concat(next.entries);
        next.canPageBack = session.canPageBack;
        next.paged = session.paged;
        return;
      }
    }
    resetEarlier();
  }

  async function loadEarlier() {
    if (actor !== "leader" || historyRequest || !session?.canPageBack || signal.aborted) return;
    const before = session.entries[0].id, id = session.sessionId;
    const request = historyRequest = { id, before };
    historyError = "";
    showEarlier();
    try {
      const params = new URLSearchParams({session:id, before});
      const page = await api("/api/projects/" + project.id + "/history?" + params);
      if (signal.aborted || historyRequest !== request || session?.sessionId !== id ||
          session.entries[0]?.id !== before) return;
      if (page.before !== before || page.sessionId !== id) throw Error("History changed");
      session.entries = page.entries.concat(session.entries);
      session.canPageBack = page.hasMore;
      session.paged = true;
      if (page.entries.length) {
        if (scroll.scrollHeight <= scroll.clientHeight + 1) following = false;
        render(leaderRows(session), true);
      }
    } catch (error) {
      if (historyRequest === request) historyError = error.message;
    } finally {
      if (historyRequest === request) {
        historyRequest = null;
        showEarlier();
      }
    }
  }
  earlier.onclick = loadEarlier;
  function showLatest(explicit = false) {
    latest.hidden = following;
    const hadUnread =
      unread > 0 || (streamView.visible && streamView.revision !== readRevision);
    if (following) {
      unread = 0;
      readRevision = streamView.revision;
      if (hadUnread || explicit) notifyShell("read-messages");
    }
    const count = unread + Number(streamView.visible && streamView.revision !== readRevision);
    const label = count ? count + (count === 1 ? " new message" : " new messages") : "Jump to latest";
    setText(unreadCount, label);
    latest.title = latest.ariaLabel = count ? label + " · Jump to latest" : label;
  }
  function syncReadingPosition() {
    if (following) scroll.scrollTop = scroll.scrollHeight;
    showLatest();
  }
  latest.onclick = () => {
    following = true;
    scroll.scrollTop = scroll.scrollHeight;
    showLatest(true);
  };
  scroll.addEventListener("scroll", () => {
    const wasFollowing = following;
    following = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 1;
    showLatest(!wasFollowing && following);
    if (!following && scroll.scrollTop < 300 && !historyError) void loadEarlier();
  }, { passive: true, signal });
  let waitingForSelection = false,
    previousStatus,
    actorUsage;
  const starters = starterCards(
    (prompt) => {
      input.setRangeText(prompt, input.selectionStart, input.selectionEnd, "end");
      input.dispatchEvent(new Event("input"));
      input.focus();
    },
    companion ? "Personal Research Companion" : undefined,
    companion
      ? [
          ["compass", "Survey my active projects and surface shared bottlenecks or structural analogies"],
          ["layers", "Review MIND.md, THREADS.md, and notes — what should we refine or test next?"],
          ["refresh", "Run a Synthesis Patrol over pending signals and active projects"],
          ["message", "Consult a project Leader about its current frontier and open confounders"],
        ]
      : undefined,
  );
  starters.hidden = true;
  feed.before(starters);
  function leaderRows(s, fromToolEvent = false) {
    return messages(s.entries, s.idle === false, liveTools, fromToolEvent);
  }
  function render(rows, prepending = false) {
    lastReply = rows.findLast(r => r.kind === "assistant" && r.text)?.text || "";
    rows = rows.filter(row => !["assistant", "user"].includes(row.kind) ||
      row.text?.trim() || row.error || row.isError || row.mail || row.event ||
      row.blocks?.some(block => block.type === "image" || block.text?.trim()));
    rows = researchEventRows(rows, secondary ? secondaryLabel : actor === "leader" ? "Leader" : actorInfo?.label || actor);
    starters.hidden = rows.length > 0;
    if (
      !getSelection().isCollapsed &&
      feed.contains(getSelection().anchorNode)
    ) {
      waitingForSelection = true;
      return false;
    }
    waitingForSelection = false;
    if (!rendered.size && !streamView.visible) {
      following = true;
      previousMessages.clear();
    }
    const messageIds = new Set();
    const atBottom = following;
    // Keep the same message under the reader when earlier pages arrive.
    const top = scroll.getBoundingClientRect().top;
    const anchors = [];
    if (!atBottom) {
      for (const {node} of rendered.values()) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > top) anchors.push({node, y: rect.top});
        // The first activity group may merge with the preceding page.
        if (anchors.length === 2) break;
      }
    }
    const oldBottom = scroll.scrollHeight - scroll.scrollTop;
    const hadRendered = rendered.size > 0 || hasInitialRender;
    let newIncomingCount = 0;
    let newUrgent = false;
    const next = new Map();
    const expanded = new Map();
    for (const detail of feed.querySelectorAll("details[open][id]"))
      expanded.set(detail.id, detail.hasAttribute("data-running"));
    for (let i = 0; i < rows.length; ) {
      const start = i,
        m = rows[i++];
      if (isActivity(m) && !m.blocks?.some((b) => b.type === "image")) {
        while (
          i < rows.length &&
          isActivity(rows[i]) &&
          !rows[i].blocks?.some((b) => b.type === "image")
        )
          i++;
      }
      const group = rows.slice(start, i);
      const key = activityKey(m, start);
      let identity = m.kind + ":" + key;
      if (next.has(identity)) identity += ":" + start;
      const replacesPreview = m.kind === "assistant" && Number.isFinite(m.timestamp) &&
        m.timestamp === streamView.messageTimestamp;
      const errorOnly = m.kind === "error" || (m.error && !m.text?.trim());
      const countsAsMessage = !isActivity(m) && !m.event?.receipt && !errorOnly;
      const alreadyReadPreview = replacesPreview && streamView.revision === readRevision;
      if (countsAsMessage) {
        messageIds.add(identity);
        if (!prepending && !following && !previousMessages.has(identity) &&
            !alreadyReadPreview) unread++;
        if (
          m.kind !== "user" &&
          !prepending &&
          hadRendered &&
          !previousMessages.has(identity) &&
          (!following ? !alreadyReadPreview : true)
        ) {
          newIncomingCount++;
          if (
            m.error ||
            m.isError ||
            m.event?.messageType === "ask" ||
            m.mail?.type === "ask"
          ) {
            newUrgent = true;
          }
        }
      } else if (errorOnly && !prepending && hadRendered && !rendered.has(identity)) {
        newIncomingCount++;
        newUrgent = true;
      }
      const version = group.map(rowVersionKey).join("|");
      const old = rendered.get(identity);
      const node =
        old?.version === version
          ? old.node
          : isActivity(m)
            ? activityList(group, start, expanded, old?.node)
            : messageArticle(m, key, expanded);
      if (old && old.node !== node) {
        disposeCodeBlocks(old.node);
        releaseImages(old.node);
        old.node.remove();
      }
      if (countsAsMessage && !prepending && !old && rendered.size && start >= renderedCount && !replacesPreview)
        node.classList.add("new-message");
      next.set(identity, { version, node, timestamp: m.timestamp ?? m.started });
    }
    for (const [id, old] of rendered)
      if (!next.has(id)) {
        disposeCodeBlocks(old.node);
        releaseImages(old.node);
        old.node.remove();
      }
    // Remove expired rows first so a sliding window leaves surviving nodes mounted.
    let cursor = feed.firstElementChild;
    for (const { node, timestamp } of next.values()) {
      // A steer can be committed while an earlier assistant block is still streaming.
      // Leave that preview before the newer entry until its own message commits.
      if (cursor?.id === "stream" && Number.isFinite(streamView.messageTimestamp) &&
          (typeof timestamp === "number" ? timestamp : Date.parse(timestamp)) > streamView.messageTimestamp)
        cursor = cursor.nextElementSibling;
      if (node !== cursor) feed.insertBefore(node, cursor);
      cursor = node.nextElementSibling;
    }
    if (actor === "leader") streamView.committed(session.entries);
    previousMessages = messageIds;
    rendered = next;
    hasInitialRender = true;
    hasRunningToolTimers = rows.some((r) => !r.isError && r.phase === "running");
    setObservations(rows);
    syncMailboxCardStates(feed, runtimeMailbox);
    renderedCount = rows.length;
    if (atBottom) scroll.scrollTop = scroll.scrollHeight;
    else {
      const anchor = anchors.find(a => a.node.isConnected);
      if (anchor) scroll.scrollTop += anchor.node.getBoundingClientRect().top - anchor.y;
      else if (prepending) scroll.scrollTop = scroll.scrollHeight - oldBottom;
    }
    if (newIncomingCount > 0) {
      notifyShell("unread-message", {
        count: newIncomingCount,
        urgent: newUrgent,
        scrolledUp: !following,
      });
    }
    showLatest();
    refreshNav();
    return true;
  }
  function setQuote(q) {
    if (!currentKey || !q) return;
    const d = draft();
    (d.citations ??= []).push({ ...q, source: name(), comment: "" });
    save();
    showQuote(d.citations.at(-1));
  }
  function showQuote(editing) {
    drawFiles();
    const d = draft(), container = $("#quote");
    if (d.quote) {
      d.citations = [{ ...d.quote, source: name(), comment: "" }];
      delete d.quote;
      save();
    }
    container.replaceChildren();
    for (const citation of d.citations || []) {
      const card = el("details"), summary = el("summary");
      const preview = mathCitation(citation.text, root);
      const excerpt = el("span", "", preview ? "Citation · " + citation.source : citation.text);
      excerpt.title = citation.source + " · " + citation.text;
      const remove = actionIcon(el("button"), "close", "Remove citation");
      remove.onclick = e => {
        e.preventDefault();
        d.citations = d.citations.filter(c => c !== citation);
        save(); showQuote(); input.focus();
      };
      summary.append(excerpt, remove);
      const comment = el("textarea");
      comment.rows = 2;
      comment.placeholder = "Comment…";
      comment.setAttribute("aria-label", "Comment on " + citation.text.slice(0, 80));
      comment.value = citation.comment;
      comment.oninput = () => {
        citation.comment = comment.value;
        clearTimeout(draftTimer);
        draftTimer = setTimeout(save, 300);
        $(".send").disabled = busy || !canSend();
      };
      card.append(summary);
      if (preview) {
        const quote = el("div", "rich citation-preview");
        quote.append(preview);
        card.append(quote);
      }
      card.append(comment);
      card.open = editing === citation;
      container.append(card);
      if (card.open) comment.focus();
    }
    $(".send").disabled = input.disabled || busy || !canSend();
  }
  const mailKindLabel = {
    ask: "Question",
    reply: "Reply",
    steer: "Steer",
    result: "Result",
    notify: "Handoff",
  };
  const actorStatusLabel = {
    input_required: "waiting",
    completed: "done",
    outcome_unknown: "unknown",
  };
  function shortAge(iso) {
    if (!iso) return "";
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return "";
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return "just now";
    const min = Math.floor(sec / 60);
    if (min < 60) return min + "m";
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + "h";
    return Math.floor(hr / 24) + "d";
  }
  async function dismissMailbox(payload) {
    if (!project || clearingQueue) return;
    const targetProject = project;
    const turn = epoch;
    clearingQueue = true;
    renderTurnQueue();
    try {
      const body = {
        ...payload,
        ...(payload.includeTurnQueue && session?.sessionId
          ? { sessionId: session.sessionId }
          : {}),
      };
      const res = await api(
        "/api/worktrees/" + targetProject.id + "/mailbox/dismiss",
        body,
      );
      if (turn !== epoch || project !== targetProject) return;
      const nextPending = Array.isArray(res.pendingMailbox)
        ? res.pendingMailbox
        : [];
      const activeIds = new Set(nextPending.map((m) => m.id));
      for (const id of [...expandedMailboxIds]) {
        if (!activeIds.has(id)) expandedMailboxIds.delete(id);
      }
      runtimeMailbox = {
        mailboxStates: res.mailboxStates || runtimeMailbox.mailboxStates,
        retiredActorIds: Array.isArray(res.retiredActorIds)
          ? res.retiredActorIds
          : runtimeMailbox.retiredActorIds,
        pendingMailbox: nextPending,
        autoSupersededCount: Number(res.autoSupersededCount) || 0,
      };
      if (payload.includeTurnQueue && res.turnQueueCleared) {
        lastQueue = { count: 0, steering: [], followUp: [] };
      }
      syncMailboxCardStates(feed, runtimeMailbox);
      notifyShell("runtime-mailbox-updated", runtimeMailbox);
      const dismissed = res.dismissedIds?.length || 0;
      if (payload.includeTurnQueue) {
        notice(
          dismissed
            ? "Cleared queued items (" + dismissed + " mailbox dismissed)"
            : res.turnQueueCleared
              ? "Cleared queued turns"
              : "No queued items to clear",
        );
      } else if (payload.clearPassiveOnly) {
        notice(
          dismissed
            ? "Cleared " + dismissed + " FYI item" + (dismissed === 1 ? "" : "s")
            : "No FYI items to clear",
        );
      } else if (dismissed) {
        notice("Dismissed mailbox item");
      }
      notifyShell("refresh-runtime");
      if (payload.includeTurnQueue) void refresh(turn);
    } catch (error) {
      if (turn === epoch) notice(error.message || "Failed to update mailbox", "error");
    } finally {
      clearingQueue = false;
      if (turn === epoch) renderTurnQueue();
    }
  }
  async function updateQueuedTurn(id, action, row) {
    const turn = epoch, owner = session.sessionId, actorId = actor === "leader" ? undefined : actor;
    const current = () => turn === epoch && owner === session?.sessionId;
    const change = (action, text) => command("session.controls", {
      name: "queue.item", change: { actorId, id, action, text },
    });
    for (const button of row.querySelectorAll("button")) button.disabled = true;
    try {
      if (action === "edit") {
        const original = await change("read");
        if (!current()) return;
        const { dlg, body, footer } = createDialogChrome({
          className: "session-controls-dialog queue-editor", title: "Edit queued message", ariaLabel: "Edit queued message",
        });
        const field = el("textarea");
        field.rows = 6;
        field.value = original.text;
        field.setAttribute("aria-label", "Queued message");
        const error = el("div", "queue-error");
        error.setAttribute("role", "alert");
        const cancel = el("button", "ui-btn ui-btn-ghost", "Cancel");
        const save = el("button", "ui-btn ui-btn-primary", "Save");
        field.oninput = () => { save.disabled = !field.value.trim(); };
        field.onkeydown = e => {
          if (!e.isComposing && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            save.click();
          }
        };
        cancel.onclick = () => dlg.close();
        save.onclick = async () => {
          if (!current()) return dlg.close();
          save.disabled = true;
          try {
            await change("edit", field.value);
            dlg.close();
            if (current()) await refresh(turn);
          } catch (e) {
            error.textContent = e.message;
            save.disabled = false;
          }
        };
        body.append(field, error);
        footer.append(cancel, save);
        surface.append(dlg);
        dlg.onclose = () => dlg.remove();
        dlg.showModal();
        field.focus();
      } else {
        await change(action);
        if (current()) await refresh(turn);
      }
    } catch (error) {
      if (current()) { notice(error.message, "error"); void refresh(turn); }
    } finally {
      for (const button of row.querySelectorAll("button")) button.disabled = false;
    }
  }
  function renderTurnQueue() {
    const box = $("#turn-queue");
    const turnQueue = lastQueue;
    const turnCount = Number(turnQueue?.count) || 0;
    const canManageMailbox = actor === "leader" && !secondary;
    const mailboxItems = canManageMailbox
      ? runtimeMailbox.pendingMailbox || []
      : [];
    const mailboxCount = mailboxItems.length;
    const totalCount = turnCount + mailboxCount;
    box.hidden = !totalCount;
    if (!totalCount) {
      box.open = false;
      delete box.dataset.urgency;
      box.dataset.signature = "";
      box.querySelector("summary").replaceChildren();
      box.querySelector("ol").replaceChildren();
      return;
    }
    const activeIds = new Set(mailboxItems.map((m) => m.id));
    for (const id of [...expandedMailboxIds]) {
      if (!activeIds.has(id)) expandedMailboxIds.delete(id);
    }
    let blockingCount = 0;
    let wakingCount = 0;
    let wakingResults = 0;
    let passiveCount = 0;
    for (const item of mailboxItems) {
      const urgency = item.urgency || (item.type === "ask" && item.requestId ? "blocking" : item.type === "result" || item.type === "steer" ? "waking" : "passive");
      if (urgency === "blocking") blockingCount++;
      else if (urgency === "waking") {
        wakingCount++;
        if (item.type === "result") wakingResults++;
      } else {
        passiveCount++;
      }
    }
    const autoSuperseded = Number(runtimeMailbox.autoSupersededCount) || 0;
    const overallUrgency = blockingCount
      ? "blocking"
      : wakingCount
        ? "waking"
        : turnCount
          ? "turn"
          : "passive";
    box.dataset.urgency = overallUrgency;
    const signature = JSON.stringify([
      turnQueue,
      mailboxItems,
      autoSuperseded,
      clearingQueue,
      canManageMailbox, canSteer, input.disabled,
      [...expandedMailboxIds].sort(),
    ]);
    if (box.dataset.signature === signature) return;
    box.dataset.signature = signature;
    const summary = box.querySelector("summary");
    const mailboxParts = [];
    if (blockingCount) mailboxParts.push(blockingCount + " blocking");
    if (wakingCount) {
      mailboxParts.push(
        wakingCount +
          " " +
          (wakingResults === wakingCount
            ? wakingCount === 1
              ? "result"
              : "results"
            : "waking"),
      );
    }
    if (passiveCount) mailboxParts.push(passiveCount + " FYI");
    const labelText =
      turnCount && mailboxCount
        ? "Queued · " + turnCount + " · Mailbox: " + mailboxParts.join(" · ")
        : mailboxCount
          ? "Mailbox · " + mailboxParts.join(" · ")
          : "Queued · " + turnCount;
    const summaryLabel = el("span", "queue-summary-label", labelText);
    summary.replaceChildren(summaryLabel);
    if (autoSuperseded > 0) {
      summary.append(
        el("span", "queue-merged-hint", "+" + autoSuperseded + " merged"),
      );
    }
    if (canManageMailbox) {
      const actions = el("span", "queue-actions");
      if (passiveCount > 0) {
        const clearFyiBtn = el(
          "button",
          "queue-clear-fyi-btn",
          clearingQueue ? "Clearing…" : "Clear FYI",
        );
        clearFyiBtn.type = "button";
        clearFyiBtn.disabled = clearingQueue;
        clearFyiBtn.title = "Dismiss passive progress/FYI notices while keeping blocking asks and results";
        clearFyiBtn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          void dismissMailbox({ clearPassiveOnly: true });
        };
        actions.append(clearFyiBtn);
      }
      const clearBtn = el(
        "button",
        "queue-clear-btn",
        clearingQueue ? "Clearing…" : "Clear all",
      );
      clearBtn.type = "button";
      clearBtn.disabled = clearingQueue;
      clearBtn.title = "Clear all pending mailbox items and queued turns";
      clearBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (
          (blockingCount > 0 || wakingCount > 0) &&
          typeof window.confirm === "function" &&
          !window.confirm(
            "Clear all mailbox items and queued turns, including " +
              blockingCount +
              " blocking ask(s) and " +
              wakingCount +
              " result/waking item(s)?",
          )
        ) {
          return;
        }
        void dismissMailbox({ clearAll: true, includeTurnQueue: true });
      };
      actions.append(clearBtn);
      summary.append(actions);
    }
    const list = box.querySelector("ol");
    list.replaceChildren();
    let shownTurn = 0;
    for (const [key, label] of [
      ["steering", "Steer"],
      ["followUp", "Queue"],
    ]) {
      for (const [index, text] of (turnQueue?.[key] || []).entries()) {
        const li = el("li", "queue-item queue-item-turn");
        const kind = el("span", "queue-kind", label);
        const body = el("span", "queue-text", text);
        body.title = text;
        li.append(kind, body);
        const id = key === "followUp" && turnQueue.followUpIds?.[index];
        if (id && !input.disabled) {
          for (const action of ["edit", "steer", "delete"]) {
            if (action === "steer" && !canSteer) continue;
            const button = el("button", "queue-change", action[0].toUpperCase() + action.slice(1));
            button.type = "button";
            button.dataset.action = action;
            button.title = action === "steer" ? "Steer now instead of waiting" : button.textContent + " queued message";
            button.onclick = () => void updateQueuedTurn(id, action, li);
            li.append(button);
          }
        }
        list.append(li);
        shownTurn++;
      }
    }
    if (turnCount > shownTurn) {
      list.append(
        el("li", "queue-item queue-item-more", "+" + (turnCount - shownTurn) + " more queued"),
      );
    }
    for (const item of mailboxItems) {
      const urgency = item.urgency || (item.type === "ask" && item.requestId ? "blocking" : item.type === "result" || item.type === "steer" ? "waking" : "passive");
      const expanded = expandedMailboxIds.has(item.id);
      const li = el("li", "queue-item queue-item-mailbox");
      li.dataset.messageId = item.id;
      li.dataset.urgency = urgency;
      if (expanded) li.dataset.expanded = "";

      const row = el("div", "queue-item-row");
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.setAttribute("aria-expanded", String(expanded));
      row.title = expanded ? "Click to collapse full message" : "Click to inspect full message";
      const toggleExpand = () => {
        if (expandedMailboxIds.has(item.id)) expandedMailboxIds.delete(item.id);
        else expandedMailboxIds.add(item.id);
        renderTurnQueue();
      };
      row.onclick = (e) => {
        if (e.target.closest("button")) return;
        toggleExpand();
      };
      row.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggleExpand();
        }
      };

      const badgeText =
        urgency === "blocking"
          ? "Blocking"
          : urgency === "waking"
            ? mailKindLabel[item.type] || "Waking"
            : "FYI";
      const kind = el("span", "queue-kind queue-kind-mailbox", badgeText);
      row.append(kind);

      if (item.label) {
        const from = el("span", "queue-from", item.label);
        from.title = item.from || item.label;
        row.append(from);
      }

      const meta = el("span", "queue-meta");
      if (item.actorStatus) {
        const statusText = actorStatusLabel[item.actorStatus] || item.actorStatus;
        const statusChip = el("span", "queue-status", statusText);
        statusChip.dataset.status = item.actorStatus;
        meta.append(statusChip);
      }
      const age = shortAge(item.createdAt);
      if (age) meta.append(el("span", "queue-age", age));
      if (item.coalescedCount > 0) {
        meta.append(el("span", "queue-merged", "+" + item.coalescedCount + " merged"));
      }
      if (meta.childNodes.length) row.append(meta);

      const text = item.summary || item.id;
      const body = el("span", "queue-text", text);
      body.title = text;
      const dismissBtn = el("button", "queue-dismiss-btn", "Dismiss");
      dismissBtn.type = "button";
      dismissBtn.disabled = clearingQueue;
      dismissBtn.title = "Dismiss this pending mailbox item";
      dismissBtn.onclick = (e) => {
        e.stopPropagation();
        void dismissMailbox({ messageIds: [item.id] });
      };
      row.append(body, dismissBtn);
      li.append(row);

      if (expanded) {
        const full = el("pre", "queue-body", item.body || item.summary || item.id);
        li.append(full);
      }
      list.append(li);
    }
  }
  function showTurn(status, queue) {
    const working = isWorking(status);
    if (!canSteer) deliveryMode = "followUp";
    $("#delivery-mode [data-mode=steer]").disabled = !canSteer;
    if (working) {
      if (!workingSince) workingSince = Date.now();
      startWorkingTimer();
      paintWorking(status);
    } else {
      stopWorkingTimer();
      $("#working").hidden = true;
      deliveryMode = canSteer ? "steer" : "followUp";
    }
    syncDeliveryMode();
    $("#delivery-mode").hidden = !working || input.disabled;
    stopButton.hidden = !stopTarget;
    lastQueue = queue || null;
    renderTurnQueue();
  }
  const stopButton = $("#stop-turn");
  stopButton.onclick = async () => {
    if (stopButton.disabled || !stopTarget || input.disabled) return;
    stopButton.disabled = true;
    const turn = epoch;
    try {
      await command("turn.stop", stopTarget);
      if (epoch === turn) await refresh(turn);
    }
    catch (e) { if (epoch === turn) notice(e.message, "error"); }
    finally { stopButton.disabled = false; }
  };
  function interruptOnEscape(e) {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || stopButton.hidden ||
        root.querySelector("dialog[open], :popover-open") || !$("#picker").hidden || !$("#mention-picker").hidden ||
        e.composedPath().some(node => node.matches?.("select, #preview, #worktree-files, #pending"))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) stopButton.click();
  }
  host.addEventListener("keydown", interruptOnEscape, { capture: true, signal });
  function showPending() {
    const items = session.dialogs || [],
      native = actor === "leader" && session.nativePrompt,
      key = JSON.stringify([items, native]);
    if (key === dialogSignature) return;
    dialogSignature = key;
    const parent = $("#pending");
    parent.replaceChildren();
    const req = items[0];
    if (req && actor !== "leader") {
      const review = el("button", "ui-btn ui-btn-primary ui-btn-sm", "Review in Leader");
      review.title = req.title;
      review.onclick = () => notifyShell("actor", "leader");
      parent.append(review);
      return;
    }
    if (!req) {
      if (native)
        parent.append(
          el("span", "pending-native", (native.title || "Native prompt") + " · Respond in the Pi terminal"),
        );
      return;
    }
    const head = el("div", "pending-head");
    const projectReview = req.kind === "select" && req.title.startsWith("Cross-project access · ");
    const [first, ...details] = req.title.split("\n");
    head.append(el("strong", "", projectReview ? first : req.title), el("span", "status-badge", "Needs input"));
    parent.append(head);
    if (projectReview) parent.append(el("div", "pending-body project-review", details.join("\n")));
    if (req.message) parent.append(el("div", "pending-body", req.message));
    let field;
    if (req.kind === "select") {
      field = el("select");
      for (const v of req.options) field.add(new Option(v, v));
    }
    if (req.kind === "input") {
      field = el("input");
      field.placeholder = req.placeholder || "";
    }
    if (req.kind === "editor") {
      field = el("textarea");
      field.rows = 4;
      field.value = req.prefill || "";
    }
    if (field) {
      field.setAttribute("aria-label", req.title);
      parent.append(field);
    }
    const actions = el("div", "pending-actions");
    const buttons = [];
    for (const cancel of [false, true]) {
      const b = el(
        "button",
        cancel ? "ui-btn ui-btn-ghost ui-btn-sm" : "ui-btn ui-btn-primary ui-btn-sm",
        cancel ? "Cancel" : "Confirm",
      );
      b.type = "button";
      const gen = epoch;
      b.onclick = async () => {
        for (const control of parent.querySelectorAll("button")) control.disabled = true;
        try {
          await command("dialog.answer", {
            id: req.id,
            value: req.kind === "confirm" ? !cancel : field?.value,
            cancelled: cancel,
          });
        } catch (e) {
          if (gen === epoch) notice(e.message, "error");
        } finally {
          if (gen === epoch) {
            await refresh(gen);
            if (b.isConnected) for (const control of parent.querySelectorAll("button")) control.disabled = false;
          }
        }
      };
      buttons.push(b);
      actions.append(b);
    }
    parent.append(actions);
    const [confirmBtn, cancelBtn] = buttons;
    parent.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelBtn.click();
      } else if (
        e.key === "Enter" &&
        (field?.tagName === "TEXTAREA" ? e.metaKey || e.ctrlKey : true) &&
        !e.target.closest?.(".pending-actions")
      ) {
        e.preventDefault();
        confirmBtn.click();
      }
    };
  }
  function showAnalysisRecovery(turn) {
    const banner = $("#notice");
    if (banner.dataset.source === "analysis-recovery") return;
    const recoveryUrl = companion ? "/api/companion/host" : "/api/projects/" + workspace.worktreeId + "/analysis";
    notice(`${secondaryLabel} is disconnected. `);
    banner.dataset.source = "analysis-recovery";
    const retry = el("button", "ui-btn", `Reconnect ${secondaryLabel}`);
    retry.type = "button";
    retry.onclick = async () => {
      retry.disabled = true;
      retry.textContent = "Reconnecting…";
      try {
        const current = await api(recoveryUrl, {
          reconnect: true, instance: project.instance,
        });
        if (turn !== epoch || !retry.isConnected) return;
        Object.assign(project, current);
        analysisDisconnectedAt = 0;
        notice("");
        void refresh(turn);
      } catch (error) {
        if (turn !== epoch || !retry.isConnected) return;
        banner.firstChild.textContent = error.message + " ";
        retry.textContent = `Reconnect ${secondaryLabel}`;
        retry.disabled = false;
      }
    };
    banner.append(retry);
  }
  async function readSessionState(turn, observation) {
    try {
      return await command("state", observation);
    } catch (error) {
      if (error.message !== "Project connection changed, please refresh" || turn !== epoch)
        throw error;
      const current = companion
        ? await api("/api/companion/host")
        : analysis
          ? await api("/api/projects/" + workspace.worktreeId + "/analysis")
          : (await api("/api/projects")).find((item) => item.id === project.id);
      if (
        !current?.instance || (!secondary && !current.connected) ||
        current.instance === project.instance ||
        turn !== epoch
      )
        throw error;
      Object.assign(project, current);
      if (!secondary) notifyShell("instance-changed", current);
      return command("state", observation);
    }
  }
  async function refresh(
    turn = epoch,
    polling = false,
    eventState,
    fromEvent = false,
  ) {
    if (turn !== epoch || restarting) return;
    if (refreshing) {
      dirty = true;
      return;
    }
    refreshing = true;
    const revision = hostRevision;
    const streamRevision = streamView.revision;
    let delay = actor === "leader" ? 12000 : 4500;
    try {
      const reuseState =
        polling &&
        actor !== "leader" &&
        session?.ready &&
        Date.now() - stateCheckedAt < 30000;
      const observation = {
        knownTranscript: transcriptVersion,
        sharedRead: polling || fromEvent || !currentKey,
      };
      const [s, view] = await Promise.all([
        eventState ??
          (reuseState ? session : readSessionState(turn, observation)),
        actor === "leader"
          ? null
          : command("actor.read", { actorId: actor, ...observation }),
      ]);
      if (turn !== epoch || restarting || revision !== hostRevision) return;
      const unchanged =
        (view || s).transcriptVersion === transcriptVersion &&
        (view ? !view.rows : !s.entries);
      if (!s.ready || !s.sessionId) throw Error("Host is connecting");
      const catalogId = s.webCatalogId || s.sessionId;
      if (catalogSession !== catalogId) {
        const catalog = await command("commands");
        if (turn !== epoch || restarting || revision !== hostRevision) return;
        commandUI.updateCommands([
          ...webCoreCommands,
          ...(catalog || []).filter(
            (c) => !webCoreCommands.some((b) => b.name === c.name),
          ),
        ]);
        catalogSession = catalogId;
      }
      if (secondary) {
        analysisDisconnectedAt = 0;
        project.connected = true;
      }
      const idleChanged = session?.idle !== s.idle;
      if (!view) acceptSnapshot(s, unchanged);
      if (!view && s.acpActivity) {
        // Display server-relative ages even if the browser's clock differs.
        const { now, at, started } = s.acpActivity;
        const offset = Date.now() - now;
        s.acpActivity = { ...s.acpActivity, at: at + offset, started: started + offset };
      }
      session = s;
      showEarlier();
      if (["completed", "failed", "cancelled"].includes(view?.job?.status))
        delay = 15000;
      if (!reuseState) stateCheckedAt = Date.now();
      stopTarget = (view || s).stopTarget;
      acceptsImages = view ? view.visionAttachments : true;
      const historySession = view ? view.job?.nativeSessionId : s.sessionId;
      nativeHistoryQuery = historySession ? "session=" + encodeURIComponent(historySession) + (view ? "&source=pi-actor" : "") : "";
      actorInfo = view?.actor;
      canSteer = !view || view.deliveryModes !== false;
      if (actorInfo) showRole(actorInfo.role || "general");
      actorUsage = view?.job?.usage;
      const key = JSON.stringify([
        project.id,
        actor,
        actor === "leader" ? s.sessionId : actor,
      ]);
      const switching = currentKey && currentKey !== key;
      const firstReady = !currentKey;
      if (switching) {
        liveTools.clear();
        workingSince = 0;
      }
      // An empty session has no file to resume, so restart gives it a new ID.
      if (switching && currentKey === emptySessionDraft && !s.entries?.length &&
          hasDraft(draft()) && !draft().pending && !memory.drafts[key]) {
        memory.drafts[key] = draft();
        delete memory.drafts[currentKey];
        save();
      }
      emptySessionDraft = null;
      if (currentKey !== key) {
        if (draftTimer) save();

        currentKey = key;
        input.value = draft().text;
        fitComposer();
        showQuote();
        rendered = new Map();
        hasInitialRender = false;
        commandUI.updateScope({
          kind: actor === "leader" ? "leader" : "actor",
          actorId: actor,
          label: name(),
        });
      }
      input.disabled = !!view?.readOnly;
      sessionMenuBtn.hidden = actor !== "leader" || !project?.connected;
      const prompt = actor === "leader" && takeStarter(project.id, paneId);
      if (prompt) {
        input.value = [input.value, prompt].filter(Boolean).join("\n");
        input.dispatchEvent(new Event("input"));
        input.focus();
      }

      $("#attach").disabled = input.disabled;
      $(".send").disabled = busy || !canSend();
      const fullName = name();
      const shortName = actor === "leader" ? fullName : fullName.replace(/^(pi|codex|antigravity) · /i, "");
      setText($("#crumb"), shortName);
      if (secondary) {
        $("#crumb").title = fullName;
        $("#crumb").setAttribute("aria-label", fullName);
      } else {
        $("#crumb").title = fullName + " · Switch agent";
        $("#crumb").setAttribute("aria-label", "Switch agent · " + fullName);
      }
      setText($("#projectName"), [host.layout?.contextName || workspace.name, actorInfo?.backend, actorInfo?.role].filter(Boolean).join(" · "));
      setText($("#to"), shortName);
      if (input.dataset.destination !== "Message " + shortName) {
        input.dataset.destination = "Message " + shortName;
        fitComposer();
      }
      const status = view?.needsUser && !["cancelling","cancelled"].includes(view.job?.status) ? "user" : view?.job?.status || leaderStatus(s);
      statusLabel($("#status"), status);
      if (actor === "leader") notifyShell("leader-status", sidebarLeaderStatus(s));
      else if (status !== previousStatus) notifyShell("actor-status", status);
      if (
        previousStatus &&
        status !== previousStatus &&
        ["completed", "failed", "input_required", "waiting", "ready"].includes(
          status,
        )
      )
        notifyShell("attention", status);
      const finishedWork =
        previousStatus && isWorking(previousStatus) && !isWorking(status);
      // Actor tools and finished Leader turns can update watches or mailbox state.
      if (finishedWork) notifyShell("refresh-runtime");
      if (previousStatus !== status) {
        surface.dataset.activity = isWorking(status)
          ? "running"
          : status === "failed"
            ? "failed"
            : "idle";
        if (
          finishedWork &&
          ["ready", "completed"].includes(status) &&
          !matchMedia("(prefers-reduced-motion: reduce)").matches
        )
          surface
            .querySelector("main > header")
            .animate(
              [
                { background: "var(--primary-container)" },
                { background: "var(--theme-header, var(--surface))" },
              ],
              { duration: 420 },
            );
      }
      previousStatus = status;
      showTurn(status, view ? view.queue : s.turn?.queue);
      showPending();
      if (firstReady || switching || finishedWork) void refreshChanges(turn);
      const rows = view
        ? view.rows
        : unchanged && !pendingToolPaint && !idleChanged && !waitingForSelection
          ? null
          : leaderRows(s);
      if (rows && view?.job?.status === "failed" && view.job.error) {
        const text = String(view.job.error);
        if (
          !rows.some(
            (r) => (r.isError || r.kind === "error") && r.text === text,
          )
        )
          rows.push({ kind: "error", text });
      }
      const commit = () => {
        if (turn !== epoch) return;
        if (switching) {
          cancelAnimationFrame(toolRenderFrame);
          toolRenderFrame = 0;
          hasRunningToolTimers = false;
          disposeCodeBlocks(feed);
          releaseImages(feed);
          feed.replaceChildren();
          streamView.reset();
          previewCtrl?.resetSession?.();
        }
        if (rows && render(rows)) {
          cancelAnimationFrame(toolRenderFrame);
          toolRenderFrame = 0;
          pendingToolPaint = false;
          transcriptVersion = (view || s).transcriptVersion || "";
        }
      };
      if (switching) await transitionSession(commit);
      else commit();
      if (turn !== epoch) return;
      const banner = $("#notice");
      if (view?.readOnly) {
        notice("Read-only · Restart this Host after its tasks finish to enable messages.");
        banner.dataset.source = "actor-read-only";
      } else if (
        banner.dataset.source === "actor-read-only" ||
        banner.dataset.source === "analysis-recovery" ||
        banner.dataset.source === "connection" ||
        (banner.dataset.source === "model" &&
          rows?.some((r) => r.error === banner.textContent))
      )
        notice("");
      if (!view && !waitingForSelection && s.idle && streamRevision === streamView.revision) {
        streamView.clearPreview();
        showLatest();
      }
      streamView.resume();
      updateCommands(view);
    } catch (e) {
      if (turn === epoch && !restarting && revision === hostRevision) {
        const connecting = bridgeStarting(e);
        if (secondary && connecting) analysisDisconnectedAt ||= Date.now();
        const stalled = secondary && (
          (connecting && Date.now() - analysisDisconnectedAt >= 10000) ||
          e.message === "Native bridge command timed out"
        );
        if (stalled) {
          delay = 5000;
          showAnalysisRecovery(turn);
        } else {
          if (connecting) delay = 1000;
          notice(connecting ? "" : e.message, connecting ? "info" : "error");
          $("#notice").dataset.source = "connection";
        }
        stopWorkingTimer();
        $("#working").hidden = true;
        $("#delivery-mode").hidden = true;
        $("#turn-queue").hidden = true;
        statusLabel(
          $("#status"),
          stalled ? "disconnected" : connecting ? "connecting" : "connection_error",
        );
        input.disabled = true;
        stopButton.hidden = true;
        $(".send").disabled = true;
      }
    } finally {
      if (turn === epoch) {
        refreshing = false;
        poller.cancel(paneId);
        poller.schedule(
          paneId,
          project.id + "/" + actor,
          () => refresh(turn, true),
          delay,
        );
        if (dirty) {
          dirty = false;
          queueMicrotask(() => refresh(turn));
        }
      }
    }
  }
  async function transitionSession(commit) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return commit();
    if (feed.startViewTransition)
      return feed.startViewTransition(commit).updateCallbackDone;
    commit();
    feed.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150 });
  }
  function showSpeed(value = "") {
    const speed = $("#speed");
    const tps = value.match(/TPS:\s*([\d.]+)/)?.[1];
    iconLabel(speed, "pulse", tps ? tps + " tok/s" : "TPS —");
    speed.title = value || "Generation speed unavailable";
  }
  const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
  function updateMetrics(view) {
    const access = $("#access-mode");
    const boundary = view ? "" : session.statuses?.boundary || "";
    const label = boundary.replace(/^[🔓🔒]\s*/u, "");
    iconLabel(access, label === "full access" ? "unlock" : "lock", analysis && label === "project" ? "Read only" : label);
    access.dataset.full = String(label === "full access");
    access.title = boundary;
    if (!view) showSpeed(session.statuses?.tokenSpeed);
    const usage = view ? actorUsage : session.tokens;
    const input = usage?.input ?? usage?.inputTokens;
    const output = usage?.output ?? usage?.outputTokens;
    const cached = usage?.cacheRead ?? usage?.cachedInputTokens;
    const counts = $("#token-counts");
    const format = n => Number.isFinite(n) ? compactTokens.format(n) : "—";
    setText(counts, Number.isFinite(input) || Number.isFinite(output)
      ? "↑ " + format(input) + "   ↓ " + format(output) : "");
    counts.title = [view ? "Current actor" : "Full session", "Input " + (input ?? "—"), "Output " + (output ?? "—")].join(" · ");
    counts.setAttribute("aria-label", counts.title);
    // Codex inputTokens includes cached tokens. Pi reports reads and writes separately.
    const total = usage?.input == null ? input : input + cached + (usage.cacheWrite ?? 0);
    const cache = $("#cache-rate");
    iconLabel(cache, "cache", Number.isFinite(cached) && total > 0
      ? "Cache " + Math.round(100 * cached / total) + "%" : "");
    cache.title = cache.textContent ? cached + " / " + total + " input tokens served from cache" : "";
  }
  function updateCommands(view) {
    const scope = {
      kind: actor === "leader" ? "leader" : "actor",
      actorId: actor,
      label: name(),
      busy: view ? isWorking(view.job?.status) : !session.idle,
      nativePrompt: !view && !!session.nativePrompt,
    };
    const next = JSON.stringify(scope);
    if (next !== scopeSignature) {
      scopeSignature = next;
      commandUI.updateScope(scope);
    }
    const shown =
      actor === "leader"
        ? session.model?.id
        : view?.job?.model || actorInfo?.model;
    const effort =
      actor === "leader"
        ? session.thinking
        : view?.job?.thinking || actorInfo?.thinking;
    setText(modelText, [shown?.split("/").at(-1) || "Model", effort].filter(Boolean).join(" · "));
    model.disabled = false;
    model.title = "Model & thinking level · " + modelText.textContent;
    model.setAttribute("aria-label", model.title);
    const usage = actor === "leader" ? session?.usage : view?.job?.contextUsage;
    updateMetrics(view);
    commandUI.updateContextUsage(usage);
  }
  input.oninput = () => {
    if (!recalling) recallIndex = -1;
    if (!currentKey) return;
    const d = draft();
    delete d.pending;
    d.text = input.value;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(save, 300);
    $(".send").disabled = busy || !canSend();
  };
  function sentMessages() {
    if (actor === "leader" && Array.isArray(session?.entries)) {
      const list = [];
      for (const e of session.entries) {
        const m = e.message || e;
        if (m.role !== "user") continue;
        const text = typeof m.content === "string"
          ? m.content
          : (Array.isArray(m.content) ? m.content : [])
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n");
        const clean = text.split("\n\nAttachments (project paths)\n")[0].trim();
        if (clean) list.push(clean);
      }
      if (list.length) return list;
    }
    return [...feed.querySelectorAll("article.mine .body")]
      .map((n) => n.textContent?.trim())
      .filter(Boolean);
  }
  let selectionFrame, selectionBody;
  document.addEventListener(
    "selectionchange",
    () => {
      if (
        !waitingForSelection &&
        !selectionBody &&
        getSelection()?.isCollapsed
      ) {
        if (streamView.visible) streamView.resume();
        return;
      }
      if (!selectionFrame)
        selectionFrame = requestAnimationFrame(updateSelection);
    },
    { signal },
  );
  function updateSelection() {
    selectionFrame = 0;
    if (waitingForSelection && getSelection()?.isCollapsed) {
      waitingForSelection = false;
      refresh();
    }
    streamView.resume();
    const s = getSelection(),
      b = $(".selection");
    b.hidden = true;
    selectionBody = null;
    if (!s.rangeCount || s.isCollapsed) return;
    const r = s.getRangeAt(0),
      n = r.commonAncestorContainer;
    const body = (n.nodeType === 1 ? n : n.parentElement)?.closest(
      "article:not(.mine) .rich[data-key], .research-event .event-detail[data-key]",
    );
    if (!body || body.getRootNode() !== root) return;
    selectionBody = body;
    const rect = r.getBoundingClientRect();
    const bounds = host.getBoundingClientRect();
    b.style.left =
      Math.min(host.clientWidth - 86, rect.left - bounds.left) + "px";
    b.style.top = Math.max(0, rect.top - bounds.top - 34) + "px";
    b.hidden = false;
  }
  $(".selection").onpointerdown = (e) => e.preventDefault();
  $(".selection").onclick = () => {
    const selection = getSelection();
    if (!selection.rangeCount || selection.isCollapsed || !selectionBody?.isConnected) return;
    setQuote({ key: selectionBody.dataset.key, text: citationText(selection, selectionBody) });
    selection.removeAllRanges();
  };
  const uploads = new Map();
  function canSend() {
    return (
      !input.disabled &&
      !!currentKey &&
      !uploads.get(currentKey) &&
      (!!input.value.trim() || draft().citations?.some(c => c.comment.trim()) || !!draft().files?.length)
    );
  }
  function drawFiles() {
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
        $(".send").disabled = !canSend() || busy;
      };
      chip.append(remove);
      node.append(chip);
    }
    if (uploads.get(currentKey)) node.append(el("small", "", "Uploading…"));
  }
  async function addFiles(files) {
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
      if (currentKey === key) {
        drawFiles();
        $(".send").disabled = busy || !canSend();
      }
    }
  }
  $("#attach").onclick = () => $("#files").click();
  $("#files").onchange = (e) => {
    addFiles([...e.target.files]);
    e.target.value = "";
  };
  const box = $(".box");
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
  function fileReferences(files) {
    return files.length
      ? "\n\nAttachments (project paths)\n" + files.map((f) => f.path).join("\n")
      : "";
  }
  async function send(deliveryCommand) {
    if (!currentKey || input.disabled || busy || !canSend()) return;
    const key = currentKey,
      turn = epoch,
      d = draft(),
      raw = d.text.trim();
    const files = [...(d.files || [])],
      owner = session.sessionId;
    let method, params;
    if (!deliveryCommand && raw.startsWith("/")) {
      await commandUI.submit();
      return;
    }
    const snapshot = JSON.stringify([d.text, d.citations, d.files]);
    const body = composeMessage(d.citations, deliveryCommand?.text ?? raw) + fileReferences(files);
    const steer = deliveryCommand
      ? deliveryCommand.action === "steer"
      : (actor === "leader" || isWorking(previousStatus)) && deliveryMode === "steer";
    if (actor === "leader") {
      method = "prompt";
      params = { message: body, behavior: steer ? "steer" : "followUp" };
    } else {
      method = "actor.send";
      const answering = !deliveryCommand && ["input_required", "user"].includes(previousStatus);
      const kind = steer ? "steer" : answering ? "reply" : "notify";
      params = { actorId: actor, body, kind, behavior: steer ? "steer" : answering ? undefined : "followUp" };
    }
    const payload = JSON.stringify([method, params, session.sessionId]);
    if (d.pending?.payload !== payload)
      d.pending = { payload, id: crypto.randomUUID() };
    const delivery = d.pending;
    save();
    busy = true;
    $(".send").disabled = true;
    notice("Sending…");
    try {
      if (acceptsImages && files.some(f => f.mime)) {
        if (method === "actor.send") {
          delivery.imagePaths ??= await visionAttachments(project.id, files, true);
          params.imagePaths = delivery.imagePaths;
          save();
        } else params.images = await visionAttachments(project.id, files);
        if (turn !== epoch || owner !== session.sessionId) return;
      }
      const result = await command(method, params, delivery.id);
      if (turn !== epoch || currentKey !== key || owner !== session?.sessionId) return;
      if (
        memory.drafts[key] === d && d.pending === delivery &&
        JSON.stringify([d.text, d.citations, d.files]) === snapshot
      ) {
        delete memory.drafts[key];
        save();
      }
      if (turn === epoch) {
        input.value = draft().text;
        fitComposer();
        showQuote();
        if (method === "prompt" && result?.status === "started") {
          stopTarget = {actorId:"leader"};
          stopButton.hidden = false;
        }
        notice(
          method === "actor.send" && result?.id ? [result.status, result.id].filter(Boolean).join(" · ") : result?.status || "",
          result?.status === "failed" ? "error" : "info",
        );
        await refresh(turn);
      }
    } catch (e) {
      if (turn === epoch) notice(e.message, "error");
    } finally {
      if (turn === epoch) {
        busy = false;
        $(".send").disabled = input.disabled || !canSend();
      }
    }
  }
  $(".send").onclick = () => send();
  input.onkeydown = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (commandUI.handleKeydown(e)) return;
    if (mentionUI?.handleKeydown(e)) return;
    if (
      e.key === "Enter" &&
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      !e.defaultPrevented &&
      isWorking(previousStatus) &&
      input.value.trim()
    ) {
      e.preventDefault();
      send({ action: "steer", text: input.value.trim() });
      return;
    }
    if (
      e.key === "ArrowUp" &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      input.selectionStart === 0 &&
      input.selectionEnd === 0 &&
      (input.value === "" || recallIndex >= 0)
    ) {
      const history = sentMessages();
      if (history.length) {
        if (recallIndex < 0) {
          recallDraft = input.value;
          recallIndex = history.length - 1;
        } else if (recallIndex > 0) {
          recallIndex--;
        }
        recalling = true;
        input.value = history[recallIndex];
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.setSelectionRange(input.value.length, input.value.length);
        recalling = false;
        e.preventDefault();
        return;
      }
    }
    if (
      e.key === "ArrowDown" &&
      recallIndex >= 0 &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      input.selectionStart === input.value.length &&
      input.selectionEnd === input.value.length
    ) {
      const history = sentMessages();
      recalling = true;
      if (recallIndex < history.length - 1) {
        recallIndex++;
        input.value = history[recallIndex];
      } else {
        recallIndex = -1;
        input.value = recallDraft;
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.setSelectionRange(input.value.length, input.value.length);
      recalling = false;
      e.preventDefault();
      return;
    }
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.isComposing &&
      e.keyCode !== 229 &&
      !e.defaultPrevented
    ) {
      e.preventDefault();
      send();
    }
  };
  async function executeSlash(op) {
    if (!currentKey || busy || input.disabled) return;
    if (
      (draft().files?.length || uploads.get(currentKey)) &&
      !op.fromToolbar &&
      op.kind !== "conversation-message" && op.action !== "tree"
    ) {
      notice("Send or remove attachments before running a command");
      return;
    }
    if (uploads.get(currentKey)) return;
    if (op.kind === "conversation-message") {
      if (op.actorId !== actor) throw Error("Actor switched");
      return send(op);
    }
    const turn = epoch,
      key = currentKey,
      old = input.value,
      snapshot = JSON.stringify(draft()),
      owner = session.sessionId;
    async function finishSwitch(message, destination) {
      const source = memory.drafts[key];
      if (!op.fromToolbar && source?.text === old) {
        source.text = "";
        if (!hasDraft(source)) delete memory.drafts[key];
        save();
      }
      if (turn === epoch) {
        await refresh(turn);
        if (destination && session?.sessionId !== destination) {
          const ready = await waitFor(async () => {
            if (turn !== epoch) return true;
            await refresh(turn);
            return session?.sessionId === destination;
          }, { signal, events:liveEvents, interval:400, timeout:15000 });
          if (turn !== epoch) return;
          if (!ready) throw Error("The Host switched sessions. Refresh to reconnect this pane.");
        }
        notice(message);
      }
    }
    async function newThroughTerminal() {
      await command("terminal.command", {command:"/new"});
      const switched = await waitFor(async () => {
        if (turn !== epoch) return true;
        try {
          const current = await command("state", {view:"actor"});
          return current?.ready && current.sessionId && current.sessionId !== owner;
        } catch (error) {
          if (!bridgeStarting(error)) throw error;
          return false;
        }
      }, {signal, events:liveEvents, interval:400, timeout:30000});
      if (turn !== epoch) return;
      if (!switched) throw Error("The Host did not confirm a new session. Check the Pi terminal.");
      await finishSwitch("New session started");
    }
    busy = true;
    notice("");
    $(".send").disabled = true;
    try {
      {
        const commandName = op.name || op.action;
        const arg =
          op.kind === "semantic-action"
            ? op.args.trim()
            : op.command.slice(commandName.length + 1).trim();
        if (actor !== "leader" && !isPaneCommand(commandName, arg))
          throw Error("This Actor supports pane controls without arguments; use its model panel to configure the role.");
        if (!session.webCatalogId && webCoreCommands.some(cmd=>cmd.name===commandName) &&
            ["settings","login","logout","share","bug","reload","trust","scoped-models","hotkeys","changelog","export","import"].includes(commandName)) {
          throw Error("Restart this worktree’s Host to use /"+commandName);
        }
        if (!session.webCatalogId && commandName === "compact") {
          await command("terminal.command",{command:op.command});
          await finishSwitch("Command sent");return;
        }
        if (op.source === "skill" || op.source === "prompt") {
          await command("catalog.command", {command:op.command});
        } else if (op.source === "extension" && commandName === "runtime" && (!arg || arg === "board")) {
          notifyShell("runtime");
        } else if (op.source === "extension" && commandName === "watch") {
          const selector = arg.replace(/(?:^|\s)--here(?=\s|$)/g, " ").trim();
          if (selector) {
            const view = await command("actor.read", {actorId:selector});
            if (turn !== epoch) return;
            notifyShell("watch", view.actor.id);
          } else notifyShell("watch");
        } else if ((["model", "thinking"].includes(commandName) || (op.source === "extension" && commandName === "models")) && !arg) {
          await showModels();
        } else if (commandName === "model") {
          const list = await command("models");
          if (turn !== epoch) return;
          const id = arg;
          if (!id || turn !== epoch) return;
          if (owner !== session.sessionId) throw Error("Session changed");
          const m =
            list.find((x) => x.provider + "/" + x.id === id) ||
            list.find((x) => x.id === id);
          if (!m) throw Error("Model unavailable");
          await command("model.set", { id: m.id, provider: m.provider });
        } else if (commandName === "thinking") {
          const level = arg;
          if (!level || turn !== epoch) return;
          if (owner !== session.sessionId) throw Error("Session changed");
          await command("thinking.set", { level });
        } else if (commandName === "name") {
          const result = arg ? await command("session.name", {name:arg}) : null;
          if (turn === epoch) notice(result?.name || session.name || "Usage: /name <name>");
        } else if (commandName === "usage" || (commandName === "session" && actor !== "leader")) {
          if (arg) throw Error("/" + commandName + " takes no arguments");
          await openUsage();
        } else if (commandName === "copy") {
          if (!lastReply) throw Error("No reply to copy");
          if (!(await copyToClipboard(lastReply))) throw Error("Copy failed");
          notice("Copied");
        } else if (commandName === "tree") {
          if (arg) throw Error("/tree takes no arguments");
          if (input.value.trim() === "/tree") {
            input.value = "";
            input.dispatchEvent(new Event("input"));
          }
          await historyUI.open();
          return;
        } else if (["login","logout","reload","share","bug","compact"].includes(commandName)) {
          if (arg && !["login","bug","compact"].includes(commandName)) throw Error("/"+commandName+" takes no arguments");
          const valid=()=>turn===epoch && owner===session?.sessionId;
          let params={hint:arg};
          const {controlDialog}=await import("./session-controls.js");
          if (["login","logout","share"].includes(commandName)) {
            let data=await command("session.controls",{name:commandName});
            if(!valid())return;
            if(commandName==="login" && arg)data=data.filter(p=>p.id.toLowerCase()===arg.toLowerCase());
            params=await controlDialog(surface,commandName,data);
            if(!params || !valid())return;
          }
          if(commandName==="logout")notice((await command("session.controls",{name:commandName,change:params})).message);
          else {
            const {runSessionWorkflow}=await import("./session-workflow.js");
            const result=await runSessionWorkflow(surface,command,commandName,params,valid);
            if(!valid())return;
            if(commandName==="reload" || commandName==="login")catalogSession=null;
            notice(result);
          }
        } else if (["session","settings","trust","scoped-models","hotkeys","changelog"].includes(commandName)) {
          if (arg) throw Error("/"+commandName+" takes no arguments");
          if(commandName==="session" && !session.webCatalogId) {
            notice([session.name,session.sessionId,session.model?.id].filter(Boolean).join(" · "));
            return;
          }
          const {controlDialog}=await import("./session-controls.js");
          const params = {name:commandName};
          const data = await command("session.controls",params);
          if (turn !== epoch || owner !== session.sessionId) return;
          const change = await controlDialog(surface,commandName,data);
          if (change) {
            if (turn !== epoch || owner !== session.sessionId) throw Error("Session changed");
            notice((await command("session.controls",{...params,change})).message);
            if (commandName==="settings") catalogSession=null;
          }
        } else if (["export","import"].includes(commandName) && op.source !== "extension") {
          const {chooseSessionFile,transferSession}=await import("./session-files.js");
          const selected = await chooseSessionFile(surface,commandName,arg);
          if (!selected) return;
          if (turn !== epoch || owner !== session.sessionId) throw Error("Active session changed");
          const result = await transferSession(project,owner,commandName,selected);
          if (turn !== epoch) return;
          if (commandName === "import") {
            if (result.cancelled) { notice("Import cancelled"); return; }
            await finishSwitch("Session imported", result.sessionId); return;
          }
          notice("Session exported");
        } else if (["fork","clone","new"].includes(commandName)) {
          if (arg) throw Error("/" + commandName + " takes no arguments");
          if (commandName === "new" && !session.treeNavigation) return await newThroughTerminal();
          const clone = commandName === "clone";
          let entryId = op.entryId;
          if (commandName === "fork" && !entryId) {
            const { selectSession } = await import("./resume.js");
            const choices = command("session.fork.choices").then(rows => rows.map(row => ({id:row.entryId, name:row.text})));
            entryId = await selectSession(root, choices, null, {fork:true});
            if (!entryId) return;
          }
          if (turn !== epoch || owner !== session.sessionId) throw Error("Active session changed");
          const id = crypto.randomUUID();
          try { await command(commandName === "new" ? "session.new" : "session.fork", {entryId, clone}, id); }
          catch (error) {
            // Older Hosts reuse this rejection for several pre-dispatch checks.
            // Their terminal endpoint independently checks dialogs and drafts.
            if (commandName === "new" && error.message === "Finish the current dialog or terminal draft first")
              return await newThroughTerminal();
            if (error.message !== "Native bridge disconnected") throw error;
          }
          let result;
          const confirmed = await waitFor(async () => {
            if (turn !== epoch) return true;
            try { result = await command("session.fork.status", {id}); }
            catch (error) { if (!bridgeStarting(error)) throw error; }
            return result && !result.pending;
          }, {signal, events:liveEvents, interval:400, timeout:30000});
          if (turn !== epoch) return;
          if (!confirmed) throw Error("Session change unconfirmed. Refresh before retrying.");
          if (result.error) throw Error(result.error);
          if (result.cancelled) { notice("Cancelled"); return; }
          const targetKey = JSON.stringify([project.id, actor, result.destination]);
          if (result.editorText && !hasDraft(memory.drafts[targetKey] || {})) {
            memory.drafts[targetKey] = {text:result.editorText};
            if (currentKey === targetKey) input.value = result.editorText;
            save();
          }
          await finishSwitch(commandName === "new" ? "New session started" : clone ? "Session cloned" : "Session forked", result.destination);
          return;
        } else if (commandName === "resume") {
          const { selectSession } = await import("./resume.js");
          const base = "/api/projects/" + project.id;
          const sessions = api(base + "/sessions");
          if (turn !== epoch || session.sessionId !== owner) return;
          const selected = await selectSession(root, sessions, owner, {
            search: query => api(base + "/sessions", { query }),
          });
          if (!selected) return;
          if (turn !== epoch || session.sessionId !== owner)
            throw Error("Active session changed");
          notice("Resuming session…");
          await api(base + "/resume", {
            instance: project.instance,
            sessionId: owner,
            target: selected,
          });
          await finishSwitch("Session resumed", selected);
          return;
        } else if (op.source === "extension") {
          runtimeNoticePending = commandName === "runtime";
          try {
            await command("catalog.command", {command:op.command});
          } catch (error) {
            runtimeNoticePending = false;
            throw error;
          }
        } else await command("terminal.command", { command: op.command });
      }
      if (!op.fromToolbar && turn === epoch && input.value === old && JSON.stringify(draft()) === snapshot) {
        delete memory.drafts[key];
        save();
        input.value = "";
        showQuote();
        input.dispatchEvent(new Event("input"));
      }
      if (turn === epoch) await refresh(turn);
    } catch (e) {
      if (turn === epoch) notice(e.message, "error");
    } finally {
      if (turn === epoch) {
        busy = false;
        $(".send").disabled = input.disabled || !canSend();
      }
    }
  }
  commandUI = createCommands({
    surface,
    signal,
    input,
    picker: $("#picker"),
    contextMeter: $("#context"),
    execute: executeSlash,
    onUnsupported: notice,
    onError: (e) => notice(e.message, "error"),
  });
  mentionUI = createMentionPicker({
    input,
    picker: $("#mention-picker"),
    getProject: () => project,
    api,
    commandPicker: $("#picker"),
  });
  async function showModels(focusWindow = false) {
    if (!session) return;
    const turn = epoch,
      owner = session.sessionId;
    const { openModelPanel } = await import("./models-panel.js");
    await openModelPanel({
      root,
      project,
      session,
      role: actor === "leader" ? "leader" : actorInfo?.role || "general",
      hostEvents: liveEvents,
      focusWindow,
      api,
      command,
      valid: () => turn === epoch && owner === session?.sessionId,
      refresh: () => refresh(turn),
    }).catch((e) => notice(e.message, "error"));
  }
  model.onclick = () => showModels();
  const openUsage = async () => {
    if (!session) return;
    const { showUsage } = await import("./usage.js");
    return showUsage(
      root,
      session,
      actor,
      () => showModels(true),
      actorUsage,
      nativeHistoryQuery ? () => api("/api/projects/" + project.id + "/usage?" + nativeHistoryQuery) : null,
    );
  };
  $("#context").onclick = openUsage;
  const flushDraft = () => {
    if (draftTimer) save();
  };
  window.addEventListener("pagehide", flushDraft, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) flushDraft();
    },
    { signal },
  );
  choose({ ...workspace }, actorId).catch((error) =>
    notice(error.message, "error"),
  );
  return {
    layout,
    setWatches,
    setRuntime(data) {
      if (!data) return;
      runtimeMailbox = {
        mailboxStates: data.mailboxStates || {},
        retiredActorIds: Array.isArray(data.retiredActorIds)
          ? data.retiredActorIds
          : [],
        pendingMailbox: Array.isArray(data.pendingMailbox)
          ? data.pendingMailbox
          : [],
        autoSupersededCount: Number(data.autoSupersededCount) || 0,
      };
      syncMailboxCardStates(feed, runtimeMailbox);
      renderTurnQueue();
    },
    getModelId() {
      return session?.model?.provider && session?.model?.id
        ? `${session.model.provider}/${session.model.id}`
        : null;
    },
    syncInstance(next) {
      if (secondary || !project || !next?.instance || project.instance === next.instance) return;
      Object.assign(project, next);
      catalogSession = null;
    },
    setRestarting(active, instance) {
      if (secondary) return;
      restarting = active;
      hostRevision++;
      $("main > header").inert = $("main > footer").inert = active;
      if (active) {
        emptySessionDraft = actor === "leader" && !session?.entries?.length ? currentKey : null;
        poller.cancel(paneId);
        stopWorkingTimer();
        $("#working").hidden = true;
        statusLabel($("#status"), "restarting");
        if ($("#notice").dataset.source === "connection") notice("");
      } else {
        project.instance = instance;
        catalogSession = null;
        liveTools.clear();
        streamView.clearPreview();
        statusLabel($("#status"), "connecting");
        void refresh();
      }
    },
    handleWorkspaceEscape(event) {
      interruptOnEscape(event);
      historyUI.handleShortcut(event);
    },
    refreshRoutes,
    openFiles: async () => (await ensurePreview())?.openFiles(),
    openFile(ref) {
      const [, path, line, end] = ref.match(/^(.*?)(?:#L(\d+)(?:-L?(\d+))?)?$/);
      void ensurePreview().then((p) => {
        if (!p) return;
        const link = el("a");
        link.dataset.projectFile = path;
        link.href = "#";
        if (line) {
          link.dataset.line = line;
          link.dataset.lineEnd = end || line;
        }
        surface.append(link);
        link.click();
        link.remove();
      });
    },
    event(type, data) {
      liveEvents.dispatchEvent(new MessageEvent(type, { data }));
    },
    dispose() {
      flushDraft();
      epoch++;
      poller.cancel(paneId);
      clearTimeout(timer);
      cancelAnimationFrame(toolRenderFrame);
      toolRenderFrame = 0;
      stopWorkingTimer();
      cancelAnimationFrame(selectionFrame);
      abort.abort();
      previewCtrl?.dispose();
      streamView.dispose();
      for (const dialog of root.querySelectorAll("dialog[open]"))
        dialog.close();
      disposeCodeBlocks(root);
      releaseImages(root);
    },
  };
}
