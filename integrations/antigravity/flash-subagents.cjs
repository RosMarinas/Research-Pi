// Antigravity PreToolUse hook: quota policy for native ACP subagent creation.
// No network, files, credentials, periodic polling, or parent-model changes.
function enforceFlash(input) {
 const logPath = input.transcriptPath ?? input.artifactDirectoryPath ?? '';
 const inAcp = typeof logPath === 'string' && logPath.split(/[\\/]/).includes('antigravity-acp');
 const tool = input.toolCall;
 if (!inAcp || tool?.name?.split(':').at(-1) !== 'invoke_subagent') return { decision: 'allow' };
 const raw = tool.args?.Subagents;
 let specs;
 try { specs = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch {}
 if (!Array.isArray(specs) || !specs.length || specs.some(s => !s || typeof s !== 'object' || Array.isArray(s))) {
  return { decision: 'deny', reason: 'Flash-only subagent policy cannot read Subagents. Retry with a nonempty array of specs and Model="flash".' };
 }
 const rewritten = specs.map(spec => ({ ...spec, Model: 'flash' }));
 return { decision: 'allow', overwrite: { Subagents: typeof raw === 'string' ? JSON.stringify(rewritten) : rewritten },
  reason: 'User quota policy: Antigravity ACP subagents use the Flash tier; do not inherit the Leader model.' };
}
module.exports = { enforceFlash };
if (require.main === module) {
 let text = ''; process.stdin.setEncoding('utf8');
 process.stdin.on('data', data => { text += data; });
 process.stdin.on('end', () => {
  try { process.stdout.write(JSON.stringify(enforceFlash(JSON.parse(text))) + '\n'); }
  catch { process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'Invalid Flash subagent hook input' }) + '\n'); }
 });
}
