import { join } from "node:path";
import { loadJSON } from "./companion-twin.mjs";
import { redactConversationText } from "./sensitive-text.mjs";

export function modelSettings(paths, options = {}) {
	const settings = loadJSON(join(paths.agentDir, "settings.json"), {});
	const explicitModel = options.model;
	const preferredModel = !explicitModel ? (options.preferredModel || options["preferred-model"]) : undefined;
	const defaultModel = settings.defaultProvider && settings.defaultModel
		? settings.defaultProvider + "/" + settings.defaultModel
		: undefined;
	const model = explicitModel || defaultModel || preferredModel;
	if (!model || !/^[^/]+\/.+/.test(model)) throw new Error("Choose --model provider/model, or select a default model in Pi.");
	const thinking = options.thinking || settings.defaultThinkingLevel || "medium";
	if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking)) throw new Error("Invalid --thinking level");
	return {
		model,
		thinking,
		...(preferredModel && /^[^/]+\/.+/.test(preferredModel) ? { preferredModel } : {}),
		...(defaultModel ? { fallbackModel: defaultModel } : {}),
	};
}

function lookupModel(runtime, spec) {
	if (!spec || typeof spec !== "string") return undefined;
	const split = spec.indexOf("/");
	if (split <= 0 || split === spec.length - 1) return undefined;
	return runtime.getModel(spec.slice(0, split), spec.slice(split + 1));
}

// Only use Pi's configured provider and authentication layer. Do not start a
// coding agent, load instructions, tools, user profiles or reuse a session ID.
export function createCompletion(paths) {
	let runtime;
	return async ({ systemPrompt, input }, { model, thinking, preferredModel, fallbackModel, signal }) => {
		const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
		runtime ??= await ModelRuntime.create({
			authPath: join(paths.agentDir, "auth.json"), modelsPath: join(paths.agentDir, "models.json"),
			modelsStorePath: join(paths.agentDir, "models-store.json"), allowModelNetwork: false,
		});
		let target;
		if (preferredModel) {
			target = lookupModel(runtime, preferredModel) ?? (fallbackModel ? lookupModel(runtime, fallbackModel) : undefined);
		} else {
			target = lookupModel(runtime, model);
		}
		if (!target) {
			const missing = preferredModel && !fallbackModel ? preferredModel : model;
			throw new Error(`Unknown built-in or models.json model ${missing}. Use --model provider/model.`);
		}
		const reply = await runtime.completeSimple(target, {
			systemPrompt, messages: [{ role: "user", content: input, timestamp: Date.now() }],
		}, {
			reasoning: thinking === "off" ? undefined : thinking,
			maxTokens: Math.min(target.maxTokens, 16384),
			maxRetries: 0,
			...(signal ? { signal } : {}),
		});
		if (reply.stopReason !== "stop") {
			throw new Error(redactConversationText(`${target.provider}/${target.id} stopped (${reply.stopReason}): ${reply.errorMessage ?? "No complete response"}`));
		}
		const text = reply.content.filter(part => part.type === "text").map(part => part.text).join("\n");
		if (!text.trim()) throw new Error("The model did not return visible text");
		return { at: new Date().toISOString(), model: reply.provider + "/" + reply.model, usage: reply.usage, text };
	};
}
