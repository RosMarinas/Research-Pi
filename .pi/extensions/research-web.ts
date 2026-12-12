import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { modelCompactionPolicy, readResearchCompactionConfig } from "../lib/research-compaction-policy.mjs";
import { readModelConfig } from "../lib/model-context.mjs";
import { isUploadPath } from "../lib/workspace-uploads.mjs";
import { createHash, randomUUID } from "node:crypto";
import { webTree } from "../lib/web-tree.mjs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createConnection } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { attachWebDialogs } from "../lib/web-dialogs.mjs";
import { createSubagentWatchClient, subagentWatchTranscript } from "../lib/subagent-watch.mjs";
import { subagentBelongsToWorkspace } from "../lib/runtime-subagents.mjs";
import { getRuntimeUiAdapter, getSubagentRuntimeAdapter } from "../lib/research-runtime-adapters.mjs";
import { readRuntimeSnapshot, RESEARCH_LEADER_ACTOR_ID, runtimeActorAttachment, runtimeActorBackend, assertRuntimeActorAttachment } from "../lib/research-runtime.mjs";

const text = (value: any) => String(value ?? "").replace(/\x1b\[[0-9;]*m/g, "");
const modelView = (model: any) => model ? { id: model.id, name: model.name, provider: model.provider, contextWindow: model.contextWindow } : null;

export function publicWebEntries(entries: any[]) {
	return entries.filter((entry) =>
		entry.type === "custom_message" ? entry.display !== false :
		entry.type === "message" && ["user", "assistant", "toolResult", "bashExecution"].includes(entry.message?.role),
	).slice(-160);
}

export default function researchWebExtension(pi: ExtensionAPI) {
	let socket: ReturnType<typeof createConnection> | undefined;
	let context: ExtensionContext | undefined;
	let dialogs: ReturnType<typeof attachWebDialogs> | undefined;
	let watch: Awaited<ReturnType<typeof createSubagentWatchClient>> | undefined;
	let nativePrompt: any;
	let unsubscribeTurn: (() => void) | undefined;
	let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	// A reconnect can lose the acknowledgement after Core has already accepted a turn.
	const sends = new Map<string, { hash: string; reply: Promise<any>; settled: boolean }>();
	const statuses = new Map<string, string>();
	const seenEvents = new Map<string, any[]>();
	let originalNotify: any;
	let originalStatus: any;
	let patchedUi: any;
	let generation = 0;
	let webCatalogId = "";
	const publish = (event: any) => { if (socket && !socket.destroyed) socket.write(JSON.stringify(event) + "\n"); };
	pi.events.on("research:boundary", value => statuses.set("boundary", text(value)));
	pi.events.on("research:performance", value => {
		const speed = text(value);
		if (statuses.get("tokenSpeed") === speed) return;
		statuses.set("tokenSpeed", speed);
		publish({ type: "status", key: "tokenSpeed", value: speed });
	});
	let statsLeaf: string | null | undefined;
	let tokens: unknown;
	const state = () => {
		const ctx = context;
		if (!ctx) return { ready: false };
		const leafId = ctx.sessionManager.getLeafId();
		if (statsLeaf !== leafId || !tokens) {
			tokens = webTree()?.stats()?.tokens;
			statsLeaf = leafId;
		}
		return {
			ready: true, sessionId: ctx.sessionManager.getSessionId(), name: pi.getSessionName() ?? "Research Pi",
			cwd: ctx.cwd, idle: ctx.isIdle(), model: modelView(ctx.model), thinking: pi.getThinkingLevel(),
			leafId, tokens, webCatalogId, preferences:webTree()?.preferences(), treeNavigation: !!webTree(), skipBranchSummaryPrompt: webTree()?.skipPrompt,
			turn: webTree()?.turnState(), usage: ctx.getContextUsage(), entries: publicWebEntries(ctx.sessionManager.getBranch()),
			dialogs: dialogs?.list() ?? [], nativePrompt, statuses: Object.fromEntries(statuses),
		};
	};
	const sendState = () => {
		clearTimeout(snapshotTimer);
		const current = generation;
		snapshotTimer = setTimeout(() => { if (generation === current && context) publish({ type: "state", state: state() }); }, 60);
	};
	const handle = async (request: any) => {
		const ctx = context;
		if (!ctx) throw new Error("Pi is not ready");
		const { method, params = {} } = request;
		const sessionHost = webTree();
		const reads = ["state", "models", "commands", "runtime", "actors", "actor.read", "session.fork.status"];
		if (!reads.includes(method) && request.sessionId !== ctx.sessionManager.getSessionId()) {
			throw new Error("The session changed. Refresh before sending another operation.");
		}
		switch (method) {
			case "state": return state();
			case "models": {
				const compact = readResearchCompactionConfig();
				const config = process.env.PI_CODING_AGENT_DIR ? await readModelConfig(process.env.PI_CODING_AGENT_DIR) : {};
				return (await ctx.modelRegistry.getAvailable()).map(model => {
					const provider = config.providers?.[model.provider];
					const windowOverride = provider?.modelOverrides?.[model.id]?.contextWindow ?? null;
					return {
						...modelView(model),
						efforts: getSupportedThinkingLevels(model),
						reasoning: model.reasoning,
						vision: model.input?.includes("image") === true,
						windowOverride,
						catalogWindow: windowOverride == null ? model.contextWindow : provider?.models?.find((m: any) => m.id === model.id)?.contextWindow,
						coreCompaction: sessionHost?.compactionSettings(model),
						compaction: modelCompactionPolicy(model, compact),
					};
				});
			}
			case "commands": return pi.getCommands();
			case "catalog.command": {
				if (!ctx.isIdle() || nativePrompt || dialogs?.list().length) throw Error("Finish the current turn or dialog first");
				const text = String(params.command ?? "");
				const name = text.slice(1).split(" ")[0];
				const item = pi.getCommands().find(item => item.name === name);
				if (!text.startsWith("/") || !item || !["skill", "prompt", "extension"].includes(item.source) ||
					text.length > 2000 || /[\r\n\x00-\x1f]/.test(text)) throw Error("Unknown catalog command");
				pi.sendUserMessage(text, {expandPromptTemplates:true});
				return {accepted:true};
			}
			case "session.fork.choices": return sessionHost?.forkChoices() ?? [];
			case "session.fork.status": return sessionHost?.forkStatus(params.id);
			case "session.export": {
				if (!sessionHost) throw Error("Export unavailable");
				await sessionHost.exportFile(params.file,params.format); return {exported:true};
			}
			case "session.new":
			case "session.resume":
			case "session.import":
			case "session.fork": {
				if (!sessionHost) throw Error("Session switching is unavailable in this Host. Open the project in a native Runtime Host.");
				const dialog = dialogs?.list()[0];
				if (dialog) throw Error(`Answer the pending dialog in the chat first: ${dialog.title}`);
				if (nativePrompt) throw Error(`Finish the prompt in the Pi terminal first: ${nativePrompt.title || nativePrompt.kind}`);
				// Native newSession keeps the terminal composer. The Web command never
				// enters it, so an unsent terminal draft can stay there during /new.
				if (method !== "session.new" && ctx.ui.getEditorText().trim())
					throw Error("The Pi terminal has an unsent draft. Send or clear it there before switching sessions.");
				const change = method === "session.import" ? {importFile:params.file}
					: method === "session.resume" ? {resumeFile:params.file}
					: method === "session.new" ? {newSession:true} : {entryId:params.entryId,clone:params.clone};
				return sessionHost.replaceSession(request.sessionId, request.id, change);
			}
			case "workflow.start":
				if (!sessionHost || nativePrompt || dialogs?.list().length) throw Error("Finish the pending dialog first");
				return sessionHost.workflow.start(request.sessionId,request.id,params.name,params);
			case "workflow.action": return sessionHost?.workflow.action(request.sessionId,params);
			case "session.controls": {
				if (!sessionHost || (params.change && (nativePrompt || dialogs?.list().length))) throw Error("Finish the pending dialog first");
				return sessionHost.controls(params.name,params.change);
			}
			case "session.stats": return webTree()?.stats();
			case "session.name": {
				const name = params.name?.trim();
				if (!name || name.length > 256) throw Error("Enter a session name (1–256 characters)");
				pi.setSessionName(name);
				sendState(); return { name: pi.getSessionName() };
			}
			case "prompt": {
				if (dialogs?.list().length || nativePrompt) throw new Error("Answer the pending request first");
				const message = String(params.message ?? "").trim();
				const images = Array.isArray(params.images) ? params.images : [];
				if (!message && !images.length) throw new Error("Enter a message");
				if (message.startsWith("/") || message.startsWith("!")) throw new Error("Use the terminal to run this command");
				if (message.length > 100_000 || images.length > 4) throw new Error("Message too large");
				const content: any[] = [{ type: "text", text: message || "Describe these images." }];
				for (const image of images) {
					if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mimeType) ||
						typeof image.data !== "string" || image.data.length > 5_000_000 || !/^[A-Za-z0-9+/=]+$/.test(image.data)) throw new Error("Invalid image");
					content.push({ type: "image", mimeType: image.mimeType, data: image.data });
				}
				if (sessionHost) return sessionHost.prompt(message || "Describe these images.", {
					images, expandPromptTemplates:false, streamingBehavior:params.behavior === "steer" ? "steer" : "followUp",
				}, (err: Error) => publish({type:"notice", message:err.message, kind:"error"}));
				pi.sendUserMessage(images.length ? content : message, { deliverAs: params.behavior === "steer" ? "steer" : "followUp" });
				return { accepted: true };
			}
			case "tree.navigate":
			  if (nativePrompt || dialogs?.list().length) throw Error("Finish the pending dialog first");
			  if (!webTree()) throw Error("Tree navigation unavailable");
			  return webTree().start(request.sessionId, request.id, params, sendState);
			case "tree.status": return webTree()?.status(request.sessionId, params.id);
			case "tree.cancel": webTree()?.cancel(request.sessionId, params.id); return {accepted:true};
			case "turn.stop": {
				if (params.actorId === "leader") { ctx.abort(); return { accepted:true }; }
				if (!watch || !params.actorId || !params.jobId || !params.actionId) throw Error("Missing execution target");
				const actor = (await watch.list()).find(item => item.id === params.actorId);
				if (!actor?.action || actor.action.id !== params.actionId || actor.action.externalId !== params.jobId)
					throw Error("This execution has changed; refresh the pane");
				const owner = { sessionId: request.sessionId };
				const { attachment } = await assertRuntimeActorAttachment(watch.runtime, RESEARCH_LEADER_ACTOR_ID, owner);
				const backend = runtimeActorBackend(actor);
				const adapter = getSubagentRuntimeAdapter(backend);
				if (!adapter?.cancel) throw Error("This Host cannot stop the selected execution");
				const job = await adapter.status({ jobId:params.jobId, ctx });
				if (!job || !subagentBelongsToWorkspace(job, watch.runtime) || (job.actorId && job.actorId !== actor.id))
					throw Error("Execution is outside this Actor or workspace");
				await assertRuntimeActorAttachment(watch.runtime, RESEARCH_LEADER_ACTOR_ID, { ...owner, attachmentEpoch: attachment.epoch });
				const result = await adapter.cancel({ jobId:job.id, actionId:params.actionId, ctx });
				sendState();
				if (result.status === "input_required") throw Error("This execution has already paused for input");
				return { status: result.status };
			}
			case "abort": ctx.abort(); return { accepted: true };
			case "dialog.answer": return dialogs?.answer(params.id, params.value, params.cancelled === true);
			case "model.set": {
				if (!ctx.isIdle() || nativePrompt) throw new Error("Wait until the current turn and dialog finish");
				const models = await ctx.modelRegistry.getAvailable();
				const model = models.find((item) => item.id === params.id && item.provider === params.provider);
				if (!model || !await pi.setModel(model)) throw new Error("Model is unavailable");
				sendState(); return { changed: true };
			}
			case "thinking.set": {
				if (!ctx.model || !getSupportedThinkingLevels(ctx.model).includes(params.level)) throw new Error("Invalid thinking level");
				if (!ctx.isIdle() || nativePrompt) throw new Error("Wait until the current turn and dialog finish");
				pi.setThinkingLevel(params.level); sendState(); return { changed: true };
			}
			case "terminal.command": {
				if (!ctx.isIdle() || nativePrompt || dialogs?.list().length) throw new Error("Finish the current turn or dialog first");
				if (ctx.ui.getEditorText().trim()) throw new Error("The terminal has an unsent draft. Send or clear it in the Terminal view first.");
				const value = String(params.command ?? "");
				if (!/^[\/!]/.test(value) || /[\r\n\x00-\x1f]/.test(value) || value.length > 2000) throw new Error("Enter a single terminal command");
				ctx.ui.setEditorText(value);
				return { terminalEnter: true };
			}
			case "runtime": return await getRuntimeUiAdapter()?.snapshot?.(ctx) ?? null;
			case "actors": return await watch?.list() ?? [];
			case "actor.read": {
				if (!watch) throw new Error("Runtime is not ready");
				const view = await watch.read(params.actorId);
				const previous = seenEvents.get(view.actor.id) ?? [];
				const byId = new Map(previous.map((event: any) => [event.id ?? JSON.stringify(event), event]));
				for (const event of view.events) byId.set(event.id ?? JSON.stringify(event), event);
				view.events = [...byId.values()].slice(-400);
				seenEvents.set(view.actor.id, view.events);
				const backend = runtimeActorBackend(view.actor);
				return {
					actor: view.actor, job: view.job, rows: subagentWatchTranscript(view), messages: view.messages,
					queue: view.queue, deliveryModes: ["pi", "codex"].includes(backend), visionAttachments: ["pi", "codex"].includes(backend),
				};
			}
			case "actor.send": {
				if (!watch) throw new Error("Runtime is not ready");
				const snapshot = await readRuntimeSnapshot(watch.runtime);
				if (!runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, ctx.sessionManager.getSessionId())) {
					throw new Error("This is not the owning Leader session");
				}
				const actor = (await watch.list()).find((item: any) => item.id === params.actorId);
				if (!actor) throw new Error("Select an Actor in this workspace");
				if (params.imagePaths !== undefined && (!["pi","codex"].includes(runtimeActorBackend(actor)) || !Array.isArray(params.imagePaths) || params.imagePaths.length > 4 ||
					params.imagePaths.some(path => !isUploadPath(path)))) throw Error("Invalid image attachment references");
				const receipt = await watch.send(actor, String(params.body ?? ""), params.kind ?? "notify", params.behavior, params.imagePaths);
				return { id: receipt.id, status: receipt.status };
			}
			default: throw new Error("Unsupported Web operation");
		}
	};
	const dispatch = (request: any) => {
		if (!["prompt", "actor.send"].includes(request.method)) return handle(request);
		if (!context || request.sessionId !== context.sessionManager.getSessionId()) return handle(request);
		const id = request.deliveryId ?? request.id;
		if (typeof id !== "string" || !id || id.length > 128) return Promise.reject(Error("Invalid message ID"));
		const hash = createHash("sha256").update(JSON.stringify([request.method, request.params])).digest("hex");
		const previous = sends.get(id);
		if (previous) return previous.hash === hash ? previous.reply : Promise.reject(Error("Message ID reused for different content"));
		if (sends.size >= 256) {
			const oldest = [...sends].find(([, value]) => value.settled);
			if (!oldest) return Promise.reject(Error("Too many pending messages"));
			sends.delete(oldest[0]);
		}
		const entry = {hash, reply:handle(request), settled:false};
		sends.set(id, entry);
		entry.reply.then(() => { entry.settled = true; }, () => {
			if (sends.get(id) === entry) sends.delete(id);
		});
		return entry.reply;
	};
	pi.registerCommand("web", {
		description: "Show the global Research Pi Web Hub link",
		handler: async (_args, ctx) => {
			const stateRoot = process.env.RESEARCH_PI_STATE_DIR ?? join(ctx.cwd, ".pi");
			try {
				const state = JSON.parse(await readFile(join(stateRoot, "web-ui", "state.json"), "utf8"));
				process.kill(state.pid, 0);
				let message = `Research Pi Web Hub: ${state.localUrl}`;
				if (state.tailscaleUrl) {
					const token = await readFile(join(stateRoot, "web-ui", "token"), "utf8").then((t) => t.trim()).catch(() => "");
					message += ` | Tailscale: ${state.tailscaleUrl}${token ? `/#token=${token}` : ""}`;
				}
				ctx.ui.notify(message, "info");
			} catch {
				ctx.ui.notify("Research Pi Web Hub is not running. Run 'pi web start' (or 'pi web start --tailscale') to start it.", "info");
			}
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		if (!process.env.RESEARCH_PI_WEB_SOCKET) return;
		generation++;
		webCatalogId = randomUUID();
		context = ctx;
		unsubscribeTurn?.();
		unsubscribeTurn = webTree()?.observeTurn(sendState);
		const connect = () => {
			if (!context) return;
			const connection = createConnection(process.env.RESEARCH_PI_WEB_SOCKET!);
			socket = connection;
			connection.on("connect", () => sendState());
			connection.on("close", () => {
				if (socket !== connection || !context) return;
				reconnectTimer = setTimeout(connect, 1000); reconnectTimer.unref();
			});
			connection.on("error", () => {});
			let buffer = "";
			connection.on("data", (chunk) => {
				buffer += chunk.toString();
				let index;
				while ((index = buffer.indexOf("\n")) >= 0) {
					const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
					let request: any;
					try { request = JSON.parse(line); } catch { continue; }
					if (request.type !== "command") continue;
					const replySocket = connection;
					dispatch(request).then(
						(result) => { if (!replySocket?.destroyed) replySocket?.write(JSON.stringify({ type: "response", id: request.id, result }) + "\n"); },
						(error) => { if (!replySocket?.destroyed) replySocket?.write(JSON.stringify({ type: "response", id: request.id, error: error.message }) + "\n"); },
					);
				}
			});
		};
		connect();
		patchedUi = ctx.ui;
		dialogs = attachWebDialogs(patchedUi, publish, webTree()?.captureEditorCancel);
		originalNotify = patchedUi.notify;
		originalStatus = patchedUi.setStatus;
		patchedUi.notify = (message: string, kind: string) => { publish({ type: "notice", message: text(message), kind }); originalNotify(message, kind); };
		patchedUi.setStatus = (key: string, value: string) => { value === undefined ? statuses.delete(key) : statuses.set(key, text(value)); originalStatus(key, value); publish({ type: "status", key, value: value === undefined ? null : text(value) }); };
		watch = await createSubagentWatchClient({ cwd: ctx.cwd, stateRoot: process.env.RESEARCH_PI_STATE_DIR ?? join(ctx.cwd, ".pi") });
		sendState();
	});
	for (const type of ["agent_start", "agent_settled", "message_end", "model_select", "thinking_level_select", "session_info_changed", "session_compact", "session_tree"] as const) {
		pi.on(type, async (event, ctx) => { if (socket) { context = ctx; if (type === "message_end") publish({ type: "agent_event", event }); sendState(); } });
	}
	for (const type of ["message_update", "tool_execution_start", "tool_execution_update", "tool_execution_end"] as const) {
		pi.on(type, async (event, ctx) => { if (socket) { context = ctx; publish({ type: "agent_event", event }); } });
	}
	pi.on("ui_prompt_start", async (event) => { if (socket) { nativePrompt = { kind: event.kind, title: event.title }; sendState(); } });
	pi.on("ui_prompt_end", async () => { nativePrompt = undefined; if (socket) sendState(); });
	pi.on("session_shutdown", async (event) => {
		if (event.reason !== "reload") webTree()?.workflow.dispose();
		generation++;
		unsubscribeTurn?.(); unsubscribeTurn = undefined;
		context = undefined;
		clearTimeout(reconnectTimer);
		clearTimeout(snapshotTimer);
		dialogs?.dispose(); dialogs = undefined;
		if (patchedUi) { patchedUi.notify = originalNotify; patchedUi.setStatus = originalStatus; }
		patchedUi = undefined;
		publish({ type: "state", state: { ready: false } });
		socket?.end(); socket = undefined;
		context = undefined; watch = undefined; nativePrompt = undefined; sends.clear(); statuses.clear(); tokens = undefined; seenEvents.clear();
	});
}
