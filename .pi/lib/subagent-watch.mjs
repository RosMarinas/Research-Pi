import { openVsCodeTerminal } from "./vscode-terminal.mjs";
import { captureTerminalContext, launchTerminal, terminalCommand } from "./terminal-launcher.mjs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodexActivityCursor, hasSensitiveCodexText } from "./codex-activity.mjs";
import { indexSessionHistory } from "./lazy-session-history.mjs";
import { directedMessageText, publicSubagentText } from "./subagent-activity.mjs";
import { readCodexJob, publicJobView } from "./codex-jobs.mjs";
import { queuedUserTurnId, queueSubagentMessage, subagentBelongsToWorkspace } from "./runtime-subagents.mjs";
import { readResearchBranchBinding, researchBranchContext } from "./research-branches.mjs";
import { runtimeActorRetired, readRuntimeSnapshot, resolveResearchRuntime, resolveRuntimeActor, runtimeActorBackend, runtimeActorTarget, RESEARCH_LEADER_ACTOR_ID } from "./research-runtime.mjs";

const runFile = promisify(execFile);
const active = (status) => ["starting", "running", "input_required", "cancelling"].includes(status);
const isCompletion = event => event.completion || event.summary === "turn completed";
const isSecret = value => value?.secret || value?.metadata?.secret;
const normalized = text => text.replace(/\s+/g, " ").trim();
const MAX_WATCH_CACHE_ENTRIES = 64;

function lruGet(map, key) {
	if (!map.has(key)) return undefined;
	const value = map.get(key);
	map.delete(key);
	map.set(key, value);
	return value;
}

function lruSet(map, key, value, max = MAX_WATCH_CACHE_ENTRIES) {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) {
		const oldestKey = map.keys().next().value;
		if (oldestKey === undefined) break;
		map.delete(oldestKey);
	}
	return value;
}

// Old Pi journals have no entry IDs. Only recover an unambiguous message_end
// from the same job and session. Never rewrite either file.
async function recoverPiReplies(stateRoot, runtime, actor, job, events) {
	const hidden = events.filter(e => e.category === "assistant" && !isCompletion(e) &&
		e.text === "[protected content]" && !isSecret(e));
	if (!hidden.length || !job.backendSessionId) return;
	const stored = JSON.parse(await readFile(join(stateRoot, "subagents", job.id, "job.json"), "utf8"));
	if (stored.id !== job.id || stored.actorId !== actor.id || stored.sessionId !== job.backendSessionId ||
		!stored.resumeSessionFile || !subagentBelongsToWorkspace(stored, runtime)) return;
	const file = await realpath(stored.resumeSessionFile);
	if (dirname(file) !== await realpath(join(stateRoot, "subagents", "pi-sessions"))) return;
	const history = indexSessionHistory(file);
	try {
		const header = history?.entries[0];
		if (header?.id !== stored.sessionId || await realpath(header.cwd) !== await realpath(stored.cwd)) return;
		const replies = history.entries.filter(e => e.type === "message" && e.message?.role === "assistant");
		for (const event of hidden) {
			const at = Date.parse(event.timestamp);
			const matches = replies.filter(e => Math.abs(Date.parse(e.timestamp) - at) <= 1000);
			if (matches.length !== 1) continue;
			const { message } = matches[0];
			if (isSecret(matches[0]) || isSecret(message)) continue;
			const text = typeof message.content === "string" ? message.content :
				message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
			if (event.summary && event.summary !== "[protected content]" && !normalized(text).startsWith(event.summary.replace(/\.\.\.$/, ""))) continue;
			if (hasSensitiveCodexText(text)) event.text = publicSubagentText(text.trim());
		}
	} finally {
		history?.clear();
	}
}

export async function createSubagentWatchClient({ cwd, stateRoot }) {
	stateRoot = resolve(stateRoot);
	const runtimeRoot = join(stateRoot, "runtime", "projects");
	let runtime = await resolveResearchRuntime(cwd, { runtimeRoot });
	let stamp, snapshot;
	const openQuestions = new Map();
	const cursors = new Map(), jobs = new Map();
	// Web can start watching a new worktree before the Leader publishes its
	// immutable branch binding. The old project ledger need never change.
	const followBinding = async () => {
		if (runtime.branchId || runtime.legacySealed) return;
		const binding = await readResearchBranchBinding(runtime, runtimeRoot);
		if (!binding || runtime.branchId) return;
		runtime = researchBranchContext(runtime, runtimeRoot, binding);
		snapshot = undefined;
		cursors.clear();
		jobs.clear();
	};
	const refresh = async () => {
		await followBinding();
		const scope = runtime;
		const info = await stat(scope.ledgerPath).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
		const nextStamp = info ? `${info.ino}:${info.size}:${info.mtimeMs}` : "missing";
		if (!snapshot || stamp !== nextStamp) {
			const next = await readRuntimeSnapshot(scope);
			if (scope !== runtime) return refresh();
			snapshot = next;
			stamp = nextStamp;
			openQuestions.clear();
			for (const m of snapshot.messages) {
				if (m.type !== "ask" || m.to !== "user" || !["queued", "delivered"].includes(m.status)) continue;
				if (!openQuestions.has(m.from)) openQuestions.set(m.from, new Set());
				openQuestions.get(m.from).add(m.id);
			}
		}
		return snapshot;
	};
	const list = async () => {
		const state = await refresh();
		const latest = new Map(); for (const action of state.actions) latest.set(action.actorId, action);
		return state.actors.filter((actor) => !runtimeActorRetired(actor) && runtimeActorBackend(actor)
			&& (!actor.metadata?.workspaceKey || actor.metadata.workspaceKey === runtime.workspaceKey))
			.map((actor) => ({ ...actor, action: latest.get(actor.id), needsUser: openQuestions.has(actor.id) }))
			.sort((a, b) => Number(active(b.action?.status)) - Number(active(a.action?.status)) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
	};
	const read = async (selector) => {
		const actors = await list();
		if (!actors.length) throw new Error("No subagent is registered in this workspace");
		const actor = selector ? resolveRuntimeActor({ actors }, selector) : actors[0];
		const backend = runtimeActorBackend(actor);
		const action = actor.action;
		const jobId = action?.externalId ?? actor.metadata?.latestJobId;
		let job = { id: jobId, status: action?.status ?? "registered", model: actor.model, thinking: actor.thinking,
			error: action?.status === "failed" ? publicSubagentText(action.metadata?.progress, 16000, "lifecycle") : undefined,
			progress: action?.metadata?.progress, result: { summary: action?.metadata?.summary }, ...action?.metadata };
		if (backend === "codex" && jobId) {
			const info = await stat(join(stateRoot, "codex", "jobs", jobId, "job.json")).catch(() => null);
			const key = `${info?.size}:${info?.mtimeMs}`;
			const cachedJob = lruGet(jobs, jobId);
			if (!cachedJob || cachedJob.key !== key) {
				const current = publicJobView(await readCodexJob(jobId, { jobRoot: join(stateRoot, "codex", "jobs"), expectedCwd: runtime.cwd,
					expectedProjectKey: runtime.projectKey, expectedResearchBranchId: runtime.branchId, allowLegacyLeaderJob: true, reconcile: false }));
				lruSet(jobs, jobId, { key, job: current });
			}
			job = jobs.get(jobId).job;
		}
		let events = [];
		if (jobId && /^[a-zA-Z0-9-]+$/.test(jobId)) {
			let cursor = lruGet(cursors, jobId);
			if (!cursor) {
				cursor = lruSet(cursors, jobId, new CodexActivityCursor(join(stateRoot, backend === "codex" ? "codex/jobs" : "subagents", jobId, "events.jsonl")));
			}
			events = await cursor.poll();
			if (backend === "pi" && cursor.replyLookupSession !== job.backendSessionId) {
				cursor.replyLookupSession = job.backendSessionId;
				await recoverPiReplies(stateRoot, runtime, actor, job, events).catch(() => {});
			}
			// Old journals erased the initial dispatch when its text mentioned e.g. "token".
			// Recover only that first turn from this job's saved task, never a follow-up.
			const initial = events.find(e => e.category === "message" && e.source === RESEARCH_LEADER_ACTOR_ID
				&& e.turn === 1 && !e.messageId && !isSecret(e) && e.text === "[protected content]");
			if (initial && backend === "pi" && cursor.taskLookupStamp !== stamp) {
				cursor.taskLookupStamp = stamp;
				const stored = await readFile(join(stateRoot, "subagents", jobId, "result.json"), "utf8")
					.then(JSON.parse).catch(() => null);
				if (stored?.task) initial.text = directedMessageText(stored.task);
			}
		}
		const related = snapshot.messages.filter(message => message.to === actor.id || (message.from === actor.id && message.type !== "result"));
		const pending = related.filter(m => m.to === actor.id && m.status === "queued");
		const preview = m => directedMessageText(m.body, m.metadata?.secret).slice(0, 200);
		const followUp = pending.filter(m => m.type !== "steer");
		const queue = { count:pending.length, steering:pending.filter(m => m.type === "steer").map(preview),
			followUp:followUp.map(preview), followUpIds:followUp.map(m => queuedUserTurnId(m, runtime)) };
		const messages = related.filter((message, i) => i >= related.length - 80 || openQuestions.get(actor.id)?.has(message.id))
			.map(message => ({ ...message, body: directedMessageText(message.body, message.metadata?.secret) }));
		return { actor, job, events, messages, actors, queue, leaderConnected: snapshot.attachments.some((item) => item.actorId === RESEARCH_LEADER_ACTOR_ID) };
	};
	const send = async (actor, body, type = "notify", behavior, imagePaths) => {
		if (!["notify", "reply", "ask", "steer"].includes(type)) throw new Error("Unsupported Actor message kind");
		await followBinding();
		return await queueSubagentMessage(runtime, { actorId: actor.id, body, type, behavior, imagePaths });
	};
	return { get runtime() { return runtime; }, stateRoot, list, read, send };
}

export function subagentWatchTranscript(view) {
	const rows = [];
	const tools = new Map();
	let lastReply;
	for (const event of view.events) {
		const text = isSecret(event) ? "[protected content]" :
			publicSubagentText(event.text ?? event.summary, 16000, event.category);
		if (!text) continue;
		const previous = rows.at(-1);
		if (event.category === "tool" && event.tool) {
			const key = event.toolCallId ?? `${event.turn}:${event.tool}:${event.timestamp}`;
			let row = tools.get(key);
			if (!row) { row = { kind: "tool", timestamp: event.timestamp }; tools.set(key, row); rows.push(row); }
			Object.assign(row, { text, tool: event.tool, toolCallId: key, phase: event.phase, isError: event.isError });
			if (event.args) row.args = event.args;
			if (event.result) row.result = event.result;
		} else if (event.category === "thinking_delta") {
			if (previous?.kind === "thinking" && previous.turn === event.turn) previous.text += text;
			else rows.push({ kind: "thinking", text, turn: event.turn, timestamp: event.timestamp });
		} else if (event.category === "assistant_delta" && previous?.streaming && previous.turn === event.turn) previous.text += text;
		else if (event.category === "assistant") {
			if (previous?.streaming && previous.turn === event.turn) rows.pop();
			// A lifecycle/tool row can intervene between message_end and done.
			if (lastReply && lastReply.turn === event.turn) {
				if (rows.at(-1) === lastReply && lastReply.text === text) continue;
				if (isCompletion(event) && (lastReply.text === text || text === "[protected content]" || lastReply.text === "[protected content]")) continue;
			}
			lastReply = { kind: "assistant", text, timestamp: event.timestamp, turn: event.turn };
			rows.push(lastReply);
		} else if (event.category === "assistant_delta") rows.push({ kind: "assistant", text, timestamp: event.timestamp, turn: event.turn, streaming: true });
		else if (event.category === "message") {
			// Directed Runtime messages are shown below with their sender and receipt.
			if (!view.messages.some((message) => message.id === event.messageId || message.body === event.text)) {
				rows.push({ kind: "user", label: event.source ?? "Leader", text, timestamp: event.timestamp });
			}
		} else rows.push({ kind: "tool", text: [text, event.outputTail].filter(Boolean).join("\n"), timestamp: event.timestamp });
	}
	for (const row of rows) if (row.streaming) row.text = publicSubagentText(row.text);
	const summary = directedMessageText(view.job.result?.summary ?? view.job.result?.working_synthesis, isSecret(view.job.result));
	const comparison = normalized(summary);
	if (summary && lastReply?.text !== "[protected content]" && !rows.some(row => row.kind === "assistant" && normalized(row.text) === comparison)) {
		rows.push({ kind: "assistant", text: summary, timestamp: view.job.finishedAt ?? view.actor.updatedAt });
	}
	for (const message of view.messages) {
		if (message.status === "superseded" && message.reason === "user_cancelled_queue") continue;
		const sender = message.from === "user" ? "You" : message.from;
		const recipient = message.to === view.actor.id ? "agent" : message.to;
		const kind = message.type === "notify" ? "" : ` ${message.type}`;
		rows.push({ kind: "user", label: `${sender} → ${recipient}${kind} · ${message.status}`,
			text: directedMessageText(message.body, message.metadata?.secret), timestamp: message.queuedAt });
	}
	return rows.sort((a, b) => String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? "")));
}

export function subagentWatchCommand({ launcher, cwd, stateRoot, actorId }) {
	const args = [launcher, "watch", "--workspace", cwd, "--state-dir", stateRoot, ...(actorId ? [actorId] : [])];
	return { args, command: terminalCommand(process.execPath, args) };
}

export async function openSubagentTerminal(options, dependencies = {}) {
	const launch = subagentWatchCommand(options);
	const context = dependencies.context ?? captureTerminalContext(dependencies);
	const exec = dependencies.exec ?? runFile;
	return await launchTerminal({ executable: process.execPath, args: launch.args, cwd: options.cwd, title: "Pi subagent", watch: options, requestId: dependencies.requestId }, {
		context, exec,
		openIde: async () => await openVsCodeTerminal(options, {
			environment: context.environment, platform: context.platform,
			exec: (file, args, options) => exec(file, args, { ...options, env: context.environment }),
		}),
	});
}

export function subagentWatchLabel(actor) {
	return `${actor.label} · ${actor.backend ?? actor.provider}/${actor.role ?? actor.metadata?.role} · ${actor.model ?? "inherit"}/${actor.thinking ?? "inherit"} · @${runtimeActorTarget(actor)}`;
}
