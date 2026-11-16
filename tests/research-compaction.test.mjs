import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { AgentSession } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js';
import { isContextOverflow } from '../node_modules/@earendil-works/pi-ai/dist/utils/overflow.js';
import { prepareOverflowSource } from '../scripts/prepare-pi.mjs';
import { defaultResearchPiConfig, resolveResearchPiConfig } from '../.pi/lib/research-config.mjs';
import { researchCompactionThresholds } from '../.pi/lib/research-compaction-policy.mjs';
import researchCompaction from '../.pi/extensions/research-compaction.ts';
import { runtimeHealth } from '../.pi/extensions/research-runtime.ts';
import { runtimeCompactionReserved } from '../.pi/lib/runtime-compaction-gate.mjs';

const model = { provider: 'antigravity-acp', id: 'gemini-4-hydrogen', contextWindow: 1_000_000, maxTokens: 65_536 };
function reply(usage = {}, stopReason = 'stop') {
 return { role: 'assistant', provider: model.provider, model: model.id, api: 'antigravity-acp', timestamp: Date.now(),
  content: [{ type: 'text', text: 'Done.' }], stopReason,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, ...usage } };
}

// Exercise Core's real dispatcher without starting a model or generating a summary.
async function coreCompactions(message) {
 const events = [], entry = { id: 'reply', type: 'message', message };
 const session = {
  model, settingsManager: { getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384 }) },
  sessionManager: { getBranch: () => [entry], buildSessionProjection: () => ({
   entries: [{ sourceEntry: entry, messages: [message] }], messages: [message] }) },
  agent: { state: { messages: [message] } },
  _modelForMessage: () => model, _findPersistedMessageEntryId: () => 'reply',
  _runAutoCompaction: async (reason, willRetry) => { events.push({ reason, willRetry }); return willRetry; },
  _omitRecoveryAttempt() {},
 };
 await AgentSession.prototype._checkCompaction.call(session, message);
 return events;
}

test('historical ACP cumulative usage does not trigger native overflow or change usage statistics', async () => {
 const cases = [
  [109966, 348216, 73215, 7145089], [236544, 41020, 9305, 1406509],
  [93570, 308669, 82333, 7398541], [354491, 174603, 16851, 1617577],
  [276497, 120845, 31805, 3542769], [99216, 0, 271112, 18303141],
  [427357, 533749, 127238, 13537517], [449854, 225171, 7456, 1210255],
  [420173, 1437695, 237954, 21171804], [283698, 137968, 29526, 1073898],
 ];
 for (const [totalTokens, input, output, cacheRead] of cases) {
  const message = reply({ totalTokens, input, output, cacheRead });
  const before = structuredClone(message.usage);
  assert.equal(isContextOverflow(message, model.contextWindow), false);
  assert.deepEqual(await coreCompactions(message), []);
  assert.deepEqual(message.usage, before);
 }
});

test('native threshold, genuine silent overflow and explicit error recovery still work', async () => {
 assert.deepEqual(await coreCompactions(reply({ input: 980000, output: 10000, totalTokens: 990000 })),
  [{ reason: 'threshold', willRetry: false }]);
 assert.deepEqual(await coreCompactions(reply({ input: 1010000, totalTokens: 1020000 })),
  [{ reason: 'overflow', willRetry: false }]);
 const error = { ...reply({ totalTokens: 10000 }, 'error'), errorMessage: 'The input token count exceeds the maximum allowed' };
 assert.deepEqual(await coreCompactions(error), [{ reason: 'overflow', willRetry: true }]);
});

test('ordinary input limits and zero-output length stops retain native semantics', () => {
 assert.equal(isContextOverflow(reply({ input: 999000, output: 2000, totalTokens: 1001000 }), 1000000), false);
 for (const totalTokens of [0, undefined, NaN, Infinity]) {
  assert.equal(isContextOverflow(reply({ input: 1000001, totalTokens }), 1000000), true);
 }
 assert.equal(isContextOverflow(reply({ input: 995000, totalTokens: 995000 }, 'length'), 1000000), true);
 assert.equal(isContextOverflow(reply({ cacheRead: 18000000, totalTokens: 99000 }, 'length'), 1000000), false);
});

test('Core source preparation is repeatable and rejects unexpected dependency changes', () => {
 const prepared = readFileSync(new URL('../node_modules/@earendil-works/pi-ai/dist/utils/overflow.js', import.meta.url), 'utf8');
 assert.equal(prepareOverflowSource(prepared), prepared);
 const original = 'const inputTokens = message.usage.input + message.usage.cacheRead;';
 const fixture = original + '\n' + original;
 const fixed = prepareOverflowSource(fixture);
 assert.notEqual(fixed, fixture);
 assert.equal(prepareOverflowSource(fixed), fixed);
 assert.throws(() => prepareOverflowSource(original), /implementation changed/);
});

test('Gemini families use 480k/540k across providers, including future model IDs', () => {
 for (const provider of ['antigravity-acp', 'google', 'google-vertex']) {
  assert.deepEqual(researchCompactionThresholds({ ...model, provider, id: 'gemini-future' }),
   { softTokens: 480 * 1024, hardTokens: 540 * 1024 });
 }
 const local = resolveResearchPiConfig(JSON.parse(readFileSync(new URL('../.pi/config.defaults.json', import.meta.url), 'utf8')));
 assert.deepEqual(researchCompactionThresholds(model, local.research.compaction),
  { softTokens: 491520, hardTokens: 552960 });
 assert.deepEqual(researchCompactionThresholds({ ...model, id: 'unrelated' }),
  { softTokens: 368640, hardTokens: 393216 });
 assert.deepEqual(researchCompactionThresholds({ ...model, provider: 'openai-codex', id: 'gpt-6.1-sol' }),
  { softTokens: 491520, hardTokens: 524288 });
});

test('Runtime health uses the same Gemini thresholds as automatic scheduling', () => {
 const snapshot = { revision: 0, projectState: { revision: 0 }, actors: [], actions: [], messages: [] };
 const health = tokens => runtimeHealth(snapshot, { tokens, contextWindow: model.contextWindow }, [], 'project', model);
 assert.equal(health(480 * 1024 - 1).recommendation, 'continue');
 assert.equal(health(480 * 1024).recommendation, 'compact');
 assert.match(health(540 * 1024).reason, /552,960 hard/);
});

test('exact model settings override family settings and smaller windows retain the configured ratio', () => {
 const config = defaultResearchPiConfig().research.compaction;
 config.modelOverrides['gemini-4-*'] = { softTokens: 300000, hardTokens: 400000 };
 config.modelOverrides[model.id] = { softTokens: 200000, hardTokens: 300000 };
 assert.deepEqual(researchCompactionThresholds(model, config), { softTokens: 200000, hardTokens: 300000 });
 assert.deepEqual(researchCompactionThresholds({ ...model, id: 'gemini-4-future' }, config),
  { softTokens: 300000, hardTokens: 400000 });
 assert.deepEqual(researchCompactionThresholds({ ...model, contextWindow: 200000 }),
  { softTokens: Math.floor((200000 - 32768) * 480 / 540), hardTokens: 200000 - 32768 });
});

function scheduler() {
 const handlers = new Map(), calls = [];
 researchCompaction({ on(name, handler) { handlers.set(name, handler); }, registerCommand() {} });
 let tokens = 500000;
 const ctx = { cwd: '/synthetic', model, hasUI: false, getContextUsage: () => ({ tokens }),
  sessionManager: { getSessionId: () => 'scheduler' }, isIdle: () => true, hasPendingMessages: () => false,
  compact(options) { calls.push(options.customInstructions); options.onComplete(); } };
 return { handlers, ctx, calls, setTokens(value) { tokens = value; } };
}

test('automatic research compaction discards an earlier tool-turn high-water mark', async () => {
 const s = scheduler();
 s.handlers.get('turn_end')({}, s.ctx);
 s.handlers.get('agent_settled')({}, s.ctx);
 s.setTokens(99000);
 await new Promise(resolve => setTimeout(resolve, 0));
 assert.deepEqual(s.calls, []);
 assert.equal(runtimeCompactionReserved(s.ctx), false);
});

test('a later low-usage turn clears scheduling and a real threshold uses settled tokens', async () => {
 const s = scheduler();
 s.handlers.get('turn_end')({}, s.ctx);
 s.setTokens(99000); s.handlers.get('turn_end')({}, s.ctx);
 s.handlers.get('agent_settled')({}, s.ctx);
 await setImmediate();
 assert.deepEqual(s.calls, []);
 s.setTokens(500000); s.handlers.get('turn_end')({}, s.ctx);
 s.setTokens(560000); s.handlers.get('agent_settled')({}, s.ctx);
 await new Promise(resolve => setTimeout(resolve, 0));
 assert.deepEqual(s.calls, ['Automatic research hard compaction at 560000 context tokens.']);
 assert.equal(runtimeCompactionReserved(s.ctx), false);
});
