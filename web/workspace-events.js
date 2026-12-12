export function subscribeWorkspace(p, frames, current, roster, notify, onReconnect, onConnection) {
  const stream = new EventSource("/api/projects/" + p.id + "/events?stream=message");
  let ready = false;
  function hostReady(value) {
    ready = value;
    onConnection(ready ? "connected" : "connecting");
  }
  stream.addEventListener("connection", e => hostReady(JSON.parse(e.data)));
  stream.addEventListener("changed", e => {
    const { ready } = JSON.parse(e.data);
    if (typeof ready === "boolean") hostReady(ready);
  });
  for (const event of ["changed", "notice", "model-error", "speed", "delta", "tool"])
    stream.addEventListener(event, (e) => {
      if (current()?.id === p.id)
        for (const f of frames.values()) {
          if (f.dataset.actor === "@analysis") continue;
          if (
            (event === "notice" ||
              event === "speed" ||
              event === "delta" ||
              event === "model-error" ||
              event === "tool") &&
            f.dataset.actor !== "leader"
          )
            continue;
          f.client?.event(event, e.data);
        }
    });
  // SSE carries deltas without a replay cursor. After a gap, fetch each
  // visible pane's authoritative snapshot even if no new event is emitted.
  let connectedBefore = false, interrupted = false;
  const interrupt = () => {
    interrupted = true;
    onConnection(stream.readyState === EventSource.CLOSED ? "disconnected" : "reconnecting");
  };
  const reconnect = () => {
    if (!interrupted || current()?.id !== p.id) return;
    interrupted = false;
    if (stream.readyState === EventSource.OPEN) hostReady(ready);
    for (const frame of frames.values()) if (frame.dataset.actor !== "@analysis") frame.client?.event("changed", "{}");
    onReconnect?.();
  };
  stream.addEventListener("error", interrupt);
  stream.addEventListener("open", () => {
    ready = false;
    interrupted ||= connectedBefore;
    connectedBefore = true;
    reconnect();
  });
  window.addEventListener("offline", interrupt);
  window.addEventListener("online", reconnect);
  // Hidden pages suspend transcript polling. Watch only the small Actor roster
  // while a known job still needs a completion or input notification.
  let previous = new Map(),
    timer,
    closed = false;
  const active = (s) =>
    ["running", "starting", "waiting", "input_required", "user", "cancelling"].includes(
      s,
    );
  async function check() {
    if (closed || !document.hidden) return;
    try {
      const rows = await roster(p);
      if (closed || !document.hidden) return;
      const next = new Map(rows.map((a) => [a.id, a.status]));
      for (const [id, status] of next) {
        if (
          active(previous.get(id)) &&
          status !== previous.get(id) &&
          ["completed", "failed", "waiting", "input_required", "user"].includes(status)
        )
          notify(id);
      }
      previous = next;
    } finally {
      if (!closed && document.hidden && [...previous.values()].some(active))
        timer = setTimeout(() => check().catch(() => {}), 30000);
    }
  }
  function visibility() {
    clearTimeout(timer);
    previous.clear();
    if (document.hidden) check().catch(() => {});
  }
  document.addEventListener("visibilitychange", visibility);
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", interrupt);
      window.removeEventListener("online", reconnect);
      stream.close();
    },
  };
}
