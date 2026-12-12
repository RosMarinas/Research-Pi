// Project public transcript rows only. Reading a card never acknowledges a mailbox item.
const names = { experiment: "Experiment", analysis: "Analysis", dispatch: "Dispatch", message: "Message", result: "Result" };
const actorName = id => id === "research-leader" ? "Leader" : id === "user" ? "You" : id;
const route = (from, to) => [from, to].filter(Boolean).map(actorName).join(" → ");
const firstLine = value => String(value || "").trim().split(/\r?\n/)[0];
const field = (text, key) => text.match(new RegExp("(?:^|\\n)" + key + ":\\s*([^\\n]+)"))?.[1]?.trim();

function event(kind, title, body, summary, key) {
  return { kind, label: names[kind], title, body: body || "", summary: firstLine(summary || body || title), key };
}

function mailbox(meta, text) {
  const type = meta.type, purpose = meta.kind || field(text, "Purpose");
  const kind = type === "result" ? "result" : purpose === "analysis_handoff" ? "analysis" : "message";
  if (!["ask","reply","steer","result"].includes(type) && type !== "notify") return;
  if (type === "notify" && purpose !== "analysis_handoff" && purpose !== "research_discussion" &&
      (purpose === "progress" || /^RUNTIME (STATUS|PROGRESS)/.test(text))) return;
  const summary = field(text, "Result") || field(text, "Question") || field(text, "Content") || field(text, "Summary");
  const body = meta.secret ? "Protected request" : text;
  return {...event(kind, route(meta.from, meta.to), body, meta.secret ? body : summary, meta.messageId && "mail:" + meta.messageId), from:meta.from, to:meta.to, messageType:type, status:meta.status, jobId:meta.jobId || field(text,"Job")?.replace(/\.$/,"")};
}

function toolEvent(row, actor) {
  const name = row.tool || row.label, a = row.args || {}, id = row.messageId;
  const key = id && "mail:" + id;
  const text = row.text || "";
  if (name === "record_experiment") {
    const body = [a.question, a.evidenceMode, a.validityJudgment, a.hypothesis, a.prediction, a.intervention, a.observation, a.conclusion, a.nextStep,
      ...(a.artifacts || []), text].filter(Boolean).join("\n\n");
    return event("experiment", a.question || row.recordId, body, a.conclusion || a.observation || a.question, row.recordId && "exp:" + row.recordId);
  }
  if (["analysis_send_to_leader","research_analysis_send","message_leader","research_discussion","consult_research_pi"].includes(name)) {
    // Codex reports consult calls at start and completion even without a
    // delivered message. The Runtime mailbox supplies the actual conversation.
    if (name === "consult_research_pi" && (!id || !(a.question || a.body || a.message))) return;
    const analysis = name.includes("analysis");
    return event(analysis ? "analysis" : "message", route(analysis ? "Analysis" : actor, a.to || a.audience || "Leader"), a.message || a.body || a.question || text, null, key);
  }
  if (name !== "subagent" && name !== "pi_subagent") return;
  const target = a.mission || a.agent || row.eventActor || a.actorId || a.role || a.jobId;
  if (["start","resume"].includes(a.action)) return event("dispatch", route(actor, target), [a.task, row.eventResult ? null : text].filter(Boolean).join("\n\n"), a.task || a.mission || text);
  if (["respond","steer","send"].includes(a.action)) return event("message", route(actor, target), a.message || a.response || text, null, key);
  if (a.action === "result" && !a.resultSection) return {...event("result", route(target, actor), row.eventResult || text, row.eventResult || field(text,"Result") || field(text,"Summary"), key), jobId:a.jobId, lookup:true};
}

// Old Hosts deliver digest summaries as numbered, indented sections with explicit receipt IDs.
function digestRows(row) {
  const sections = [...row.text.matchAll(/^\d+\. \[([^\n\]]+)\] ([^\n]+)\n((?:   [^\n]*(?:\n|$)|\n)*)/gm)];
  if (!sections.length || sections.length !== row.mail.messageIds?.length) return [row];
  return sections.map(([raw,tags,from,body], i) => {
    const [type,kind] = tags.split(" | ")[0].split("/");
    const id = tags.match(/(?:^| \| )msg=([^|\s]+)/)?.[1];
    const meta = {type,kind,from,to:row.mail.to,messageId:id,jobId:tags.match(/(?:^| \| )job=([^|\s]+)/)?.[1]};
    const text = body.replace(/^   /gm,"").trim();
    const card = id === row.mail.messageIds[i] && mailbox(meta,text);
    return {...row, id: row.id + "-" + i, text:card ? text : raw, mail:null, event:card};
  });
}

const normalize = value => String(value || "").replace(/\s+/g, " ").trim();

export function researchEventRows(rows, actor) {
  const output = [], seen = new Map();
  for (const original of rows) {
    for (const row of original.mail?.type === "digest" ? digestRows(original) : [original]) {
      if (row.kind === "user" && row.mail?.from === "user") {
        // Keep the receipt identity and delivery state on the ordinary outgoing bubble.
        output.push({...row, label:row.label?.split(" · ").at(-1), text:row.mail.secret ? "Protected request" : row.text});
        continue;
      }
      const card = row.event || (row.mail ? mailbox(row.mail, row.text || "") : row.kind === "tool" ? toolEvent(row, actor) : null);
      if (!card) { output.push(row); continue; }
      const keys = [card.key, row.toolCallId && "call:" + row.toolCallId].filter(Boolean);
      const index = keys.map(key => seen.get(key)).find(i => i !== undefined);
      if (index !== undefined) {
        for (const key of keys) seen.set(key,index);
        // Prefer a full delivery/tool body over a compact digest, keeping its original position.
        const previous = output[index].event;
        const full = card.body.length > previous.body.length ? card : previous;
        const receipt = card.from ? card : previous.from ? previous : null;
        output[index] = {...output[index], event:receipt ? {...full, from:receipt.from, to:receipt.to,
          messageType:receipt.messageType, status:receipt.status} : full, rowVersion:undefined};
        continue;
      }
      for (const key of keys) seen.set(key, output.length);
      output.push({...row, kind:"research-event", event:card});
      if (card.kind === "dispatch" && row.eventJob && typeof row.eventResult === "string" &&
          ["completed","failed","cancelled"].includes(row.eventStatus)) {
        output.push({...row, id:(row.id || row.toolCallId) + "-result", kind:"research-event",
          event:{...event("result", route(row.eventActor || row.args?.role,actor),row.eventResult), jobId:row.eventJob, lookup:true}});
      }
    }
  }
  const delivered = new Set(output.filter(r => r.event?.kind === "result" && !r.event.lookup).map(r => r.event.jobId).filter(Boolean));
  const reads = new Map();
  const unique = output.filter(r => {
    const e = r.event;
    if (!e?.lookup || !e.jobId) return true;
    if (delivered.has(e.jobId) || reads.get(e.jobId) === e.body) return false;
    reads.set(e.jobId, e.body);
    return true;
  });
  // Compare only within a turn, after merging lookup, digest and mailbox copies.
  let lastAnswer = "";
  return unique.flatMap(row => {
    if (row.kind === "user") lastAnswer = "";
    if (row.kind === "assistant") lastAnswer = normalize(row.text);
    const card = row.event;
    if (card?.kind !== "result" || card.lookup || row.isError) return [row];
    const body = normalize(card.body);
    const duplicate = body && (lastAnswer === body || lastAnswer.startsWith(body + " Outcome:"));
    if (!duplicate && !card.terminal) return [row];
    const receipt = {...row, id:"receipt-" + (row.id || card.jobId || row.timestamp),
      event:{...card, receipt:true}};
    if (duplicate) return [receipt];
    lastAnswer = body;
    return [{...row, kind:"assistant", event:undefined}, receipt];
  });
}

export function actorEventMetadata(view) {
  const deliveries = new Map();
  for (const m of view.messages || []) {
    const who = m.from === "user" ? "You" : m.from;
    const to = m.to === view.actor.id ? "agent" : m.to;
    const label = who + " → " + to + (m.type === "notify" ? "" : " " + m.type) + " · " + m.status;
    const key = m.queuedAt + "|" + label;
    if (!deliveries.has(key)) deliveries.set(key, []);
    deliveries.get(key).push({type:m.type,status:m.status,kind:m.metadata?.kind,from:m.from,to:m.to,messageId:m.id,jobId:m.metadata?.jobId,secret:m.metadata?.secret});
  }
  const summary = view.job.result?.summary || view.job.result?.working_synthesis;
  const terminal = summary && ["completed","failed","cancelled"].includes(view.job.status)
    ? view.rows.findLast(r => r.kind === "assistant" && normalize(r.text) === normalize(summary)) : null;
  return row => {
    if (row === terminal) return {event:{...event("result",route(view.actor.label || view.actor.id,"Leader"),row.text),jobId:view.job.id,terminal:true,from:view.actor.id,to:"research-leader",messageType:"result"}};
    if (row.kind === "user") {
      const mail = deliveries.get(row.timestamp + "|" + row.label)?.shift();
      if (mail) return {mail,id:"mail-" + mail.messageId};
    }
    return {};
  };
}
