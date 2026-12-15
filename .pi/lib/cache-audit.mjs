import { createHash } from "node:crypto";

const messageDigestCache = new WeakMap();

const digestValue = (value) => {
	const serialized = JSON.stringify(value) ?? "undefined";
	return {
		hash: createHash("sha256").update(serialized).digest("hex"),
		bytes: Buffer.byteLength(serialized),
	};
};

const digestMessage = (message) => {
	if (message && typeof message === "object") {
		const cached = messageDigestCache.get(message);
		if (cached) return cached;
		const info = digestValue(message);
		messageDigestCache.set(message, info);
		return info;
	}
	return digestValue(message);
};

// Keep only fingerprints in memory. Neither prompt text nor credentials leave
// this function; persisted reports contain counts and change locations only.
export function fingerprintProviderPayload(payload, model = {}, options = {}) {
	if (!payload || typeof payload !== "object") return undefined;
	const { messages, input, system, instructions, tools, ...settings } = payload;
	const history = Array.isArray(messages) ? messages : Array.isArray(input) ? input : undefined;
	if (!history) return undefined;
	const messageInfos = history.map(digestMessage);
	const systemInfo = digestValue([system, instructions]);
	const toolsInfo = digestValue(tools);
	const settingsInfo = digestValue(settings);
	const bytes = typeof options.rawBytes === "number"
		? options.rawBytes
		: typeof options.rawBody === "string"
			? Buffer.byteLength(options.rawBody)
			: messageInfos.reduce((sum, item) => sum + item.bytes, 0) + systemInfo.bytes + toolsInfo.bytes + settingsInfo.bytes;
	return {
		route: digestValue([model.provider, model.id, model.api, model.baseUrl]).hash,
		messages: messageInfos.map((item) => item.hash),
		system: systemInfo.hash,
		tools: toolsInfo.hash,
		settings: settingsInfo.hash,
		bytes,
	};
}

export function compareProviderPrefixes(previous, current) {
	if (!previous || !current) return undefined;
	let commonMessages = 0;
	while (commonMessages < previous.messages.length && previous.messages[commonMessages] === current.messages[commonMessages]) commonMessages++;
	const changed = ["route", "system", "tools", "settings"].filter((key) => previous[key] !== current[key]);
	const firstChangedMessage = commonMessages < previous.messages.length ? commonMessages : null;
	return {
		previousMessages: previous.messages.length,
		commonMessages,
		firstChangedMessage,
		changed,
		appendOnly: firstChangedMessage === null && changed.length === 0,
	};
}

export function inspectCacheHeaders(headers, sessionId) {
	const value = (name) => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
	const goSession = value("x-opencode-session");
	return {
		opencodeSessionPresent: typeof goSession === "string" && goSession.length > 0,
		opencodeSessionMatches: goSession === sessionId,
		affinityPresent: typeof value("x-session-affinity") === "string",
	};
}

export function summarizeCacheAudit(report) {
	if (!report) return "Cache audit has no completed request yet.";
	const comparison = report.prefix;
	const prefix = !comparison ? "first request / no comparison"
		: comparison.appendOnly ? "observed request prefix unchanged"
			: `request changed: ${[...comparison.changed, ...(comparison.firstChangedMessage === null ? [] : [`message[${comparison.firstChangedMessage}]`])].join(", ")}`;
	return `Cache audit #${report.sequence}: ${prefix}; cached=${report.usage.cacheRead}, input=${report.usage.input}. This checks request structure, not backend cache residency or billing.`;
}
