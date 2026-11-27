import { runtimeMessageContextText } from "./research-context.mjs";
import { messageWorkstreamId, normalizeWorkstreamId } from "./research-workstreams.mjs";
import { formatLeaderMailboxDigest } from "./subagent-message.mjs";

const WAKING_TYPES = new Set(["ask", "result", "steer"]);

/**
 * Classify a Leader mailbox message as "waking" or "passive".
 * - "waking": ask, result, steer, and notify with metadata.kind === "analysis_handoff"
 * - "passive": ordinary notify (including research_discussion and progress) and reply
 */
export function classifyLeaderMessage(message) {
	const type = String(message?.type ?? "notify");
	if (WAKING_TYPES.has(type)) return "waking";
	if (type === "notify" && message?.metadata?.kind === "analysis_handoff") return "waking";
	return "passive";
}

function isSuppressibleNotify(message) {
	return message?.type === "notify" && classifyLeaderMessage(message) === "passive";
}

/**
 * Derive a descriptive Leader attachment reason from session_start event.reason
 * and prior attachments/history in the Runtime snapshot.
 */
export function deriveLeaderAttachmentReason(eventReason, snapshot = null, sessionId = null) {
	const reason = String(eventReason ?? "").trim();
	const attachments = Array.isArray(snapshot?.attachments) ? snapshot.attachments : [];
	const currentLeader = attachments.find((item) => item?.actorId === "research-leader") ?? null;
	if (reason === "new" || reason === "fork") return "session_new";
	if (reason === "switch") return "session_switch";
	if (reason === "resume" || reason === "reload") {
		if (currentLeader && sessionId && currentLeader.sessionId !== sessionId) return "session_switch";
		return "session_resume";
	}
	const hasOtherCurrentLeader = Boolean(currentLeader && (!sessionId || currentLeader.sessionId !== sessionId));
	const hasPriorActivation = Array.isArray(snapshot?.activations)
		&& snapshot.activations.some((item) => item?.actorId === "research-leader" && (!sessionId || item.sessionId !== sessionId));
	const hasPriorRotation = Array.isArray(snapshot?.rotations) && snapshot.rotations.length > 0;
	const hasPriorInheritance = Array.isArray(snapshot?.inheritanceRequests) && snapshot.inheritanceRequests.length > 0;
	const hasPriorHandoff = Array.isArray(snapshot?.handoffs)
		&& snapshot.handoffs.some((item) => item?.actorId === "research-leader");
	const hasPriorWork = Boolean(snapshot?.projectState) || (snapshot?.revision ?? 0) > 0;
	if (hasOtherCurrentLeader || hasPriorActivation || hasPriorRotation || hasPriorInheritance || hasPriorHandoff || hasPriorWork) {
		return "session_switch";
	}
	return "initial_attach";
}

/**
 * Plan a Leader mailbox delivery batch from open unconsumed messages.
 * Performs supersedence, passive coalescing, waking/passive tiering,
 * and single vs coalesced-digest rendering.
 */
export function planLeaderMailboxBatch(openMessages = [], options = {}) {
	const rawMessages = Array.isArray(openMessages) ? openMessages : [];
	const seenMessageIds = new Set();
	const uniqueMessages = [];
	for (const message of rawMessages) {
		if (!message?.id || seenMessageIds.has(message.id)) continue;
		seenMessageIds.add(message.id);
		uniqueMessages.push(message);
	}

	const activeWorkstreamId = options.activeWorkstreamId
		? normalizeWorkstreamId(options.activeWorkstreamId, null)
		: null;
	const includeOtherWorkstreams = options.includeOtherWorkstreams === true;
	const messages = [];
	const deferredOtherWorkstreamMessages = [];
	for (const message of uniqueMessages) {
		const msgWorkstreamId = messageWorkstreamId(message);
		const isBlockingAsk = message.type === "ask" && Boolean(String(message.metadata?.requestId ?? "").trim());
		if (
			activeWorkstreamId
			&& !includeOtherWorkstreams
			&& msgWorkstreamId
			&& msgWorkstreamId !== activeWorkstreamId
			&& !isBlockingAsk
		) {
			deferredOtherWorkstreamMessages.push(message);
		} else {
			messages.push(message);
		}
	}

	const latestTerminalIndexByJob = new Map();
	const latestTerminalIndexByActor = new Map();

	for (const [index, message] of messages.entries()) {
		if (message?.type !== "result") continue;
		if (message.from) latestTerminalIndexByActor.set(message.from, index);
		const jobId = String(message?.metadata?.jobId ?? "").trim();
		if (jobId) latestTerminalIndexByJob.set(jobId, index);
	}

	const superseded = [];
	const supersededIds = new Set();

	for (const [index, message] of messages.entries()) {
		if (!message?.id) continue;
		const jobId = String(message?.metadata?.jobId ?? "").trim();
		if (isSuppressibleNotify(message)) {
			const latestResultIdx = message.from ? latestTerminalIndexByActor.get(message.from) : undefined;
			const latestJobResultIdx = jobId ? latestTerminalIndexByJob.get(jobId) : undefined;
			const hasLaterActorResult = latestResultIdx !== undefined && index < latestResultIdx;
			const hasLaterJobResult = latestJobResultIdx !== undefined && index < latestJobResultIdx;
			if (hasLaterActorResult || hasLaterJobResult) {
				superseded.push({ message, reason: "superseded_by_terminal_result" });
				supersededIds.add(message.id);
			}
		}
	}

	// Coalesce multiple surviving passive notify messages from the same actorId, keeping only the latest.
	const latestNotifyIndexByActor = new Map();
	for (const [index, message] of messages.entries()) {
		if (!message?.id || supersededIds.has(message.id)) continue;
		if (isSuppressibleNotify(message) && message.from) {
			latestNotifyIndexByActor.set(message.from, index);
		}
	}
	for (const [index, message] of messages.entries()) {
		if (!message?.id || supersededIds.has(message.id)) continue;
		if (isSuppressibleNotify(message) && message.from) {
			const latestIdx = latestNotifyIndexByActor.get(message.from);
			if (latestIdx !== undefined && index < latestIdx) {
				superseded.push({ message, reason: "coalesced_newer_notify" });
				supersededIds.add(message.id);
			}
		}
	}

	const remaining = messages.filter(
		(message) => message?.id && !supersededIds.has(message.id),
	);
	const wakingMessages = [];
	const passiveMessages = [];
	for (const message of remaining) {
		if (classifyLeaderMessage(message) === "waking") wakingMessages.push(message);
		else passiveMessages.push(message);
	}

	const shouldWake = wakingMessages.length > 0;
	const wakeOnly = options.wakeOnly === true;
	const deliverableMessages = wakeOnly && !shouldWake ? [] : remaining;
	const deferredPassiveMessages = wakeOnly && !shouldWake ? passiveMessages : [];
	const triggerTurn = deliverableMessages.length > 0 && shouldWake && options.triggerTurn !== false;

	let delivery = null;
	if (deliverableMessages.length === 1) {
		const single = deliverableMessages[0];
		delivery = {
			mode: "single",
			content: runtimeMessageContextText(single),
			messageIds: [single.id],
			details: {
				messageId: single.id,
				type: single.type,
				from: single.from,
				to: single.to,
				requestId: single.metadata?.requestId ?? null,
				jobId: single.metadata?.jobId ?? null,
				backend: single.metadata?.backend ?? null,
				status: single.metadata?.status ?? single.status ?? null,
				requestKind: single.metadata?.requestKind ?? null,
				secret: single.metadata?.secret === true,
				transient: true,
			},
		};
	} else if (deliverableMessages.length > 1) {
		const ids = deliverableMessages.map((message) => message.id);
		const actorSet = [...new Set(deliverableMessages.map((message) => message.from).filter(Boolean))];
		delivery = {
			mode: "digest",
			content: formatLeaderMailboxDigest(deliverableMessages, {
				actors: options.actors,
				currentSessionId: options.currentSessionId ?? options.sessionId,
			}),
			messageIds: ids,
			details: {
				messageIds: ids,
				type: "digest",
				from: actorSet.length === 1 ? actorSet[0] : "runtime-mailbox",
				to: deliverableMessages[0]?.to ?? "research-leader",
				count: deliverableMessages.length,
				wakingCount: wakingMessages.length,
				passiveCount: passiveMessages.length,
				hasBlockingAsk: deliverableMessages.some((message) => message.type === "ask" && Boolean(message.metadata?.requestId)),
				transient: true,
			},
		};
	}

	return {
		superseded,
		wakingMessages,
		passiveMessages,
		deliverableMessages,
		deferredPassiveMessages,
		deferredOtherWorkstreamMessages,
		shouldWake,
		triggerTurn,
		delivery,
	};
}
