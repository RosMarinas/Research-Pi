import { runtimeResearchTrack } from "./research-runtime.mjs";

const ACTIVE_EXEC_STATUSES = new Set(["starting", "running", "cancelling"]);
const OPEN_MSG_STATUSES = new Set(["queued", "delivered"]);

/** Map each actorId to its latest Runtime action entry (last-wins order). */
export function latestActionsByActor(actions = []) {
	const latest = new Map();
	for (const action of actions || []) {
		if (action?.actorId) latest.set(action.actorId, action);
	}
	return latest;
}

/** Map each actorId to its latest open (queued/delivered) ask addressed to `"user"`. */
export function openUserAsksByActor(messages = []) {
	const asks = new Map();
	for (const msg of messages || []) {
		if (msg?.type === "ask" && msg.to === "user" && OPEN_MSG_STATUSES.has(msg.status)) {
			asks.set(msg.from, msg);
		}
	}
	return asks;
}

/**
 * Resolve the authoritative current research track `{ ref, label, status }` from a
 * Runtime snapshot, accounting for active transitions before falling back to `runtimeResearchTrack`.
 */
export function authoritativeResearchTrack(snapshot) {
	const current = runtimeResearchTrack(snapshot);
	const ref = (snapshot?.activeTransition?.trackRef && !snapshot?.activeTransition?.id
		? snapshot.activeTransition.trackRef
		: current?.ref) || "project:initial";
	const label = (snapshot?.activeTransition?.to && !snapshot?.activeTransition?.id
		? snapshot.activeTransition.to
		: current?.label) || "";
	return { ref, label, status: current?.status || "active" };
}

/**
 * Classify a Runtime actor into its canonical display group shared by TUI and Web UI:
 * `"retired" | "user" | "waiting" | "running" | "standby"`.
 */
export function classifyActorDisplayGroup({ action, ask, retired = false } = {}) {
	if (retired) return "retired";
	if (ask) return "user";
	const status = action?.status;
	if (status === "input_required" || status === "waiting") return "waiting";
	if (ACTIVE_EXEC_STATUSES.has(status)) return "running";
	return "standby";
}
