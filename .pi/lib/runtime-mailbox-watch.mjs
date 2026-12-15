import { unwatchFile, watchFile } from "node:fs";

export function createRuntimeMailboxWatcher({
	intervalMs = 250,
	maxRetryMs = 5000,
	debounceMs = 0,
	canWake,
	drain,
	onDelivered,
	onWarning,
	retryWhen,
}) {
	let watch = null;

	const resolveDebounceMs = () => {
		const ms = typeof debounceMs === "function" ? Number(debounceMs()) : Number(debounceMs ?? 0);
		return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
	};

	const isWakeAllowed = (ctx) => (typeof canWake === "function" ? Boolean(canWake(ctx)) : true);
	const isBlocked = (ctx) => Boolean(retryWhen?.(ctx)) || !isWakeAllowed(ctx);

	const clearDebounce = (owner) => {
		if (!owner?.debounceTimer) return;
		clearTimeout(owner.debounceTimer);
		owner.debounceTimer = null;
	};

	const stop = () => {
		if (!watch) return;
		unwatchFile(watch.path, watch.listener);
		clearTimeout(watch.retryTimer);
		clearDebounce(watch);
		watch = null;
	};

	const cancelDebounce = () => {
		if (!watch) return;
		clearDebounce(watch);
	};

	const scheduleDebounced = (owner) => {
		if (watch !== owner) return;
		const delay = resolveDebounceMs();
		if (delay <= 0) {
			if (!isWakeAllowed(owner.ctx)) {
				owner.blocked = true;
				owner.retryAt = Date.now() + owner.retryDelay;
				schedule(owner);
				return;
			}
			void scanNow(owner);
			return;
		}
		clearDebounce(owner);
		owner.debounceTimer = setTimeout(() => {
			owner.debounceTimer = null;
			if (watch !== owner) return;
			if (!isWakeAllowed(owner.ctx)) {
				owner.blocked = true;
				owner.retryAt = Date.now() + owner.retryDelay;
				schedule(owner);
				return;
			}
			void scanNow(owner);
		}, delay);
		owner.debounceTimer.unref?.();
	};

	// While delivery is deferred, poll readiness cheaply. Do not drain the
	// mailbox just because the Leader is busy. Backoff covers backends that
	// become ready without appending a ledger event.
	const schedule = (owner) => {
		if (watch !== owner || owner.retryTimer) return;
		owner.retryTimer = setTimeout(() => {
			owner.retryTimer = null;
			if (watch !== owner) return;
			const wakeAllowed = isWakeAllowed(owner.ctx);
			const blocked = Boolean(retryWhen?.(owner.ctx)) || !wakeAllowed;
			const becameReady = owner.blocked && !blocked;
			owner.blocked = blocked;
			if (!wakeAllowed) {
				schedule(owner);
				return;
			}
			if (becameReady) {
				scheduleDebounced(owner);
			} else if (Date.now() >= owner.retryAt) {
				void scanNow(owner);
			} else {
				schedule(owner);
			}
		}, intervalMs);
		owner.retryTimer.unref?.();
	};

	const scanNow = async (owner) => {
		if (watch !== owner) return;
		if (!isWakeAllowed(owner.ctx)) {
			owner.blocked = true;
			owner.retryAt = Date.now() + owner.retryDelay;
			schedule(owner);
			return;
		}
		if (owner.running) {
			owner.rescanRequested = true;
			return;
		}
		clearTimeout(owner.retryTimer);
		owner.retryTimer = null;
		clearDebounce(owner);
		owner.running = true;
		owner.rescanRequested = false;
		let pending = false;
		try {
			const result = await drain(owner.runtime, owner.ctx);
			if (watch !== owner) return;
			if (result === null) { stop(); return; }
			const delivered = typeof result === "number" ? result : result.delivered;
			pending = typeof result === "number" ? isBlocked(owner.ctx) : result.pending;
			if (delivered) {
				owner.retryDelay = intervalMs;
				await onDelivered?.(owner.ctx, delivered);
			}
			owner.lastWarning = "";
		} catch (error) {
			if (watch !== owner) return;
			pending = true;
			const message = `Runtime mailbox wake failed: ${error instanceof Error ? error.message : String(error)}`;
			if (message !== owner.lastWarning) await onWarning?.(owner.ctx, message);
			owner.lastWarning = message;
		} finally {
			owner.running = false;
			if (watch === owner) {
				if (owner.rescanRequested) queueMicrotask(() => scheduleDebounced(owner));
				else if (pending) {
					owner.blocked = isBlocked(owner.ctx);
					owner.retryAt = Date.now() + owner.retryDelay;
					owner.retryDelay = Math.min(maxRetryMs, owner.retryDelay * 2);
					schedule(owner);
				}
			}
		}
	};

	const sameContext = (left, right) => {
		if (left === right) return true;
		if (!left || !right) return false;
		const leftSessionId = left.sessionManager?.getSessionId?.();
		const rightSessionId = right.sessionManager?.getSessionId?.();
		return Boolean(leftSessionId && rightSessionId && leftSessionId === rightSessionId && left.cwd === right.cwd);
	};

	const start = (activeRuntime, ctx) => {
		if (watch && watch.path === activeRuntime.ledgerPath && sameContext(watch.ctx, ctx)) {
			watch.runtime = activeRuntime;
			watch.ctx = ctx;
			return;
		}
		stop();
		const owner = { path: activeRuntime.ledgerPath, runtime: activeRuntime, ctx,
			running: false, rescanRequested: false, retryTimer: null, debounceTimer: null, lastWarning: "", listener: null,
			retryDelay: intervalMs, retryAt: 0, blocked: isBlocked(ctx) };
		owner.listener = (current, previous) => {
			if (current.mtimeMs === previous.mtimeMs && current.ctimeMs === previous.ctimeMs
				&& current.size === previous.size && current.ino === previous.ino) return;
			owner.retryDelay = intervalMs;
			scheduleDebounced(owner);
		};
		watch = owner;
		watchFile(owner.path, { persistent: false, interval: intervalMs }, owner.listener);
		// Cover writes between subscription and fs.watchFile's first stat sample.
		schedule(owner);
	};

	// Explicit lifecycle wakes bypass backoff, but occur on a later tick because
	// native compact events precede the transition to idle.
	const wake = () => {
		if (!watch) return;
		watch.retryDelay = intervalMs;
		watch.retryAt = 0;
		if (watch.running) watch.rescanRequested = true;
		else schedule(watch);
	};
	return { start, stop, wake, cancelDebounce };
}
