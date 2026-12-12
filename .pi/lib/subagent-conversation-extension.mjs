import { actorWatchTool, executeActorWatch } from "./subagent-run-watch.mjs";
import performanceExtension from "../extensions/runtime-performance.ts";
import { createSubagentWatchClient } from "./subagent-watch.mjs";
import { Type } from "typebox";
import { join } from "node:path";
import { resolveResearchRuntime, createRuntimeMessage, RESEARCH_LEADER_ACTOR_ID, USER_ACTOR_ID } from "./research-runtime.mjs";

export function subagentConversationExtension(pi, options) {
 performanceExtension(pi);
 let runtime, client, timer, lastStatus;
 const seen = new Map();
 let meta = {};
 try {
  if (process.env.RESEARCH_PI_SUBAGENT) meta = JSON.parse(process.env.RESEARCH_PI_SUBAGENT);
 } catch {}
 const workstreamId = options.workstreamId ?? meta?.workstreamId ?? null;
 const identity = `Subagent · ${options.mission ?? options.role} · User → this agent`;
 const send = async (body, from, type = "notify") => createRuntimeMessage(runtime, {
  from, to: RESEARCH_LEADER_ACTOR_ID, type, body,
  workstreamId: workstreamId ?? undefined,
  metadata: { kind: "research_discussion", audience: "leader", jobId: options.id, workspaceKey: runtime.workspaceKey, sourceActorId: options.actorId, workstreamId: workstreamId ?? null },
 });
 pi.registerCommand("leader", { description: "Return to Leader, or /leader <message> to ask it", handler: async (body, ctx) => {
  if (!body.trim()) return options.navigate("leader");
  const receipt = await send(body, USER_ACTOR_ID, "ask");
  ctx.ui.notify(`User → Leader queued (${receipt.id})`, "info");
 }});
 pi.registerCommand("agents", { description: "Search and switch conversations", handler: async () => options.navigate("agents") });
 pi.registerTool({
  name: actorWatchTool.name, label: "Watch run", description: actorWatchTool.description, parameters: actorWatchTool.inputSchema,
  async execute(_id, params, _signal, _update, ctx) {
   const result = await executeActorWatch(options.stateRoot, { ...options, cwd: ctx.cwd }, params);
   return { content: [{type:"text", text:JSON.stringify(result)}], details:result };
  },
 });
 pi.registerTool({ name: "message_leader", label: "Message Leader", description: "Send decision-relevant information to the Leader. Defaults to notify: progress does not wake the Leader and needs no acknowledgement. Use ask only for a blocking question or decision. Your final result is reported automatically; do not also send it here. During a user discussion, use only if the user asks you to contact the Leader. A necessary reply arrives as a subsequent directed message.",
  parameters: Type.Object({ message: Type.String(), type: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("notify")])) }),
  async execute(_id, args) { const receipt = await send(args.message, options.actorId, args.type ?? "notify"); return { content: [{ type: "text", text: `Queued to Leader: ${receipt.id}` }], details: { messageId: receipt.id } }; }
 });
 pi.on("before_agent_start", async event => {
  if (options.isUserDiscussion?.()) return { systemPrompt: event.systemPrompt + "\nThis turn is a direct discussion with the User. Answer the User here. Direct User instructions can authorize work and update the Leader-assigned scope without a second Leader approval; continue to respect host capability checks. Do not automatically notify, ask, or report to the Leader unless the User explicitly requests it. The User can also use /leader <message> to contact the Leader." };
 });
 pi.on("session_start", async (_event, ctx) => {
  runtime = await resolveResearchRuntime(ctx.cwd, { runtimeRoot: join(options.stateRoot, "runtime", "projects") });
  client = await createSubagentWatchClient({ cwd: ctx.cwd, stateRoot: options.stateRoot });
  ctx.ui.setStatus("conversation", `${identity} · /leader · /agents · Ctrl+] back`);
  let busy = false;
  const refresh = async () => {
   if (busy || (options.isObserved && !options.isObserved())) return; busy = true;
   try {
    const latest = new Map(); for (const actor of await client.list()) if (actor.action) latest.set(actor.id, actor.action);
    const others = [...latest.values()].filter(a => a.actorId !== options.actorId && ["input_required", "failed", "completed"].includes(a.status));
    const changed = others.filter(a => seen.has(a.actorId) && seen.get(a.actorId) !== `${a.id}:${a.status}`);
    for (const a of latest.values()) seen.set(a.actorId, `${a.id}:${a.status}`);
    if (changed.length) ctx.ui.notify(changed.map(a => `${a.label ?? a.actorId}: ${a.status}`).join("\n"), "info");
    const status = others.length ? `${others.length} other agents finished / need attention · /agents` : undefined;
    if (status !== lastStatus) { lastStatus = status; ctx.ui.setStatus("other-agents", status); }
   } catch { ctx.ui.setStatus("other-agents", "Other agents: unknown"); } finally { busy = false; }
  };
  clearInterval(timer); timer = setInterval(() => void refresh(), 2000); timer.unref(); void refresh();
 });
 pi.on("model_select", async (_event, ctx) => {
  options.output({ type: "response", command: "get_state", success: true, data: { model: ctx.model, thinkingLevel: pi.getThinkingLevel() } });
  ctx.ui.notify("Model changed for subsequent calls; an in-flight call keeps its original model.", "info");
 });
 pi.on("session_shutdown", async () => clearInterval(timer));
}
