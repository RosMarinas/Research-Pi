export function subscribeWorkspace(p, frames, current, roster, notify) {
  const stream = new EventSource("/api/projects/" + p.id + "/events");
  for (const event of ["changed", "notice", "model-error", "delta", "tool"])
    stream.addEventListener(event, (e) => {
      if (current()?.id === p.id)
        for (const f of frames.values()) {
          if (
            (event === "delta" ||
              event === "model-error" ||
              event === "tool") &&
            f.dataset.actor !== "leader"
          )
            continue;
          f.client?.event(event, e.data);
        }
    });
  // Hidden pages suspend transcript polling. Watch only the small Actor roster
  // while a known job still needs a completion or input notification.
  let previous = new Map(),
    timer,
    closed = false;
  const active = (s) =>
    ["running", "starting", "waiting", "input_required", "cancelling"].includes(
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
          ["completed", "failed", "waiting", "input_required"].includes(status)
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
      stream.close();
    },
  };
}
