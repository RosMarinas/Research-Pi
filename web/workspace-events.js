const isLocalhost = () =>
  typeof location !== "undefined" &&
  ["127.0.0.1", "localhost"].includes(location.hostname);

const isOnline = () =>
  typeof navigator === "undefined" || navigator.onLine !== false;

const isVisible = () =>
  typeof document === "undefined" || !document.hidden;

export function openEventStream(url, { events = [], onEvent, onOpen, onError } = {}) {
  let source = null;
  let closed = false;
  let retryTimer = 0;
  let backoffMs = 1000;
  let reauthing = false;
  let hasOpened = false;
  let interrupted = false;
  let needsReconnectWhenActive = false;

  async function tryLocalReauth() {
    if (!isLocalhost() || reauthing) return;
    reauthing = true;
    try {
      await fetch("/api/local-session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch {
      // Transient network failure; capped backoff will retry.
    } finally {
      reauthing = false;
    }
  }

  function teardownSource() {
    if (!source) return;
    const old = source;
    source = null;
    old.close();
  }

  function scheduleReconnect(immediate = false) {
    if (closed) return;
    clearTimeout(retryTimer);
    retryTimer = 0;
    if (!isOnline() || !isVisible()) {
      needsReconnectWhenActive = true;
      return;
    }
    needsReconnectWhenActive = false;
    const delay = immediate ? 0 : backoffMs;
    if (!immediate) backoffMs = Math.min(30000, backoffMs * 2);
    retryTimer = setTimeout(async () => {
      retryTimer = 0;
      if (closed) return;
      if (!isOnline() || !isVisible()) {
        needsReconnectWhenActive = true;
        return;
      }
      await tryLocalReauth();
      if (closed) return;
      if (!isOnline() || !isVisible()) {
        needsReconnectWhenActive = true;
        return;
      }
      connect();
    }, delay);
  }

  function connect() {
    if (closed) return;
    clearTimeout(retryTimer);
    retryTimer = 0;
    teardownSource();
    const s = new EventSource(url);
    source = s;
    for (const type of events) {
      s.addEventListener(type, (e) => {
        if (!closed && s === source) onEvent?.(type, e);
      });
    }
    s.addEventListener("open", () => {
      if (closed || s !== source) return;
      backoffMs = 1000;
      needsReconnectWhenActive = false;
      const reconnected = interrupted || hasOpened;
      hasOpened = true;
      interrupted = false;
      onOpen?.(reconnected);
    });
    s.addEventListener("error", () => {
      if (closed || s !== source) return;
      interrupted = true;
      const isClosed = s.readyState === EventSource.CLOSED;
      onError?.(isClosed);
      if (isClosed) {
        teardownSource();
        scheduleReconnect(false);
      }
    });
  }

  function handleOffline() {
    if (closed) return;
    interrupted = true;
    clearTimeout(retryTimer);
    retryTimer = 0;
    if (!source) needsReconnectWhenActive = true;
    onError?.(true);
  }

  function handleOnline() {
    if (closed) return;
    backoffMs = 1000;
    if (!source || retryTimer || needsReconnectWhenActive || source.readyState !== EventSource.OPEN) {
      teardownSource();
      scheduleReconnect(true);
    }
  }

  function handleVisibility() {
    if (closed) return;
    if (!isVisible()) {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = 0;
        needsReconnectWhenActive = true;
      }
      return;
    }
    if (needsReconnectWhenActive || !source) {
      backoffMs = 1000;
      scheduleReconnect(true);
    }
  }

  if (typeof window !== "undefined") {
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibility);
  }

  if (isOnline()) connect();
  else needsReconnectWhenActive = true;

  return {
    close() {
      closed = true;
      clearTimeout(retryTimer);
      retryTimer = 0;
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", handleOffline);
        window.removeEventListener("online", handleOnline);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
      teardownSource();
    },
  };
}

export function subscribeWorkspace(p, frames, current, roster, notify, onReconnect, onConnection) {
  let ready = false;
  function hostReady(value) {
    ready = value;
    onConnection(ready ? "connected" : "connecting");
  }
  const stream = openEventStream(
    "/api/projects/" + p.id + "/events?stream=message",
    {
      events: ["connection", "changed", "notice", "model-error", "speed", "delta", "tool"],
      onEvent(event, e) {
        if (event === "connection") {
          hostReady(JSON.parse(e.data));
          return;
        }
        if (event === "changed") {
          const { ready: nextReady } = JSON.parse(e.data);
          if (typeof nextReady === "boolean") hostReady(nextReady);
        }
        if (current()?.id !== p.id) return;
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
      },
      // SSE carries deltas without a replay cursor. After a gap, fetch each
      // visible pane's authoritative snapshot once the stream actually opens.
      onOpen(reconnected) {
        ready = false;
        if (!reconnected || current()?.id !== p.id) return;
        hostReady(ready);
        for (const frame of frames.values())
          if (frame.dataset.actor !== "@analysis") frame.client?.event("changed", "{}");
        onReconnect?.();
      },
      onError(isClosed) {
        onConnection(isClosed && !isOnline() ? "disconnected" : "reconnecting");
      },
    },
  );
  // Hidden pages suspend transcript polling. Watch only the small Actor roster
  // while a known job still needs a completion or input notification.
  let previous = new Map(),
    timer,
    closed = false,
    checkBackoff = 5000;
  const active = (s) =>
    ["running", "starting", "waiting", "input_required", "user", "cancelling"].includes(
      s,
    );
  async function check() {
    if (closed || !document.hidden) return;
    let failed = false;
    try {
      const rows = await roster(p);
      if (closed || !document.hidden) return;
      checkBackoff = 5000;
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
    } catch {
      failed = true;
    } finally {
      if (closed || !document.hidden) return;
      if (failed) {
        const delay = checkBackoff;
        checkBackoff = Math.min(60000, checkBackoff * 2);
        timer = setTimeout(() => check().catch(() => {}), delay);
      } else if ([...previous.values()].some(active)) {
        timer = setTimeout(() => check().catch(() => {}), 30000);
      }
    }
  }
  function visibility() {
    clearTimeout(timer);
    timer = 0;
    checkBackoff = 5000;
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
