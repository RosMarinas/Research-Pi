import { mkdir } from "node:fs/promises";
import { runtimeDirectedMessageCard } from "./subagent-message.mjs";
import { normalizeWorkstreamId } from "./research-workstreams.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RuntimeAttachmentChangedError,
	RUNTIME_MESSAGE_MAX_CHARS,
	TERMINAL_MESSAGE_STATES,
	appendRuntimeEvent,
	cachedRuntimeSnapshots,
	createMessageId,
	findCollectionItem,
	findRuntimeEventById,
	prepareRuntimeEvent,
	readRuntimeSnapshot,
	repairRuntimeLedgerTail,
	runtimeActorAttachment,
	runtimeActorRetired,
	runtimeResearchTrack,
	snapshotSeenIds,
	validateActorId,
	validateMessageId,
	withRuntimeLedgerLock,
	writeRuntimeEvents,
} from "./research-runtime.mjs";

const MESSAGE_TYPES = new Set(["ask", "reply", "notify", "result", "steer"]);
const MESSAGE_STATES = new Set(["delivered", "consumed", "superseded"]);
const TERMINAL_ASK_ACTION_STATES = new Set(["completed", "failed", "cancelled", "outcome_unknown"]);

export async function createRuntimeMessage(runtime, input) {
	const id = validateMessageId(input.id ?? createMessageId());
	const type = String(input.type ?? "");
	if (!MESSAGE_TYPES.has(type)) throw new Error(`Unsupported Runtime message type: ${type}`);
	const from = validateActorId(input.from);
	const to = validateActorId(input.to);
	const body = String(input.body ?? "").trim();
	if (!body) throw new Error("Runtime message body is required");
	if (body.length > RUNTIME_MESSAGE_MAX_CHARS) throw new Error(`Runtime message body must be at most ${RUNTIME_MESSAGE_MAX_CHARS} characters`);
	const snapshot = await readRuntimeSnapshot(runtime);
	if (runtimeActorRetired(findCollectionItem(snapshot.actors, "id", to))) throw new Error("Actor is retired; start a new Actor");
	const rawWorkstreamId = input.workstreamId ?? input.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	const message = {
		generation: snapshot.generation,
		id,
		type,
		from,
		to,
		body,
		relatesTo: input.relatesTo ?? null,
		payloadRef: input.payloadRef ?? null,
		metadata: {
			cwd: runtime.cwd ?? runtime.workspaceRoot,
			...input.metadata,
			...(workstreamId ? { workstreamId } : {}),
		},
		projectRevision: Number.isInteger(input.projectRevision) ? input.projectRevision : snapshot.revision,
		trackRef: input.trackRef ?? runtimeResearchTrack(snapshot).ref,
		...(workstreamId ? { workstreamId } : {}),
	};
	const existing = findCollectionItem(snapshot.messages, "id", id);
	if (existing) return existing;
	await appendRuntimeEvent(runtime, "message.queued", message, { id: `message:${id}:queued` });
	return { ...message, status: "queued" };
}

export async function settleRuntimeMessage(runtime, messageId, status, details = {}) {
	validateMessageId(messageId);
	if (!MESSAGE_STATES.has(status)) throw new Error(`Unsupported Runtime message state: ${status}`);
	await appendRuntimeEvent(runtime, `message.${status}`, { messageId, ...details }, {
		id: `message:${messageId}:${status}:${details.attachmentEpoch ?? details.sessionId ?? details.actorId ?? "runtime"}`,
	});
	return { messageId, status, ...details };
}

export async function settleRuntimeMessages(runtime, items = []) {
	if (!Array.isArray(items) || !items.length) return [];
	const prepared = items.map((item) => {
		const messageId = validateMessageId(item?.messageId);
		const status = String(item?.status ?? "");
		if (!MESSAGE_STATES.has(status)) throw new Error(`Unsupported Runtime message state: ${status}`);
		const details = item?.details && typeof item.details === "object" ? item.details : {};
		const event = prepareRuntimeEvent(runtime, `message.${status}`, { messageId, ...details }, {
			id: `message:${messageId}:${status}:${details.attachmentEpoch ?? details.sessionId ?? details.actorId ?? "runtime"}`,
		});
		return { messageId, status, details, event };
	});
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const base = await cachedRuntimeSnapshots(runtime);
		const seen = snapshotSeenIds.get(base);
		const batchSeen = new Set();
		const toWrite = [];
		for (const entry of prepared) {
			const id = entry.event.id;
			if (batchSeen.has(id)) continue;
			if (seen) {
				if (seen.has(id)) continue;
			} else if (await findRuntimeEventById(runtime, id)) {
				continue;
			}
			batchSeen.add(id);
			toWrite.push(entry.event);
		}
		await writeRuntimeEvents(runtime, toWrite);
		return prepared.map(({ messageId, status, details }) => ({ messageId, status, ...details }));
	});
}

function inferRuntimeMessageBackend(message) {
	const metaBackend = String(message?.metadata?.backend ?? "").trim().toLowerCase();
	if (metaBackend) return metaBackend;
	const jobId = String(message?.metadata?.jobId ?? "").trim().toLowerCase();
	if (jobId.startsWith("codex-")) return "codex";
	if (jobId.startsWith("pi-")) return "pi";
	if (jobId.startsWith("antigravity-")) return "antigravity";
	const from = String(message?.from ?? "").trim().toLowerCase();
	if (from.startsWith("codex:")) return "codex";
	if (from.startsWith("pi:")) return "pi";
	if (from.startsWith("antigravity:")) return "antigravity";
	return null;
}

export function isRespondableRuntimeAsk(message) {
	if (message?.type !== "ask") return false;
	const requestId = String(message?.metadata?.requestId ?? "").trim();
	if (!requestId) return false;
	if (message?.metadata?.respondable === false) return false;
	if (message?.metadata?.respondable === true) return true;
	return inferRuntimeMessageBackend(message) === "codex";
}

function askDedupeKey(message) {
	if (message?.type !== "ask") return null;
	const from = String(message.from ?? "").trim();
	if (!from) return null;
	const jobId = String(message.metadata?.jobId ?? "").trim();
	if (jobId) return `job:${from}\0${jobId}`;
	const requestId = String(message.metadata?.requestId ?? "").trim();
	if (requestId) {
		const family = String(message.metadata?.requestKind ?? message.metadata?.kind ?? "request").trim();
		return `req:${from}\0${family}`;
	}
	return null;
}

function buildActionLookup(actions) {
	const actionById = new Map();
	const latestActionByJobId = new Map();
	for (const action of actions ?? []) {
		if (!action?.id) continue;
		actionById.set(action.id, action);
		const externalId = String(action.externalId ?? "").trim();
		if (externalId) latestActionByJobId.set(externalId, action);
	}
	return { actionById, latestActionByJobId };
}

function findMatchedAskAction(message, actionById, latestActionByJobId) {
	const actionId = String(message?.metadata?.actionId ?? "").trim();
	if (actionId && actionById.has(actionId)) return actionById.get(actionId);
	const relatesTo = String(message?.relatesTo ?? "").trim();
	if (relatesTo && actionById.has(relatesTo)) return actionById.get(relatesTo);
	const jobId = String(message?.metadata?.jobId ?? "").trim();
	if (jobId) {
		return latestActionByJobId.get(jobId) ?? actionById.get(`action:${jobId}`) ?? null;
	}
	return null;
}

export async function reconcileStaleRuntimeMailbox(runtime, snapshot, options = {}) {
	const currentSnapshot = snapshot ?? await readRuntimeSnapshot(runtime);
	const targetTo = options.to === undefined ? RESEARCH_LEADER_ACTOR_ID : options.to;
	const allMessages = currentSnapshot.messages ?? [];
	const openEntries = [];
	for (let index = 0; index < allMessages.length; index += 1) {
		const message = allMessages[index];
		if (message.status !== "queued" && message.status !== "delivered") continue;
		if (targetTo && message.to !== targetTo) continue;
		openEntries.push({ index, message });
	}
	if (!openEntries.length) {
		return { snapshot: currentSnapshot, supersededIds: [], changed: false };
	}

	const actorById = new Map((currentSnapshot.actors ?? []).map((actor) => [actor.id, actor]));
	const { actionById, latestActionByJobId } = buildActionLookup(currentSnapshot.actions);
	const latestTerminalResultIdxByJobId = new Map();
	const latestTerminalResultIdxByActor = new Map();
	const latestTerminalResultIdxByActorJob = new Map();
	for (let index = 0; index < allMessages.length; index += 1) {
		const message = allMessages[index];
		if (message?.type !== "result") continue;
		const status = message.metadata?.status;
		if (status && !TERMINAL_ASK_ACTION_STATES.has(status)) continue;
		if (message.from) latestTerminalResultIdxByActor.set(message.from, index);
		const jobId = String(message.metadata?.jobId ?? "").trim();
		if (jobId) {
			latestTerminalResultIdxByJobId.set(jobId, index);
			if (message.from) latestTerminalResultIdxByActorJob.set(`${message.from}\0${jobId}`, index);
		}
	}

	const supersededReasonById = new Map();
	const supersededOrder = [];
	const markSuperseded = (message, reason) => {
		if (!message?.id || supersededReasonById.has(message.id)) return;
		supersededReasonById.set(message.id, reason);
		supersededOrder.push(message);
	};

	const hasSessionScope = Boolean(options.forSessionId || options.forAttachmentEpoch);
	for (const { index, message } of openEntries) {
		// 1. Rewound branch generation
		if (
			Number.isFinite(message.generation)
			&& Number.isFinite(currentSnapshot.generation)
			&& message.generation < currentSnapshot.generation
		) {
			markSuperseded(message, "generation_rewound");
			continue;
		}
		const isPassiveNotify = message.type === "notify" && message.metadata?.kind !== "analysis_handoff";
		// 2. Retired sender actor
		const senderActor = actorById.get(message.from);
		if (senderActor?.retiredAt && (message.type === "ask" || isPassiveNotify)) {
			markSuperseded(message, "actor_retired");
			continue;
		}
		// 2b. Passive notify strictly superseded by a later terminal result (even if already consumed)
		if (isPassiveNotify) {
			const jobId = String(message.metadata?.jobId ?? "").trim();
			const latestActorResultIdx = message.from ? latestTerminalResultIdxByActor.get(message.from) : undefined;
			const latestJobResultIdx = jobId ? latestTerminalResultIdxByJobId.get(jobId) : undefined;
			if (
				(latestActorResultIdx !== undefined && index < latestActorResultIdx)
				|| (latestJobResultIdx !== undefined && index < latestJobResultIdx)
			) {
				markSuperseded(message, "superseded_by_terminal_result");
				continue;
			}
		}
		// 3. Open ask whose matched action is terminal or followed by a terminal result
		if (message.type === "ask") {
			const matchedAction = findMatchedAskAction(message, actionById, latestActionByJobId);
			if (matchedAction && TERMINAL_ASK_ACTION_STATES.has(matchedAction.status)) {
				markSuperseded(message, "action_terminal");
				continue;
			}
			const jobId = String(message.metadata?.jobId ?? "").trim();
			if (jobId) {
				const latestJobResultIdx = latestTerminalResultIdxByJobId.get(jobId);
				const latestActorJobResultIdx = message.from
					? latestTerminalResultIdxByActorJob.get(`${message.from}\0${jobId}`)
					: undefined;
				if (
					(latestJobResultIdx !== undefined && index < latestJobResultIdx)
					|| (latestActorJobResultIdx !== undefined && index < latestActorJobResultIdx)
				) {
					markSuperseded(message, "job_terminal");
					continue;
				}
			}
			// 5. Cross-epoch delivered non-respondable ask
			if (
				!isRespondableRuntimeAsk(message)
				&& message.status === "delivered"
				&& hasSessionScope
				&& (
					(options.forSessionId && message.sessionId !== options.forSessionId)
					|| (options.forAttachmentEpoch && message.attachmentEpoch !== options.forAttachmentEpoch)
				)
			) {
				markSuperseded(message, "session_closed");
				continue;
			}
		}
	}

	// 4. Multiple surviving open asks for the same (from, jobId) or same (from, request family)
	const latestAskIndexByKey = new Map();
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		const key = askDedupeKey(message);
		if (key) latestAskIndexByKey.set(key, index);
	}
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		const key = askDedupeKey(message);
		if (key && index < latestAskIndexByKey.get(key)) {
			markSuperseded(message, "request_replaced");
		}
	}

	// 5b. Coalesce multiple surviving open passive notify messages from the same actor
	const latestPassiveNotifyIndexByActor = new Map();
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		if (message.type === "notify" && message.metadata?.kind !== "analysis_handoff" && message.from) {
			latestPassiveNotifyIndexByActor.set(message.from, index);
		}
	}
	for (const { index, message } of openEntries) {
		if (supersededReasonById.has(message.id)) continue;
		if (message.type === "notify" && message.metadata?.kind !== "analysis_handoff" && message.from) {
			const latestIdx = latestPassiveNotifyIndexByActor.get(message.from);
			if (latestIdx !== undefined && index < latestIdx) {
				markSuperseded(message, "coalesced_newer_notify");
			}
		}
	}

	// Live adapter check for surviving open asks with jobId + requestId
	if (typeof options.resolveLiveJob === "function") {
		const liveCache = new Map();
		for (const { message } of openEntries) {
			if (supersededReasonById.has(message.id)) continue;
			if (message.type !== "ask") continue;
			const jobId = String(message.metadata?.jobId ?? "").trim();
			const requestId = String(message.metadata?.requestId ?? "").trim();
			if (!jobId || !requestId) continue;
			const backend = inferRuntimeMessageBackend(message);
			const cacheKey = `${backend ?? ""}\0${jobId}`;
			let check;
			if (liveCache.has(cacheKey)) {
				check = liveCache.get(cacheKey);
			} else {
				try {
					check = await options.resolveLiveJob({ backend, jobId, message });
				} catch {
					check = { checked: false };
				}
				liveCache.set(cacheKey, check);
			}
			if (!check || check.checked !== true) continue;
			if (check.live === false) {
				markSuperseded(message, check.reason ?? "request_gone");
				continue;
			}
			if (Object.hasOwn(check, "job")) {
				const liveJob = check.job;
				const liveRequestId = liveJob?.status === "input_required"
					? String(liveJob.pendingRequest?.id ?? "").trim()
					: "";
				if (!liveJob || liveJob.status !== "input_required" || liveRequestId !== requestId) {
					markSuperseded(message, check.reason ?? "request_gone");
				}
			}
		}
	}

	if (!supersededOrder.length) {
		return { snapshot: currentSnapshot, supersededIds: [], changed: false };
	}

	const settlements = supersededOrder.map((message) => ({
		messageId: message.id,
		status: "superseded",
		details: {
			...(options.actorId ? { actorId: options.actorId } : {}),
			...(options.sessionId ? { sessionId: options.sessionId } : {}),
			...(options.attachmentEpoch ? { attachmentEpoch: options.attachmentEpoch } : {}),
			...(message.metadata?.jobId ? { jobId: message.metadata.jobId } : {}),
			...(message.metadata?.requestId ? { requestId: message.metadata.requestId } : {}),
			reason: supersededReasonById.get(message.id),
		},
	}));
	await settleRuntimeMessages(runtime, settlements);
	const freshSnapshot = await readRuntimeSnapshot(runtime);
	return {
		snapshot: freshSnapshot,
		supersededIds: supersededOrder.map((message) => message.id),
		changed: true,
	};
}

export async function dismissRuntimeMailboxMessages(runtime, messageIds, options = {}) {
	const currentSnapshot = options.snapshot ?? await readRuntimeSnapshot(runtime);
	const ids = Array.isArray(messageIds)
		? [...new Set(messageIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
		: [];
	if (!ids.length) return { snapshot: currentSnapshot, dismissedIds: [] };
	const targetTo = options.to;
	const reason = options.reason ?? "dismissed_by_user";
	const items = [];
	const dismissedIds = [];
	for (const id of ids) {
		const message = findCollectionItem(currentSnapshot.messages, "id", id);
		if (!message || (message.status !== "queued" && message.status !== "delivered")) continue;
		if (targetTo && message.to !== targetTo) continue;
		items.push({
			messageId: message.id,
			status: "superseded",
			details: {
				...(options.actorId ? { actorId: options.actorId } : {}),
				...(options.sessionId ? { sessionId: options.sessionId } : {}),
				...(options.attachmentEpoch ? { attachmentEpoch: options.attachmentEpoch } : {}),
				reason,
			},
		});
		dismissedIds.push(message.id);
	}
	if (!items.length) return { snapshot: currentSnapshot, dismissedIds: [] };
	await settleRuntimeMessages(runtime, items);
	const freshSnapshot = await readRuntimeSnapshot(runtime);
	return { snapshot: freshSnapshot, dismissedIds };
}

// Clear the Leader inbox, not history or live worker requests (unless includeAllAsks).
// Reuse existing superseded events so older readers also honor dismissal; append once.
export async function clearRuntimeMailbox(runtime, options = {}) {
	const details = options && typeof options === "object" ? options : {};
	const reconcileResult = await reconcileStaleRuntimeMailbox(runtime, await readRuntimeSnapshot(runtime), {
		to: RESEARCH_LEADER_ACTOR_ID,
		forSessionId: details.sessionId,
		forAttachmentEpoch: details.attachmentEpoch,
		resolveLiveJob: details.resolveLiveJob,
	});
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		let attachment = null;
		if (details.sessionId || details.requireAttachment) {
			attachment = runtimeActorAttachment(snapshot, RESEARCH_LEADER_ACTOR_ID, details.sessionId);
			if (!details.sessionId || !attachment || (details.attachmentEpoch && attachment.epoch !== details.attachmentEpoch)) {
				throw new RuntimeAttachmentChangedError(RESEARCH_LEADER_ACTOR_ID);
			}
		}
		const open = unconsumedRuntimeMessages(snapshot, { to: RESEARCH_LEADER_ACTOR_ID });
		const actorById = new Map((snapshot.actors ?? []).map((actor) => [actor.id, actor]));
		const { actionById, latestActionByJobId } = buildActionLookup(snapshot.actions);
		const includeAllAsks = details.includeAllAsks === true;
		const messages = includeAllAsks
			? open
			: open.filter((message) => {
				if (message.type !== "ask") return true;
				if (!isRespondableRuntimeAsk(message)) return true;
				if (actorById.get(message.from)?.retiredAt) return true;
				const matchedAction = findMatchedAskAction(message, actionById, latestActionByJobId);
				if (matchedAction && TERMINAL_ASK_ACTION_STATES.has(matchedAction.status)) return true;
				return false;
			});
		const eventScope = attachment?.epoch ?? details.sessionId ?? "mailbox-clear";
		const events = messages.map((message) => prepareRuntimeEvent(runtime, "message.superseded", {
			messageId: message.id,
			actorId: RESEARCH_LEADER_ACTOR_ID,
			...(details.sessionId ? { sessionId: details.sessionId } : {}),
			...(attachment?.epoch ? { attachmentEpoch: attachment.epoch } : {}),
			reason: details.reason ?? "mailbox_clear",
		}, { id: `message:${message.id}:superseded:${eventScope}` }));
		await writeRuntimeEvents(runtime, events);
		return {
			cleared: messages.length,
			reconciled: reconcileResult.supersededIds.length,
			retainedRequests: open.length - messages.length,
			dismissedIds: [...reconcileResult.supersededIds, ...messages.map((message) => message.id)],
		};
	});
}

export async function consumeRuntimeMessagesForAttachment(runtime, messageIds, details) {
	const ids = [...new Set(messageIds.map((messageId) => validateMessageId(messageId)))];
	validateActorId(details.actorId);
	if (!ids.length) return [];
	const sessionId = String(details.sessionId);
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeLedgerLock(runtime, async () => {
		await repairRuntimeLedgerTail(runtime);
		const snapshot = await readRuntimeSnapshot(runtime);
		const attachment = runtimeActorAttachment(snapshot, details.actorId, sessionId);
		if (!attachment || (details.attachmentEpoch && attachment.epoch !== details.attachmentEpoch)) {
			return ids.map((messageId) => ({ messageId, status: "stale_attachment", sessionId, attachmentEpoch: details.attachmentEpoch ?? null }));
		}
		const results = [];
		const events = [];
		for (const messageId of ids) {
			const message = findCollectionItem(snapshot.messages, "id", messageId);
			if (!message || TERMINAL_MESSAGE_STATES.has(message.status)) {
				results.push({ messageId, status: message?.status ?? "missing", sessionId, attachmentEpoch: attachment.epoch ?? null });
				continue;
			}
			const data = { messageId, sessionId, actorId: details.actorId, attachmentEpoch: attachment.epoch ?? null };
			events.push(prepareRuntimeEvent(runtime, "message.consumed", data, {
				id: `message:${messageId}:consumed:${attachment.epoch ?? sessionId}`,
			}));
			results.push({ ...data, status: "consumed" });
		}
		await writeRuntimeEvents(runtime, events);
		return results;
	});
}

export function pendingRuntimeMessages(snapshot, options = {}) {
	return snapshot.messages.filter((message) => {
		if (message.status !== "queued") return false;
		if (options.to && message.to !== options.to) return false;
		if (options.from && message.from !== options.from) return false;
		return true;
	});
}

export function unconsumedRuntimeMessages(snapshot, options = {}) {
	return snapshot.messages.filter((message) => {
		if (message.status !== "queued" && message.status !== "delivered") return false;
		if (options.to && message.to !== options.to) return false;
		if (options.from && message.from !== options.from) return false;
		if (options.forSessionId && message.status === "delivered" && message.sessionId === options.forSessionId) {
			if (!options.forAttachmentEpoch || message.attachmentEpoch === options.forAttachmentEpoch) return false;
		}
		return true;
	});
}

export async function reconcileSubagentRuntimeAsks(runtime, job, options = {}) {
	const jobId = String(job?.id ?? "").trim();
	const actorId = String(job?.actorId ?? "").trim();
	if (!jobId && !(options.matchActorId && actorId)) return [];
	const targetTo = options.to === undefined ? RESEARCH_LEADER_ACTOR_ID : options.to;
	const isNonRespondableInput = job?.status === "input_required"
		&& (job?.pendingRequest?.deliveryMode === "notify" || job?.pendingRequest?.respondable === false);
	const activeRequestId = job?.status === "input_required" && !isNonRespondableInput
		? String(job?.pendingRequest?.id ?? "").trim()
		: "";
	const snapshot = options.snapshot ?? await readRuntimeSnapshot(runtime);
	const items = [];
	const superseded = [];
	for (const message of snapshot.messages) {
		if (
			message.type !== "ask"
			|| (message.status !== "queued" && message.status !== "delivered")
		) continue;
		if (targetTo && message.to !== targetTo) continue;
		const matchesJob = Boolean(jobId && message.metadata?.jobId === jobId);
		const matchesActor = Boolean(options.matchActorId && actorId && message.from === actorId);
		if (!matchesJob && !matchesActor) continue;
		const requestId = String(message.metadata?.requestId ?? message.relatesTo ?? "").trim();
		if (activeRequestId && requestId === activeRequestId) continue;
		const backend = String(job?.backend ?? inferRuntimeMessageBackend(message) ?? "subagent").toLowerCase();
		const reason = options.reason ?? (
			activeRequestId
				? (backend === "codex" ? "codex_request_replaced" : "request_replaced")
				: (backend === "codex" ? `codex_job_${String(job?.status ?? "not_waiting")}` : `subagent_job_${String(job?.status ?? "not_waiting")}`)
		);
		items.push({
			messageId: message.id,
			status: "superseded",
			details: {
				...(jobId ? { jobId } : (message.metadata?.jobId ? { jobId: message.metadata.jobId } : {})),
				requestId: requestId || null,
				reason,
			},
		});
		superseded.push(message.id);
	}
	if (items.length) await settleRuntimeMessages(runtime, items);
	return superseded;
}

export const reconcileCodexRuntimeAsks = reconcileSubagentRuntimeAsks;


export function runtimeMessageText(message, actors = []) {
	return runtimeDirectedMessageCard(message, actors);
}
