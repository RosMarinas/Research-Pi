import { changeHostSession } from "./session-transfer.mjs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { listSessions, idPattern } from "./resume-index.mjs";
export { listSessions };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const inProgress = new Set();
export async function resumeSession({
  directory,
  project,
  bridge,
  target,
  owner,
  Terminal,
  checkOtherOwners,
}) {
  if (!idPattern.test(target) || !idPattern.test(owner) || target === owner)
    throw Error("Select another saved session");
  if (inProgress.has(project.instance)) throw Error("Session switch already in progress");
  inProgress.add(project.instance);
  let termSession,
    term,
    seq = -1,
    hasSnapshot = false,
    disconnected = false,
    opened = false,
    submitted = false;
  const state = async () => await bridge.getState();
  const lines = () => {
    if (!term) return [];
    const b = term.buffer.active;
    return Array.from(
      { length: term.rows },
      (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) || "",
    );
  };
  const isPicker = (rows) =>
    rows.some((s) => s.includes("Resume Session")) &&
    rows.some((s) => s.includes("re:<pattern>"));
  const until = async (fn, reason, timeout = 30000) => {
    const end = Date.now() + timeout;
    do {
      if (disconnected) throw Error("Host connection closed");
      if (await fn()) return;
      await sleep(80);
    } while (Date.now() < end);
    throw Error(reason);
  };
  const input = (data) => termSession?.sendInput(data);
  const query = "re:^" + target;
  try {
    const candidates = (await listSessions(directory, project.cwd, true)).filter(
      (s) => s.id === target,
    );
    if (candidates.length !== 1) throw Error("No unique matching session in this worktree");
    await checkOtherOwners(target);
    const current = await state();
    if (
      current?.sessionId !== owner ||
      !current.idle ||
      current.nativePrompt ||
      current.dialogs?.length
    )
      throw Error("Active session changed or is currently running");
    if (current.webCatalogId) {
      const result = await changeHostSession(bridge,owner,"session.resume",{file:join(directory,candidates[0].file)});
      if (result.cancelled) throw Error("Session resume cancelled");
      if (result.sessionId !== target) throw Error("Host did not confirm the selected session");
      return result;
    }
    termSession = bridge.openTerminalSession();
    termSession.onClose(() => (disconnected = true));
    termSession.onEvent((e) => {
      if (e.type === "terminal_snapshot") {
        term?.dispose();
        term = new Terminal({
          cols: e.cols,
          rows: e.rows,
          scrollback: 0,
          allowProposedApi: true,
        });
        seq = e.seq;
        term.write(e.data, () => {
          hasSnapshot = true;
        });
      } else if (term && e.type === "terminal_resize")
        term.resize(e.cols, e.rows);
      else if (term && e.type === "terminal" && e.seq > seq) {
        seq = e.seq;
        term.write(e.data);
      }
    });
    await until(() => hasSnapshot, "Timed out waiting for Host terminal view", 7000);
    if (isPicker(lines()))
      throw Error("Host resume picker is already open; finish or close it first");
    await bridge.command({
      id: randomUUID(),
      sessionId: owner,
      method: "terminal.command",
      params: { command: "/resume" },
    });
    await until(() => isPicker(lines()), "Pi session picker not detected");
    opened = true;
    input(query);
    await until(() => {
      const rows = lines();
      return (
        isPicker(rows) &&
        rows.some((s) => s.includes(query)) &&
        !rows.some((s) => /Loading (?:\d|\.\.\.)/.test(s)) &&
        rows.filter((s) => /^\s*› /.test(s)).length === 1
      );
    }, "Pi did not match the target session");
    const before = await state();
    if (
      before?.sessionId !== owner ||
      !before.idle ||
      !isPicker(lines()) ||
      !lines().some((s) => s.includes(query))
    )
      throw Error("Session picker state changed");
    submitted = true;
    input("\r");
    await until(
      async () => {
        const s = await state().catch(() => null);
        return s?.ready && s.sessionId === target;
      },
      "Host did not confirm resuming target session",
      15000,
    );
    return { sessionId: target };
  } finally {
    if (opened && !submitted && !disconnected && isPicker(lines()))
      input("\x1b");
    termSession?.close();
    term?.dispose();
    inProgress.delete(project.instance);
  }
}
