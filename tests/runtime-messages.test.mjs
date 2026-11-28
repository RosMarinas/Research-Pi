import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runtimeMessageContextText } from '../.pi/lib/research-context.mjs';
import { formatLeaderMailboxDigest, subagentModelCard } from '../.pi/lib/subagent-message.mjs';
import { classifyLeaderMessage, deriveLeaderAttachmentReason, planLeaderMailboxBatch } from '../.pi/lib/runtime-mailbox-delivery.mjs';
import { subagentConversationExtension } from '../.pi/lib/subagent-conversation-extension.mjs';
import { createSubagentSessionManager } from '../.pi/lib/subagent-sessions.mjs';
import { queueSubagentMessage } from '../.pi/lib/runtime-subagents.mjs';
import { publicJobView } from '../.pi/lib/codex-jobs.mjs';
import {
 initializeResearchRuntime, readRuntimeSnapshot, runtimeActorAttachment, claimRuntimeActorAttachment,
 recordSubagentRuntimeEvent, acknowledgeDirectSubagentTerminalResult, unconsumedRuntimeMessages,
 createRuntimeMessage, ensureRuntimeActor, detachRuntimeActor, RESEARCH_LEADER_ACTOR_ID,
} from '../.pi/lib/research-runtime.mjs';

async function fixture(t) {
 const root = await mkdtemp(join(tmpdir(), 'pi-runtime-messages-'));
 t.after(() => rm(root, { recursive: true, force: true }));
 return root;
}
const participant = { id: 'msg-progress', from: 'pi:worker', to: 'research-leader', type: 'ask',
 body: 'The training attempt failed before its first update. The checkpoint is unchanged.' };

test('participant asks preserve the report instead of generating unknown-job lookup instructions', () => {
 for (const metadata of [undefined, {}, { jobId: 'unknown' }, { jobId: 'pi-real-job' }]) {
  const card = runtimeMessageContextText({ ...participant, metadata });
  assert.ok(card.includes(participant.body));
  assert.match(card, /From: pi:worker/);
  assert.doesNotMatch(card, /action=status|jobId=unknown|Request: unknown/);
 }
});

test('participant results without a backend lifecycle remain self-contained', () => {
 const card = runtimeMessageContextText({ ...participant, type: 'result', metadata: { jobId: 'pi-real-job' } });
 assert.ok(card.includes(participant.body));
 assert.match(card, /No acknowledgement/);
 assert.doesNotMatch(card, /action=result/);
});

test('legacy blocking requests retain their body and exact backend identity', () => {
 const card = runtimeMessageContextText({ ...participant, metadata: { jobId: 'codex-real-job', requestId: 'request-real' } });
 assert.ok(card.includes(participant.body));
 assert.match(card, /Request: request-real/);
 assert.match(card, /action=status and jobId=codex-real-job/);
 assert.doesNotMatch(card, /unknown/);
});

test('legacy terminal and reconciliation cards preserve their diagnostics', () => {
 for (const status of ['failed', 'outcome_unknown']) {
  const card = runtimeMessageContextText({ ...participant, type: 'result', metadata: { jobId: 'codex-real-job', status } });
  assert.ok(card.includes(participant.body));
  assert.match(card, new RegExp('State: ' + status));
  if (status === 'outcome_unknown') assert.match(card, /Do not start overlapping work/);
 }
});

test('structured blocking cards still require a response to the exact request', () => {
 const body = subagentModelCard({ id: 'codex-real-job', status: 'input_required',
  pendingRequest: { id: 'request-real', question: 'Which implementation should continue?' } });
 assert.equal(runtimeMessageContextText({ ...participant, body, metadata: { modelCardVersion: 1 } }), body);
 assert.match(body, /action=respond, jobId=codex-real-job, and requestId=request-real/);
 const result = subagentModelCard({ id: 'pi-real-job', status: 'completed', result: { summary: participant.body } });
 assert.ok(result.includes(participant.body));
 assert.match(result, /No acknowledgement is required/);
});

test('message_leader defaults progress to notify, keeps blocking ask explicit, and records the real job', async t => {
 const root = await fixture(t), stateRoot = join(root, 'state'), cwd = join(root, 'project');
 await mkdir(cwd);
 const handlers = new Map(), tools = new Map(), commands = new Map();
 const pi = {
  on(name, handler) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
  registerTool(tool) { tools.set(tool.name, tool); },
  registerCommand(name, command) { commands.set(name, command); },
 };
 const runtime = await initializeResearchRuntime(cwd, { sessionId: 'leader' }, { runtimeRoot: join(stateRoot, 'runtime/projects') });
 subagentConversationExtension(pi, { stateRoot, id: 'pi-real-job', actorId: 'pi:worker', isObserved: () => false });
 t.after(async () => { for (const handler of handlers.get('session_shutdown') ?? []) await handler(); });
 const ctx = { cwd, ui: { setStatus() {}, notify() {} } };
 for (const handler of handlers.get('session_start') ?? []) await handler({}, ctx);
 await tools.get('message_leader').execute('progress', { message: 'Still working.' });
 await tools.get('message_leader').execute('question', { message: 'Need a decision.', type: 'ask' });
 await commands.get('leader').handler('User asks for an update.', ctx);
 const snapshot = await readRuntimeSnapshot(runtime);
 assert.deepEqual(snapshot.messages.map(m => m.type), ['notify', 'ask', 'ask']);
 assert.equal(snapshot.messages[0].metadata.jobId, 'pi-real-job');
 for (const message of snapshot.messages) assert.doesNotMatch(runtimeMessageContextText(message), /jobId=unknown|action=status/);
});

test('direct terminal reads consume only that exact turn and retain blocking asks', async t => {
 const root = await fixture(t);
 const runtime = await initializeResearchRuntime(root, { sessionId: 'leader' }, { runtimeRoot: join(root, 'runtime') });
 const attachmentEpoch = runtimeActorAttachment(await readRuntimeSnapshot(runtime), 'research-leader').epoch;
 const job = { id: 'pi-real-job', actorId: 'pi:worker', backend: 'pi', status: 'completed', turn: 1, branchId: runtime.branchId, cwd: root,
  result: { summary: 'Implementation complete; no scientific result claimed.' } };
 await recordSubagentRuntimeEvent(runtime, job);
 const ack = await acknowledgeDirectSubagentTerminalResult({ runtime, job, sessionId: 'leader', attachmentEpoch });
 assert.equal(ack.status, 'consumed');
 await recordSubagentRuntimeEvent(runtime, job);
 assert.equal(unconsumedRuntimeMessages(await readRuntimeSnapshot(runtime), { to: 'research-leader' }).length, 0);
 await recordSubagentRuntimeEvent(runtime, { ...job, turn: 2 });
 assert.equal(unconsumedRuntimeMessages(await readRuntimeSnapshot(runtime), { to: 'research-leader' }).length, 1);
 const asking = { ...job, status: 'input_required', pendingRequest: { id: 'question-real', question: 'Continue?' } };
 await recordSubagentRuntimeEvent(runtime, asking);
 assert.equal(await acknowledgeDirectSubagentTerminalResult({ runtime, job: asking, sessionId: 'leader', attachmentEpoch }), null);
 assert.equal((await readRuntimeSnapshot(runtime)).messages.find(m => m.type === 'ask').status, 'queued');
});

test('a stale Leader cannot consume a direct result after takeover', async t => {
 const root = await fixture(t);
 const runtime = await initializeResearchRuntime(root, { sessionId: 'first' }, { runtimeRoot: join(root, 'runtime') });
 const attachmentEpoch = runtimeActorAttachment(await readRuntimeSnapshot(runtime), 'research-leader').epoch;
 const job = { id: 'pi-real-job', actorId: 'pi:worker', backend: 'pi', status: 'completed', turn: 1, branchId: runtime.branchId, cwd: root };
 await recordSubagentRuntimeEvent(runtime, job);
 await claimRuntimeActorAttachment(runtime, 'research-leader', { sessionId: 'second' }, { force: true });
 const result = await acknowledgeDirectSubagentTerminalResult({ runtime, job, sessionId: 'first', attachmentEpoch });
 assert.equal(result.status, 'stale_attachment');
 assert.equal((await readRuntimeSnapshot(runtime)).messages[0].status, 'queued');
});

async function fakeManager(t) {
 const root = await fixture(t), child = new EventEmitter();
 child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => true;
 const manager = createSubagentSessionManager({ stateRoot: root, spawn: () => child });
 t.after(() => manager.dispose());
 const job = await manager.start({ id: 'pi-real-job', actorId: 'pi:worker', backend: 'pi', role: 'executor', cwd: root, task: 'Implement the requested change.' });
 const finish = async (text = 'Done.') => {
  child.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: text, stopReason: 'stop' } }) + '\n');
  child.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\n');
  return await manager.wait(job.id);
 };
 return { root, manager, job, finish };
}

test('reply and notify completion do not produce acknowledgement results; explicit work does', async t => {
 const { root, manager, job, finish } = await fakeManager(t);
 assert.equal((await finish()).reportToLeader, true);
 const runtime = await initializeResearchRuntime(root, { sessionId: 'leader' }, { runtimeRoot: join(root, 'runtime') });
 for (const type of ['reply', 'notify']) {
  await manager.send(job.actorId, { from: 'research-leader', type, body: 'Information received.' });
  const acknowledgement = await finish('Acknowledged.');
  assert.equal(acknowledgement.reportToLeader, false);
  assert.equal(await recordSubagentRuntimeEvent(runtime, { ...acknowledgement, branchId: runtime.branchId }), null);
 }
 await manager.resume(job.id, { followUp: 'Implement the next change.' });
 assert.equal((await finish()).reportToLeader, true);
 await manager.send(job.actorId, { from: 'research-leader', type: 'steer', body: 'Investigate the next issue.' });
 assert.equal((await finish()).reportToLeader, true);
});

test('a passive note during an active mission keeps its final reporting obligation', async t => {
 const { manager, job, finish } = await fakeManager(t);
 await manager.send(job.actorId, { from: 'research-leader', type: 'notify', body: 'Additional background.' });
 assert.equal((await finish()).reportToLeader, true);
 await manager.send(job.actorId, { from: 'user', type: 'notify', body: 'Discuss this with me.' });
 assert.equal((await finish()).reportToLeader, false);
});

async function setupLeaderRuntimeExtension(t, { sessionId = 'leader-1', initialIdle = true } = {}) {
 const root = await fixture(t);
 const runtimeRoot = join(root, 'runtime');
 const cwd = join(root, 'project');
 await mkdir(cwd);
 const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
 process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
 t.after(() => {
  if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
  else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
 });
 const { default: researchRuntimeExtension } = await import('../.pi/extensions/research-runtime.ts');
 const handlers = new Map();
 const entries = [];
 const sentMessages = [];
 let idle = initialIdle;
 let currentSessionId = sessionId;
 const pi = {
  on(name, handler) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
  registerTool() {},
  registerCommand() {},
  registerMessageRenderer() {},
  registerEntryRenderer() {},
  getActiveTools: () => [],
  appendEntry(customType, data) { entries.push({ type: 'custom', id: `entry-${entries.length}`, customType, data }); },
  sendMessage(message, options) { sentMessages.push({ message, options }); },
 };
 researchRuntimeExtension(pi);
 const ctx = {
  cwd,
  hasUI: false,
  isIdle: () => idle,
  abort() {},
  getContextUsage: () => null,
  sessionManager: {
   getSessionId: () => currentSessionId,
   getLeafId: () => null,
   getSessionFile: () => undefined,
   getBranch: () => entries,
  },
 };
 const emit = async (name, event = {}) => {
  let result;
  for (const handler of handlers.get(name) ?? []) result = await handler(event, ctx);
  return result;
 };
 t.after(async () => { await emit('session_shutdown', {}); });
 return {
  root, runtimeRoot, cwd, entries, sentMessages, ctx, emit,
  setIdle(value) { idle = value; },
  setSessionId(value) { currentSessionId = value; },
 };
}

test('classifyLeaderMessage, formatLeaderMailboxDigest, and deriveLeaderAttachmentReason work cleanly', () => {
 assert.equal(classifyLeaderMessage({ type: 'ask' }), 'waking');
 assert.equal(classifyLeaderMessage({ type: 'result' }), 'waking');
 assert.equal(classifyLeaderMessage({ type: 'steer' }), 'waking');
 assert.equal(classifyLeaderMessage({ type: 'notify', metadata: { kind: 'analysis_handoff' } }), 'waking');
 assert.equal(classifyLeaderMessage({ type: 'notify', metadata: { kind: 'research_discussion' } }), 'passive');
 assert.equal(classifyLeaderMessage({ type: 'notify' }), 'passive');
 assert.equal(classifyLeaderMessage({ type: 'reply' }), 'passive');

 const digest = formatLeaderMailboxDigest([
  { id: 'm1', type: 'result', from: 'codex:exec', body: 'Result: Build passed.', metadata: { jobId: 'job-1', status: 'completed', originSessionId: 'other-session', researchTrackRef: 'track-b' } },
  { id: 'm2', type: 'ask', from: 'codex:rev', body: 'Question: Approve migration?', metadata: { jobId: 'job-2', requestId: 'req-9' } },
 ], {
  actors: [{ id: 'codex:exec', label: 'codex · executor' }],
  currentSessionId: 'leader-session',
 });
 assert.match(digest, /^RUNTIME MAILBOX DIGEST \(2 updates\)/);
 assert.match(digest, /codex · executor \(codex:exec\)/);
 assert.match(digest, /job=job-1/);
 assert.match(digest, /originSession=other-session/);
 assert.match(digest, /track=track-b/);
 assert.match(digest, /Request: req-9\./);
 assert.match(digest, /action=status and jobId=job-2/);
 assert.match(digest, /Follow the exact required action on each open request or reconciliation card above\./);

 assert.equal(deriveLeaderAttachmentReason('startup', { attachments: [] }, 's1'), 'initial_attach');
 assert.equal(deriveLeaderAttachmentReason('resume', { attachments: [] }, 's1'), 'session_resume');
 assert.equal(deriveLeaderAttachmentReason('new', { attachments: [] }, 's1'), 'session_new');
 assert.equal(deriveLeaderAttachmentReason('startup', { attachments: [{ actorId: 'research-leader', sessionId: 'other' }] }, 's1'), 'session_switch');
 assert.equal(deriveLeaderAttachmentReason('resume', { attachments: [{ actorId: 'research-leader', sessionId: 'other' }] }, 's1'), 'session_switch');
});

test('formatLeaderMailboxDigest preserves full structured cards for audience=user, secret, host_capability, and outcome_unknown', () => {
 const userAskBody = subagentModelCard({
  id: 'codex-user-ask',
  status: 'input_required',
  pendingRequest: {
   id: 'req-user',
   kind: 'decision',
   audience: 'user',
   question: 'Which benchmark split should we publish?',
   whyBlocking: 'Changes paper evaluation scope.',
   options: ['Option A (642)', 'Option B (51)'],
  },
 }, { messageId: 'msg-user-ask' });
 const secretAskBody = subagentModelCard({
  id: 'codex-secret-ask',
  status: 'input_required',
  pendingRequest: {
   id: 'req-secret',
   kind: 'secret',
   secret: true,
   question: 'Configure API key before continuing.',
  },
 }, { messageId: 'msg-secret-ask' });
 const capAskBody = subagentModelCard({
  id: 'pi-cap-ask',
  backend: 'pi',
  status: 'input_required',
  pendingRequest: {
   id: 'req-cap',
   kind: 'host_capability',
   question: 'Allow outbound SSH to cluster?',
  },
 }, { messageId: 'msg-cap-ask' });
 const reconcileBody = subagentModelCard({
  id: 'codex-reconcile',
  status: 'outcome_unknown',
  writeScope: ['scripts/train.py'],
 }, { messageId: 'msg-reconcile' });

 const digest = formatLeaderMailboxDigest([
  { id: 'm-res', type: 'result', from: 'pi:helper', body: 'Result: Helper completed.', metadata: { jobId: 'pi-helper', status: 'completed' } },
  { id: 'msg-user-ask', type: 'ask', from: 'codex:a1', body: userAskBody, metadata: { modelCardVersion: 1, jobId: 'codex-user-ask', requestId: 'req-user', status: 'input_required' } },
  { id: 'msg-secret-ask', type: 'ask', from: 'codex:a2', body: secretAskBody, metadata: { modelCardVersion: 1, jobId: 'codex-secret-ask', requestId: 'req-secret', status: 'input_required', secret: true } },
  { id: 'msg-cap-ask', type: 'ask', from: 'pi:a3', body: capAskBody, metadata: { modelCardVersion: 1, jobId: 'pi-cap-ask', requestId: 'req-cap', status: 'input_required', requestKind: 'host_capability' } },
  { id: 'msg-reconcile', type: 'result', from: 'codex:a4', body: reconcileBody, metadata: { modelCardVersion: 1, jobId: 'codex-reconcile', status: 'outcome_unknown' } },
 ]);

 assert.match(digest, /Helper completed\./);
 assert.match(digest, /Ask the user for this decision\. Do not choose for the user\./);
 assert.match(digest, /Option A \(642\)/);
 assert.match(digest, /Option B \(51\)/);
 assert.match(digest, /Changes paper evaluation scope\./);
 assert.match(digest, /Configure the secret outside Research Pi\. Do not put the secret in a message\./);
 assert.match(digest, /Use the host approval dialog in the attached TUI\./);
 assert.match(digest, /Do not start overlapping work before reconciliation\./);
 assert.doesNotMatch(digest, /Answer any open request with subagent action=respond/);
});

test('5 notify (research_discussion) + 2 result messages queued while busy supersede older notifies and coalesce into ONE digest triggering at most ONE turn', async t => {
 const harness = await setupLeaderRuntimeExtension(t, { initialIdle: false });
 await harness.emit('session_start', { reason: 'startup' });
 const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: 'leader-1' }, { runtimeRoot: harness.runtimeRoot, attach: false });
 await ensureRuntimeActor(runtime, { id: 'pi:worker-1', kind: 'subagent', label: 'pi · worker-1' });
 await ensureRuntimeActor(runtime, { id: 'pi:worker-2', kind: 'subagent', label: 'pi · worker-2' });
 await ensureRuntimeActor(runtime, { id: 'pi:worker-3', kind: 'subagent', label: 'pi · worker-3' });

 for (let i = 1; i <= 3; i++) {
  await createRuntimeMessage(runtime, {
   id: `msg-n1-${i}`, type: 'notify', from: 'pi:worker-1', to: RESEARCH_LEADER_ACTOR_ID,
   body: `Discussion update 1.${i}`, metadata: { kind: 'research_discussion', jobId: 'job-w1' },
  });
 }
 for (let i = 1; i <= 2; i++) {
  await createRuntimeMessage(runtime, {
   id: `msg-n3-${i}`, type: 'notify', from: 'pi:worker-3', to: RESEARCH_LEADER_ACTOR_ID,
   body: `Discussion update 3.${i}`, metadata: { kind: 'research_discussion', jobId: 'job-w3' },
  });
 }
 await recordSubagentRuntimeEvent(runtime, {
  id: 'job-w1', actorId: 'pi:worker-1', backend: 'pi', status: 'completed', turn: 1,
  branchId: runtime.branchId, cwd: harness.cwd, result: { summary: 'Worker 1 finished cleanly.' },
 });
 await recordSubagentRuntimeEvent(runtime, {
  id: 'job-w2', actorId: 'pi:worker-2', backend: 'pi', status: 'completed', turn: 1,
  branchId: runtime.branchId, cwd: harness.cwd, result: { summary: 'Worker 2 finished cleanly.' },
 });

 assert.equal(harness.sentMessages.length, 0);
 harness.setIdle(true);
 await harness.emit('agent_settled', {});

 assert.equal(harness.sentMessages.length, 1, 'should emit exactly one coalesced digest');
 const delivered = harness.sentMessages[0];
 assert.equal(delivered.options.triggerTurn, true, 'should trigger at most one turn');
 assert.match(delivered.message.content, /RUNTIME MAILBOX DIGEST \(3 updates\)/);
 assert.equal(delivered.message.details.messageIds.length, 3);
 assert.ok(!delivered.message.details.messageIds.includes('msg-n1-1'));
 assert.ok(!delivered.message.details.messageIds.includes('msg-n3-1'));
 assert.ok(delivered.message.details.messageIds.includes('msg-n3-2'));

 const snapshot = await readRuntimeSnapshot(runtime);
 const byId = new Map(snapshot.messages.map(m => [m.id, m]));
 for (const id of ['msg-n1-1', 'msg-n1-2', 'msg-n1-3']) {
  assert.equal(byId.get(id).status, 'superseded');
  assert.equal(byId.get(id).reason, 'superseded_by_terminal_result');
 }
 assert.equal(byId.get('msg-n3-1').status, 'superseded');
 assert.equal(byId.get('msg-n3-1').reason, 'coalesced_newer_notify');
 assert.equal(byId.get('msg-n3-2').status, 'delivered');
});

test('passive notify alone when idle does NOT trigger a Leader turn and attaches only on genuine user input', async t => {
 const harness = await setupLeaderRuntimeExtension(t, { initialIdle: true });
 await harness.emit('session_start', { reason: 'startup' });
 const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: 'leader-1' }, { runtimeRoot: harness.runtimeRoot, attach: false });
 await ensureRuntimeActor(runtime, { id: 'pi:worker', kind: 'subagent', label: 'pi · worker' });

 await createRuntimeMessage(runtime, {
  id: 'msg-passive-1', type: 'notify', from: 'pi:worker', to: RESEARCH_LEADER_ACTOR_ID,
  body: 'Mid-discussion note.', metadata: { kind: 'research_discussion', jobId: 'job-p1' },
 });

 await harness.emit('agent_settled', {});
 assert.equal(harness.sentMessages.length, 0, 'idle watcher/settlement must not wake for passive notify');
 assert.equal((await readRuntimeSnapshot(runtime)).messages[0].status, 'queued');

 await harness.emit('input', { source: 'interactive', text: 'What is the status?' });
 assert.equal(harness.sentMessages.length, 1);
 assert.equal(harness.sentMessages[0].options.triggerTurn, false, 'user turn attaches passive notify without extra wake');
 assert.equal((await readRuntimeSnapshot(runtime)).messages[0].status, 'delivered');
});

test('ask with requestId inside a digest is NOT auto-consumed until answered while sibling result and notify ARE consumed', async t => {
 const harness = await setupLeaderRuntimeExtension(t, { initialIdle: true });
 await harness.emit('session_start', { reason: 'startup' });
 const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: 'leader-1' }, { runtimeRoot: harness.runtimeRoot, attach: false });
 await ensureRuntimeActor(runtime, { id: 'pi:other', kind: 'subagent', label: 'pi · other' });

 const askMsg = await recordSubagentRuntimeEvent(runtime, {
  id: 'codex-ask-job', actorId: 'codex:asker', backend: 'codex', status: 'input_required', turn: 1,
  branchId: runtime.branchId, cwd: harness.cwd,
  pendingRequest: { id: 'req-42', kind: 'decision', question: 'Proceed with option A?' },
 });
 const resultMsg = await recordSubagentRuntimeEvent(runtime, {
  id: 'pi-done-job', actorId: 'pi:finisher', backend: 'pi', status: 'completed', turn: 1,
  branchId: runtime.branchId, cwd: harness.cwd, result: { summary: 'Sibling finished.' },
 });
 const notifyMsg = await createRuntimeMessage(runtime, {
  id: 'msg-sibling-notify', type: 'notify', from: 'pi:other', to: RESEARCH_LEADER_ACTOR_ID,
  body: 'FYI progress note.', metadata: { jobId: 'job-other' },
 });

 await harness.emit('agent_settled', {});
 assert.equal(harness.sentMessages.length, 1);
 const digestMsg = harness.sentMessages[0].message;
 assert.deepEqual(digestMsg.details.messageIds, [askMsg.id, resultMsg.id, notifyMsg.id]);

 await harness.emit('context', {
  messages: [{ role: 'custom', customType: digestMsg.customType, content: digestMsg.content, details: digestMsg.details }],
 });
 await harness.emit('agent_end', { messages: [] });

 const snapshot = await readRuntimeSnapshot(runtime);
 const byId = new Map(snapshot.messages.map(m => [m.id, m]));
 assert.equal(byId.get(askMsg.id).status, 'delivered', 'blocking ask with requestId must stay unconsumed until answered');
 assert.equal(byId.get(resultMsg.id).status, 'consumed', 'sibling result must be consumed on agent_end');
 assert.equal(byId.get(notifyMsg.id).status, 'consumed', 'sibling notify must be consumed on agent_end');
});

test('acknowledging turn 1 terminal result does not swallow turn 2 result for the same jobId and attachment reasons reflect lifecycle', async t => {
 const harness = await setupLeaderRuntimeExtension(t, { sessionId: 'session-a', initialIdle: true });
 await harness.emit('session_start', { reason: 'startup' });
 const runtime = await initializeResearchRuntime(harness.cwd, { sessionId: 'session-a' }, { runtimeRoot: harness.runtimeRoot, attach: false });
 let snapshot = await readRuntimeSnapshot(runtime);
 const attachmentEpoch = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, 'session-a').epoch;
 assert.equal(runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, 'session-a').reason, 'initial_attach');

 await ensureRuntimeActor(runtime, { id: 'pi:multi', kind: 'subagent', label: 'pi · multi' });
 const turn1Job = {
  id: 'pi-multi-turn-1', actorId: 'pi:multi', backend: 'pi', status: 'completed', turn: 1,
  branchId: runtime.branchId, cwd: harness.cwd, result: { summary: 'Turn 1 already read directly.' },
 };
 const turn1Msg = await acknowledgeDirectSubagentTerminalResult({ runtime, job: turn1Job, sessionId: 'session-a', attachmentEpoch });
 assert.equal(turn1Msg.status, 'consumed');

 await harness.emit('agent_settled', {});
 assert.equal(harness.sentMessages.length, 0, 'already acknowledged turn 1 result must not be re-delivered');

 // Same jobId runs turn 2 and produces a new terminal result.
 const turn2Job = {
  ...turn1Job, turn: 2, result: { summary: 'Turn 2 new conclusion.' },
 };
 const turn2Msg = await recordSubagentRuntimeEvent(runtime, turn2Job);
 await harness.emit('agent_settled', {});
 assert.equal(harness.sentMessages.length, 1, 'turn 2 result for the same jobId must NOT be swallowed');
 assert.match(harness.sentMessages[0].message.content, /Turn 2 new conclusion\./);
 snapshot = await readRuntimeSnapshot(runtime);
 assert.equal(snapshot.messages.find((m) => m.id === turn2Msg.id).status, 'delivered');

 // Verify attachment reasons across shutdown -> resume / new
 await harness.emit('session_shutdown', {});
 await harness.emit('session_start', { reason: 'resume' });
 snapshot = await readRuntimeSnapshot(runtime);
 assert.equal(runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, 'session-a').reason, 'session_resume');

 await harness.emit('session_shutdown', {});
 harness.setSessionId('session-b');
 await harness.emit('session_start', { reason: 'new' });
 snapshot = await readRuntimeSnapshot(runtime);
 assert.equal(runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, 'session-b').reason, 'session_new');
});

test('planLeaderMailboxBatch only supersedes earlier notifies before a result and preserves newer notifies after an earlier result', () => {
 const earlierNotify = { id: 'n-t1', type: 'notify', from: 'pi:multi', to: 'research-leader', body: 'Turn 1 progress', metadata: { jobId: 'job-multi' } };
 const turn1Result = { id: 'r-t1', type: 'result', from: 'pi:multi', to: 'research-leader', body: 'Result: Turn 1 done', metadata: { jobId: 'job-multi', status: 'completed' } };
 const newerNotify = { id: 'n-t2', type: 'notify', from: 'pi:multi', to: 'research-leader', body: 'Turn 2 progress', metadata: { jobId: 'job-multi' } };

 const afterOnlyPlan = planLeaderMailboxBatch([turn1Result, newerNotify]);
 assert.equal(afterOnlyPlan.superseded.length, 0);
 assert.deepEqual(afterOnlyPlan.deliverableMessages.map((m) => m.id), ['r-t1', 'n-t2']);

 const sandwichPlan = planLeaderMailboxBatch([earlierNotify, turn1Result, newerNotify]);
 assert.deepEqual(sandwichPlan.superseded.map((s) => ({ id: s.message.id, reason: s.reason })), [
  { id: 'n-t1', reason: 'superseded_by_terminal_result' },
 ]);
 assert.deepEqual(sandwichPlan.deliverableMessages.map((m) => m.id), ['r-t1', 'n-t2']);
});

test('planLeaderMailboxBatch defers mismatched workstream messages, preserves blocking asks with requestId, and deduplicates exact message.id', () => {
 const expNotify = { id: 'ws-exp-n1', type: 'notify', from: 'pi:exp', to: 'research-leader', body: 'Progress on exp', metadata: { jobId: 'job-exp', workstreamId: 'experiments' } };
 const expResult = { id: 'ws-exp-r1', type: 'result', from: 'pi:exp', to: 'research-leader', body: 'Result: Exp done.', metadata: { jobId: 'job-exp', status: 'completed', workstreamId: 'experiments' } };
 const paperResult = { id: 'ws-paper-r1', type: 'result', from: 'pi:paper', to: 'research-leader', body: 'Result: Section drafted.', metadata: { jobId: 'job-paper', status: 'completed', workstreamId: 'paper' } };
 const globalNotify = { id: 'ws-global-n1', type: 'notify', from: 'user', to: 'research-leader', body: 'Branch-wide note' };
 const expBlockingAsk = {
  id: 'ws-exp-ask1', type: 'ask', from: 'codex:exp', to: 'research-leader',
  body: subagentModelCard({ id: 'codex-exp', status: 'input_required', pendingRequest: { id: 'req-ws-1', kind: 'decision', question: 'Keep seed?' } }, { messageId: 'ws-exp-ask1' }),
  metadata: { modelCardVersion: 1, jobId: 'codex-exp', requestId: 'req-ws-1', status: 'input_required', workstreamId: 'experiments' },
 };

 const paperPlan = planLeaderMailboxBatch([expNotify, expResult, expResult, expBlockingAsk, globalNotify], { activeWorkstreamId: 'paper' });
 assert.deepEqual(paperPlan.deferredOtherWorkstreamMessages.map((m) => m.id), ['ws-exp-n1', 'ws-exp-r1']);
 assert.deepEqual(paperPlan.deliverableMessages.map((m) => m.id), ['ws-exp-ask1', 'ws-global-n1']);
 assert.equal(paperPlan.shouldWake, true);
 assert.match(paperPlan.delivery.content, /Request: req-ws-1/);

 const quietPaperPlan = planLeaderMailboxBatch([expNotify, expResult], { activeWorkstreamId: 'paper', wakeOnly: true });
 assert.equal(quietPaperPlan.shouldWake, false);
 assert.equal(quietPaperPlan.triggerTurn, false);
 assert.deepEqual(quietPaperPlan.deliverableMessages, []);
 assert.deepEqual(quietPaperPlan.deferredOtherWorkstreamMessages.map((m) => m.id), ['ws-exp-n1', 'ws-exp-r1']);

 const includeAllPlan = planLeaderMailboxBatch([expNotify, expResult, paperResult], { activeWorkstreamId: 'paper', includeOtherWorkstreams: true });
 assert.deepEqual(includeAllPlan.deferredOtherWorkstreamMessages, []);
 assert.deepEqual(includeAllPlan.deliverableMessages.map((m) => m.id), ['ws-exp-r1', 'ws-paper-r1']);
});

test('subagent job records, publicJob/publicJobView, rehydrate, and queueSubagentMessage preserve workstreamId', async t => {
 const root = await fixture(t), child = new EventEmitter();
 child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => true;
 const manager = createSubagentSessionManager({ stateRoot: root, spawn: () => child });
 t.after(() => manager.dispose());

 const runtime = await initializeResearchRuntime(root, { sessionId: 'leader' }, { runtimeRoot: join(root, 'runtime') });
 const job = await manager.start({
  id: 'pi-ws-job', actorId: 'pi:ws-worker', backend: 'pi', role: 'executor',
  cwd: root, workspaceKey: runtime.workspaceKey, projectKey: runtime.projectKey, branchId: runtime.branchId,
  workstreamId: 'experiments', task: 'Run ablation',
 });
 assert.equal(job.workstreamId, 'experiments');

 const { readFile, writeFile } = await import('node:fs/promises');
 const jobJsonPath = join(root, 'subagents', 'pi-ws-job', 'job.json');
 const savedJob = JSON.parse(await readFile(jobJsonPath, 'utf8'));
 assert.equal(savedJob.workstreamId, 'experiments');

 child.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: 'Done', stopReason: 'stop' } }) + '\n');
 child.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\n');
 await manager.wait(job.id);

 // Simulate hibernated cold job rehydration preserving workstreamId.
 const sessionFile = join(root, 'subagents', 'pi-ws-job', 'session.jsonl');
 await writeFile(sessionFile, JSON.stringify({ type: 'session', id: savedJob.sessionId, cwd: root }) + '\n');
 await writeFile(jobJsonPath, JSON.stringify({ ...savedJob, residency: 'cold', closed: true, status: 'completed', resumeSessionFile: sessionFile }) + '\n');

 const freshManager = createSubagentSessionManager({ stateRoot: root, spawn: () => child });
 t.after(() => freshManager.dispose());
 const rehydrated = await freshManager.rehydrate({ projectKey: runtime.projectKey, branchId: runtime.branchId, workspaceKey: runtime.workspaceKey, cwd: root });
 assert.equal(rehydrated.length, 1);
 assert.equal(rehydrated[0].workstreamId, 'experiments');

 // Register job and verify queueSubagentMessage inherits workstreamId from the registered actor/job.
 await recordSubagentRuntimeEvent(runtime, { ...job, status: 'completed', turn: 1, result: { summary: 'Done' } });
 const directed = await queueSubagentMessage(runtime, {
  actorId: 'pi:ws-worker', jobId: 'pi-ws-job', from: RESEARCH_LEADER_ACTOR_ID, type: 'steer', body: 'Check variance.',
 });
 assert.equal(directed.workstreamId, 'experiments');
 assert.equal(directed.metadata.workstreamId, 'experiments');

 // Codex publicJobView preserves workstreamId too.
 assert.equal(publicJobView({ id: 'codex-1', status: 'running', mode: 'executor', workstreamId: 'experiments' }).workstreamId, 'experiments');
});

test('P2-1: Pi message_leader notify inherits workstreamId from RESEARCH_PI_SUBAGENT and does not wake paper', async t => {
 const root = await fixture(t), stateRoot = join(root, 'state'), cwd = join(root, 'project');
 await mkdir(cwd);
 const priorSubagentEnv = process.env.RESEARCH_PI_SUBAGENT;
 process.env.RESEARCH_PI_SUBAGENT = JSON.stringify({
  id: 'pi-exp-notify-job', actorId: 'pi:exp-worker', role: 'executor', stateRoot, workstreamId: 'experiments',
 });
 t.after(() => {
  if (priorSubagentEnv === undefined) delete process.env.RESEARCH_PI_SUBAGENT;
  else process.env.RESEARCH_PI_SUBAGENT = priorSubagentEnv;
 });

 const handlers = new Map(), tools = new Map(), commands = new Map();
 const pi = {
  on(name, handler) { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
  registerTool(tool) { tools.set(tool.name, tool); },
  registerCommand(name, command) { commands.set(name, command); },
 };
 const runtime = await initializeResearchRuntime(cwd, { sessionId: 'leader' }, { runtimeRoot: join(stateRoot, 'runtime/projects') });
 subagentConversationExtension(pi, { stateRoot, id: 'pi-exp-notify-job', actorId: 'pi:exp-worker', isObserved: () => false });
 t.after(async () => { for (const handler of handlers.get('session_shutdown') ?? []) await handler(); });
 const ctx = { cwd, ui: { setStatus() {}, notify() {} } };
 for (const handler of handlers.get('session_start') ?? []) await handler({}, ctx);

 await tools.get('message_leader').execute('progress', { message: 'Epoch 3 checkpoint saved.' });
 const snapshot = await readRuntimeSnapshot(runtime);
 assert.equal(snapshot.messages.length, 1);
 assert.equal(snapshot.messages[0].workstreamId, 'experiments');
 assert.equal(snapshot.messages[0].metadata.workstreamId, 'experiments');

 const paperPlan = planLeaderMailboxBatch(snapshot.messages, { activeWorkstreamId: 'paper', wakeOnly: true });
 assert.equal(paperPlan.shouldWake, false);
 assert.deepEqual(paperPlan.deliverableMessages, []);
 assert.deepEqual(paperPlan.deferredOtherWorkstreamMessages.map(m => m.id), [snapshot.messages[0].id]);
});

test('P2-1: Codex research_discussion (consult_research_pi) inherits job.workstreamId and does not wake paper', async t => {
 const { writeFile, chmod } = await import('node:fs/promises');
 const { execFile } = await import('node:child_process');
 const { promisify } = await import('node:util');
 const execFileAsync = promisify(execFile);

 const root = await fixture(t), cwd = join(root, 'project'), runtimeRoot = join(root, 'runtime');
 const jobRoot = join(root, 'codex-jobs'), jobId = 'codex-20261127T000000Z-a1b2c3d4', jobDir = join(jobRoot, jobId);
 await mkdir(cwd);
 await mkdir(jobDir, { recursive: true });
 const runtime = await initializeResearchRuntime(cwd, { sessionId: 'leader' }, { runtimeRoot });

 const fakeCodexPath = join(root, 'fake-codex.mjs');
 await writeFile(fakeCodexPath, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let threadId = 'thread-ws-1', turnId = 'turn-ws-1', sentTool = false;
rl.on('line', (line) => {
 if (!line.trim()) return;
 const msg = JSON.parse(line);
 if (msg.method === 'initialize') { send({ id: msg.id, result: {} }); return; }
 if (msg.method === 'thread/start') { send({ id: msg.id, result: { thread: { id: threadId } } }); return; }
 if (msg.method === 'turn/start') {
  send({ id: msg.id, result: { turn: { id: turnId } } });
  setTimeout(() => {
   send({ method: 'item/tool/call', id: 'tool-consult-1', params: {
    threadId, turnId, tool: 'consult_research_pi',
    arguments: { audience: 'leader', question: 'Experiments observation: rank 32 converged faster.' },
   } });
   sentTool = true;
  }, 20);
  return;
 }
 if (sentTool && msg.id === 'tool-consult-1') {
  send({ method: 'item/agentMessage/delta', params: { itemId: 'msg-1', delta: 'Discussion queued.' } });
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
 }
});
`);
 await chmod(fakeCodexPath, 0o755);

 const jobRecord = {
  version: 5, id: jobId, actorId: 'codex:ws-discussion', actionId: `action:${jobId}`,
  status: 'starting', mode: 'advisor', role: 'advisor', cwd,
  workspaceRoot: runtime.workspaceRoot, workspaceKey: runtime.workspaceKey,
  projectKey: runtime.projectKey, branchId: runtime.branchId, runtimeRoot,
  workstreamId: 'experiments',
 };
 const schemaPath = join(jobDir, 'schema.json');
 await writeFile(schemaPath, JSON.stringify({ type: 'object', properties: { summary: { type: 'string' } } }));
 const requestRecord = {
  version: 5, jobId, mode: 'advisor', role: 'advisor', cwd, boundaryRoot: cwd,
  workspaceRoot: runtime.workspaceRoot, workspaceKey: runtime.workspaceKey,
  projectKey: runtime.projectKey, branchId: runtime.branchId, runtimeRoot,
  workstreamId: 'experiments', actorId: 'codex:ws-discussion', actionId: `action:${jobId}`,
  prompt: 'Check convergence.', codexBin: fakeCodexPath, schemaPath, sandbox: 'read-only',
  workerInstanceId: 'worker-ws-1', skipSandboxPreflight: true,
 };
 await writeFile(join(jobDir, 'job.json'), JSON.stringify(jobRecord));
 await writeFile(join(jobDir, 'request.json'), JSON.stringify(requestRecord));

 const workerPath = new URL('../.pi/lib/codex-job-worker.mjs', import.meta.url).pathname;
 await execFileAsync(process.execPath, [workerPath, '--job-dir', jobDir], { timeout: 15_000 });

 const snapshot = await readRuntimeSnapshot(runtime);
 const discussion = snapshot.messages.find(m => m.metadata?.kind === 'research_discussion');
 assert.ok(discussion, 'research_discussion message should be recorded');
 assert.equal(discussion.workstreamId, 'experiments');
 assert.equal(discussion.metadata.workstreamId, 'experiments');

 const paperPlan = planLeaderMailboxBatch(snapshot.messages, { activeWorkstreamId: 'paper', wakeOnly: true });
 assert.equal(paperPlan.shouldWake, false);
 assert.ok(paperPlan.deferredOtherWorkstreamMessages.some(m => m.id === discussion.id));
});
