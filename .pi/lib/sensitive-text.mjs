// Conversation text often mentions tokens, tokenizers and API keys by name.
// Mask values in place, preserving Markdown and numeric token counts.
export function redactConversationText(text) {
	return text
		.replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[redacted key]")
		.replace(/(\b[\w-]*(?:api[_ -]?key|(?:access|refresh|auth)[_ -]?token|token|secret|password|passwd|authorization|credential)s?["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|(?:(?:Bearer|Basic)\s+)?[^\s,;}，。；]+)/gi,
			(match, key, value) => /^(?:(?:input|output|total|max|cached|prompt|completion)[_-])?tokens\b/i.test(key) && /^\d+(?:\.\d+)?[kmb]?\.?$/i.test(value) ? match : key + "[redacted]")
		.replace(/\bBearer\s+[^\s"',;，。；]+/gi, "Bearer [redacted]")
		.replace(/\b(?:(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|AKIA[A-Z0-9]{12,})/g, "[redacted]");
}

export function redactSensitiveText(value) {
	let text = String(value ?? "");
	text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED]");
	text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "[REDACTED_API_KEY]");
	text = text.replace(
		/(\b[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD)\b\s*[:=]\s*)[^\s,;]+/gi,
		"$1[REDACTED]",
	);
	return text;
}
