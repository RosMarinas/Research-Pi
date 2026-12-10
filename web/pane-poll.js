// One workspace clock for all visible conversations. Reads started in the same
// polling batch share their response only when scope and revision both match.
export function createPanePoller() {
  const due = new Map(),
    reads = new Map();
  let timer;
  function arm() {
    clearTimeout(timer);
    if (document.hidden || !due.size) return;
    timer = setTimeout(
      tick,
      Math.max(
        0,
        Math.min(...Array.from(due.values(), (x) => x.at)) - Date.now(),
      ),
    );
  }
  function tick() {
    const now = Date.now();
    for (const [id, task] of due)
      if (task.at <= now + 100) {
        due.delete(id);
        task.run();
      }
    arm();
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) for (const task of due.values()) task.at = 0;
    arm();
  });
  return {
    schedule(id, group, run, delay) {
      let at = Date.now() + delay;
      for (const task of due.values())
        if (task.group === group) at = Math.min(at, task.at);
      due.set(id, { group, run, at });
      arm();
    },
    cancel(id) {
      due.delete(id);
      arm();
    },
    read(key, load) {
      if (!reads.has(key))
        reads.set(
          key,
          load().finally(() => reads.delete(key)),
        );
      return reads.get(key);
    },
  };
}
