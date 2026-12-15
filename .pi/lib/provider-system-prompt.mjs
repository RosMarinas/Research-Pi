// Map instruction text in Pi transcripts and provider-specific payloads.
// Touch only instruction fields, never user/assistant/tool history. Keep block
// boundaries and cache metadata intact. lastTextOnly is for appending a suffix.
export function mapProviderSystemPrompt(payload, transform, { lastTextOnly = false } = {}) {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
	const mapText = (value) => {
		if (typeof value === "string") return transform(value);
		if (!Array.isArray(value)) return value;
		const last = lastTextOnly ? value.findLastIndex((block) => typeof block?.text === "string") : -1;
		let changed = false;
		let next;
		for (let index = 0; index < value.length; index += 1) {
			const block = value[index];
			if (typeof block?.text === "string" && (!lastTextOnly || index === last)) {
				const mapped = transform(block.text);
				if (mapped !== block.text) {
					if (!changed) {
						changed = true;
						next = value.slice(0, index);
					}
					next.push({ ...block, text: mapped });
					continue;
				}
			}
			if (changed) next.push(block);
		}
		return changed ? next : value;
	};
	let result = payload;
	const setField = (key, value) => {
		if (value === result[key]) return;
		if (result === payload) result = { ...payload };
		result[key] = value;
	};
	for (const key of ["system", "instructions"]) {
		if (key in payload) setField(key, mapText(payload[key]));
	}
	for (const key of ["messages", "input"]) {
		const list = payload[key];
		if (!Array.isArray(list)) continue;
		const isInstruction = (message) => message?.role === "system" || message?.role === "developer";
		const last = lastTextOnly ? list.findLastIndex(isInstruction) : -1;
		let changed = false;
		let next;
		for (let index = 0; index < list.length; index += 1) {
			const message = list[index];
			if (isInstruction(message) && (!lastTextOnly || index === last)) {
				const mappedContent = mapText(message.content);
				if (mappedContent !== message.content) {
					if (!changed) {
						changed = true;
						next = list.slice(0, index);
					}
					next.push({ ...message, content: mappedContent });
					continue;
				}
			}
			if (changed) next.push(message);
		}
		if (changed) setField(key, next);
	}
	// Gemini and Vertex use a config.systemInstruction string (or Content parts).
	if (payload.config?.systemInstruction !== undefined) {
		const instruction = payload.config.systemInstruction;
		if (typeof instruction === "string") {
			const mapped = transform(instruction);
			if (mapped !== instruction) setField("config", { ...payload.config, systemInstruction: mapped });
		} else if (instruction && typeof instruction === "object") {
			const mappedParts = mapText(instruction.parts);
			if (mappedParts !== instruction.parts) {
				setField("config", { ...payload.config, systemInstruction: { ...instruction, parts: mappedParts } });
			}
		}
	}
	// Pi's native messages transport sends the unconverted Context.
	if (typeof payload.context?.systemPrompt === "string") {
		const mapped = transform(payload.context.systemPrompt);
		if (mapped !== payload.context.systemPrompt) {
			setField("context", { ...payload.context, systemPrompt: mapped });
		}
	}
	return result;
}
