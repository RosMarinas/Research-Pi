import { createServer, createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

const DEFAULT_ACTION_TIMEOUT_MS = 30_000;

/** Probe whether a Unix domain socket currently has a live listener (fail-safe true on unknown/timeout). */
export function isSocketAlive(socketPath, timeoutMs = 500) {
	return new Promise((resolve) => {
		let settled = false;
		const socket = createConnection(socketPath);
		const finish = (alive) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(alive);
		};
		const timer = setTimeout(() => finish(true), timeoutMs);
		timer.unref?.();
		socket.once("connect", () => finish(true));
		socket.once("error", (error) => {
			finish(!(error?.code === "ECONNREFUSED" || error?.code === "ENOENT"));
		});
	});
}

export function createNdjsonReader({
	maxLineBytes = 1024 * 1024,
	onLine,
	onOverflow,
} = {}) {
	const decoder = new StringDecoder("utf8");
	let parts = [];
	let totalBytes = 0;
	let stopped = false;

	return function push(raw) {
		if (stopped) return;
		const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
		let start = 0;
		for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
			const slice = chunk.subarray(start, end);
			const lineBytes = totalBytes + slice.length;
			if (lineBytes > maxLineBytes) {
				stopped = true;
				parts = [];
				totalBytes = 0;
				onOverflow?.(new Error("NDJSON frame exceeded maximum line size"));
				return;
			}
			let line;
			if (parts.length === 0) {
				line = decoder.write(slice) + decoder.end();
			} else {
				parts.push(slice);
				const full = Buffer.concat(parts, lineBytes);
				parts = [];
				totalBytes = 0;
				line = decoder.write(full) + decoder.end();
			}
			if (onLine(line) === false) {
				stopped = true;
				return;
			}
			if (stopped) return;
			start = end + 1;
		}
		if (start < chunk.length) {
			const tail = chunk.subarray(start);
			totalBytes += tail.length;
			if (totalBytes > maxLineBytes) {
				stopped = true;
				parts = [];
				totalBytes = 0;
				onOverflow?.(new Error("NDJSON frame exceeded maximum line size"));
				return;
			}
			parts.push(tail);
		}
	};
}

export async function createDesktopTerminal({ path, instance, terminal, state, stop, reconnectWeb, onObserversChanged = () => {} }) {
	const clients = new Set(), actions = new Map();
	const observersChanged = () =>
		onObserversChanged([...clients].filter((s) => (s.attached || s.attaching) && !s.destroyed).length);
	const hasPendingActions = (socket) => {
		for (const waiter of actions.values()) if (waiter.socket === socket) return true;
		return false;
	};
	const send = (socket, event) => { if (!socket.destroyed) socket.write(JSON.stringify(event) + "\n"); };
	const server = createServer((socket) => {
		clients.add(socket);
		let attached = false;
		socket.on("error", () => {});
		socket.on("close", () => {
			socket.attaching = false;
			socket.attached = false;
			clients.delete(socket);
			observersChanged();
			for (const [id, waiter] of actions) {
				if (waiter.socket === socket) {
					actions.delete(id);
					clearTimeout(waiter.timer);
					waiter.reject(new Error("Terminal disconnected during action"));
				}
			}
		});
		const onData = createNdjsonReader({
			maxLineBytes: 256 * 1024,
			onOverflow: () => socket.destroy(),
			onLine: (line) => {
				try {
					const input = JSON.parse(line);
					if (input.instance !== instance) {
						socket.destroy();
						return false;
					}
					if (input.type === "status") send(socket, { type: "status", instance, state: state() });
					else if (input.type === "web.reconnect") send(socket, { type: "web.reconnect", instance, accepted: reconnectWeb?.() === true });
					else if (input.type === "stop") { send(socket, { type: "stopping" }); stop(); }
					else if (input.type === "attach") {
						socket.observer = input.observer === true;
						if (socket.attaching || attached) return;
						socket.attaching = true;
						observersChanged();
						void Promise.resolve(terminal.snapshot(socket)).then((snapshot) => {
							socket.attaching = false;
							if (socket.destroyed) {
								observersChanged();
								return;
							}
							send(socket, { type: "terminal_snapshot", ...snapshot });
							attached = true;
							socket.attached = true;
							observersChanged();
						}).catch(() => {
							socket.attaching = false;
							if (!socket.destroyed) socket.destroy();
						});
					} else if (attached && input.type === "action_result") {
						const waiter = actions.get(input.id);
						if (waiter?.socket === socket) {
							actions.delete(input.id);
							clearTimeout(waiter.timer);
							socket.actionPaused = hasPendingActions(socket);
							input.error ? waiter.reject(new Error(input.error)) : waiter.resolve(input.result);
						}
					}
					else if (attached && input.type === "input" && typeof input.data === "string" && input.data.length <= 64 * 1024) terminal.write(input.data, socket);
					else if (attached && input.type === "capabilities") terminal.capabilities?.({ kitty: input.kitty === true }, socket);
					else if (attached && input.type === "resize" && Number.isInteger(input.cols) && Number.isInteger(input.rows)
						&& input.cols >= 20 && input.cols <= 300 && input.rows >= 8 && input.rows <= 150) terminal.resize(input.cols, input.rows, socket);
				} catch {
					socket.destroy();
					return false;
				}
			},
		});
		socket.on("data", onData);
	});
	const listenServer = (srv, targetPath) =>
		new Promise((resolve, reject) => {
			const onError = (error) => {
				srv.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				srv.off("error", onError);
				resolve();
			};
			srv.once("error", onError);
			srv.once("listening", onListening);
			srv.listen(targetPath);
		});
	try {
		await listenServer(server, path);
	} catch (error) {
		if (process.platform !== "win32" && error?.code === "EADDRINUSE" && !(await isSocketAlive(path))) {
			await unlink(path).catch((unlinkErr) => {
				if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
			});
			await listenServer(server, path);
		} else {
			throw error;
		}
	}
	if (process.platform !== "win32") await chmod(path, 0o600);
	return {
		broadcast(event) {
			if (!["terminal", "terminal_resize", "link", "navigate"].includes(event.type)) return;
			for (const socket of clients) if (socket.attached && !socket.actionPaused) {
				if (socket.writableLength > 2 * 1024 * 1024) socket.destroy();
				else send(socket, event);
			}
		},
		activeClient() {
			let last = null;
			for (const socket of clients) {
				if (socket.attached && !socket.destroyed && !socket.observer) last = socket;
			}
			return last;
		},
		requestAction(socket, action, params = {}, timeoutMs = DEFAULT_ACTION_TIMEOUT_MS) {
			if (!socket?.attached || socket.destroyed || socket.observer) return Promise.reject(new Error("This action needs an attached desktop terminal"));
			const id = randomUUID();
			socket.actionPaused = true;
			return new Promise((resolve, reject) => {
				const waiter = { socket, resolve, reject, timer: null };
				waiter.timer = setTimeout(() => {
					if (actions.get(id) !== waiter) return;
					actions.delete(id);
					socket.actionPaused = hasPendingActions(socket);
					reject(new Error("Terminal client action timed out"));
				}, timeoutMs);
				waiter.timer.unref?.();
				actions.set(id, waiter);
				send(socket, { type: "client_action", id, action, params });
			});
		},
		detach() { for (const socket of clients) if (socket.attached && !socket.observer) socket.end(); },
		async close() {
			for (const [id, waiter] of actions) {
				actions.delete(id);
				clearTimeout(waiter.timer);
				waiter.reject(new Error("Terminal closed during action"));
			}
			for (const socket of clients) socket.destroy();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

export function residentRequest(record, type = "status") {
	return new Promise((resolve, reject) => {
		const socket = createConnection(record.terminalSocket);
		let settled = false;
		const finish = (err, value) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			if (err) reject(err);
			else resolve(value);
		};
		socket.setTimeout(2000, () => finish(new Error("Resident Pi did not respond")));
		socket.on("error", (err) => finish(err));
		socket.on("connect", () => socket.write(JSON.stringify({ type, instance: record.instance }) + "\n"));
		const onData = createNdjsonReader({
			maxLineBytes: 1024 * 1024,
			onOverflow: (err) => finish(err),
			onLine: (line) => {
				try {
					finish(null, JSON.parse(line));
				} catch (error) {
					finish(error);
				}
				return false;
			},
		});
		socket.on("data", onData);
		socket.on("close", () => finish(new Error("Resident Pi disconnected")));
	});
}

export async function attachResidentTerminal(record) {
	if (record.kind === "native-runtime") return (await import("./native-terminal-client.mjs")).attachNativeTerminal(record);
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Use pi web start for background access, or attach from an interactive terminal");
	const socket = createConnection(record.terminalSocket);
	const send = (event) => { if (!socket.destroyed) socket.write(JSON.stringify({ ...event, instance: record.instance }) + "\n"); };
	let attached = false, seq = 0;
	const resize = () => send({ type: "resize", cols: process.stdout.columns || 100, rows: process.stdout.rows || 30 });
	const detach = () => socket.end();
	const input = (data) => {
		const text = data.toString();
		if (text === "\x1d") detach(); // Ctrl+] detaches; Ctrl+C remains a native Pi key.
		else send({ type: "input", data: text });
	};
	try {
		await new Promise((resolve, reject) => {
			let settled = false;
			const finish = (err) => {
				if (settled) return;
				settled = true;
				if (err) reject(err);
				else resolve();
			};
			socket.on("error", (err) => finish(err));
			socket.on("close", () => finish());
			socket.on("connect", () => send({ type: "attach" }));
			const onData = createNdjsonReader({
				maxLineBytes: 4 * 1024 * 1024,
				onOverflow: (err) => {
					socket.destroy();
					finish(err);
				},
				onLine: (line) => {
					let event;
					try {
						event = JSON.parse(line);
					} catch {
						return;
					}
					if (event?.type === "terminal_snapshot") {
						process.stdout.write(event.data); seq = event.seq;
						if (!attached) {
							attached = true; process.stdin.setRawMode(true); process.stdin.resume();
							process.stdin.on("data", input); process.stdin.on("end", detach); process.stdout.on("resize", resize);
							process.on("SIGHUP", detach); process.on("SIGTERM", detach); resize();
						}
					} else if (event?.type === "terminal" && event.seq > seq) { seq = event.seq; process.stdout.write(event.data); }
					else if (event?.type === "link") process.stderr.write("\nResearch Pi Web: " + event.url + "\n");
				},
			});
			socket.on("data", onData);
		});
	} finally {
		socket.destroy();
		process.stdin.off("data", input); process.stdin.off("end", detach); process.stdout.off("resize", resize);
		process.off("SIGHUP", detach); process.off("SIGTERM", detach);
		if (attached) { process.stdin.setRawMode(false); process.stdin.pause(); process.stdout.write("\x1b[?25h\x1b[?2004l\x1b[0m\n"); }
	}
}
