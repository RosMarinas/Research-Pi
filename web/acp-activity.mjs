import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const geminiHome = process.env.GEMINI_HOME?.trim().replace(/^~(?=\/|$)/, homedir()) || join(homedir(), ".gemini");

// Read only the provider's bounded session index or the end of its ordinary
// activity log. Never follow a log symlink, consume a pipe or read a database.
async function readBounded(path, limit, tail = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (!tail && stat.size > limit)) return "";
    const start = Math.max(0, stat.size - limit);
    const buf = Buffer.alloc(stat.size - start);
    const { bytesRead } = await file.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8", 0, bytesRead);
    if (!start) return text;
    const newline = text.indexOf("\n");
    return newline < 0 ? "" : text.slice(newline + 1);
  } finally {
    await file.close();
  }
}

function fileLabel(step, rows, cwd) {
  // Only attach a name if the planner and the actual step agree. A planner
  // record can be appended *after* the steps it requested.
  const plan = rows.find(r => r.type === "PLANNER_RESPONSE" && r.step_index < step.step_index);
  const call = plan?.tool_calls?.[step.step_index - plan.step_index - 1];
  const arg = step.type === "VIEW_FILE" && call?.name === "view_file" ? call.args?.AbsolutePath
    : step.type === "CODE_ACTION" && ["replace_file_content", "multi_replace_file_content", "write_to_file"].includes(call?.name)
      ? call.args?.TargetFile : null;
  if (typeof arg !== "string") return "";
  // Some ACP builds JSON-encode individual tool arguments a second time.
  let path = arg;
  if (arg.startsWith('"')) {
    try { path = JSON.parse(arg); } catch { return ""; }
  }
  if (!isAbsolute(path) || relative(cwd, path).startsWith("..")) return "";
  const name = basename(path);
  return /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,50}\.(?:py|js|mjs|ts|tex|bib|md|txt|sh|css|html|rs|go|cpp|c|h|pdf|svg|png|csv)$/iu.test(name) ? ` ${name}` : "";
}

const labels = new Map([
  ["USER_INPUT", "Request received"], ["VIEW_FILE", "Read"], ["CODE_ACTION", "Edited"],
  ["RUN_COMMAND", "Command finished"], ["MCP_TOOL", "Tool finished"], ["PLANNER_RESPONSE", "Model response"],
]);

// Only fixed labels, timestamps and validated file names may reach the browser.
export function summarizeActivity(text, cwd, since, now) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      const at = Date.parse(r.created_at);
      if (Number.isSafeInteger(r.step_index) && at >= since && at <= now) rows.push({ ...r, at });
    } catch { /* partial write */ }
  }
  rows.reverse().sort((a, b) => b.step_index - a.step_index);
  const step = rows[0];
  if (!step) return;
  let label;
  if (step.type === "ERROR_MESSAGE") {
    label = /^[45]\d\d$/.test(String(step.error_code)) ? `Error ${step.error_code}` : "Error";
  } else if (step.type === "RUN_COMMAND" && Number.isInteger(step.exit_code) && step.exit_code !== 0)
    label = `Command exited ${step.exit_code}`;
  else if (step.status === "ERROR") label = "Tool failed";
  else if (step.status === "RUNNING") label = step.type === "RUN_COMMAND" ? "Command started" : "Tool started";
  else if (step.status === "DONE") {
    label = labels.get(step.type);
    if (step.type === "VIEW_FILE" || step.type === "CODE_ACTION") label += fileLabel(step, rows, cwd) || " file";
  }
  return { label: label || "Activity", at: step.at };
}

// Piggyback on existing Leader state reads. No additional Runtime RPC or timer.
export async function acpActivity(root, cwd, state, home = geminiHome) {
  if (state.idle !== false || state.model?.provider !== "antigravity-acp" ||
      !cwd || state.cwd !== cwd || !state.sessionId) return;
  const entries = state.entries;
  if (!Array.isArray(entries)) return;
  const user = entries.findLast(e => e.message?.role === "user");
  const started = Date.parse(user?.timestamp);
  if (!Number.isFinite(started)) return;
  const latest = Date.parse(entries.at(-1)?.timestamp) || started;
  try {
    const index = join(root, "agent", "antigravity-acp-provider", "sessions.json");
    const bindings = JSON.parse(await readBounded(index, 1024 * 1024));
    const binding = bindings.find(b => b.piSessionId === state.sessionId && b.cwd === cwd);
    if (!uuid.test(binding?.acpSessionId)) return;
    const log = join(home, "antigravity-acp", "brain", binding.acpSessionId, ".system_generated", "logs", "transcript.jsonl");
    const text = await readBounded(log, 96 * 1024, true);
    const now = Date.now();
    // Don't carry an earlier step across a new prompt or a Pi tool handoff.
    const activity = summarizeActivity(text, cwd, Math.max(started, latest), now);
    if (activity) return { ...activity, started, now };
  } catch { /* Missing, rotating or incompatible logs must not break the live pane. */ }
}
