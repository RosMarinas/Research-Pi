import test from "node:test";
import assert from "node:assert/strict";
import {runtimeMessageContextText} from "../.pi/lib/research-context.mjs";
for (const metadata of [{}, { kind: "research_discussion", jobId: "pi-job" }]) {
 test(`direct subagent asks preserve the actionable body: ${JSON.stringify(metadata)}`, () => {
  const text = runtimeMessageContextText({id: "msg-direct", type: "ask", from: "pi:child", body: "User authorized ssh -A; please load the SSH agent identity.", metadata});
  assert.match(text, /User authorized ssh -A/);
  assert.match(text, /RUNTIME MESSAGE/);
  assert.doesNotMatch(text, /jobId=unknown|action=status/);
 });
}
test("legacy job requests retain the question alongside the retrieval instruction", () => {
 const text = runtimeMessageContextText({id: "msg-old", type: "ask", body: "Need an SSH identity", metadata: {jobId: "pi-old", requestId: "request-old"}});
 assert.match(text, /Need an SSH identity/);
 assert.match(text, /jobId=pi-old/);
});
