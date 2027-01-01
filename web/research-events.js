// Project public transcript rows only. Reading a card never acknowledges a mailbox item.
const names = { frontier: "Research", experiment: "Experiment", analysis: "Analysis", dispatch: "Dispatch", message: "Message", result: "Result" };
const actorName = id => id === "research-leader" ? "Leader" : id === "user" ? "You" : id;
const route = (from, to) => [from, to].filter(Boolean).map(actorName).join(" → ");
const firstLine = value => String(value || "").trim().split(/\r?\n/)[0];
const field = (text, key) => text.match(new RegExp("(?:^|\\n)" + key + ":\\s*([^\\n]+)"))?.[1]?.trim();

function parseActorId(from, text = "") {
  const cleaned = String(from || "").replace(/\s+\[[^\]]+\]\s*$/, "").trim();
  const paren = cleaned.match(/\(([a-z][a-z0-9._:-]+)\)\s*$/);
  if (paren) return paren[1];
  const bodyActor = field(text, "Actor");
  const bodyParen = bodyActor?.match(/\(([a-z][a-z0-9._:-]+)\)\s*$/);
  if (bodyParen) return bodyParen[1];
  return cleaned || bodyActor || undefined;
}

function event(kind, title, body, summary, key) {
  return { kind, label: names[kind], title, body: body || "", summary: firstLine(summary || body || title), key };
}

function mailbox(meta, text) {
  const type = meta.type, purpose = meta.kind || field(text, "Purpose");
  const kind = type === "result" ? "result" : purpose === "analysis_handoff" ? "analysis" : "message";
  if (!["ask","reply","steer","result"].includes(type) && type !== "notify") return;
  if (type === "notify" && purpose !== "analysis_handoff" && purpose !== "research_discussion" &&
      (purpose === "progress" || /^RUNTIME (STATUS|PROGRESS)/.test(text))) return;
  const summary =
    field(text, "Result") ||
    field(text, "Question") ||
    field(text, "Content") ||
    field(text, "Summary") ||
    field(text, "Reason") ||
    field(text, "Error") ||
    field(text, "Request");
  const body = meta.secret ? "Protected request" : text;
  const actorId = meta.actorId || parseActorId(meta.from, text);
  return {
    ...event(kind, route(meta.from, meta.to), body, meta.secret ? body : summary, meta.messageId && "mail:" + meta.messageId),
    from: meta.from,
    to: meta.to,
    messageId: meta.messageId || undefined,
    actorId,
    messageType: type,
    status: meta.status,
    jobId: meta.jobId || field(text,"Job")?.replace(/\.$/,""),
  };
}

function toolEvent(row, actor) {
  const name = row.tool || row.label, a = row.args || {}, id = row.messageId;
  const key = id && "mail:" + id;
  const text = row.text || "";
  if (name === "research_frontier" && a.action !== "view" && !row.isError)
    return event("frontier", a.question || "研究判断", text, text.split("\n")[1] || a.question || text, row.toolCallId && "plan:"+row.toolCallId);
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
  if (a.action === "start") return event("dispatch", route(actor, target), [a.task, row.eventResult ? null : text].filter(Boolean).join("\n\n"), a.task || a.mission || text);
  if (["respond","steer","send"].includes(a.action)) return event("message", route(actor, target), a.message || a.response || text, null, key);
  if (a.action === "result" && !a.resultSection && !row.isError) return {...event("result", route(target, actor), row.eventResult || text, row.eventResult || field(text,"Result") || field(text,"Summary"), key), jobId:a.jobId, lookup:true};
}

// Old Hosts deliver digest summaries as numbered, indented sections with explicit receipt IDs.
function digestRows(row) {
  const sections = [...row.text.matchAll(/^\d+\. \[([^\n\]]+)\] ([^\n]+)\n((?:   [^\n]*(?:\n|$)|\n)*)/gm)];
  const expectedIds = row.mail?.messageIds || row.details?.messageIds;
  if (!sections.length || sections.length !== expectedIds?.length) return [row];
  return sections.map(([raw,tags,from,body], i) => {
    const [type,kind] = tags.split(" | ")[0].split("/");
    const id = tags.match(/(?:^| \| )msg=([^|\s]+)/)?.[1] || expectedIds[i];
    const text = body.replace(/^   /gm,"").trim();
    const actorId = parseActorId(from, text);
    const meta = {
      type,
      kind,
      from,
      actorId,
      to: row.mail?.to ?? row.details?.to,
      messageId: id,
      jobId: tags.match(/(?:^| \| )job=([^|\s]+)/)?.[1],
    };
    const card = id === expectedIds[i] && mailbox(meta,text);
    return {
      ...row,
      id: row.id + "-" + i,
      text: card ? text : raw,
      mail: null,
      messageId: id,
      actorId,
      event: card,
    };
  });
}

const normalize = value => String(value || "").replace(/\s+/g, " ").trim();

export function researchEventRows(rows, actor) {
  const output = [], seen = new Map();
  for (const original of rows) {
    const isDigest = original.mail?.type === "digest" || original.details?.type === "digest";
    for (const row of isDigest ? digestRows(original) : [original]) {
      if (row.kind === "user" && row.mail?.from === "user") {
        // Keep the receipt identity and delivery state on the ordinary outgoing bubble.
        output.push({...row, label:row.label?.split(" · ").at(-1), text:row.mail.secret ? "Protected request" : row.text});
        continue;
      }
      const card = row.event || (row.mail ? mailbox(row.mail, row.text || "") : row.kind === "tool" ? toolEvent(row, actor) : null);
      // Continuing an existing job is activity, not a second dispatch. A
      // synchronous continuation can still carry a distinct result.
      const continuation = row.kind === "tool" && ["subagent","pi_subagent"].includes(row.tool || row.label) && row.args?.action === "resume";
      if (!card && !continuation) { output.push(row); continue; }
      const keys = [card?.key, row.toolCallId && "call:" + row.toolCallId].filter(Boolean);
      const index = keys.map(key => seen.get(key)).find(i => i !== undefined);
      if (index !== undefined) {
        if (continuation) continue;
        for (const key of keys) seen.set(key,index);
        // Prefer a full delivery/tool body over a compact digest, keeping its original position.
        const previous = output[index].event;
        const full = card.body.length > previous.body.length ? card : previous;
        const receipt = card.from ? card : previous.from ? previous : null;
        const mergedEvent = receipt
          ? {
              ...full,
              from: receipt.from,
              to: receipt.to,
              messageId: receipt.messageId || full.messageId,
              actorId: receipt.actorId || full.actorId,
              messageType: receipt.messageType,
              status: receipt.status,
            }
          : full;
        const mergedVersion = [
          output[index].rowVersion || output[index].id || "",
          row.rowVersion || row.id || "",
          mergedEvent.body?.length || 0,
          mergedEvent.status || "",
          mergedEvent.messageType || "",
        ].join("+");
        output[index] = {
          ...output[index],
          event: mergedEvent,
          rowVersion: mergedVersion,
        };
        continue;
      }
      for (const key of keys) seen.set(key, output.length);
      output.push(continuation ? row : {...row, kind:"research-event", event:card});
      if ((card?.kind === "dispatch" || continuation) && row.eventJob && typeof row.eventResult === "string" &&
          ["completed","failed","cancelled"].includes(row.eventStatus)) {
        output.push({
          ...row,
          id: (row.id || row.toolCallId) + "-result",
          rowVersion: row.rowVersion ? row.rowVersion + "+result" : row.rowVersion,
          kind: "research-event",
          event: {
            ...event("result", route(row.eventActor || row.args?.role, actor), row.eventResult),
            jobId: row.eventJob,
            lookup: true,
          },
        });
      }
    }
  }
  // A mailbox receipt may land after a result lookup and intervening user
  // messages. Enrich the first visible result instead of moving it to the end.
  const unique = [], results = new Map();
  for (const row of output) {
    const e = row.event;
    if (row.kind === "tool" && row.args?.action === "resume") results.delete(row.args.jobId);
    if (e?.kind !== "result" || !e.jobId) {
      unique.push(row);
      continue;
    }
    const index = results.get(e.jobId);
    const prior = unique[index];
    if (e.lookup) {
      if (prior && (!prior.event.lookup || prior.event.body === e.body)) continue;
      if (!e.body) {
        // A running lookup or a CodeMode call with no captured output.
        unique.push({ ...row, kind: "tool", event: undefined });
        continue;
      }
    } else if (prior?.event.lookup) {
      unique[index] = { ...row, id: prior.id, timestamp: prior.timestamp ?? row.timestamp };
      continue;
    }
    results.set(e.jobId, unique.length);
    unique.push(row);
  }
  // Compare only within a turn, after merging lookup, digest and mailbox copies.
  let lastAnswerRaw = "",
    lastAnswerNorm = "";
  return unique.flatMap(row => {
    if (row.kind === "user") {
      lastAnswerRaw = "";
      lastAnswerNorm = "";
    }
    if (row.kind === "assistant") {
      lastAnswerRaw = row.text || "";
      lastAnswerNorm = null;
    }
    const card = row.event;
    if (card?.kind !== "result" || card.lookup || row.isError) return [row];
    if (lastAnswerNorm === null) lastAnswerNorm = normalize(lastAnswerRaw);
    const body = normalize(card.body);
    const duplicate = body && (lastAnswerNorm === body || lastAnswerNorm.startsWith(body + " Outcome:"));
    if (!duplicate && !card.terminal) return [row];
    const receipt = {
      ...row,
      id: "receipt-" + (row.id || card.jobId || row.timestamp),
      rowVersion: row.rowVersion ? row.rowVersion + "+receipt" : row.rowVersion,
      event: { ...card, receipt: true },
    };
    if (duplicate) return [receipt];
    lastAnswerRaw = card.body || "";
    lastAnswerNorm = body;
    return [
      {
        ...row,
        kind: "assistant",
        event: undefined,
        rowVersion: row.rowVersion ? row.rowVersion + "+assistant" : row.rowVersion,
      },
      receipt,
    ];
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
