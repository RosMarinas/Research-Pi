// Shared by the scheduler, runtime health and the Web preview.
export function compactionLimits(policy, windowTokens) {
	const size = Number(windowTokens);
	let hardTokens = policy.hard;
	if (policy.mode === "adaptive") {
		if (!Number.isFinite(size) || size < 2) return null;
		hardTokens = Math.floor(size * policy.hard / 100);
	} else if (size > 0) {
		// Preserve the existing safety margin for pre-policy token pairs.
		const cap = policy.legacy
			? Math.min(size, Math.max(65536, size - Math.max(32768, Math.floor(size / 10))))
			: size;
		hardTokens = Math.min(hardTokens, cap);
	}
	hardTokens = Math.max(2, hardTokens);
	const softTokens = Math.max(1, Math.floor(hardTokens * policy.softPercent / 100));
	return { softTokens, hardTokens };
}

export function validCompactionPolicy({mode, hard, softPercent}) {
	return (mode === "adaptive" ? Number.isFinite(hard) && hard > 0 && hard <= 100
		: mode === "fixed" && Number.isSafeInteger(hard) && hard >= 2)
		&& Number.isFinite(softPercent) && softPercent > 0 && softPercent < 100;
}
