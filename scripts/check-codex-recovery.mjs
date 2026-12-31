// Use the installed Pi transport and loopback sockets, without a real account.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { openaiCodexProvider } from "../node_modules/@earendil-works/pi-ai/dist/providers/openai-codex.js";
import {
	stream, closeOpenAICodexWebSocketSessions as closeSessions,
	getOpenAICodexWebSocketDebugStats as stats,
} from "../node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js";

const originalNow = Date.now;
let now = originalNow();
Date.now = () => now;
const completed = { type: "response.completed", response: { id: "resp_offline", status: "completed", output: [] } };
let upgrades = 0, httpCalls = 0, frames = 0, behavior = "reject";
const server = createServer((req, res) => {
	httpCalls++;
	req.resume();
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end("data: " + JSON.stringify(completed) + "\n\n");
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
	upgrades++;
	if (behavior === "reject") return socket.end("HTTP/1.1 503 Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
	wss.handleUpgrade(req, socket, head, ws => {
		ws.on("message", data => {
			assert.equal(JSON.parse(data).type, "response.create");
			frames++;
			if (behavior === "pause") return wss.emit("paused", ws);
			if (behavior === "interrupted") {
				ws.send(JSON.stringify({ type: "response.created", response: { id: "resp_started" } }));
				ws.close(1011, "fixture disconnect");
			} else if (behavior === "api-error") {
				ws.send(JSON.stringify({ type: "error", code: "invalid_request", message: "fixture rejection" }));
			} else ws.send(JSON.stringify(completed));
		});
	});
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const model = { ...openaiCodexProvider().getModels().at(-1), baseUrl: "http://127.0.0.1:" + server.address().port };
const apiKey = "test." + Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64") + ".test";
function run(sessionId, options = {}) {
	return stream(model, { messages: [{ role: "user", content: "offline test", timestamp: now }] },
		{ sessionId, apiKey, transport: "auto", timeoutMs: 3000, websocketConnectTimeoutMs: 2000, maxRetries: 0, ...options }).result();
}
async function ok(sessionId, options) {
	const message = await run(sessionId, options);
	assert.equal(message.stopReason, "stop", message.errorMessage);
	return message;
}
try {
	const first = await ok("one");
	assert.equal(first.diagnostics?.find(d => d.type === "provider_transport_failure")?.details.fallbackTransport, "sse");
	assert.deepEqual([upgrades, httpCalls], [1, 1]);
	for (const delay of [60000, 120000, 240000, 300000, 300000]) {
		const before = upgrades;
		now += delay - 1;
		await ok("one");
		assert.equal(upgrades, before, "reconnected during cooldown");
		now++;
		await ok("one");
		assert.equal(upgrades, before + 1, "missed WebSocket recovery at " + delay + "ms");
	}
	console.log("PASS pre-stream fallback and bounded 1/2/4/5/5 minute backoff");
	behavior = "ok";
	const before = upgrades;
	await ok("other");
	assert.equal(upgrades, before + 1);
	now += 300000;
	await ok("one", { transport:"sse" });
	assert.equal(upgrades, before + 1);
	behavior = "pause";
	const paused = once(wss,"paused",{signal:AbortSignal.timeout(3000)});
	const pending = ok("one");
	const [socket] = await paused;
	const previous = httpCalls;
	await ok("one");
	assert.equal(upgrades, before + 2);
	assert.equal(httpCalls, previous + 1);
	behavior = "ok";
	socket.send(JSON.stringify(completed));
	await pending;
	await ok("one");
	assert.equal(stats("one").websocketFallbackActive, false);
	assert.equal(stats("one").connectionsReused, 1);
	assert.equal(httpCalls, previous + 1);
	console.log("PASS session isolation, explicit SSE, single concurrent probe, recovery and socket reuse");
	behavior = "interrupted";
	const sent = frames;
	const partial = await run("one");
	assert.equal(partial.stopReason, "error");
	assert.equal(partial.diagnostics?.find(d => d.type === "provider_transport_failure")?.details.eventsEmitted, true);
	assert.deepEqual([frames, httpCalls], [sent+1, previous+1], "interrupted stream replayed");
	behavior = "ok";
	await ok("one");
	assert.equal(httpCalls, previous + 2);
	now += 60000;
	await ok("one");
	assert.equal(stats("one").websocketFallbackActive, false);
	assert.equal(httpCalls, previous + 2);
	console.log("PASS no replay after streaming, cooldown reset on success");
	behavior = "reject";
	await ok("cancel");
	now += 60000;
	const controller = new AbortController();
	behavior = "pause";
	const wait = once(wss,"paused",{signal:AbortSignal.timeout(3000)});
	const cancelled = run("cancel", {signal:controller.signal});
	await wait;
	controller.abort();
	assert.equal((await cancelled).stopReason,"aborted");
	const attempts = httpCalls;
	behavior = "api-error";
	assert.match((await run("cancel")).errorMessage, /fixture rejection/);
	behavior = "ok";
	await ok("cancel");
	assert.equal(httpCalls, attempts);
	assert.equal(stats("cancel").websocketFallbackActive, false);
	console.log("PASS user cancellation and provider errors release the probe without replay");
} finally {
	Date.now = originalNow;
	closeSessions();
	for (const client of wss.clients) client.terminate();
	wss.close();
	server.close();
	server.closeAllConnections();
}
