const integer = (value, fallback) => {
	if (value === undefined) return fallback;
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0) throw new Error("Runtime memory limits must be non-negative integers");
	return number;
};

// Captured by each new Host. Updating a checkout never changes a running Host.
export function runtimeMemoryPolicy(env = process.env) {
	return {
		idleMs: integer(env.RESEARCH_PI_SUBAGENT_IDLE_MS, 15 * 60_000),
		warmLimit: integer(env.RESEARCH_PI_WARM_SUBAGENTS, 4),
		providerIdleMs: integer(env.RESEARCH_PI_PROVIDER_IDLE_MS, 60_000),
		eventBytes: integer(env.RESEARCH_PI_EVENT_CACHE_BYTES, 256 * 1024),
		ledgerBytes: integer(env.RESEARCH_PI_LEDGER_CACHE_BYTES, 64 * 1024 * 1024),
		historyEntries: integer(env.RESEARCH_PI_HISTORY_WINDOW, 200),
		sessionBytes: integer(env.RESEARCH_PI_SESSION_CACHE_BYTES, 8 * 1024 * 1024),
	};
}

const DROPPED_EVENT_KEYS = new Set(["raw", "result", "args"]);
const COALESCABLE_DELTA_TYPES = new Set(["assistant_delta", "thinking_delta"]);
const MAX_RETAINED_TEXT_CHARS = 4000;
const EVENT_RING_STATE = new WeakMap();
const EVENT_ITEM_BYTES = new WeakMap();

function eventItemBytes(item) {
	let bytes = EVENT_ITEM_BYTES.get(item);
	if (bytes === undefined) {
		bytes = Buffer.byteLength(JSON.stringify(item));
		EVENT_ITEM_BYTES.set(item, bytes);
	}
	return bytes;
}

function getRingState(events) {
	let state = EVENT_RING_STATE.get(events);
	if (!state || state.length !== events.length || (events.length > 0 && (state.first !== events[0] || state.last !== events[events.length - 1]))) {
		let bytes = 0;
		for (let i = 0; i < events.length; i += 1) bytes += eventItemBytes(events[i]);
		state = { bytes, length: events.length, first: events[0], last: events[events.length - 1] };
		EVENT_RING_STATE.set(events, state);
	}
	return state;
}

export function retainEvent(events, event, byteLimit, maxEvents = 240) {
	// The canonical transcript and display journal own full tool output. The
	// owner's recent-event ring only needs progress and a journal reference.
	const retained = {};
	for (const [key, value] of Object.entries(event)) {
		if (DROPPED_EVENT_KEYS.has(key)) continue;
		retained[key] = (key === "text" || key === "summary") && typeof value === "string"
			? value.slice(0, MAX_RETAINED_TEXT_CHARS)
			: value;
	}
	const state = getRingState(events);
	if (byteLimit) {
		const prev = events.length > 0 ? events[events.length - 1] : null;
		const canCoalesce = Boolean(
			prev
			&& COALESCABLE_DELTA_TYPES.has(retained.type)
			&& prev.type === retained.type
			&& prev.turn === retained.turn
			&& prev.itemId === retained.itemId
			&& typeof prev.text === "string"
			&& typeof retained.text === "string"
			&& prev.text.length + retained.text.length <= MAX_RETAINED_TEXT_CHARS,
		);
		let coalesced = false;
		if (canCoalesce) {
			const merged = { ...prev, ...retained, text: prev.text + retained.text };
			const mergedBytes = Buffer.byteLength(JSON.stringify(merged));
			if (mergedBytes <= byteLimit) {
				const prevBytes = eventItemBytes(prev);
				EVENT_ITEM_BYTES.set(merged, mergedBytes);
				events[events.length - 1] = merged;
				state.bytes += mergedBytes - prevBytes;
				coalesced = true;
			}
		}
		if (!coalesced) {
			const retainedBytes = Buffer.byteLength(JSON.stringify(retained));
			if (retainedBytes <= byteLimit) {
				EVENT_ITEM_BYTES.set(retained, retainedBytes);
				events.push(retained);
				state.bytes += retainedBytes;
			}
		}
	}
	while (events.length > maxEvents || state.bytes > byteLimit) {
		const removed = events.shift();
		if (removed === undefined) {
			state.bytes = 0;
			break;
		}
		state.bytes -= eventItemBytes(removed);
	}
	if (state.bytes < 0) state.bytes = 0;
	state.length = events.length;
	state.first = events[0];
	state.last = events[events.length - 1];
	return events;
}
