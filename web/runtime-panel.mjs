// Project ledgers can contain several worktrees. Use the same Actor ownership
// and latest-action rules as the Host watch client.
export function runtimeRows(
  snapshot,
  workspaceKey,
  { runtimeActorBackend, runtimeActorRetired },
) {
  const actions = new Map(
    snapshot.actions.map((action) => [action.actorId, action]),
  );
  const asks = new Map();
  for (const msg of snapshot.messages) {
    if (
      msg.type === "ask" &&
      msg.to === "user" &&
      ["queued", "delivered"].includes(msg.status)
    )
      asks.set(msg.from, msg);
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
    let group;
    if (ask) group = "user";
    else if (status === "input_required" || status === "waiting")
      group = "waiting";
    else if (["starting", "running", "cancelling"].includes(status))
      group = "running";
    else continue;
    rows.push({
      id: actor.id,
      label: actor.label || actor.id,
      group,
      status,
      detail: String(
        (!ask?.metadata?.secret && ask?.body) || action?.label || "",
      ).slice(0, 300),
    });
  }
  return rows;
}

export function experimentHistory(snapshot, scope, localRecords, cwd) {
  const records = new Map();
  const inTree = (root) => root === cwd || root === scope.workspaceRoot;
  for (const item of snapshot.evidence) {
    if (scope.branchId || inTree(item.source?.workspaceRoot))
      records.set(item.id, item);
  }
  // The worktree ledger keeps the full text; its Runtime mirror may be truncated.
  for (const item of localRecords)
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
      metrics: Object.fromEntries(
        Object.entries(item.metrics || {}).filter(([, v]) =>
          ["string", "number"].includes(typeof v),
        ),
      ),
      title: item.question,
      judgment: item.validityJudgment,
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
  for (const change of snapshot.transitions) {
    if (!scope.branchId && !inTree(change.workspaceRoot)) continue;
    events.push({
      id: change.id,
      kind: "transition",
      at: change.recordedAt,
      track: change.trackRef,
      previousTrack: change.fromTrackRef,
      trackLabel: change.to,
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

export function actorTimeline(snapshot, workspaceKey, api, ledger = []) {
  const lanes = new Map(
    snapshot.actors
      .filter(
        (a) =>
          api.runtimeActorBackend(a) &&
          (!a.metadata?.workspaceKey ||
            a.metadata.workspaceKey === workspaceKey),
      )
      .map((a) => [a.id, { id: a.id, label: a.label || a.id, events: [] }]),
  );
  function add(id, at, label) {
    if (Number.isFinite(Date.parse(at)))
      lanes.get(id)?.events.push({ at, label });
  }
  const seenActions = new Map(),
    owners = new Map(snapshot.actions.map((a) => [a.id, a.actorId]));
  for (const event of ledger) {
    if (event.type !== "action.upsert") continue;
    const { id, actorId, status } = event.data || {};
    if (!status || seenActions.get(id) === status) continue;
    seenActions.set(id, status);
    add(actorId || owners.get(id), event.at, status);
  }
  for (const a of snapshot.actions) {
    if (seenActions.has(a.id)) continue;
    add(a.actorId, a.createdAt, "Started");
    add(a.actorId, a.updatedAt, a.status);
  }
  for (const m of snapshot.messages) {
    add(m.from, m.queuedAt, "Sent " + m.type);
    if (m.to !== m.from) add(m.to, m.queuedAt, "Received " + m.type);
  }
  return [...lanes.values()]
    .filter((l) => l.events.length)
    .map((l) => ({
      ...l,
      events: l.events
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
        .slice(-80),
    }));
}

export function actorNetwork(snapshot, key, api) {
  const actions = new Map(snapshot.actions.map((a) => [a.actorId, a.status]));
  const nodes = snapshot.actors
    .filter(
      (a) =>
        a.id === "research-leader" ||
        (api.runtimeActorBackend(a) &&
          (!a.metadata?.workspaceKey || a.metadata.workspaceKey === key)),
    )
    .map((a) => ({
      id: a.id,
      label: a.id === "research-leader" ? "Leader" : a.label || a.id,
      status: actions.get(a.id),
    }));
  const ids = new Set(nodes.map((n) => n.id)),
    groups = new Map();
  for (const { from, to } of snapshot.messages) {
    if (!ids.has(from) || !ids.has(to) || from === to) continue;
    const k = JSON.stringify([from, to]),
      edge = groups.get(k) || { from, to, count: 0 };
    edge.count++;
    groups.set(k, edge);
  }
  return { nodes, edges: [...groups.values()] };
}

export function actorDelegationBoard(snapshot, workspaceKey, api, ledger = []) {
  const retired = (a) => Boolean(api.runtimeActorRetired?.(a));
  const actors = (snapshot.actors || []).filter(
    (a) =>
      a.id === "research-leader" ||
      (api.runtimeActorBackend(a) &&
        !retired(a) &&
        (!a.metadata?.workspaceKey || a.metadata.workspaceKey === workspaceKey)),
  );
  if (!actors.length) return { minAt: 0, maxAt: 0, nodes: [] };
  if (!actors.some((a) => a.id === "research-leader")) {
    actors.unshift({ id: "research-leader", label: "Leader", metadata: {} });
  }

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
    if (m.type === "ask" && m.to === "user" && ["queued", "delivered"].includes(m.status))
      asks.add(m.from);
  }

  const eventsMap = new Map(actors.map((a) => [a.id, []]));
  const addEvent = (id, at, label) => {
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) eventsMap.get(id)?.push({ at, ms, label });
  };
  const seenActions = new Map();
  for (const event of ledger || []) {
    if (event.type !== "action.upsert") continue;
    const { id, actorId, status } = event.data || {};
    if (!status || seenActions.get(id) === status) continue;
    seenActions.set(id, status);
    addEvent(actorId || owners.get(id), event.at, status);
  }
  for (const a of snapshot.actions || []) {
    if (seenActions.has(a.id)) continue;
    addEvent(a.actorId, a.createdAt, "Started");
    addEvent(a.actorId, a.updatedAt, a.status);
  }

  const msgIn = new Map();
  const msgOut = new Map();
  const earliestParentMsg = new Map();
  for (const m of snapshot.messages || []) {
    if (eventsMap.has(m.from)) {
      msgOut.set(m.from, (msgOut.get(m.from) || 0) + 1);
      addEvent(m.from, m.queuedAt, "Sent " + m.type);
    }
    if (m.to !== m.from && eventsMap.has(m.to)) {
      msgIn.set(m.to, (msgIn.get(m.to) || 0) + 1);
      addEvent(m.to, m.queuedAt, "Received " + m.type);
      if (m.from !== m.to && eventsMap.has(m.from)) {
        const ms = Date.parse(m.queuedAt) || Infinity;
        const prev = earliestParentMsg.get(m.to);
        if (!prev || ms < prev.ms) earliestParentMsg.set(m.to, { from: m.from, ms });
      }
    }
  }

  const groupRank = { user: 0, running: 1, waiting: 2, failed: 3, done: 4, idle: 5 };
  const nodeMap = new Map();
  const now = Date.now();
  let minAt = Infinity;
  let maxAt = -Infinity;

  for (const a of actors) {
    const action = actionByActor.get(a.id);
    const evs = (eventsMap.get(a.id) || [])
      .sort((x, y) => x.ms - y.ms)
      .slice(-80);
    const rawStatus = asks.has(a.id)
      ? "user"
      : action?.status || (a.id === "research-leader" ? "ready" : "idle");
    const group = rawStatus === "user"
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
      ...[Date.parse(action?.updatedAt), evs.at(-1)?.ms].filter(Number.isFinite),
    );
    const hasTimes = Number.isFinite(startMs) && startMs < Infinity;
    const isLive = ["running", "waiting", "user"].includes(group);
    const spanEnd = isLive && hasTimes ? Math.max(endMs || startMs, now) : endMs;
    if (hasTimes) {
      minAt = Math.min(minAt, startMs);
      maxAt = Math.max(maxAt, spanEnd || startMs);
    }
    const durationMs = hasTimes && Number.isFinite(spanEnd) ? Math.max(0, spanEnd - startMs) : 0;
    const rawParent = a.id === "research-leader"
      ? null
      : earliestParentMsg.get(a.id)?.from || "research-leader";
    nodeMap.set(a.id, {
      id: a.id,
      parentId: rawParent,
      label: a.id === "research-leader" ? "Leader" : (a.label || a.id).replace(/^(pi|codex|antigravity) · /i, ""),
      role: a.metadata?.role || "",
      backend: a.metadata?.backend || "",
      status: rawStatus,
      group,
      active: isLive || a.id === "research-leader",
      msgIn: msgIn.get(a.id) || 0,
      msgOut: msgOut.get(a.id) || 0,
      startedMs: hasTimes ? startMs : null,
      updatedMs: Number.isFinite(spanEnd) ? spanEnd : null,
      durationMs,
      events: evs.map(({ at, label }) => ({ at, label })),
    });
  }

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

  return {
    minAt: Number.isFinite(minAt) ? minAt : 0,
    maxAt: Number.isFinite(maxAt) ? maxAt : 0,
    nodes: ordered,
  };
}
