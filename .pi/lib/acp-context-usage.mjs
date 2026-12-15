import { estimateTokens, shouldCompact } from '@earendil-works/pi-coding-agent';

const messageTokenCache = new WeakMap();
const sessionEstimateCache = new WeakMap();

function estimateMessageTokensCached(message) {
 if (message && typeof message === 'object') {
  const cached = messageTokenCache.get(message);
  if (cached !== undefined) return cached;
  const tokens = estimateTokens(message);
  messageTokenCache.set(message, tokens);
  return tokens;
 }
 return estimateTokens(message);
}

// ACP prompt usage is accounting across internal calls, not window occupancy.
// No server occupancy metric is currently exposed by the installed provider.
export function estimateAcpContext(session) {
 if (session.model?.provider !== 'antigravity-acp' || typeof session.sessionManager?.buildSessionProjection !== 'function') return undefined;
 const sm = session.sessionManager;
 const canMemoize = typeof sm.getLeafId === 'function';
 const leafId = canMemoize ? sm.getLeafId() : undefined;
 const sessionId = canMemoize && typeof sm.getSessionId === 'function' ? sm.getSessionId() : undefined;
 const modelId = session.model?.id;
 if (canMemoize) {
  const cached = sessionEstimateCache.get(session);
  if (cached && cached.sm === sm && cached.leafId === leafId && cached.sessionId === sessionId && cached.modelId === modelId) {
   return cached.tokens;
  }
 }
 const tokens = sm.buildSessionProjection().messages.reduce((sum, message) => sum + estimateMessageTokensCached(message), 0);
 if (canMemoize) {
  sessionEstimateCache.set(session, { sm, leafId, sessionId, modelId, tokens });
 }
 return tokens;
}

export function acpContextUsage(session) {
 const tokens = estimateAcpContext(session);
 if (tokens === undefined) return undefined;
 const contextWindow = session.model?.contextWindow ?? 0;
 return { tokens, contextWindow, percent: contextWindow > 0 ? 100 * tokens / contextWindow : null,
  estimated: true, source: 'estimated', scope: 'retained-pi-transcript' };
}

const installed = new WeakSet();
export function installAcpContextUsage(session) {
 if (installed.has(session) || typeof session.getContextUsage !== 'function') return;
 installed.add(session);
 const original = session.getContextUsage.bind(session);
 session.getContextUsage = () => acpContextUsage(session) ?? original();
 // Pi 1.2's pre-request and post-response checks bypass getContextUsage().
 // Adapt these entry points without changing stored usage, session history,
 // or node_modules. Gate before compaction_start, so no cancel/retry UI cycle.
 const hooks = ['_exceedsCompactionThreshold', '_runAutoCompaction', '_runDefaultCompaction'];
 if (hooks.some(name => typeof session[name] !== 'function') ||
     typeof session.sessionManager?.buildSessionProjection !== 'function' ||
     typeof session.settingsManager?.getCompactionSettings !== 'function') return;
 const exceeds = session._exceedsCompactionThreshold.bind(session);
 const overThreshold = () => {
  const usage = session.getContextUsage();
  return usage?.tokens != null && usage.contextWindow > 0 && shouldCompact(usage.tokens, usage.contextWindow, session.settingsManager.getCompactionSettings(session.model));
 };
 session._exceedsCompactionThreshold = (model, projection) => session.model?.provider === 'antigravity-acp'
  ? overThreshold() : exceeds(model, projection);
 const auto = session._runAutoCompaction.bind(session);
 session._runAutoCompaction = async (reason, willRetry) => {
  if (session.model?.provider === 'antigravity-acp' && !willRetry && !overThreshold()) return false;
  return auto(reason, willRetry);
 };
 const summarize = session._runDefaultCompaction.bind(session);
 session._runDefaultCompaction = (preparation, ...args) => {
  const usage = acpContextUsage(session);
  if (usage) preparation.tokensBefore = usage.tokens;
  return summarize(preparation, ...args);
 };
}
