import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import tokenSpeed from "../vendor/pi-token-speed-0.11.0/index.ts";
import { PerformanceFooterComponent } from "../lib/performance-footer.mjs";

const WIDGET_KEY = "research_performance";
const COALESCE_INTERVAL_MS = 150;

export default function researchTokenSpeed(pi: ExtensionAPI) {
	let component: PerformanceFooterComponent | undefined;
	let requestRender: (() => void) | undefined;
	let lastEmittedAt = 0;
	let lastEmittedText: string | undefined;
	let hasPendingText = false;
	let pendingText: string | undefined;
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	const wrappedContexts = new WeakMap<ExtensionContext, ExtensionContext>();

	const applyTokenSpeed = (text: string | undefined) => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		hasPendingText = false;
		pendingText = undefined;
		if (!component) return;
		const previous = component.text;
		component.update(text);
		const formatted = component.text;
		lastEmittedAt = Date.now();
		if (formatted === previous && formatted === lastEmittedText) return;
		lastEmittedText = formatted;
		pi.events.emit("research:performance", formatted);
		requestRender?.();
	};

	const scheduleTokenSpeed = (text: string | undefined, immediate = false) => {
		if (!component) return;
		const now = Date.now();
		if (immediate || lastEmittedAt === 0 || now - lastEmittedAt >= COALESCE_INTERVAL_MS) {
			applyTokenSpeed(text);
			return;
		}
		pendingText = text;
		hasPendingText = true;
		if (!flushTimer) {
			flushTimer = setTimeout(() => {
				flushTimer = undefined;
				if (!hasPendingText) return;
				applyTokenSpeed(pendingText);
			}, Math.max(1, COALESCE_INTERVAL_MS - (now - lastEmittedAt)));
			flushTimer.unref();
		}
	};

	const flushPending = () => {
		if (!hasPendingText) return;
		applyTokenSpeed(pendingText);
	};

	const performanceContext = <T extends ExtensionContext>(ctx: T): T => {
		if (ctx.mode !== "tui") return ctx;
		const cached = wrappedContexts.get(ctx);
		if (cached) return cached as T;
		const ui = new Proxy(ctx.ui, {
			get(target, prop, receiver) {
				if (prop === "setStatus") {
					return (key: string, text: string | undefined) => {
						if (key !== "tokenSpeed") return target.setStatus(key, text);
						scheduleTokenSpeed(text);
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const wrapped = new Proxy(ctx, {
			get(target, key, receiver) {
				return key === "ui" ? ui : Reflect.get(target, key, receiver);
			},
		});
		wrappedContexts.set(ctx, wrapped);
		return wrapped as T;
	};

	return tokenSpeed({
		...pi,
		on(name: any, handler: any) {
			return pi.on(name, async (event: any, ctx: ExtensionContext) => {
				if (name === "session_start" && ctx.mode === "tui") {
					if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
					lastEmittedAt = 0;
					lastEmittedText = undefined;
					hasPendingText = false;
					pendingText = undefined;
					component = new PerformanceFooterComponent();
					ctx.ui.setStatus("tokenSpeed", undefined);
					ctx.ui.setWidget(WIDGET_KEY, (tui) => {
						requestRender = () => tui.requestRender();
						return component!;
					}, { placement: "belowEditor" });
				}
				const result = await handler(event, performanceContext(ctx));
				if ((name === "agent_end" || name === "message_end" || name === "session_start") && ctx.mode === "tui") {
					flushPending();
				}
				if (name === "session_shutdown" && ctx.mode === "tui") {
					if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
					hasPendingText = false;
					pendingText = undefined;
					lastEmittedAt = 0;
					lastEmittedText = undefined;
					ctx.ui.setWidget(WIDGET_KEY, undefined);
					component = undefined;
					requestRender = undefined;
				}
				return result;
			});
		},
		registerCommand(name, command) {
			return pi.registerCommand(name, {
				...command,
				handler: (args, ctx) => command.handler(args, performanceContext(ctx)),
			});
		},
	});
}
