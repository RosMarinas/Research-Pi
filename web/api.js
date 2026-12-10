export async function api(path, data, retry = true) {
  const options = data
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }
    : {};
  const res = await fetch(path, options),
    r = await res.json();
  if (
    res.status === 401 &&
    retry &&
    path !== "/api/local-session" &&
    path !== "/api/login" &&
    ["127.0.0.1", "localhost"].includes(location.hostname)
  ) {
    await api("/api/local-session", {}, false);
    return api(path, data, false);
  }
  if (!res.ok || r.ok === false) {
    const err = new Error(r.error || "Connection failed");
    err.status = res.status;
    throw err;
  }
  return r;
}

export function bridgeStarting(error) {
  return /^(Native bridge is reconnecting|Native bridge disconnected|Pi is not ready|Runtime is not ready|Host is connecting)$/i.test(
    error.message,
  );
}

export function createHostCommand(scope, poller) {
  return function command(method, params = {}, id = crypto.randomUUID()) {
    const { project, actor, session } = scope();
    const readParams =
      method === "state" && actor !== "leader"
        ? { view: "actor", sharedRead: params.sharedRead }
        : params;
    const load = () =>
      api("/api/projects/" + project.id + "/command", {
        id,
        method,
        params: readParams,
        instance: project.instance,
        sessionId: session?.sessionId,
      }).then((r) => r.result);
    if (!params.sharedRead && method !== "commands") return load();
    return poller
      .read(
        JSON.stringify([
          project.id,
          project.instance,
          session?.sessionId,
          method,
          readParams,
        ]),
        load,
      )
      .then((result) =>
        Array.isArray(result)
          ? result
          : {
              ...result,
              ...(result?.rows ? { rows: result.rows.slice() } : {}),
            },
      );
  };
}
