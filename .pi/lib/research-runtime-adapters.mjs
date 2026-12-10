const subagentAdapters = new Map();
let runtimeUiAdapter;
let hostCapabilityUiAdapter;
let hostCapabilityRequestAdapter;

function normalizeBackend(backend) {
	const value = String(backend ?? "").trim().toLowerCase();
	if (!value) throw new Error("A subagent backend name is required");
	return value;
}

export function registerSubagentRuntimeAdapter(backend, adapter) {
	const key = normalizeBackend(backend);
	subagentAdapters.set(key, adapter);
	return () => { if (subagentAdapters.get(key) === adapter) subagentAdapters.delete(key); };
}

export function getSubagentRuntimeAdapter(backend) {
	return subagentAdapters.get(normalizeBackend(backend));
}

export function registerRuntimeUiAdapter(adapter) {
	runtimeUiAdapter = adapter;
}

export function getRuntimeUiAdapter() {
	return runtimeUiAdapter;
}

export function registerHostCapabilityUiAdapter(adapter) {
	hostCapabilityUiAdapter = adapter;
}

export function getHostCapabilityUiAdapter() {
	return hostCapabilityUiAdapter;
}

// Unobserved native subagents ask their owning Leader to review a capability.
// An attached conversation can prefer its own User-facing UI. Both routes use
// the project-boundary policy and its existing grant ledger.
export function registerHostCapabilityRequestAdapter(adapter) {
	hostCapabilityRequestAdapter = adapter;
}

export function getHostCapabilityRequestAdapter() {
	return hostCapabilityRequestAdapter;
}

const leaderAttachmentListeners = new Set();

export function registerLeaderAttachmentListener(listener) {
	leaderAttachmentListeners.add(listener);
	return () => { leaderAttachmentListeners.delete(listener); };
}

export async function notifyLeaderAttachmentChanged(event) {
	for (const listener of [...leaderAttachmentListeners]) {
		try { await listener(event); } catch {}
	}
}
