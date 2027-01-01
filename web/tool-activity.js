// Project only arguments used by the feed. In particular, write/edit payloads
// can be much larger than the transcript displayed in the browser.
export function toolArgs(args, tool = "") {
  if (!args || typeof args !== "object") return {};
  const out = {};
  for (const key of [
    "path",
    "filePath",
    "file_path",
    "command",
    "query",
    "entryId",
    "experimentId",
    "jobId",
    "actorId",
    "role",
    "agent",
    "task",
    "action",
    "target",
    "operation",
    "name",
    "question",
    "label",
    "kind",
    "to",
    "workstreamId",
  ])
    if (typeof args[key] === "string") out[key] = args[key].slice(0, 2048);
  if (tool === "record_experiment") {
    if (args.question?.ref) out.question = [args.question.ref, args.question.detail].filter(Boolean).join(" · ");
    for (const key of ["hypothesis","prediction","intervention","observation","conclusion","nextStep","evidenceMode","validityJudgment"])
      if (typeof args[key] === "string") out[key] = args[key];
    if (Array.isArray(args.artifacts)) out.artifacts = args.artifacts.filter(x => typeof x === "string");
  }
  if (tool === "watch_run") {
    delete out.command;
    if (args.action === "start" && !args.kind) out.kind = "timer";
    if (typeof args.at === "string") out.at = args.at;
    for (const k of ["afterMs", "everyMs", "intervalMs", "timeoutMs"])
      if (Number.isFinite(args[k])) out[k] = args[k];
  }
  if (["subagent","pi_subagent","analysis_send_to_leader","research_analysis_send","message_leader","research_discussion","consult_research_pi"].includes(tool))
    for (const key of ["mission","followUp","message","body","response","resultSection","audience"])
      if (typeof args[key] === "string") out[key] = args[key];
  return out;
}
export function memoryHits(details, text = "", name = "") {
  const items = details?.result?.entries ?? details?.results;
  if (!Array.isArray(items)) {
    if (name !== "research_memory_read") return undefined;
    const matches = [
      ...text.matchAll(
        /(?:^|\n)(P:[^\s|]+\/E:([^\s|]+))[^\n]*\bhash=[^\n]*\n([\s\S]*?)(?=\nP:[^\n]+\bhash=|$)/g,
      ),
    ];
    return matches.length
      ? matches
          .slice(0, 30)
          .map((m) => ({ id: m[2], text: m[3].trim().slice(0, 360) }))
      : undefined;
  }
  return items
    .slice(0, 30)
    .map((x) => ({
      id: String(x.entryId || x.id || x.ref?.split("/E:").pop() || "").slice(
        0,
        80,
      ),
      text: String(x.text || x.snippet || x.title || "").slice(0, 360),
    }));
}
// Activity journals already contain the display-safe projection of tool results.
export function actorToolOutput(result) {
  if (!Array.isArray(result?.content)) return undefined;
  return result.content.filter(block => block?.type === "text" && typeof block.text === "string")
    .map(block => block.text).join("\n") || undefined;
}
const clock = new Intl.DateTimeFormat(undefined, {hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"});
export function watchClock(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const day = date.toDateString() === new Date().toDateString() ? "" : date.toLocaleDateString() + " ";
  return day + clock.format(date);
}
export function watchInterval(ms) {
  const parts = [];
  for (const [unit, size] of [["d", 86400000], ["h", 3600000], ["m", 60000], ["s", 1000]]) {
    if (ms >= size) parts.push(Math.floor(ms / size) + unit);
    ms %= size;
  }
  if (ms) parts.push(ms + "ms");
  return parts.join(" ") || "0s";
}
export function activityInfo(row) {
  const tool = row.tool || row.label || "",
    args = row.args || {};
  let verb, unit, object;
  const path = args.path || args.filePath || args.file_path;
  if (tool === "read") {
    verb = "Read";
    unit = "file";
    object = path;
  } else if (tool === "write" || tool === "edit") {
    verb = tool === "edit" ? "Edited" : "Wrote";
    unit = "file";
    object = path;
  } else if (tool === "bash" || row.command) {
    verb = row.phase === "running" ? "Running" : "Ran";
    unit = "command";
    object = row.command || args.command;
  } else if (tool === "research_memory_read") {
    verb = "Read memory";
    unit = "time";
    object = args.experimentId || args.entryId || row.hits?.[0]?.id;
  } else if (tool === "research_memory_search") {
    verb = "Searched memory";
    unit = "time";
    object = args.query;
  } else if (/subagent|actor[._]|discussion/.test(tool)) {
    const action = args.action;
    verb = {start: "Start agent", resume: "Follow-up", status: "Status check", result: "Result lookup"}[action] || "Called subagent";
    unit = "time";
    const mission = args.mission || (action === "status" && row.text?.match(/^Mission: (.+)$/m)?.[1]?.replace(/\.$/, ""));
    object = mission || args.agent || args.actorId || (action === "resume" && args.followUp) || args.jobId || args.role || args.task;
  } else if (tool === "record_experiment") {
    verb = "Recorded experiment";
    unit = "time";
    object = row.recordId || args.question;
  } else if (tool === "record_research_transition") {
    verb = "Switched research track";
    unit = "time";
    object = args.to;
  } else if (tool === "watch_run") {
    verb = {start: args.kind === "timer" ? "Scheduled" : "Started", cancel: "Cancelled", list: "Listed"}[args.action] || "Checked";
    unit = args.kind === "timer" ? "timer" : "watch";
    object = row.watch?.label || args.label || args.jobId || args.kind || (args.action === "list" ? "watches" : "watch");
  } else if (tool === "codemode") {
    verb = "Ran tool batch";
    unit = "time";
    object = args.label;
  } else if (tool === "amend_project_state") {
    verb = "Updated project state";
    unit = "time";
    object = args.workstreamId;
  } else if (tool === "host_capability") {
    verb = "Called host";
    unit = "time";
    object = [args.operation || args.kind, args.target]
      .filter(Boolean)
      .join(" · ");
  } else {
    verb =
      row.kind === "thinking"
        ? "Thinking"
        : row.kind === "runtime"
          ? "Runtime activity"
          : tool || "Activity";
    unit = "time";
  }
  const extra = [];
  if (tool === "watch_run" && args.action === "start" && !row.isError) {
    const { at, deadlineAt, everyMs, intervalMs } = row.watch ?? args;
    if (at) extra.push((everyMs ? "First " : "At ") + watchClock(at));
    else if (args.afterMs) extra.push("After " + watchInterval(args.afterMs));
    if (everyMs || intervalMs) extra.push("Every " + watchInterval(everyMs || intervalMs));
    if (deadlineAt) extra.push("Timeout " + watchClock(deadlineAt));
    else if (args.timeoutMs) extra.push("Timeout " + watchInterval(args.timeoutMs));
  }
  if (row.diff) {
    const lines = row.diff.split("\n");
    const n = lines.filter((l) => /^\+(?!\+\+)/.test(l)).length,
      m = lines.filter((l) => /^-(?!--)/.test(l)).length;
    if (n || m) extra.push("+" + n + " −" + m);
  }
  if (row.hits) extra.push(row.hits.length + (row.hits.length === 1 ? " hit" : " hits"));
  if (row.exitCode != null) extra.push("exit " + row.exitCode);
  if (Number.isFinite(row.durationMs) && !(tool === "watch_run" && extra.length))
    extra.push(
      (row.durationMs / 1000).toLocaleString("en", {
        maximumFractionDigits: 1,
      }) + "s",
    );
  const phase = row.isError
    ? "failed"
    : row.phase || (row.kind === "tool" ? "completed" : "recorded");
  return { verb, unit, object: object || "", extra: extra.join(" · "), phase };
}
export function activitySummary(rows) {
  const groups = new Map();
  let running, firstFailure, tools = 0, completed = 0, failed = 0;
  for (const row of rows) {
    const { verb, unit, object, phase } = activityInfo(row);
    if (phase === "running") running ??= row;
    // Count individual calls before grouping repeated reads of the same file.
    if (row.kind === "tool") {
      tools++;
      if (phase === "failed") {
        firstFailure ??= row;
        failed++;
        continue;
      }
      if (phase === "completed") completed++;
    }
    const g = groups.get(verb) || { count: 0, unit, paths: new Set() };
    if (unit === "file" && object) {
      if (g.paths.has(object)) continue;
      g.paths.add(object);
    }
    g.count++;
    groups.set(verb, g);
  }
  // Keep the continuation count visible even in a long, elided tool batch.
  const followUps = groups.get("Follow-up")?.count;
  groups.delete("Follow-up");
  const labels = [...groups]
    .map(([verb, { count, unit }]) => {
      if (unit === "time" && ["Start agent", "Status check", "Result lookup"].includes(verb)) return verb + " × " + count;
      return verb + " " + count + " " + unit + (count === 1 ? "" : unit === "watch" ? "es" : "s");
    });
  if (followUps) labels.unshift(followUps + (followUps === 1 ? " follow-up" : " follow-ups"));
  const label = labels.join(", ");
  if (running) return { label, phase: "running", running };
  if (tools && failed === tools)
    return { label: tools === 1 ? "1 tool call" : tools + " tool calls", phase: "failed", failure: firstFailure };
  if (failed && completed + failed === tools)
    return { label, phase: "mixed", count: completed + "/" + tools + " succeeded" };
  return { label, phase: completed === rows.length ? "completed" : "recorded" };
}

// Keep only the fields the card uses; a result can contain a full job snapshot.
export function researchReceipt(tool, details) {
  if (tool === "watch_run" && details?.watch) {
    const { label, at, deadlineAt, everyMs, intervalMs } = details.watch;
    return { watch: { label, at, deadlineAt, everyMs, intervalMs } };
  }
  const messageId = details?.messageId || details?.message?.id;
  if (!["subagent", "pi_subagent"].includes(tool) || !details)
    return { messageId };
  return {
    messageId, eventActor: details.actorId, eventJob: details.id, eventStatus: details.status,
    eventResult: details.result?.summary || details.result?.working_synthesis || details.error,
  };
}
