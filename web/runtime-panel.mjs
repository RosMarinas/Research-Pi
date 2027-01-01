import { buildFrontier, frontierWatchStamp } from "../.pi/lib/research-frontier.mjs";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createGunzip } from "node:zlib";
import { classifyLeaderMessage, planLeaderMailboxBatch } from "../.pi/lib/runtime-mailbox-delivery.mjs";
import { pendingWatchDeliveries } from "../.pi/lib/run-supervisor.mjs";
import {
  authoritativeResearchTrack,
  classifyActorDisplayGroup,
  latestActionsByActor,
  openUserAsksByActor,
} from "../.pi/lib/runtime-projection.mjs";

// The supervisor file is shared by all projects and also contains private probe
// settings. Only send the current worktree's active schedules and display fields.
export function activeWatches(watches, scope, cwd, snapshot) {
  const due = w => Math.min(...[w.at, w.nextCheckAt, w.deadlineAt].filter(Boolean).map(Date.parse));
  return watches.filter(w =>
    (w.status === "watching" || w.deliveryState === "pending") &&
    (!w.projectKey || w.projectKey === scope.projectKey) &&
    (w.branchId ?? null) === (scope.branchId ?? null) &&
    (w.workspaceKey ? w.workspaceKey === scope.workspaceKey : w.cwd === cwd)
  ).map(w => ({
    id: w.id, status: w.status, kind: w.kind, label: w.label, ownerActorId: w.ownerActorId, ownerJobId: w.ownerJobId,
    frontierRef: w.frontierRef ?? null, createdAt: w.createdAt,
    at: w.at, everyMs: w.everyMs, deadlineAt: w.deadlineAt, deliveryState: w.deliveryState,
    lastCheckedAt: w.lastCheckedAt, lastError: w.lastError?.slice(0, 400), settledAt: w.settledAt,
    nextCheckAt: w.nextCheckAt, intervalMs: w.intervalMs, runs: w.runs, maxRuns: w.maxRuns,
    sshTarget: w.sshTarget, jobId: w.jobId, slurmState: w.slurmState,
  })).concat(pendingWatchDeliveries(snapshot, scope))
    .sort((a, b) => due(a) - due(b) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export function frontierCursor(snapshot, watches) {
  const watchVersion = createHash("sha256").update(frontierWatchStamp(watches)).digest("base64url");
  return [snapshot.generation, snapshot.revision, snapshot.frontierEvents?.at(-1)?.eventId, watchVersion].join("/");
}

// Project ledgers can contain several worktrees. Use the same Actor ownership
// and latest-action rules as the Host watch client.
export function runtimeRows(
  snapshot,
  workspaceKey,
  { runtimeActorBackend, runtimeActorRetired },
) {
  const actions = latestActionsByActor(snapshot.actions);
  const asks = openUserAsksByActor(snapshot.messages);
  const byProbe = new Map();
  if(snapshot.frontierEvents?.length){
    const graph=buildFrontier(snapshot,{branchId:snapshot.branchId,workspaceKey});
    for (const n of graph.nodes) for (const p of n.probes)
      byProbe.set(p.probeRef,{ref:n.id,question:n.question});
  }
  const rows = [];
  for (const actor of snapshot.actors) {
    if (!runtimeActorBackend(actor) || runtimeActorRetired(actor)) continue;
    if (
      actor.metadata?.workspaceKey &&
      actor.metadata.workspaceKey !== workspaceKey
    )
      continue;
    const action = actions.get(actor.id);
    const ask = asks.get(actor.id);
    const status = action?.status;
    const group = classifyActorDisplayGroup({ action, ask });
    if (group === "standby" || group === "retired") continue;
    rows.push({
      id: actor.id,
      label: actor.label || actor.id,
      group,
      status,
      ...(byProbe.has(action?.metadata?.probeRef)?{question:byProbe.get(action.metadata.probeRef)}:{}),
      detail: String(
        (!ask?.metadata?.secret && ask?.body) || action?.label || "",
      ).slice(0, 300),
    });
  }
  return rows;
}

export function experimentHistory(snapshot, scope, localRecords, cwd) {
  const { ref: activeTrackRef, label: activeTrackLabel } = authoritativeResearchTrack(snapshot);
  const lookup = researchLinks(buildFrontier(snapshot, scope));
  const records = new Map();
  const inTree = (root) => root === cwd || root === scope.workspaceRoot;
  for (const item of snapshot?.evidence || []) {
    if (scope.branchId || (item.source?.workspaceKey ? item.source.workspaceKey === scope.workspaceKey : inTree(item.source?.workspaceRoot)))
      records.set(item.id, item);
  }
  // The worktree ledger keeps the full text; its Runtime mirror may be truncated.
  for (const item of localRecords || [])
    records.set(item.id, { ...records.get(item.id), ...item });
  const events = [];
  for (const item of records.values()) {
    if (!item.question) continue;
    events.push({
      id: item.id,
      kind: "experiment",
      at: item.timestamp || item.recordedAt,
      track: item.trackRef || "",
      trackLabel: item.trackLabel,
      activeTrackRef,
      activeTrackLabel,
      metrics: Object.fromEntries(
        Object.entries(item.metrics || {}).filter(
          ([, v]) =>
            (typeof v === "number" && Number.isFinite(v)) ||
            (typeof v === "string" && v.trim() !== ""),
        ),
      ),
      title: item.question,
      judgment: item.validityJudgment,
      evidenceMode: item.evidenceMode,
      links: lookup.get(item.id) ?? [],
      fields: [
        ["Hypothesis", item.hypothesis],
        ["Intervention", item.intervention],
        ["Prediction", item.prediction],
        ["Registration", item.registrationRef],
        ["Observation", item.observation],
        ["Validity checks", item.validityChecks],
        ["Conclusion", item.conclusion],
        ["Next step", item.nextStep],
        ["Run ID", item.runId],
        ["Run commit", item.runGitCommit],
        ["Artifacts", item.artifacts],
        ["Record ID", item.id],
      ].filter(([, v]) => v?.length),
    });
  }
  for (const change of snapshot?.transitions || []) {
    if (!scope.branchId && !inTree(change.workspaceRoot)) continue;
    events.push({
      id: change.id,
      kind: "transition",
      at: change.recordedAt,
      track: change.trackRef || (change.id ? `transition:${change.id}` : ""),
      previousTrack: change.fromTrackRef,
      trackLabel: change.to,
      activeTrackRef,
      activeTrackLabel,
      title: change.to,
      fields: [
        ["Previous track", change.from],
        ["Pivot reason", change.reason],
        ["Authority", change.authorityRefs],
        ["Next decision", change.nextDecision],
      ].filter(([, v]) => v?.length),
    });
  }
  return events.sort(
    (a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0),
  );
}

const ACTION_HISTORY_LIMIT = 80;
const ACTION_HISTORY_MAX_CURSORS = 16;
const ACTION_HISTORY_MAX_ORPHANS = 160;
const actionHistoryCursors = new Map();
const actionHistoryInFlight = new Map();

function createActionCursor(ino, mtimeMs = 0) {
  return {
    ino,
    mtimeMs,
    byteOffset: 0,
    archived: false,
    lastStatusByAction: new Map(),
    ownerByAction: new Map(),
    transitionsByActor: new Map(),
    orphanTransitions: [],
  };
}

function recordActionTransition(cursor, event) {
  if (event?.type !== "action.upsert") return;
  const { id, actorId, status } = event.data || {};
  if (!id) return;
  if (actorId) cursor.ownerByAction.set(id, actorId);
  if (!status || cursor.lastStatusByAction.get(id) === status) return;
  cursor.lastStatusByAction.set(id, status);
  const owner = actorId || cursor.ownerByAction.get(id) || null;
  const record = { id, actorId: owner, status, at: event.at };
  if (owner) {
    let list = cursor.transitionsByActor.get(owner);
    if (!list) {
      list = [];
      cursor.transitionsByActor.set(owner, list);
    }
    list.push(record);
    if (list.length > ACTION_HISTORY_LIMIT * 2) {
      cursor.transitionsByActor.set(owner, list.slice(-ACTION_HISTORY_LIMIT));
    }
  } else {
    cursor.orphanTransitions.push(record);
    if (cursor.orphanTransitions.length > ACTION_HISTORY_MAX_ORPHANS * 2) {
      cursor.orphanTransitions = cursor.orphanTransitions.slice(-ACTION_HISTORY_MAX_ORPHANS);
    }
  }
}

async function scanActionLines(stream, onLine) {
  let parts = [];
  let len = 0;
  let bytesThroughNewline = 0;
  for await (const raw of stream) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const slice = chunk.subarray(start, end);
      let line;
      if (parts.length === 0) {
        line = slice.toString("utf8");
        bytesThroughNewline += slice.length + 1;
      } else {
        parts.push(slice);
        len += slice.length;
        line = Buffer.concat(parts, len).toString("utf8");
        bytesThroughNewline += len + 1;
        parts = [];
        len = 0;
      }
      await onLine(line);
      start = end + 1;
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start);
      parts.push(tail);
      len += tail.length;
    }
  }
  const trailing = len > 0 ? Buffer.concat(parts, len).toString("utf8") : "";
  return { bytesThroughNewline, trailing };
}

async function scanArchivedLedger(scope, descriptor, cursor) {
  const data = descriptor.data;
  if (
    descriptor.projectKey !== scope.projectKey ||
    descriptor.branchId !== scope.branchId ||
    !/^events-[a-f0-9-]+\.jsonl\.gz$/.test(data?.file ?? "")
  ) {
    throw new Error("Invalid archived research ledger reference");
  }
  const archivePath = join(dirname(scope.ledgerPath), data.file);
  const hash = createHash("sha256");
  let uncompressedBytes = 0;
  const gunzip = createGunzip();
  const source = createReadStream(archivePath);
  source.on("data", (chunk) => hash.update(chunk));
  source.on("error", (err) => gunzip.destroy(err));
  source.pipe(gunzip);
  async function* meteredGunzip() {
    for await (const chunk of gunzip) {
      uncompressedBytes += chunk.length;
      yield chunk;
    }
  }
  const { trailing } = await scanActionLines(meteredGunzip(), (line) => {
    if (!line || !line.includes('"action.upsert"')) return;
    try {
      recordActionTransition(cursor, JSON.parse(line));
    } catch {}
  });
  if (trailing && trailing.includes('"action.upsert"')) {
    try {
      recordActionTransition(cursor, JSON.parse(trailing));
    } catch {}
  }
  if (hash.digest("hex") !== data.sha256) {
    throw new Error("Archived research ledger checksum mismatch");
  }
  if (uncompressedBytes !== data.uncompressedBytes) {
    throw new Error("Archived research ledger size mismatch");
  }
}

function buildActionHistoryView(cursor, extraEvents = []) {
  const transitions = [];
  for (const list of cursor.transitionsByActor.values()) {
    const start = list.length > ACTION_HISTORY_LIMIT ? list.length - ACTION_HISTORY_LIMIT : 0;
    for (let i = start; i < list.length; i++) transitions.push(list[i]);
  }
  if (cursor.orphanTransitions.length) {
    const start =
      cursor.orphanTransitions.length > ACTION_HISTORY_MAX_ORPHANS
        ? cursor.orphanTransitions.length - ACTION_HISTORY_MAX_ORPHANS
        : 0;
    for (let i = start; i < cursor.orphanTransitions.length; i++) {
      transitions.push(cursor.orphanTransitions[i]);
    }
  }
  if (!extraEvents.length) {
    return {
      actionHistory: true,
      seenActionIds: cursor.lastStatusByAction,
      transitions,
    };
  }
  const seenActionIds = new Set(cursor.lastStatusByAction.keys());
  const tempLast = new Map(cursor.lastStatusByAction);
  for (const event of extraEvents) {
    if (event?.type !== "action.upsert") continue;
    const { id, actorId, status } = event.data || {};
    if (!id || !status || tempLast.get(id) === status) continue;
    tempLast.set(id, status);
    seenActionIds.add(id);
    transitions.push({
      id,
      actorId: actorId || cursor.ownerByAction.get(id) || null,
      status,
      at: event.at,
    });
  }
  return { actionHistory: true, seenActionIds, transitions };
}

export async function readRuntimeActionHistory(scope) {
  const ledgerPath = scope?.ledgerPath;
  if (!ledgerPath) {
    return { actionHistory: true, seenActionIds: new Set(), transitions: [] };
  }
  const existingTask = actionHistoryInFlight.get(ledgerPath);
  if (existingTask) return await existingTask;

  const task = (async () => {
    let handle;
    try {
      handle = await open(ledgerPath, "r");
    } catch (error) {
      if (error?.code === "ENOENT") {
        actionHistoryCursors.delete(ledgerPath);
        return { actionHistory: true, seenActionIds: new Set(), transitions: [] };
      }
      throw error;
    }
    try {
      const info = await handle.stat();
      let cursor = actionHistoryCursors.get(ledgerPath);
      const canAdvance =
        cursor &&
        cursor.ino === info.ino &&
        (info.size > cursor.byteOffset ||
          (info.size === cursor.byteOffset && info.mtimeMs === cursor.mtimeMs));
      if (!canAdvance) {
        cursor = createActionCursor(info.ino, info.mtimeMs);
      } else {
        cursor.mtimeMs = info.mtimeMs;
        // Refresh LRU position
        actionHistoryCursors.delete(ledgerPath);
        actionHistoryCursors.set(ledgerPath, cursor);
      }

      const extraEvents = [];
      if (info.size > cursor.byteOffset) {
        const fromStart = cursor.byteOffset === 0;
        let lineIndex = 0;
        const stream = handle.createReadStream({
          start: cursor.byteOffset,
          autoClose: false,
        });
        const { bytesThroughNewline, trailing } = await scanActionLines(
          stream,
          async (line) => {
            const idx = lineIndex++;
            if (!line) return;
            if (fromStart && idx === 0 && line.includes('"branch.archive.storage"')) {
              try {
                const first = JSON.parse(line);
                if (first?.type === "branch.archive.storage") {
                  cursor.archived = true;
                  await scanArchivedLedger(scope, first, cursor);
                  return;
                }
              } catch (error) {
                if (/Archived research ledger|Invalid archived/.test(error?.message || "")) {
                  throw error;
                }
              }
            }
            if (!line.includes('"action.upsert"')) return;
            try {
              recordActionTransition(cursor, JSON.parse(line));
            } catch {}
          },
        );
        cursor.byteOffset += bytesThroughNewline;
        if (trailing) {
          if (fromStart && lineIndex === 0 && trailing.includes('"branch.archive.storage"')) {
            try {
              const first = JSON.parse(trailing);
              if (first?.type === "branch.archive.storage") {
                cursor.archived = true;
                await scanArchivedLedger(scope, first, cursor);
              }
            } catch (error) {
              if (/Archived research ledger|Invalid archived/.test(error?.message || "")) {
                throw error;
              }
            }
          } else if (trailing.includes('"action.upsert"')) {
            try {
              extraEvents.push(JSON.parse(trailing));
            } catch {}
          }
        }
      }

      if (!canAdvance) {
        actionHistoryCursors.set(ledgerPath, cursor);
        while (actionHistoryCursors.size > ACTION_HISTORY_MAX_CURSORS) {
          actionHistoryCursors.delete(actionHistoryCursors.keys().next().value);
        }
      }
      return buildActionHistoryView(cursor, extraEvents);
    } finally {
      await handle.close();
    }
  })().finally(() => {
    if (actionHistoryInFlight.get(ledgerPath) === task) {
      actionHistoryInFlight.delete(ledgerPath);
    }
  });

  actionHistoryInFlight.set(ledgerPath, task);
  return await task;
}

const ACTIVE_EXEC_STATUSES = new Set(["starting", "running", "cancelling"]);
const RECENT_WAVE_GAP_MS = 2 * 60 * 60 * 1000;
const RECENT_WAVE_FALLBACK_WINDOW_MS = 6 * 60 * 60 * 1000;
const BOARD_STEP_LIMIT = 160;
const KNOWN_MSG_TYPES = new Set(["ask", "steer", "result", "notify", "reply"]);

function computeActiveDurationMs(stateTransitions, fallbackAction, isRunningNow, nowMs) {
  let total = 0;
  let burstStart = null;
  let sawActive = false;
  for (const item of stateTransitions) {
    if (!Number.isFinite(item?.ms)) continue;
    const status = String(item.status || "");
    if (ACTIVE_EXEC_STATUSES.has(status)) {
      sawActive = true;
      if (burstStart === null) burstStart = item.ms;
    } else if (burstStart !== null) {
      total += Math.max(0, item.ms - burstStart);
      burstStart = null;
    }
  }
  if (burstStart !== null) {
    if (isRunningNow) {
      total += Math.max(0, nowMs - burstStart);
    } else {
      const fallbackEnd = Date.parse(fallbackAction?.updatedAt || "");
      if (Number.isFinite(fallbackEnd) && fallbackEnd >= burstStart) {
        total += fallbackEnd - burstStart;
      }
    }
  }
  if (!sawActive && fallbackAction?.createdAt) {
    const start = Date.parse(fallbackAction.createdAt);
    const end = isRunningNow
      ? nowMs
      : Date.parse(fallbackAction.updatedAt || fallbackAction.createdAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      total = end - start;
    }
  }
  return Math.max(0, Math.round(total));
}

function emptyMsgTypeCounts() {
  return { ask: 0, steer: 0, result: 0, notify: 0, reply: 0 };
}

function detectRecentWaveCutoff(timestamps) {
  if (!timestamps.length) return 0;
  const sorted = [...timestamps].sort((a, b) => a - b);
  const latest = sorted[sorted.length - 1];
  for (let i = sorted.length - 1; i >= 1; i--) {
    if (sorted[i] - sorted[i - 1] > RECENT_WAVE_GAP_MS) {
      return sorted[i];
    }
  }
  return latest - sorted[0] > RECENT_WAVE_FALLBACK_WINDOW_MS
    ? latest - RECENT_WAVE_FALLBACK_WINDOW_MS
    : sorted[0];
}

export function actorDelegationBoard(snapshot, workspaceKey, api, ledger = []) {
  const retired = (a) => Boolean(a?.retiredAt || api.runtimeActorRetired?.(a));
  const inWorkspace = (a) =>
    !a.metadata?.workspaceKey || a.metadata.workspaceKey === workspaceKey;
  const actors = (snapshot.actors || []).filter(
    (a) =>
      a.id === "research-leader" ||
      (api.runtimeActorBackend(a) && !retired(a) && inWorkspace(a)),
  );
  const retiredActors = (snapshot.actors || []).filter(
    (a) =>
      a.id !== "research-leader" &&
      api.runtimeActorBackend(a) &&
      retired(a) &&
      inWorkspace(a),
  );
  if (!actors.length && !retiredActors.length) {
    return { minAt: 0, maxAt: 0, recentCutoffMs: 0, nodes: [], retiredNodes: [], edges: [], steps: [] };
  }
  if (!actors.some((a) => a.id === "research-leader")) {
    actors.unshift({ id: "research-leader", label: "Leader", metadata: {} });
  }

  const allActors = [...actors, ...retiredActors];
  const retiredIds = new Set(retiredActors.map((a) => a.id));
  const allKnownIds = new Set(allActors.map((a) => a.id));

  const actionByActor = new Map();
  const owners = new Map();
  for (const a of snapshot.actions || []) {
    owners.set(a.id, a.actorId);
    const prev = actionByActor.get(a.actorId);
    if (!prev || (Date.parse(a.updatedAt) || 0) >= (Date.parse(prev.updatedAt) || 0))
      actionByActor.set(a.actorId, a);
  }

  const asks = new Set();
  for (const m of snapshot.messages || []) {
    if (
      m.type === "ask" &&
      m.to === "user" &&
      ["queued", "delivered"].includes(m.status) &&
      !retiredIds.has(m.from)
    )
      asks.add(m.from);
  }

  const eventsMap = new Map(allActors.map((a) => [a.id, []]));
  const stateTransitionsByActor = new Map(allActors.map((a) => [a.id, []]));
  const stepEntries = [];
  const waveTimestamps = [];

  const addEvent = (id, at, label) => {
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) eventsMap.get(id)?.push({ at, ms, label });
  };
  const addStateTransition = (id, at, status) => {
    const ms = Date.parse(at);
    if (!Number.isFinite(ms) || !allKnownIds.has(id)) return;
    stateTransitionsByActor.get(id)?.push({ at, ms, status });
    stepEntries.push({ kind: "state", actorId: id, status, at, ms });
    waveTimestamps.push(ms);
  };

  let seenActionIds;
  if (ledger && !Array.isArray(ledger) && ledger.actionHistory) {
    seenActionIds = ledger.seenActionIds;
    for (const item of ledger.transitions) {
      const owner = item.actorId || owners.get(item.id);
      addEvent(owner, item.at, item.status);
      addStateTransition(owner, item.at, item.status);
    }
  } else {
    const seenActions = new Map();
    for (const event of ledger || []) {
      if (event.type !== "action.upsert") continue;
      const { id, actorId, status } = event.data || {};
      if (!status || seenActions.get(id) === status) continue;
      seenActions.set(id, status);
      const owner = actorId || owners.get(id);
      addEvent(owner, event.at, status);
      addStateTransition(owner, event.at, status);
    }
    seenActionIds = seenActions;
  }
  for (const a of snapshot.actions || []) {
    if (seenActionIds.has(a.id)) continue;
    addEvent(a.actorId, a.createdAt, "Started");
    addEvent(a.actorId, a.updatedAt, a.status);
    addStateTransition(a.actorId, a.createdAt, "starting");
    addStateTransition(a.actorId, a.updatedAt, a.status);
  }

  const msgIn = new Map();
  const msgOut = new Map();
  const earliestParentMsg = new Map();
  const directedMessages = [];
  for (const m of snapshot.messages || []) {
    const ms = Date.parse(m.queuedAt);
    if (eventsMap.has(m.from)) {
      msgOut.set(m.from, (msgOut.get(m.from) || 0) + 1);
      addEvent(m.from, m.queuedAt, "Sent " + m.type);
    }
    if (m.to !== m.from && eventsMap.has(m.to)) {
      msgIn.set(m.to, (msgIn.get(m.to) || 0) + 1);
      addEvent(m.to, m.queuedAt, "Received " + m.type);
      if (m.from !== m.to && eventsMap.has(m.from)) {
        const orderMs = Number.isFinite(ms) ? ms : Infinity;
        const prev = earliestParentMsg.get(m.to);
        if (!prev || orderMs < prev.ms) earliestParentMsg.set(m.to, { from: m.from, ms: orderMs });
        directedMessages.push({ m, ms });
        if (Number.isFinite(ms)) {
          waveTimestamps.push(ms);
          stepEntries.push({
            kind: "message",
            from: m.from,
            to: m.to,
            msgType: String(m.type || "notify"),
            status: String(m.status || "delivered"),
            at: m.queuedAt,
            ms,
          });
        }
      }
    }
  }

  const recentCutoffMs = detectRecentWaveCutoff(waveTimestamps);
  const snapshotGen = snapshot?.generation;
  const edgeMap = new Map();
  const hasAnyFiniteMsgMs = directedMessages.some((entry) => Number.isFinite(entry.ms));
  for (const { m, ms } of directedMessages) {
    const key = m.from + "\0" + m.to;
    let edge = edgeMap.get(key);
    if (!edge) {
      edge = {
        from: m.from,
        to: m.to,
        count: 0,
        recentCount: 0,
        byType: emptyMsgTypeCounts(),
        recentByType: emptyMsgTypeCounts(),
        pendingCount: 0,
        pendingUrgent: false,
        lastAt: null,
        lastMs: 0,
        includesRetired: retiredIds.has(m.from) || retiredIds.has(m.to),
      };
      edgeMap.set(key, edge);
    }
    const typeKey = KNOWN_MSG_TYPES.has(m.type) ? m.type : "notify";
    edge.count++;
    edge.byType[typeKey]++;
    const isRecent = !hasAnyFiniteMsgMs || (Number.isFinite(ms) && ms >= recentCutoffMs);
    if (isRecent) {
      edge.recentCount++;
      edge.recentByType[typeKey]++;
    }
    if (Number.isFinite(ms) && ms >= edge.lastMs) {
      edge.lastMs = ms;
      edge.lastAt = m.queuedAt;
    }
    const isOpen = m.status === "queued" || m.status === "delivered";
    const staleGen =
      Number.isFinite(m.generation) &&
      Number.isFinite(snapshotGen) &&
      m.generation < snapshotGen;
    const isRetiredStale =
      retiredIds.has(m.from) &&
      (m.type === "ask" || (m.type === "notify" && m.metadata?.kind !== "analysis_handoff"));
    if (isOpen && !staleGen && !isRetiredStale) {
      edge.pendingCount++;
      if (m.type === "ask") edge.pendingUrgent = true;
    }
  }

  const groupRank = { user: 0, running: 1, waiting: 2, failed: 3, done: 4, idle: 5, retired: 6 };
  const nodeMap = new Map();
  const now = Date.now();
  let minAt = Infinity;
  let maxAt = -Infinity;

  const buildNodeRecord = (a, isRetiredNode) => {
    const action = actionByActor.get(a.id);
    const evs = (eventsMap.get(a.id) || [])
      .sort((x, y) => x.ms - y.ms)
      .slice(-80);
    const transitions = (stateTransitionsByActor.get(a.id) || []).sort(
      (x, y) => x.ms - y.ms,
    );
    const rawStatus = isRetiredNode
      ? "retired"
      : asks.has(a.id)
        ? "user"
        : action?.status || (a.id === "research-leader" ? "ready" : "idle");
    const group = isRetiredNode
      ? "retired"
      : rawStatus === "user"
        ? "user"
        : ["input_required", "waiting"].includes(rawStatus)
          ? "waiting"
          : ["starting", "running", "cancelling"].includes(rawStatus)
            ? "running"
            : rawStatus === "failed"
              ? "failed"
              : ["completed", "cancelled", "ready"].includes(rawStatus)
                ? "done"
                : "idle";

    const startMs = Math.min(
      ...[Date.parse(action?.createdAt), evs[0]?.ms].filter(Number.isFinite),
    );
    const endMs = Math.max(
      ...[Date.parse(action?.updatedAt), Date.parse(action?.createdAt), evs.at(-1)?.ms].filter(Number.isFinite),
    );
    const hasTimes = Number.isFinite(startMs) && startMs < Infinity;
    const isLive = !isRetiredNode && ["running", "waiting", "user"].includes(group);
    const isRunningNow = !isRetiredNode && group === "running";
    const spanEnd = isLive && hasTimes ? Math.max(endMs || startMs, now) : endMs;
    if (!isRetiredNode && hasTimes) {
      minAt = Math.min(minAt, startMs);
      maxAt = Math.max(maxAt, spanEnd || startMs);
    }
    const durationMs = hasTimes && Number.isFinite(spanEnd) ? Math.max(0, spanEnd - startMs) : 0;
    const activeDurationMs = computeActiveDurationMs(transitions, action, isRunningNow, now);
    const lastActiveMs = Number.isFinite(endMs) ? endMs : null;
    const actionLabel = String(action?.label || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
    const rawParent = a.id === "research-leader"
      ? null
      : earliestParentMsg.get(a.id)?.from || "research-leader";
    return {
      id: a.id,
      parentId: rawParent,
      label: a.id === "research-leader" ? "Leader" : (a.label || a.id).replace(/^(pi|codex|antigravity) · /i, ""),
      role: a.metadata?.role || "",
      backend: a.metadata?.backend || "",
      status: rawStatus,
      group,
      active: !isRetiredNode && (isLive || a.id === "research-leader"),
      retired: isRetiredNode,
      msgIn: msgIn.get(a.id) || 0,
      msgOut: msgOut.get(a.id) || 0,
      startedMs: hasTimes ? startMs : null,
      updatedMs: Number.isFinite(spanEnd) ? spanEnd : null,
      lastActiveMs,
      durationMs,
      activeDurationMs,
      actionLabel,
      events: evs.map(({ at, label }) => ({ at, label })),
    };
  };

  for (const a of actors) nodeMap.set(a.id, buildNodeRecord(a, false));

  for (const node of nodeMap.values()) {
    if (!node.parentId) continue;
    const seen = new Set([node.id]);
    let cur = node.parentId;
    while (cur && cur !== "research-leader") {
      if (seen.has(cur) || !nodeMap.has(cur)) {
        node.parentId = "research-leader";
        break;
      }
      seen.add(cur);
      cur = nodeMap.get(cur).parentId;
    }
  }

  const children = new Map();
  for (const node of nodeMap.values()) {
    const key = node.parentId || null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(node);
  }
  for (const list of children.values()) {
    list.sort(
      (a, b) =>
        (groupRank[a.group] ?? 9) - (groupRank[b.group] ?? 9) ||
        (b.updatedMs || 0) - (a.updatedMs || 0) ||
        a.label.localeCompare(b.label),
    );
  }

  const ordered = [];
  const visited = new Set();
  const walk = (node, depth) => {
    if (!node || visited.has(node.id)) return;
    visited.add(node.id);
    ordered.push({ ...node, depth });
    for (const child of children.get(node.id) || []) walk(child, depth + 1);
  };
  for (const root of children.get(null) || []) walk(root, 0);
  for (const node of nodeMap.values()) if (!visited.has(node.id)) walk(node, 1);

  const retiredNodes = retiredActors
    .map((a) => ({
      ...buildNodeRecord(a, true),
      parentId: nodeMap.has(earliestParentMsg.get(a.id)?.from)
        ? earliestParentMsg.get(a.id).from
        : "research-leader",
      depth: 1,
    }))
    .sort((a, b) => (b.lastActiveMs || 0) - (a.lastActiveMs || 0) || a.label.localeCompare(b.label));

  const steps = stepEntries
    .sort((a, b) => a.ms - b.ms || (a.kind === "state" ? -1 : 1))
    .slice(-BOARD_STEP_LIMIT);

  return {
    minAt: Number.isFinite(minAt) ? minAt : 0,
    maxAt: Number.isFinite(maxAt) ? maxAt : 0,
    recentCutoffMs,
    nodes: ordered,
    retiredNodes,
    edges: [...edgeMap.values()],
    steps,
  };
}

// Existing /timeline and /topology clients expect smaller projections of the
// same worktree data. Keep their response shapes and exclude message bodies.
export function actorTimeline(snapshot, workspaceKey, api, ledger = []) {
  const { nodes, retiredNodes } = actorDelegationBoard(snapshot, workspaceKey, api, ledger);
  const events = new Map([...nodes, ...retiredNodes].map(n => [n.id, n.events]));
  return snapshot.actors
    .filter(a => a.id !== "research-leader" && events.get(a.id)?.length)
    .map(a => ({id: a.id, label: a.label || a.id, events: events.get(a.id)}));
}

export function actorNetwork(snapshot, workspaceKey, api) {
  const { nodes, retiredNodes, edges } = actorDelegationBoard(snapshot, workspaceKey, api);
  const actors = new Set([...nodes, ...retiredNodes].map(n => n.id));
  const visible = snapshot.actors.filter(a => actors.has(a.id));
  const ids = new Set(visible.map(a => a.id));
  const actions = latestActionsByActor(snapshot.actions);
  return {
    nodes: visible.map(a => ({
      id: a.id,
      label: a.id === "research-leader" ? "Leader" : a.label || a.id,
      status: actions.get(a.id)?.status,
    })),
    edges: edges.filter(e => ids.has(e.from) && ids.has(e.to))
      .map(({from, to, count}) => ({from, to, count})),
  };
}

const MAILBOX_SETTLED_STATE_LIMIT = 300;
const MAILBOX_PENDING_LIMIT = 50;
const TERMINAL_RESULT_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "outcome_unknown",
  "retired",
]);
const MAILBOX_URGENCY_RANK = { blocking: 0, waking: 1, passive: 2 };

function extractCardField(text, key) {
  return text.match(new RegExp("(?:^|\\n)" + key + ":\\s*([^\\n]+)"))?.[1]?.trim();
}

function mailboxSummaryText(message) {
  if (message?.metadata?.secret) return "Protected request";
  const body = String(message?.body ?? "").trim();
  if (!body) return "";
  const extracted =
    extractCardField(body, "Result") ||
    extractCardField(body, "Question") ||
    extractCardField(body, "Content") ||
    extractCardField(body, "Summary") ||
    extractCardField(body, "Reason") ||
    extractCardField(body, "Error") ||
    extractCardField(body, "Request") ||
    body.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ||
    "";
  const concise = extracted.replace(/\s+/g, " ").trim();
  return concise.length <= 240 ? concise : concise.slice(0, 237) + "...";
}

function mailboxBodyText(message) {
  if (message?.metadata?.secret) return "Protected request";
  const body = String(message?.body ?? "").trim();
  return body.length <= 4000 ? body : body.slice(0, 3997) + "...";
}

function inferMessageRespondableAsk(message, api) {
  if (typeof api?.isRespondableRuntimeAsk === "function") {
    return Boolean(api.isRespondableRuntimeAsk(message));
  }
  if (message?.type !== "ask") return false;
  if (!String(message?.metadata?.requestId ?? "").trim()) return false;
  if (message?.metadata?.respondable === false) return false;
  if (message?.metadata?.respondable === true) return true;
  const backend = String(message?.metadata?.backend ?? "").trim().toLowerCase();
  if (backend) return backend === "codex";
  const jobId = String(message?.metadata?.jobId ?? "").trim().toLowerCase();
  if (jobId.startsWith("codex-")) return true;
  if (jobId.startsWith("pi-") || jobId.startsWith("antigravity-")) return false;
  const from = String(message?.from ?? "").trim().toLowerCase();
  return from.startsWith("codex:");
}

export function runtimeMailboxState(snapshot, api = {}) {
  const actors = Array.isArray(snapshot?.actors) ? snapshot.actors : [];
  const actions = Array.isArray(snapshot?.actions) ? snapshot.actions : [];
  const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
  const actorById = new Map();
  const retiredSet = new Set();
  for (const actor of actors) {
    if (!actor?.id) continue;
    actorById.set(actor.id, actor);
    if (actor.retiredAt || api?.runtimeActorRetired?.(actor)) {
      retiredSet.add(actor.id);
    }
  }
  const retiredActorIds = [...retiredSet];

  const actionById = new Map();
  const latestActionByActor = new Map();
  const latestActionByJob = new Map();
  for (const action of actions) {
    if (!action) continue;
    if (action.id) actionById.set(action.id, action);
    if (action.actorId) latestActionByActor.set(action.actorId, action);
    const externalId = String(action.externalId ?? "").trim();
    if (externalId) latestActionByJob.set(externalId, action);
  }

  const latestTerminalResultIdxByJobId = new Map();
  const latestTerminalResultIdxByActor = new Map();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.type !== "result") continue;
    const status = m.metadata?.status;
    if (status && !TERMINAL_RESULT_STATUSES.has(status)) continue;
    if (m.from) latestTerminalResultIdxByActor.set(m.from, i);
    const jobId = String(m.metadata?.jobId ?? "").trim();
    if (jobId) latestTerminalResultIdxByJobId.set(jobId, i);
  }

  // Include all settled ask messages plus the latest 300 settled messages so
  // historical feed cards reconcile without bloating the runtime payload.
  const settled = [];
  const askSettled = [];
  const openLeader = [];
  const snapshotGen = snapshot?.generation;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m?.id) continue;
    if (m.status === "superseded" || m.status === "consumed") {
      settled.push(m);
      if (m.type === "ask") askSettled.push(m);
    } else if (
      (m.status === "queued" || m.status === "delivered") &&
      m.to === "research-leader"
    ) {
      if (Number.isFinite(m.generation) && Number.isFinite(snapshotGen) && m.generation < snapshotGen) {
        continue;
      }
      const isPassiveNotify = m.type === "notify" && m.metadata?.kind !== "analysis_handoff";
      if (retiredSet.has(m.from) && (m.type === "ask" || isPassiveNotify)) {
        continue;
      }
      if (isPassiveNotify) {
        const jobId = String(m.metadata?.jobId ?? "").trim();
        const latestJobResultIdx = jobId ? latestTerminalResultIdxByJobId.get(jobId) : undefined;
        const latestActorResultIdx = m.from ? latestTerminalResultIdxByActor.get(m.from) : undefined;
        if (
          (latestJobResultIdx !== undefined && i < latestJobResultIdx) ||
          (latestActorResultIdx !== undefined && i < latestActorResultIdx)
        ) {
          continue;
        }
      }
      openLeader.push(m);
    }
  }

  const mailboxStates = {};
  for (const m of askSettled) {
    mailboxStates[m.id] = {
      status: m.status,
      reason: m.reason ?? m.metadata?.reason ?? null,
    };
  }
  const recentSettledStart =
    settled.length > MAILBOX_SETTLED_STATE_LIMIT
      ? settled.length - MAILBOX_SETTLED_STATE_LIMIT
      : 0;
  for (let i = recentSettledStart; i < settled.length; i++) {
    const m = settled[i];
    mailboxStates[m.id] = {
      status: m.status,
      reason: m.reason ?? m.metadata?.reason ?? null,
    };
  }

  const plan = planLeaderMailboxBatch(openLeader, {
    actors,
    actions,
    includeOtherWorkstreams: true,
  });
  const deliverables = plan.deliverableMessages;
  const coalescedCountBySurvivorId = new Map();
  const addCoalesced = (survivorId) => {
    if (!survivorId) return;
    coalescedCountBySurvivorId.set(survivorId, (coalescedCountBySurvivorId.get(survivorId) ?? 0) + 1);
  };
  for (const sup of plan.superseded) {
    const sMsg = sup?.message;
    const reason = sup?.reason;
    if (!sMsg) continue;
    if (reason === "coalesced_newer_notify") {
      for (let i = deliverables.length - 1; i >= 0; i--) {
        const d = deliverables[i];
        if (d.from === sMsg.from && d.type === "notify" && d.metadata?.kind !== "analysis_handoff") {
          addCoalesced(d.id);
          break;
        }
      }
    } else if (reason === "request_replaced") {
      const sJobId = String(sMsg.metadata?.jobId ?? "").trim();
      for (let i = deliverables.length - 1; i >= 0; i--) {
        const d = deliverables[i];
        const dJobId = String(d.metadata?.jobId ?? "").trim();
        if (d.type === "ask" && d.from === sMsg.from && (!sJobId || dJobId === sJobId)) {
          addCoalesced(d.id);
          break;
        }
      }
    } else if (reason === "superseded_by_terminal_result") {
      const sJobId = String(sMsg.metadata?.jobId ?? "").trim();
      for (let i = deliverables.length - 1; i >= 0; i--) {
        const d = deliverables[i];
        const dJobId = String(d.metadata?.jobId ?? "").trim();
        if (d.type === "result" && ((sJobId && dJobId === sJobId) || (sMsg.from && d.from === sMsg.from))) {
          addCoalesced(d.id);
          break;
        }
      }
    }
  }

  const pendingMailbox = deliverables
    .map((m) => {
      const fromActor = actorById.get(m.from);
      const label =
        m.from === "user"
          ? "You"
          : m.from === "research-leader"
            ? "Leader"
            : (fromActor?.label || m.from || "").replace(/^(pi|codex|antigravity) · /i, "");
      const jobId = String(m.metadata?.jobId ?? "").trim();
      const matchedAction =
        (m.metadata?.actionId ? actionById.get(m.metadata.actionId) : undefined) ||
        (m.relatesTo ? actionById.get(m.relatesTo) : undefined) ||
        (jobId ? latestActionByJob.get(jobId) || actionById.get(`action:${jobId}`) : undefined) ||
        (m.from ? latestActionByActor.get(m.from) : undefined);
      const urgency = inferMessageRespondableAsk(m, api)
        ? "blocking"
        : classifyLeaderMessage(m) === "waking"
          ? "waking"
          : "passive";
      return {
        id: m.id,
        type: m.type || "notify",
        from: m.from || "",
        label,
        summary: mailboxSummaryText(m),
        body: mailboxBodyText(m),
        urgency,
        deliveryStatus: m.status,
        actorStatus: retiredSet.has(m.from) ? "retired" : (matchedAction?.status ?? null),
        createdAt: m.queuedAt || m.createdAt || null,
        workstreamId: m.workstreamId ?? m.metadata?.workstreamId ?? null,
        requestId: m.metadata?.requestId ?? null,
        coalescedCount: coalescedCountBySurvivorId.get(m.id) ?? 0,
      };
    })
    .sort((a, b) => {
      const ur = (MAILBOX_URGENCY_RANK[a.urgency] ?? 9) - (MAILBOX_URGENCY_RANK[b.urgency] ?? 9);
      if (ur !== 0) return ur;
      return (Date.parse(b.createdAt || "") || 0) - (Date.parse(a.createdAt || "") || 0);
    })
    .slice(0, MAILBOX_PENDING_LIMIT);

  return {
    mailboxStates,
    retiredActorIds,
    pendingMailbox,
    autoSupersededCount: plan.superseded.length,
  };
}

// A question may explain a result, be prompted by it, or just be waiting
// for it. Preserve those roles on the reverse link from Experiments.
export function researchLinks(graph) {
  const byExperiment = new Map();
  function add(id, n, role) {
    if (!byExperiment.has(id)) byExperiment.set(id, []);
    byExperiment.get(id).push({ref:n.id, key:n.key, question:n.question, role});
  }
  for (const n of graph.nodes) {
    if(n.mergedInto) continue;
    for(const item of n.links) add(item.id,n,item.role);
    for(const condition of n.conditions)
      for(const id of condition.evidenceIds) if(!n.links.some(e=>e.id===id)) add(id,n,"dependency");
  }
  return byExperiment;
}

export function frontierPanel(snapshot, scope, through, watches = []) {
  const graph = buildFrontier(snapshot, scope, {
    through,
    timeline: true,
    watches: through == null ? watches : [],
  });
  const linked = researchLinks(graph);
  const unlinked = (snapshot.evidence || []).filter(e =>
    (scope.branchId || (e.source?.workspaceKey?e.source.workspaceKey===scope.workspaceKey:e.source?.workspaceRoot===scope.workspaceRoot)) &&
    (!graph.past || (e.recordedAt || e.timestamp)<=graph.cutoff) && !linked.has(e.id));
  const unplanned = new Map();
  if (!graph.past) for (const a of snapshot.actions||[]) {
    if(a.kind!=="subagent" || a.metadata?.probeRef || a.metadata?.workspaceKey!==scope.workspaceKey ||
      (a.metadata?.generation??0)!==(snapshot.generation??0) || !a.externalId)continue;
    unplanned.set(a.externalId,{id:a.externalId,mission:a.label,actorId:a.actorId,status:a.status});
  }
  const counts = {
    all: graph.nodes.length,
    active: 0,
    review: 0,
    running: 0,
    open: 0,
    waiting: 0,
    evidence: 0,
    defer: 0,
    closed: 0,
    provisional: 0,
  };
  for (const n of graph.nodes) {
    if (n.active) {
      counts.active++;
      if (n.provisional) counts.provisional++;
      if (n.status === "review") counts.review++;
      if (n.status === "running" || n.running) counts.running++;
      if (n.status === "open") counts.open++;
      if (n.status === "waiting") counts.waiting++;
      if (n.status === "evidence") counts.evidence++;
      if (n.status === "defer") counts.defer++;
    } else {
      counts.closed++;
    }
  }
  return {
    ...graph,
    invariants: graph.invariants ?? [],
    counts,
    unlinkedCount:unlinked.length,
    unlinked:unlinked.slice(-6).reverse().map(e=>({id:e.id,question:e.question})),
    unplanned:[...unplanned.values()].slice(-5).reverse(),
  };
}
