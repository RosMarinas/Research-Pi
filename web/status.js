// @ts-check
import { setText } from "./ui.js";
const states = {
  connecting: ["neutral", "Connecting…"],
  restarting: ["running", "Restarting…"],
  reconnecting: ["running", "Reconnecting…"],
  disconnected: ["neutral", "Disconnected"],
  offline: ["neutral", "Gateway disabled"],
  connection_error: ["error", "Connection error"],
  compacting: ["running", "Compacting"],
  retrying: ["running", "Retrying"],
  starting: ["running", "Starting"],
  running: ["running", "Running"],
  cancelling: ["running", "Cancelling"],
  waiting: ["waiting", "Waiting"],
  input_required: ["waiting", "Needs input"],
  user: ["waiting", "Waiting for you"],
  completed: ["done", "Completed"],
  failed: ["error", "Failed"],
  cancelled: ["done", "Cancelled"],
  ready: ["done", "Ready"],
};
/** @param {HTMLElement} node @param {string} status */
export function statusLabel(node, status) {
  const [kind, label] = states[status] || ["neutral", status || ""];
  if (node.dataset.state !== kind) node.dataset.state = kind;
  setText(node, label);
}

/** @param {{idle?:boolean,turn?:{retrying?:boolean,compacting?:boolean},dialogs?:unknown[],nativePrompt?:unknown,entries?:{message?:{stopReason?:string}}[]}} session */
export function leaderStatus(session) {
  if (session.dialogs?.length || session.nativePrompt) return "input_required";
  if (session.turn?.retrying) return "retrying";
  if (session.turn?.compacting) return "compacting";
  if (session.idle === false) return "running";
  return session.entries?.at(-1)?.message?.stopReason === "error"
    ? "failed"
    : "ready";
}
export function isWorking(status) {
  return states[status]?.[0] === "running";
}

// Classify the last conversational turn, ignoring tool and extension entries.
export function sidebarLeaderStatus(session) {
  if (!session?.ready) return "";
  const status = leaderStatus(session);
  if (status !== "ready") return status;
  const last = session.entries?.findLast(e => ["user","assistant"].includes(e.message?.role))?.message;
  if (last?.role !== "assistant") return "";
  return last.stopReason === "aborted" ? "cancelled" : last.stopReason === "error" ? "failed" : "completed";
}
