import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp as mkdtempAsync, mkdir as mkdirAsync, rm as rmAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { AgentSession } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js';
import { isContextOverflow } from '../node_modules/@earendil-works/pi-ai/dist/utils/overflow.js';
import { prepareOverflowSource } from '../scripts/prepare-pi.mjs';
import { defaultResearchPiConfig, resolveResearchPiConfig } from '../.pi/lib/research-config.mjs';
import { researchCompactionThresholds } from '../.pi/lib/research-compaction-policy.mjs';
import {
 buildResearchCompactionDetails,
 collectResearchEvidence,
 mergeProjectRuntimeEvidence,
 RESEARCH_COMPACTION_KIND,
 RESEARCH_COMPACTION_VERSION,
} from '../.pi/lib/research-compact.mjs';
import { WORKSTREAM_ENTRY_KIND } from '../.pi/lib/research-workstreams.mjs';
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

test('compacting paper then switching back to default at same revision does not pick paper compaction as default previousState', () => {
 const defaultState = {
  projectBrief: { overview: 'Study', finalGoal: 'Goal', overallApproach: 'Ablations', userPriorities: [], previousPhases: [] },
  researchQuestion: 'Default experiments question',
  currentClaim: 'Rank 16 achieves 12.4 PPL',
  hypotheses: [{ id: 'H1', statement: 'Rank 32 helps', status: 'active', predictions: [], rationale: '', evidenceRefs: [] }],
  observations: [],
  decisions: [],
  unresolvedConfounders: [],
  openQuestions: [],
  nextExperiment: { question: 'Run rank 32 sweep', intervention: 'python train.py --rank 32', distinguishingOutcomes: [], validityChecks: [] },
  criticalContext: [],
 };
 const paperState = {
  projectBrief: { overview: 'Paper', finalGoal: 'Submit', overallApproach: 'Write', userPriorities: [], previousPhases: [] },
  researchQuestion: 'Paper writing question',
  currentClaim: 'Section 3 draft is ready',
  hypotheses: [],
  observations: [],
  decisions: [],
  unresolvedConfounders: [],
  openQuestions: ['Move Table 1?'],
  nextExperiment: { question: 'Compile paper PDF', intervention: 'make paper.pdf', distinguishingOutcomes: [], validityChecks: [] },
  criticalContext: [],
 };

 const branchEntries = [
  { id: 'u1', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'start' }] } },
  {
   id: 'cmp-default',
   type: 'compaction',
   details: {
    kind: RESEARCH_COMPACTION_KIND,
    version: RESEARCH_COMPACTION_VERSION,
    projectRevision: 5,
    workstreamId: 'default',
    researchState: defaultState,
   },
  },
  { id: 'ws-paper', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'paper' } },
  {
   id: 'cmp-paper',
   type: 'compaction',
   details: {
    kind: RESEARCH_COMPACTION_KIND,
    version: RESEARCH_COMPACTION_VERSION,
    projectRevision: 5,
    workstreamId: 'paper',
    researchState: paperState,
   },
  },
  { id: 'ws-default', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'default' } },
 ];

 const runtimeSnapshot = {
  revision: 5,
  projectState: { revision: 5, state: defaultState, source: { entryId: 'cmp-default' } },
  workstreams: [
   { id: 'paper', label: 'paper', goal: 'Paper writing question', nextStep: 'Compile paper PDF', summary: 'Section 3 draft is ready', openQuestions: ['Move Table 1?'], nextExperiment: paperState.nextExperiment },
  ],
  evidence: [],
  transitions: [],
 };

 // Switching back to default at the same Project revision must NOT pick paper's compaction.
 const defaultSessionEv = collectResearchEvidence(branchEntries, 's1', 'u1', { workstreamId: 'default' });
 assert.equal(defaultSessionEv.previousCompactionEntryId, 'cmp-default');
 assert.equal(defaultSessionEv.previousState.researchQuestion, 'Default experiments question');
 const defaultMerged = mergeProjectRuntimeEvidence(defaultSessionEv, runtimeSnapshot, { workstreamId: 'default' });
 assert.equal(defaultMerged.previousState.researchQuestion, 'Default experiments question');

 // Even with no prior default compaction on the branch, default must never pick paper's compaction.
 const noDefaultBranch = branchEntries.filter((entry) => entry.id !== 'cmp-default');
 const emptyDefaultEv = collectResearchEvidence(noDefaultBranch, 's1', 'u1', { workstreamId: 'default' });
 assert.equal(emptyDefaultEv.previousState, undefined);
 assert.equal(emptyDefaultEv.previousCompactionEntryId, undefined);

 // Non-default workstream without session-local compaction uses its own stored memory from runtimeSnapshot.workstreams, never default's projectState.
 const freshPaperEv = collectResearchEvidence(
  [{ id: 'u2', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'paper' }] } }],
  's2',
  'u2',
  { workstreamId: 'paper' },
 );
 assert.equal(freshPaperEv.previousState, undefined);
 const mergedPaper = mergeProjectRuntimeEvidence(freshPaperEv, runtimeSnapshot, { workstreamId: 'paper' });
 assert.equal(mergedPaper.previousState.researchQuestion, 'Paper writing question');
 assert.equal(mergedPaper.previousState.currentClaim, 'Section 3 draft is ready');
 assert.deepEqual(mergedPaper.previousState.hypotheses, []);

 // buildResearchCompactionDetails stores workstreamId cleanly.
 const details = buildResearchCompactionDetails({
  state: paperState,
  evidence: mergedPaper,
  warnings: [],
  sessionId: 's2',
  reason: 'manual',
  tokensBefore: 1000,
  fileOps: {},
  policy: { version: 1, ordinal: 1 },
  projectRevision: 5,
  workstreamId: 'paper',
 });
 assert.equal(details.workstreamId, 'paper');
});

test('adopted object artifact pointer ({ name, path, origin }) is preserved in compaction evidence', () => {
 const adoptedArtifact = {
  name: 'eval_metrics',
  path: 'outputs/continuous_training/step1320/eval.json',
  kind: 'metrics',
  summary: 'Eval loss 1.82',
  origin: { branchName: 'continuous_training', branchId: 'br-ct', evidenceId: 'ct-step1320' },
 };
 const branchEntries = [
  {
   id: 'exp-1',
   type: 'custom',
   customType: 'research-experiment',
   data: {
    id: 'local-exp-1',
    question: 'Does step 1320 generalize?',
    hypothesis: 'Step 1320 improves eval',
    intervention: 'evaluate checkpoint',
    observation: 'Loss 1.82',
    validityJudgment: 'valid',
    conclusion: 'Improved',
    nextStep: 'Compare step 1500',
    artifacts: ['outputs/local/run.log', adoptedArtifact],
   },
  },
 ];

 const evidence = collectResearchEvidence(branchEntries, 's1', 'exp-1', { workstreamId: 'default' });
 assert.equal(evidence.experiments.length, 1);
 assert.equal(evidence.experiments[0].artifacts.length, 2);
 assert.equal(evidence.experiments[0].artifacts[0], 'outputs/local/run.log');
 assert.match(evidence.experiments[0].artifacts[1], /eval_metrics/);
 assert.match(evidence.experiments[0].artifacts[1], /outputs\/continuous_training\/step1320\/eval\.json/);
 assert.match(evidence.experiments[0].artifacts[1], /continuous_training\/ct-step1320/);

 const merged = mergeProjectRuntimeEvidence(evidence, {
  revision: 1,
  evidence: [
   {
    id: 'imported-ev-1',
    question: 'Imported step 1320',
    hypothesis: 'H1',
    intervention: 'Import',
    observation: 'Observed 1.82',
    validityJudgment: 'valid',
    conclusion: 'Adopted',
    nextStep: 'Verify',
    artifacts: [adoptedArtifact],
    origin: { branchName: 'continuous_training', evidenceId: 'ct-step1320' },
   },
  ],
  transitions: [],
 }, { workstreamId: 'default' });

 const imported = merged.experiments.find((item) => item.id === 'imported-ev-1');
 assert.ok(imported);
 assert.equal(imported.artifacts.length, 1);
 assert.match(imported.artifacts[0], /eval_metrics/);
 assert.match(imported.artifacts[0], /outputs\/continuous_training\/step1320\/eval\.json/);
 assert.match(imported.artifacts[0], /continuous_training\/ct-step1320/);
});

test('P1-3(a): default with no baseline does not receive paper preparation.previousSummary in compaction prompt', async (t) => {
 const root = await mkdtempAsync(join(tmpdir(), 'pi-compact-p1-3-'));
 t.after(() => rmAsync(root, { recursive: true, force: true }));
 const runtimeRoot = join(root, 'runtime');
 const cwd = join(root, 'project');
 await mkdirAsync(cwd);
 const priorRuntimeDir = process.env.RESEARCH_PI_RUNTIME_DIR;
 process.env.RESEARCH_PI_RUNTIME_DIR = runtimeRoot;
 t.after(() => {
  if (priorRuntimeDir === undefined) delete process.env.RESEARCH_PI_RUNTIME_DIR;
  else process.env.RESEARCH_PI_RUNTIME_DIR = priorRuntimeDir;
 });

 const { initializeResearchRuntime } = await import('../.pi/lib/research-runtime.mjs');
 await initializeResearchRuntime(cwd, { sessionId: 'leader-p1-3' }, { runtimeRoot });

 const handlers = new Map();
 researchCompaction({
  on(name, handler) { handlers.set(name, handler); },
  registerCommand() {},
 });

 const prompts = [];
 const validCompactionResponse = {
  projectBrief: { overview: 'Overview', finalGoal: 'Goal', overallApproach: 'Approach', userPriorities: [], previousPhases: [] },
  researchQuestion: 'Default question',
  currentClaim: 'Default claim',
  hypotheses: [],
  observations: [],
  decisions: [],
  unresolvedConfounders: [],
  openQuestions: [],
  nextExperiment: { question: 'Next', intervention: 'echo ok', distinguishingOutcomes: [], validityChecks: [] },
  criticalContext: [],
 };
 const ctx = {
  cwd,
  model,
  hasUI: false,
  ui: { notify() {} },
  sessionManager: { getSessionId: () => 'leader-p1-3' },
  modelRegistry: {
   async complete(_model, req) {
    prompts.push(req.messages[0].content[0].text);
    return {
     stopReason: 'stop',
     usage: { input: 10, output: 10, totalTokens: 20 },
     content: [{ type: 'toolCall', name: 'submit_research_state', arguments: validCompactionResponse }],
    };
   },
  },
 };

 const branchEntries = [
  { id: 'u1', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'start' }] } },
  { id: 'ws-paper', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'paper' } },
  {
   id: 'cmp-paper-legacy',
   type: 'compaction',
   summary: 'PAPER SECRET SUMMARY',
   details: {
    kind: RESEARCH_COMPACTION_KIND,
    version: RESEARCH_COMPACTION_VERSION,
    workstreamId: 'paper',
    researchState: { researchQuestion: 'Paper question', currentClaim: 'Paper claim' },
   },
  },
  { id: 'ws-default', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'default' } },
  { id: 'u2', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'default work' }] } },
 ];

 await handlers.get('session_before_compact')({
  branchEntries,
  customInstructions: '',
  reason: 'manual',
  signal: new AbortController().signal,
  preparation: {
   previousSummary: 'PAPER SECRET SUMMARY',
   firstKeptEntryId: 'u2',
   tokensBefore: 5000,
   messagesToSummarize: [{ role: 'user', content: [{ type: 'text', text: 'default work' }] }],
   turnPrefixMessages: [],
   settings: { keepRecentTokens: 1000 },
   fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  },
 }, ctx);

 assert.equal(prompts.length, 1);
 assert.doesNotMatch(prompts[0], /PAPER SECRET SUMMARY/);

 // Also when the latest compaction in branchEntries is a legacy Pi compaction after ws-paper (without details.workstreamId).
 const legacyPaperBranch = [
  { id: 'u1', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'start' }] } },
  { id: 'ws-paper', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'paper' } },
  { id: 'cmp-paper-raw', type: 'compaction', summary: 'PAPER LEGACY RAW SUMMARY' },
  { id: 'ws-default', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'default' } },
  { id: 'u2', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'default work' }] } },
 ];
 await handlers.get('session_before_compact')({
  branchEntries: legacyPaperBranch,
  customInstructions: '',
  reason: 'manual',
  signal: new AbortController().signal,
  preparation: {
   previousSummary: 'PAPER LEGACY RAW SUMMARY',
   firstKeptEntryId: 'u2',
   tokensBefore: 5000,
   messagesToSummarize: [{ role: 'user', content: [{ type: 'text', text: 'default work' }] }],
   turnPrefixMessages: [],
   settings: { keepRecentTokens: 1000 },
   fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  },
 }, ctx);
 assert.equal(prompts.length, 2);
 assert.doesNotMatch(prompts[1], /PAPER LEGACY RAW SUMMARY/);

 // Same-workstream legacy Pi compaction without researchState still provides legacyPreviousSummary.
 const legacyDefaultBranch = [
  { id: 'u1', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'start' }] } },
  { id: 'cmp-default-raw', type: 'compaction', summary: 'DEFAULT LEGACY SUMMARY' },
  { id: 'u2', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'default work' }] } },
 ];
 await handlers.get('session_before_compact')({
  branchEntries: legacyDefaultBranch,
  customInstructions: '',
  reason: 'manual',
  signal: new AbortController().signal,
  preparation: {
   previousSummary: 'DEFAULT LEGACY SUMMARY',
   firstKeptEntryId: 'u2',
   tokensBefore: 5000,
   messagesToSummarize: [{ role: 'user', content: [{ type: 'text', text: 'default work' }] }],
   turnPrefixMessages: [],
   settings: { keepRecentTokens: 1000 },
   fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  },
 }, ctx);
 assert.equal(prompts.length, 3);
 assert.match(prompts[2], /DEFAULT LEGACY SUMMARY/);
});

test('P1-3(b): legacy compaction without details.workstreamId after a paper switch entry is attributed to paper, not default', () => {
 const paperState = {
  projectBrief: { overview: 'Paper', finalGoal: 'Submit', overallApproach: 'Write', userPriorities: [], previousPhases: [] },
  researchQuestion: 'Legacy paper question',
  currentClaim: 'Legacy paper claim',
  hypotheses: [],
  observations: [],
  decisions: [],
  unresolvedConfounders: [],
  openQuestions: [],
  nextExperiment: { question: 'Build PDF', intervention: 'make pdf', distinguishingOutcomes: [], validityChecks: [] },
  criticalContext: [],
 };
 const branchEntries = [
  { id: 'u1', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'start' }] } },
  { id: 'ws-paper', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'paper' } },
  {
   id: 'cmp-legacy-paper',
   type: 'compaction',
   timestamp: '2026-11-27T10:00:00.000Z',
   details: {
    kind: RESEARCH_COMPACTION_KIND,
    version: RESEARCH_COMPACTION_VERSION,
    projectRevision: 2,
    researchState: paperState,
   },
  },
  { id: 'ws-default', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'default' } },
 ];

 const defaultEv = collectResearchEvidence(branchEntries, 's1', 'u1', { workstreamId: 'default' });
 assert.equal(defaultEv.previousState, undefined);
 assert.equal(defaultEv.previousCompactionEntryId, undefined);
 assert.equal(defaultEv.latestCompactionWorkstreamId, 'paper');

 const paperEv = collectResearchEvidence(branchEntries, 's1', 'u1', { workstreamId: 'paper' });
 assert.equal(paperEv.previousCompactionEntryId, 'cmp-legacy-paper');
 assert.equal(paperEv.previousState.researchQuestion, 'Legacy paper question');
});

test('P1-3(c): A->B->A prefers B newer ledger workstream memory over A older local compaction while preserving same-session sequential compactions', () => {
 const oldPaperState = {
  projectBrief: { overview: 'Paper', finalGoal: 'Submit', overallApproach: 'Write', userPriorities: [], previousPhases: [] },
  researchQuestion: 'Old A paper goal',
  currentClaim: 'Old A paper claim',
  hypotheses: [{ id: 'H-paper', statement: 'Keep full hypothesis when same compaction', status: 'active', predictions: [], rationale: '', evidenceRefs: [] }],
  observations: [],
  decisions: [],
  unresolvedConfounders: [],
  openQuestions: [],
  nextExperiment: { question: 'Old A step', intervention: 'echo old', distinguishingOutcomes: [], validityChecks: [] },
  criticalContext: [],
 };
 const branchEntries = [
  { id: 'u1', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'paper' }] } },
  { id: 'ws-paper', type: 'custom', customType: WORKSTREAM_ENTRY_KIND, data: { workstreamId: 'paper' } },
  {
   id: 'cmp-a-paper',
   type: 'compaction',
   timestamp: '2026-11-27T10:00:00.000Z',
   details: {
    kind: RESEARCH_COMPACTION_KIND,
    version: RESEARCH_COMPACTION_VERSION,
    generatedAt: '2026-11-27T10:00:00.000Z',
    sessionId: 'session-a',
    projectRevision: 4,
    workstreamId: 'paper',
    researchState: oldPaperState,
   },
  },
 ];

 const evFromA = collectResearchEvidence(branchEntries, 'session-a', 'u1', { workstreamId: 'paper' });
 assert.equal(evFromA.previousCompactionTimestamp, '2026-11-27T10:00:00.000Z');
 assert.equal(evFromA.previousCompactionSessionId, 'session-a');

 const mergedWithNewerB = mergeProjectRuntimeEvidence(evFromA, {
  revision: 4,
  projectState: { revision: 4, state: { projectBrief: oldPaperState.projectBrief } },
  workstreams: [
   {
    id: 'paper',
    goal: 'New B paper goal',
    nextStep: 'Check B figures',
    summary: 'B updated section 4 in ledger',
    openQuestions: ['Should B add Table 2?'],
    updatedAt: '2026-11-27T11:00:00.000Z',
    sessionId: 'session-b',
    source: { sessionId: 'session-b', entryId: 'cmp-b-paper', generatedAt: '2026-11-27T11:00:00.000Z', basedOnRevision: 4 },
   },
  ],
  evidence: [],
  transitions: [],
 }, { workstreamId: 'paper' });
 assert.equal(mergedWithNewerB.previousState.researchQuestion, 'New B paper goal');
 assert.equal(mergedWithNewerB.previousState.currentClaim, 'B updated section 4 in ledger');
 assert.deepEqual(mergedWithNewerB.previousState.openQuestions, ['Should B add Table 2?']);

 // Same session A compacting again (ledger updatedAt is slightly later from committing cmp-a-paper itself) keeps full local state.
 const evSameSession = collectResearchEvidence(branchEntries, 'session-a', 'u1', { workstreamId: 'paper' });
 const mergedSameSession = mergeProjectRuntimeEvidence(evSameSession, {
  revision: 4,
  workstreams: [
   {
    id: 'paper',
    goal: 'Old A paper goal',
    summary: 'Old A paper claim',
    updatedAt: '2026-11-27T10:00:00.150Z',
    sessionId: 'session-a',
    source: { sessionId: 'session-a', entryId: 'cmp-a-paper', generatedAt: '2026-11-27T10:00:00.000Z', basedOnRevision: 4 },
   },
  ],
  evidence: [],
  transitions: [],
 }, { workstreamId: 'paper' });
 assert.equal(mergedSameSession.previousState.researchQuestion, 'Old A paper goal');
 assert.equal(mergedSameSession.previousState.hypotheses.length, 1);
});
