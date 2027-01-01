// A role selects the output contract. The process permission is fixed at launch.
export function isReadOnlySubagent(job = {}) {
	return (
		job.role?.toLowerCase() === "advisor" ||
		job.mode?.toLowerCase() === "advisor" ||
		job.readOnly === true ||
		(Array.isArray(job.writeScope) && job.writeScope.length === 0)
	);
}

export function resumeReadOnly(previous, input) {
	const current = isReadOnlySubagent(previous);
	if (input.readOnly === undefined && input.writeScope === undefined) return current;
	const requested = isReadOnlySubagent({ ...input, role: previous.role, mode: previous.mode });
	if (requested !== current) {
		throw Error(
			"Cannot change a running or saved worker's access mode on resume. Use subagent start with reuse=never and the intended access.",
		);
	}
	return current;
}
