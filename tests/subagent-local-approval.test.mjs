import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import boundary from '../.pi/extensions/project-boundary.ts';
import {registerHostCapabilityRequestAdapter} from '../.pi/lib/research-runtime-adapters.mjs';

for (const attached of [true, false]) for (const approve of [true, false]) {
 test(`capability approval attached=${attached} approve=${approve}`, async () => {
  const root=await mkdtemp(join(tmpdir(),'pi-local-approval-')), cwd=join(root,'project');
  await mkdir(cwd);const outside=join(root,'evidence.txt');await writeFile(outside,'local approval evidence');
  const env={PI_RESEARCH_CAPABILITY_DIR:join(root,'caps'),RESEARCH_PI_FULL_ACCESS:'0',RESEARCH_PI_INITIAL_SESSION_MODE:'project'};
  const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  const handlers={},tools={};let local=0,owner=0;
  try {
   registerHostCapabilityRequestAdapter({preferLocalUi:()=>attached, request:async()=>{owner++;return {status:'denied'}}});
   boundary({registerTool(tool){tools[tool.name]=tool},registerCommand(){},on(name,handler){handlers[name]=handler}});
   const ctx={cwd,hasUI:true,sessionManager:{getSessionId:()=> 'local-approval-test',getBranch:()=>[]},ui:{theme:{fg:(_c,t)=>t},setStatus(){},notify(){},select:async()=>{local++;return approve?'Approve once':'Deny'}}};
   await handlers.session_start({},ctx);
   const result=await tools.host_capability.execute('read-evidence',{action:'read',path:outside},undefined,undefined,ctx);
   assert.equal(local,attached?1:0);assert.equal(owner,attached?0:1);
   if(attached&&approve) assert.match(JSON.stringify(result.content),/local approval evidence/);
   else assert.doesNotMatch(JSON.stringify(result.content),/local approval evidence/);
  } finally {
   registerHostCapabilityRequestAdapter(undefined);await handlers.session_shutdown?.();
   for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v}
   await rm(root,{recursive:true,force:true});
  }
 });
}
