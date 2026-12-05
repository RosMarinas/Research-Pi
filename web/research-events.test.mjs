import test from "node:test";
import assert from "node:assert/strict";
import { messages } from "./feed-rows.js";
import { researchEventRows, actorEventMetadata } from "./research-events.js";

test("five event types, ordinary tool reads, and duplicate receipts", () => {
  const call = (label,args) => ({kind:"tool",label,args,text:"",id:label+JSON.stringify(args)});
  const rows = [
    call("record_experiment",{question:"Alignment?",conclusion:"One frame late."}),
    call("subagent",{action:"start",task:"Measure delay"}),
    {...call("analysis_send_to_leader",{message:"Check frame timing"}),messageId:"a"},
    {kind:"runtime",id:"digest",mail:{type:"digest",messageIds:["a","b","c"],to:"research-leader"},text:
      "RUNTIME MAILBOX DIGEST (3 updates)\n1. [notify/analysis_handoff | msg=a] Analysis\n   Check frame timing\n2. [ask | msg=b] Eval\n   Which frame?\n3. [result | job=j | msg=c] Eval\n   Frame 8\nNo acknowledgement is required."},
    call("subagent",{action:"status"}), call("subagent",{action:"result",jobId:"j"})
  ];
  const out=researchEventRows(rows,"Leader");
  assert.deepEqual(out.map(r=>r.event?.kind),["experiment","dispatch","analysis","message","result",undefined]);
  assert.equal(out[0].event.summary,"One frame late.");
});

test("Pi call and result keep the conclusion and one stable card", () => {
  const out=researchEventRows(messages([{id:"s",role:"assistant",content:[{type:"toolCall",id:"k",name:"record_experiment",arguments:{conclusion:"Retain A"}}]},
    {id:"e",role:"toolResult",toolName:"record_experiment",toolCallId:"k",details:{id:"exp-a"},content:"Recorded"}]),"Leader");
  assert.equal(out.length,1);
  assert.equal(out[0].id,"call-k");
  assert.equal(out[0].event.summary,"Retain A");
});

test("separate identical actor messages and the original final reply", () => {
  const msgs=["1","2"].map(id=>({id,type:"notify",from:"user",to:"eval",queuedAt:"t",status:"delivered",body:"Again"}));
  const rows=msgs.map(()=>({kind:"user",label:"You → agent · delivered",timestamp:"t",text:"Again"}));
  rows.push({kind:"assistant",text:"Complete"});
  const project=actorEventMetadata({actor:{id:"eval"},job:{id:"j",status:"completed",result:{summary:"Complete"}},rows,messages:msgs});
  const out=researchEventRows(rows.map(r=>({...r,...project(r)})),"eval");
  assert.deepEqual(out.map(r=>r.event.kind),["message","message","result"]);
  assert.notEqual(out[0].id,out[1].id);
});

test("synchronous dispatch keeps the result once across later reads", () => {
  const start={id:"s",kind:"tool",label:"subagent",args:{action:"start",role:"eval",task:"Compare"},
    eventJob:"j",eventStatus:"completed",eventResult:"Frame 8"};
  const read={...start,id:"r",args:{action:"result",jobId:"j"}};
  const out=researchEventRows([start,read],"Leader");
  assert.deepEqual(out.map(r=>r.event.kind),["dispatch","result"]);
});
