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
