import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { nativeInvocation, nativeWindowsMode, probeWindowsPowerShell, psLiteral, POWERSHELL_PREAMBLE } from '../.pi/lib/windows-native.mjs';
import { resolveSystemRuntimePolicy } from '../.pi/lib/security-policy.mjs';

test('Windows runtime discovery resolves executable and npm package directories', async t => {
 const root = mkdtempSync(join(tmpdir(), 'pi-runtime-roots-'));
 t.after(() => rmSync(root, {recursive:true, force:true}));
 const scope = join(root, 'node_modules', '@openai');
 const pkg = join(scope, 'codex');
 mkdirSync(join(pkg, 'bin'), {recursive:true});
 writeFileSync(join(pkg, 'package.json'), '{}');
 writeFileSync(join(pkg, 'bin', 'codex.js'), '');
 const shim = join(root, 'codex.cmd');
 writeFileSync(shim, 'node.exe "%dp0%/node_modules/@openai/codex/bin/codex.js" %*');
 const policy = await resolveSystemRuntimePolicy({
  platform: 'win32', environment: {}, homeDirectory: root,
  execFile: async (_command, [name]) => ({stdout: name === 'codex' ? shim : ''}),
 });
 assert.ok(policy.readRoots.includes(pkg));
 assert.ok(policy.readRoots.includes(scope));
 assert.ok(!policy.readRoots.includes(root));
});

test('npm Windows shim invokes Node with literal argv, never cmd interpolation', () => {
 const root = mkdtempSync(join(tmpdir(), 'pi-native-shim-'));
 try {
  mkdirSync(join(root,'node_modules/tool/bin'), {recursive:true});
  const entry=join(root,'node_modules/tool/bin/cli.js');writeFileSync(entry,'console.log(JSON.stringify(process.argv.slice(2)))');
  const shim=join(root,'tool.cmd');writeFileSync(shim,'@echo off\nnode.exe "%dp0%\\node_modules\\tool\\bin\\cli.js" %*');
  const args=['', 'a"b', '中文 path', '& echo injected', "$env:HOME", "O'Brien"];
  const call=nativeInvocation(shim,args,'win32');
  assert.equal(call.executable,process.execPath);
  const r=spawnSync(call.executable,call.args,{encoding:'utf8'});assert.equal(r.status,0);assert.deepEqual(JSON.parse(r.stdout),args);
  writeFileSync(shim,'cmd.exe /c something');assert.throws(()=>nativeInvocation(shim,[],'win32'),/native executable/);
 } finally {rmSync(root,{recursive:true,force:true});}
});
test('native executables retain argument arrays',()=>{
 const args=['--config','x="with spaces"'];assert.deepEqual(nativeInvocation('codex.exe',args,'win32'),{executable:'codex.exe',args});
});
test('PowerShell literals escape apostrophes without expanding metacharacters',()=>{
 assert.equal(psLiteral("C:\\用户\\O'Brien $x"),"'C:\\用户\\O''Brien $x'");
 assert.match(POWERSHELL_PREAMBLE,/PSNativeCommandUseErrorActionPreference = \$true/);
});
test('native preview rejects unsupported resident modes without rejecting prompt text',()=>{
 for(const argv of [['web','start'],['native-runtime','start'],['--web'],['--resident-runtime']]) assert.throws(()=>nativeWindowsMode(argv),/foreground/);
 assert.deepEqual(nativeWindowsMode(['--print','web']),['--print','web']);
 assert.deepEqual(nativeWindowsMode(['--','--web']),['--','--web']);
});

test('PowerShell preflight checks the executable selected by Core and reports how to upgrade', async () => {
 const shell = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
 const resolveShell = () => ({shell});
 const report = (version, edition = 'Core') => async exe => {
  assert.equal(exe, shell);
  return {stdout:JSON.stringify({version, edition, path:shell})};
 };
 for (const version of ['7.6.0', '7.10.1'])
  assert.equal((await probeWindowsPowerShell(resolveShell, report(version))).exe, shell);
 for (const version of ['5.1.19041.1', '7.5.3', '7.6.0-preview.1'])
  await assert.rejects(probeWindowsPowerShell(resolveShell, report(version)), /winget install/);
 await assert.rejects(probeWindowsPowerShell(resolveShell, report('7.6.0','Desktop')), /Desktop/);
 await assert.rejects(probeWindowsPowerShell(() => ({shell:'powershell.exe'}), () => assert.fail('legacy shell executed')), /legacy Windows PowerShell/);
 await assert.rejects(probeWindowsPowerShell(() => {throw Error('pwsh missing')}), /pwsh missing.*winget install/);
});
