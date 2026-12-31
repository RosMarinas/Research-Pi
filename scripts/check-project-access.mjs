// node scripts/check-project-access.mjs — uses only disposable projects and offline models.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";

const base = realpathSync(mkdtempSync(join(tmpdir(), "rp-sharing-")));
const state = join(base, "state");
const paths = { harnessRoot: process.cwd(), stateRoot: state, memoryDir: join(state, "memory"), agentDir: join(state, "agent") };
const sessions = join(state, "sessions");
for (const dir of [paths.memoryDir, paths.agentDir, sessions]) mkdirSync(dir, { recursive: true });
for (const key of Object.keys(process.env)) if (key.startsWith("RESEARCH_PI_")) delete process.env[key];
Object.assign(process.env, { RESEARCH_PI_DEV_MODE: "0", RESEARCH_PI_STATE_DIR: state, RESEARCH_PI_DISABLE_AUTO_TWIN: "1",
	RESEARCH_PI_CONFIG_DIR: join(base,"config"), PI_CODING_AGENT_DIR: paths.agentDir, PI_OFFLINE: "1", RESEARCH_PI_FULL_ACCESS: "1" });
const { initializeResearchRuntime, appendRuntimeEvent, readRuntimeSnapshot, claimRuntimeActorAttachment,
	RESEARCH_LEADER_ACTOR_ID } = await import("../.pi/lib/research-runtime.mjs");
const { companionRoot, readPendingSignals } = await import("../.pi/lib/companion-twin.mjs");
const { ensurePeerServerToken, setHubToken, setPeerToken } = await import("../.pi/lib/companion-federation.mjs");
const { setProjectScopeMode, setFederationConfig, upsertPeerConfig } = await import("../.pi/lib/companion-settings.mjs");
const { projectDirectory, requestProjectAccess, selectProject, leaderIdentity, durationOptions, handleProjectPeer } = await import("../.pi/lib/project-access.mjs");
const { projectAccessReport, revokeProjectGrant, issueTicket, consumeTicket } = await import("../.pi/lib/project-access-store.mjs");
const { suggestProjects, recordProjectTransfer } = await import("../.pi/lib/project-transfer.mjs");
const root = companionRoot(paths);
const session = randomUUID();
const peer = process.argv.includes("--peer");
const who = peer ? "west" : "east";
const targetNode = peer ? "east" : "west";
setFederationConfig(root, { role: peer ? "spoke" : "hub", nodeId: who });
const project = async (name, mode = "full") => {
	const cwd = join(base, name);
	execFileSync("git", ["init", "-q", cwd]);
	const rt = await initializeResearchRuntime(cwd, { sessionId: session }, { name: "desk" });
	setProjectScopeMode(root, cwd, mode, { domains: ["temperature"] });
	await appendRuntimeEvent(rt,"project.state.committed",{ state: { researchQuestion: who + " private research" } });
	await appendRuntimeEvent(rt,"evidence.recorded",{ id: "trial", question: "trial", conclusion: who + " conclusion",
		metrics: { measure: 42 }, validityJudgment: "valid", evidenceMode: "controlled" });
	await appendRuntimeEvent(rt,"evidence.recorded",{ id: "invalid", question: "trial2", validityJudgment: "invalid" });
	mkdirSync(join(cwd,"notes"));
	writeFileSync(join(cwd,"notes","delta.txt"), who + " observation\npassword=nonpublic\n");
	writeFileSync(join(cwd,".env"), "private=protected");
	symlinkSync(join(cwd, ".env"), join(cwd,"notes","alias"));
	symlinkSync(cwd,join(cwd,"notes","loop"));
	return rt;
};
function history(rt, analysis) {
	const id = randomUUID(), timestamp = new Date().toISOString();
	const binding = { projectKey: rt.projectKey, branchId: rt.branchId, workspaceKey: rt.workspaceKey, generation: 0 };
	const entries = [
		{ type: "session", id, timestamp, version: 3, cwd: rt.workspaceRoot },
		{ type: "custom", customType: "research-runtime-branch", data: binding },
		{ type: "custom", customType: "research-runtime-session-policy", data: { policy: analysis ? "analysis" : "project" } },
		{ type: "message", message: { role: "user", content: "sample thermometry " + (analysis ? "analysis-only" : who) } },
		{ type: "message", message: { role: "toolResult", content: "private-tool-output" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "not-exported" }, { type: "text", text: "answer" }] } },
	];
	writeFileSync(join(sessions, id + ".jsonl"), entries.map((entry,i) =>
		JSON.stringify(i ? { id:"item"+i, parentId:i>1 ? "item"+(i-1) : null, timestamp, ...entry } : entry)).join("\n") + "\n");
	return id;
}
const a = await project("origin-" + randomUUID().slice(0,8));
const b = await project("same-name");
const sid = history(b, false);
history(b, true);
await project("hidden", "excluded");
let decision = "once";
let approvals = [];
const ctx = { cwd:a.workspaceRoot, hasUI:true, sessionManager:{ getSessionId:()=>session, getBranch:()=>[] },
	ui:{ select: async (title,choices) => {
		approvals.push({title,choices});
		const value = durationOptions[decision];
		assert.ok(choices.includes(value));
		return value;
	} } };
const request = (op, params = {}, options) => requestProjectAccess(paths, ctx, { op, project: who + ":same-name", reason:"compare protocols", ...params }, options);
const report = () => projectAccessReport(paths);
async function checkLocal() {
	const { source } = await leaderIdentity(paths,ctx);
	const memoryExtension = (await import("../.pi/extensions/research-memory.ts")).default;
	const registry = new Map();
	memoryExtension({ registerTool:t=>registry.set(t.name,t), registerCommand:()=>{} });
	await assert.rejects(registry.get("research_memory_search").execute("probe",{scope:"all_projects",query:"sample"},null,null,ctx), /project_inspect/);
	await assert.rejects(registry.get("research_memory_read").execute("probe",{projectKey:b.projectKey},null,null,ctx), /project_inspect/);
	const { projects } = await projectDirectory(paths);
	assert.equal(projects.length,2);
	assert.doesNotMatch(JSON.stringify(projects),/private research|conclusion|hidden|workspaceRoot/);
	assert.equal(suggestProjects(paths, source)[0].label, "east:same-name/desk");
	const linked = suggestProjects(paths, { ...source, domains: [] }, { projects: projects.map(p => ({...p, domains:[]})),
		notes: [{ path:"notes/transfer.md", projects:[source.projectKey, b.projectKey], status:"refuted" }] });
	assert.match(linked[0].reasons[0],/refuted/);
	decision="deny";
	await assert.rejects(request("state"), /not approved/);
	assert.equal(report().events[0].status, "denied");
	await assert.rejects(requestProjectAccess(paths,{...ctx,hasUI:false},{op:"state",project:"same-name",reason:"no UI"}),/not approved/);
	const analysis = { ...ctx, sessionManager:{...ctx.sessionManager, getBranch:()=>[{type:"custom",customType:"research-runtime-session-policy",data:{policy:"analysis"}}]} };
	await assert.rejects(leaderIdentity(paths,analysis),/attached project Leader/);
	decision="once";
	const n = approvals.length;
	assert.equal((await request("state")).projectView.state.researchQuestion, "east private research");
	assert.doesNotMatch(JSON.stringify(await request("state")),/east conclusion/);
	assert.equal(approvals.length,n+2);
	assert.equal(report().grants.length,0);
	decision="project";
	const proof = await request("recent_evidence");
	assert.equal(proof.evidence.find(e=>e.id==="trial").metrics.measure,42);
	decision="deny";
	await request("recent_evidence");
	await assert.rejects(request("read_file",{path:"notes/delta.txt"}),/not approved/);
	await assert.rejects(request("consult",{question:"test"}),/not approved/);
	await assert.rejects(request("propose",{title:"Proposal",proposal:"test"}),/not approved/);
	assert.equal((await readRuntimeSnapshot(b)).messages.length,0);
	assert.equal(revokeProjectGrant(paths,report().grants[0].id),true);
	await assert.rejects(request("recent_evidence"),/not approved/);
	console.log("PASS metadata only, role, denial, headless, once, durable grant, independent purposes, revoke");
	decision="session";
	await request("list_dir",{path:"notes"});
	decision="deny";
	const file = await request("read_file",{path:"notes/delta.txt"});
	assert.match(file.content,/east observation/);
	assert.doesNotMatch(file.content,/nonpublic/);
	assert.equal((await request("search_text",{query:"protected",path:"notes"})).hits.length,0);
	await assert.rejects(request("read_file",{path:"notes/alias"}),/restricted/);
	await assert.rejects(request("read_file",{path:"notes/../.env"}),/relative/);
	await assert.rejects(request("read_file",{path:"other/file"}),/not approved/);
	decision="session";
	const hits=(await request("memory_search",{query:"thermometry"})).hits;
	assert.equal(hits.length,1);
	assert.equal(hits[0].sessionId,sid);
	assert.match((await request("memory_read",hits[0])).entry.text,/sample thermometry/);
	await assert.rejects(request("memory_read",{...hits[0],entryId:"item5"}),/memory_search hit/);
	assert.equal((await request("sessions")).sessions.length,1);
	decision="deny";
	await assert.rejects(request("session_read",{sessionId:sid}),/not approved/);
	assert.ok(!approvals.at(-1).choices.includes(durationOptions.project));
	decision="session";
	const first=await request("session_read",{sessionId:sid,limit:1});
	const last=await request("session_read",{sessionId:sid,cursor:first.next});
	assert.equal(last.entries[0].text,"answer");
	assert.doesNotMatch(JSON.stringify([first,last]),/private-tool-output|not-exported|analysis-only/);
	console.log("PASS file subtree, denied symlinks, redaction, scoped memory hits, separate transcript approval and pagination");
	decision="once";
	let calls=0;
	const consult=await request("consult",{question:"How was it measured?"},{complete:async ({input})=>{
		if (++calls===1) return {text:JSON.stringify({action:"inspect",reads:[{op:"read_file",path:"notes/delta.txt"}]})};
		assert.match(input,/east observation/);
		return {text:JSON.stringify({action:"answer",answer:"test summary",citedFiles:["notes/delta.txt"],status:"partial"})};
	}});
	assert.equal(consult.stepsUsed,2);
	assert.equal(consult.type,"shadow_leader");
	const receipt=await request("propose",{title:"Proposal",proposal:"test note"});
	const replyCtx = { ...ctx, cwd:b.workspaceRoot };
	const reply={op:"propose",title:"Reply",proposal:"check local evidence",replyTo:receipt.messageId,reason:"answer comparison",project:source.ref};
	decision="deny";
	await assert.rejects(requestProjectAccess(paths,replyCtx,reply),/not approved/);
	decision="once";
	await requestProjectAccess(paths,replyCtx,reply);
	assert.ok((await readRuntimeSnapshot(a)).messages.some(m=>m.metadata.replyTo===receipt.messageId));
	assert.equal((await readRuntimeSnapshot(b)).messages.filter(m=>m.metadata.kind==="cross_project_proposal").length,1);
	const input={accessId:proof.accessId,reference:proof.evidence.find(e=>e.id==="trial").originalRef,
		hypothesis:"transfer estimator",boundary:"different sensor",outcome:"failure",localEvidenceId:"trial"};
	await assert.rejects(recordProjectTransfer(paths,ctx,{...input,localEvidenceId:"invalid"}),/valid local/);
	await assert.rejects(recordProjectTransfer(paths,ctx,{...input,reference:"fabricated"}),/exact source/);
	await recordProjectTransfer(paths,ctx,input);
	assert.ok((await recordProjectTransfer(paths,ctx,input)).duplicate);
	assert.equal(report().transfers.length,1);
	assert.match(JSON.stringify(suggestProjects(paths,source)),/failure/);
	assert.match(JSON.stringify(readPendingSignals(root)),/transfer_outcome/);
	const { buildLeaderAmbientRecall } = await import("../.pi/lib/companion-recall.mjs");
	delete process.env.RESEARCH_PI_DISABLE_AUTO_TWIN;
	const recall=await buildLeaderAmbientRecall(paths,{runtime:a,cwd:a.workspaceRoot,projectKey:a.projectKey});
	process.env.RESEARCH_PI_DISABLE_AUTO_TWIN="1";
	assert.match(recall,/latest transfer failure/);
	assert.doesNotMatch(recall,/east private research|east conclusion/);
	console.log("PASS shadow consultation with offline model, real disposable mailbox, evidence-linked feedback, dedup and recommendations");
	setProjectScopeMode(root,b.workspaceRoot,"excluded");
	await assert.rejects(request("read_file",{path:"notes/delta.txt"}),/unavailable/);
	setProjectScopeMode(root,b.workspaceRoot,"full");
	const fake={target:{nodeId:"other"},scope:"once"};
	const ticket=issueTicket(paths,fake);
	assert.throws(()=>consumeTicket(paths,ticket,"wrong"));
	consumeTicket(paths,ticket,"other");
	assert.throws(()=>consumeTicket(paths,ticket,"other"));
	await assert.rejects(handleProjectPeer(paths,{action:"run",fromNode:"unknown"}),/Unknown/);
	const oldGrant=report().grants.find(g=>g.kind==="files");
	const next=randomUUID();
	assert.equal((await claimRuntimeActorAttachment(a,RESEARCH_LEADER_ACTOR_ID,{sessionId:next},{force:true})).status,"attached");
	const oldSession=ctx.sessionManager;
	await assert.rejects(leaderIdentity(paths,ctx),/attached/);
	ctx.sessionManager={getSessionId:()=>next,getBranch:()=>[]};
	decision="deny";
	await assert.rejects(request("read_file",{path:"notes/delta.txt"}),/not approved/);
	assert.ok(oldGrant.session===session);
	ctx.sessionManager=oldSession;
	console.log("PASS target exclusion, session isolation after handoff, ticket audience and replay protection");
}
if (!peer && !process.argv.includes("--paired")) {
	try { await checkLocal(); } finally { rmSync(base,{recursive:true,force:true}); }
}

async function launch(port = 0) {
	const server = spawn(process.execPath, ["web/server.mjs", "--port", String(port)], { stdio: ["ignore","pipe","inherit"] });
	const [chunk] = await once(server.stdout, "data", { signal: AbortSignal.timeout(15000) });
	return { server, port: Number(new URL(String(chunk).trim()).port), token: ensurePeerServerToken(root) };
}
function pair(port, token) {
	const url = "http://127.0.0.1:" + port;
	if (peer) {
		setFederationConfig(root, { hub: { nodeId:targetNode, url, enabled:true } });
		setHubToken(root,token);
	} else {
		upsertPeerConfig(root, { nodeId:targetNode, url, enabled:true });
		setPeerToken(root,targetNode,token);
	}
}
async function readPeer() {
	const listing = await projectDirectory(paths);
	assert.deepEqual(listing.offline,[]);
	assert.equal(listing.projects.length,4);
	assert.doesNotMatch(JSON.stringify(listing),/private research|conclusion|hidden|workspaceRoot/);
	await assert.rejects(selectProject(paths,"same-name","desk"),/Ambiguous/);
	const remote = await selectProject(paths,targetNode+":same-name","desk");
	const project = remote.ref;
	decision="deny";
	await assert.rejects(request("state",{project}),/not approved/);
	decision="session";
	assert.equal((await request("state",{project})).projectView.state.researchQuestion,targetNode+" private research");
	decision="deny";
	await request("state",{project});
	await assert.rejects(request("state"),/not approved/);
	decision="once";
	const proof=await request("recent_evidence",{project});
	assert.equal(proof.evidence.find(item=>item.id==="trial").conclusion,targetNode+" conclusion");
	assert.equal(proof.provenance.ref,project);
	const hits=(await request("memory_search",{project,query:"thermometry"})).hits;
	assert.equal(hits.length,1);
	const hit=await request("memory_read",{project,...hits[0]});
	assert.ok(hit.entry.text.endsWith(targetNode));
	const page=await request("session_read",{project,sessionId:hits[0].sessionId});
	assert.equal(page.entries.at(-1).text,"answer");
	assert.match((await request("read_file",{project,path:"notes/delta.txt"})).content,new RegExp(targetNode+" observation"));
	await request("propose",{project,title:"Isolated proposal",proposal:"test"});
	assert.ok(report().events.some(e=>e.target.ref===project && e.status==="allowed"));
	assert.ok(revokeProjectGrant(paths,report().grants.find(g=>g.target.ref===project).id));
	decision="deny";
	await assert.rejects(request("state",{project}),/not approved/);
}
async function checkMailbox() {
	assert.equal((await readRuntimeSnapshot(b)).messages.filter(m=>m.metadata.kind==="cross_project_proposal").length,1);
	assert.ok(report().events.some(e=>e.status==="served"));
}
if (peer) {
	const {server,port,token}=await launch(process.argv[3]);
	try {
		process.stdout.write(JSON.stringify({port,token})+"\n");
		for await (const line of createInterface({input:process.stdin})) {
			const msg=JSON.parse(line);
			if (msg.action==="end") break;
			if (msg.action==="pair") pair(msg.port,msg.token);
			if (msg.action==="read") { await checkMailbox(); await readPeer(); }
			process.stdout.write("ok\n");
		}
	} finally {server.kill(); await once(server,"exit");rmSync(base,{recursive:true,force:true});}
} else if (process.argv.includes("--paired")) {
	const {server,port,token} = await launch();
	const [host,dir] = process.argv.slice(3);
	// Keep each Host header identical to the listening address across the tunnels.
	const westPort = 36000 + Math.floor(Math.random()*5000);
	if (host && !/^\/[a-zA-Z0-9._/-]+$/.test(dir)) throw Error("Pass an absolute test checkout");
	const child=host ?
		spawn("ssh",["-o","BatchMode=yes","-o","ExitOnForwardFailure=yes","-L",`127.0.0.1:${westPort}:127.0.0.1:${westPort}`,
			"-R",`127.0.0.1:${port}:127.0.0.1:${port}`,host,`cd '${dir}' && node scripts/check-project-access.mjs --peer ${westPort}`],{stdio:["pipe","pipe","inherit"]}):
		spawn(process.execPath,["scripts/check-project-access.mjs","--peer","0"],{stdio:["pipe","pipe","inherit"]});
	const output=createInterface({input:child.stdout})[Symbol.asyncIterator]();
	const send=async data=>{
		child.stdin.write(JSON.stringify(data)+"\n");
		assert.equal((await output.next()).value,"ok");
	};
	try {
		const west=JSON.parse((await output.next()).value);
		pair(west.port,west.token);
		await send({action:"pair",port,token});
		await readPeer();
		console.log("PASS hub → spoke through two real Web Hubs, same-name resolution, tickets, evidence, search, transcript, file, mailbox, revoke");
		await send({action:"read"});
		await checkMailbox();
		console.log("PASS spoke → hub with independent approval and receipt");
	} finally {
		child.stdin.end();
		if (child.exitCode===null) await once(child,"exit");
		server.kill(); await once(server,"exit");
		rmSync(base,{recursive:true,force:true});
	}
}
