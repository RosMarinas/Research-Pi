import {unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {publishNativeRecord} from './native-runtime-record.mjs';
import {createResearchSessionRuntime} from './native-runtime-factory.mjs';
import {createNativeRuntimeHost} from './native-runtime-host.mjs';
import {disposeAllSubagentRegistries} from './subagent-registry.mjs';
import {disposeAllRunSupervisors} from './run-supervisor.mjs';
process.umask(0o077);
let runtime, host, started = false;
try {
 let input='';for await(const data of process.stdin)input+=data;
 const options=JSON.parse(input);process.env.RESEARCH_PI_WEB_SOCKET=options.bridgeSocket;
 runtime=await createResearchSessionRuntime(options);
 host=await createNativeRuntimeHost({...options,runtime,suspendUnobserved:true,onShutdown:async()=>{
  await unlink(join(options.directory,'access.json')).catch(e=>{if(e?.code!=='ENOENT')throw e});
  if(started)process.exit(0);
 }});
 await publishNativeRecord(join(options.directory,'access.json'),{kind:'native-runtime',pid:process.pid,cwd:options.cwd,instance:options.instance,terminalSocket:options.terminalSocket,bridgeSocket:options.bridgeSocket,directory:options.directory});
 started=true;
 process.once('SIGTERM',()=>void host.close());process.once('SIGINT',()=>void host.close());
}catch(error){console.error('Native Runtime: '+error.message);if(host){await host.close().catch(()=>{});}else{await runtime?.dispose?.().catch(()=>{});await disposeAllSubagentRegistries().catch(()=>{});await disposeAllRunSupervisors().catch(()=>{});}process.exit(1)}
