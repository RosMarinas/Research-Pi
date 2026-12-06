import { redactSensitiveText } from "./sensitive-text.mjs";

export const SUBAGENT_WORKSPACE_POLICY = "Follow the current User-authorized scope; Leader assignments provide the initial branch, workspace, directory layout and write scope. Direct User instructions in this conversation can authorize work or revise that scope without a second Leader approval. Do not create, switch, merge or delete branches or worktrees unless explicitly authorized by the User. This does not bypass host capability checks. Ordinary files within scope need no approval. Preserve others' work and active runs. Commit only assigned changes. Remove only paths this task clearly supersedes or disposable files it created; preserve meaningful evidence. Report a concise final result once; do not also send the same result as a progress message. Routine progress uses notify, and ask is reserved for a blocking question or decision. Do not acknowledge acknowledgements or send a message merely to confirm receipt.";

export const SUBAGENT_RESULT_SECTIONS = [
	"summary",
	"request",
	"scope",
	"evidence",
	"checks",
	"effects",
	"changes",
	"analysis",
	"uncertainties",
	"remaining",
	"runs",
];

function block(value) {
	return redactSensitiveText(value)
		.replace(/\r\n/g, "\n")
		.replace(/[\t ]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function line(value) {
	return block(value).replace(/\s+/g, " ");
}

function items(value) {
	return Array.isArray(value) ? value.map((item) => block(item)).filter(Boolean) : [];
}

function addSelected(lines, title, values, count = null, retrieval = "Inspect the exact Runtime record for the remaining items.") {
	const all = items(values);
	if (!all.length) return;
	const selected = count === null ? all : all.slice(0, count);
	lines.push(all.length === selected.length ? `${title}:` : `${title} (showing ${selected.length} of ${all.length}):`);
	for (const item of selected) lines.push(`- ${item}`);
	if (all.length > selected.length) lines.push(`- ${all.length - selected.length} more. ${retrieval}`);
}

function traceLines(job, messageId) {
	return [
		messageId ? `Message: ${messageId}.` : undefined,
		`Job: ${line(job?.id) || "unknown"}.`,
		job?.actionId ? `Action: ${line(job.actionId)}.` : undefined,
		job?.mission ? `Mission: ${line(job.mission)}.` : undefined,
	].filter(Boolean);
}

function detailSections(result, job) {
	const sections = [];
	if (job?.pendingRequest) sections.push("request");
	if (items(job?.writeScope).length || items(job?.resourceClaims ?? job?.heldResources).length) sections.push("scope");
	if (items(result?.evidence).length) sections.push("evidence");
	if (Array.isArray(result?.checks) && result.checks.length) sections.push("checks");
	if (Array.isArray(result?.external_effects) && result.external_effects.length) sections.push("effects");
	if (items(result?.changed_files).length) sections.push("changes");
	if (
		items(result?.points_of_agreement).length
		|| items(result?.candidate_explanations).length
		|| items(result?.questions_to_resolve).length
	) sections.push("analysis");
	if (items(result?.uncertainties).length || items(result?.unverified_edge_cases_and_warnings).length) sections.push("uncertainties");
	if (items(result?.remaining_work ?? result?.questions_to_resolve).length) sections.push("remaining");
	if (Array.isArray(job?.externalRuns) && job.externalRuns.length) sections.push("runs");
	return sections;
}

function resultCard(job, messageId) {
	const result = job?.result && typeof job.result === "object" ? job.result : {};
	const fullSummary = block(result.summary ?? result.working_synthesis ?? result.shared_understanding);
	const summary = fullSummary.length <= 1_200 ? fullSummary : "";
	const next = block(result.recommended_next_step ?? result.suggested_next_exchange);
	const lines = [
		"RUNTIME RESULT",
		...traceLines(job, messageId),
		`State: ${line(job?.status) || "terminal"}.`,
		result.outcome ? `Outcome: ${line(result.outcome)}.` : undefined,
		typeof result.goal_satisfied === "boolean" ? `Goal satisfied: ${result.goal_satisfied ? "yes" : "no"}.` : undefined,
		summary ? `Result: ${summary}` : undefined,
		fullSummary && !summary ? "Result: The full summary is in Runtime. It was not copied because it does not satisfy the concise-message contract." : undefined,
	].filter(Boolean);
	addSelected(lines, "Decision evidence", result.evidence, 3, "Read resultSection=evidence for the remaining items.");
	addSelected(lines, "Remaining work", result.remaining_work ?? result.questions_to_resolve, 2, "Read resultSection=remaining for the remaining items.");
	if (next) lines.push(`Suggested next decision: ${next}`);
	const error = block(job?.error);
	if (error && !summary) {
		lines.push(error.length <= 1_200
			? `Error: ${error}`
			: "Error: The complete diagnostic is in the job record. It was not copied because it does not satisfy the concise-message contract.");
	}
	if (Array.isArray(job?.externalRuns) && job.externalRuns.length) {
		lines.push(`External runs: ${job.externalRuns.length}. External runs are independent of worker completion and scientific validity.`);
	}
	const sections = detailSections(result, job);
	if (fullSummary && !summary) sections.unshift("summary");
	if (sections.length) {
		lines.push(`Available detail: ${sections.join(", ")}.`);
		lines.push(`To read one detail section, call subagent with action=result, jobId=${line(job.id)}, and resultSection=<section>.`);
	}
	if (job?.resultPath && !sections.length) lines.push(`Full result is saved. Call subagent with action=result and jobId=${line(job.id)} for the original result.`);
	lines.push("No acknowledgement is required. Use this result for the current task; contact the sender only for a decision, correction, or further work.");
	return lines.join("\n");
}

function requestCard(job, messageId) {
	const pending = job?.pendingRequest && typeof job.pendingRequest === "object" ? job.pendingRequest : {};
	const requestId = line(pending.id) || "unknown";
	const lines = [
		"RUNTIME REQUEST",
		...traceLines(job, messageId),
		`Request: ${requestId}.`,
		`Type: ${line(pending.kind) || "decision"}.`,
		pending.question ? `Question: ${block(pending.question)}` : undefined,
		pending.whyBlocking ? `Reason: ${block(pending.whyBlocking)}` : undefined,
	].filter(Boolean);
	addSelected(lines, "Options", pending.options, 6, "Read resultSection=request for the complete request.");
	if (pending.secret) {
		lines.push("Required action: Configure the secret outside Research Pi. Do not put the secret in a message.");
		lines.push(`After configuration, send only a confirmation with subagent action=respond, jobId=${line(job.id)}, and requestId=${requestId}.`);
	} else if (pending.kind === "host_capability") {
		lines.push("Required action: Use the host approval dialog in the attached TUI.");
	} else if (pending.audience === "user") {
		lines.push("Required action: Ask the user for this decision. Do not choose for the user.");
		lines.push(`Then call subagent with action=respond, jobId=${line(job.id)}, and requestId=${requestId}.`);
	} else {
		lines.push(`Required action: Call subagent with action=respond, jobId=${line(job.id)}, and requestId=${requestId}.`);
	}
	if (Array.isArray(pending.questions) && pending.questions.length) {
		lines.push("Available detail: request.");
		lines.push(`To read the complete structured request, call subagent with action=result, jobId=${line(job.id)}, and resultSection=request.`);
	}
	return lines.join("\n");
}

function unknownOutcomeCard(job, messageId) {
	const lines = [
		"RUNTIME RECONCILIATION",
		...traceLines(job, messageId),
		"State: outcome_unknown.",
		"Risk: Executor side effects can exist.",
	];
	addSelected(lines, "Write scope", job?.writeScope, 8, "Read resultSection=scope for the complete scope.");
	if (job?.sideEffect?.state) lines.push(`Side-effect state: ${line(job.sideEffect.state)}.`);
	if (Array.isArray(job?.externalRuns) && job.externalRuns.length) {
		const selectedRuns = job.externalRuns.slice(0, 4);
		lines.push(selectedRuns.length === job.externalRuns.length
			? "Known external runs:"
			: `Known external runs (showing ${selectedRuns.length} of ${job.externalRuns.length}):`);
		for (const run of selectedRuns) {
			lines.push(`- ${line(run.id)} [${line(run.status)}] target=${line(run.target)} external=${line(run.externalId)}`);
		}
		if (selectedRuns.length < job.externalRuns.length) lines.push("- Read the runs detail section for the remaining runs.");
	}
	lines.push("Required action: Inspect the scoped Git state, files, and external runs.");
	lines.push(`Then call subagent with action=reconcile and jobId=${line(job?.id)}. Include the observed outcome and evidence.`);
	lines.push("Do not start overlapping work before reconciliation.");
	const sections = ["scope", ...(Array.isArray(job?.externalRuns) && job.externalRuns.length ? ["runs"] : [])];
	lines.push(`Available detail: ${sections.join(", ")}.`);
	lines.push(`To read one detail section, call subagent with action=result, jobId=${line(job?.id)}, and resultSection=<section>.`);
	return lines.join("\n");
}

function statusCard(job, messageId) {
	return [
		"RUNTIME STATUS",
		...traceLines(job, messageId),
		`State: ${line(job?.status) || "unknown"}.`,
		job?.progress ? `Progress: ${line(job.progress)}.` : undefined,
		"Runtime will deliver the next blocking or terminal event.",
		"Continue other useful work. Do not poll the job.",
	].filter(Boolean).join("\n");
}

export function subagentModelCard(job, options = {}) {
	if (job?.status === "input_required") return requestCard(job, options.messageId);
	if (job?.status === "outcome_unknown") return unknownOutcomeCard(job, options.messageId);
	if (["completed", "failed", "cancelled"].includes(job?.status)) return resultCard(job, options.messageId);
	return statusCard(job, options.messageId);
}

function sectionHeader(job, section) {
	return [
		`SUBAGENT ${section.toUpperCase()}`,
		`Job: ${line(job?.id) || "unknown"}.`,
		`State: ${line(job?.status) || "unknown"}.`,
	];
}

function renderSectionItems(lines, values, emptyText) {
	const all = items(values);
	if (!all.length) lines.push(emptyText);
	else for (const item of all) lines.push(`- ${item}`);
}

export function subagentResultSection(job, section = "summary") {
	if (!SUBAGENT_RESULT_SECTIONS.includes(section)) throw new Error(`Unsupported subagent result section: ${section}`);
	const result = job?.result && typeof job.result === "object" ? job.result : {};
	const lines = sectionHeader(job, section);
	if (section === "summary") {
		const summary = block(result.summary ?? result.working_synthesis ?? result.shared_understanding);
		lines.push(summary ? `Result: ${summary}` : "No result summary was recorded.");
		const next = block(result.recommended_next_step ?? result.suggested_next_exchange);
		if (next) lines.push(`Suggested next decision: ${next}`);
	}
	if (section === "request") {
		const pending = job?.pendingRequest && typeof job.pendingRequest === "object" ? job.pendingRequest : null;
		if (!pending) lines.push("No pending request was recorded.");
		else {
			lines.push(`Request: ${line(pending.id) || "unknown"}.`);
			lines.push(`Type: ${line(pending.kind) || "decision"}.`);
			if (pending.question) lines.push(`Question: ${block(pending.question)}`);
			if (pending.whyBlocking) lines.push(`Reason: ${block(pending.whyBlocking)}`);
			lines.push("Options:");
			renderSectionItems(lines, pending.options, "No option was recorded.");
			if (Array.isArray(pending.questions) && pending.questions.length) {
				lines.push("Structured questions:");
				for (const question of pending.questions) {
					lines.push(`- ${line(question?.header ?? question?.id) || "Question"}: ${block(question?.question) || "not recorded"}`);
					const options = Array.isArray(question?.options) ? question.options : [];
					for (const option of options) lines.push(`  - ${block(option?.label ?? option)}`);
				}
			}
		}
	}
	if (section === "scope") {
		lines.push("Write scope:");
		renderSectionItems(lines, job?.writeScope, "No write scope was recorded.");
		const resources = items(job?.resourceClaims ?? job?.heldResources);
		if (resources.length) {
			lines.push("Resource claims:");
			for (const resource of resources) lines.push(`- ${resource}`);
		}
	}
	if (section === "evidence") renderSectionItems(lines, result.evidence, "No decision evidence was recorded.");
	if (section === "changes") renderSectionItems(lines, result.changed_files, "No changed file was recorded.");
	if (section === "uncertainties") renderSectionItems(lines, [...new Set([...items(result.uncertainties), ...items(result.unverified_edge_cases_and_warnings)])], "No notes were recorded.");
	if (section === "remaining") renderSectionItems(lines, result.remaining_work ?? result.questions_to_resolve, "No remaining work was recorded.");
	if (section === "analysis") {
		for (const [title, values] of [
			["Points of agreement", result.points_of_agreement],
			["Candidate explanations", result.candidate_explanations],
			["Questions to resolve", result.questions_to_resolve],
		]) addSelected(lines, title, values);
		if (lines.length === 3) lines.push("No analysis detail was recorded.");
	}
	if (section === "checks") {
		const checks = Array.isArray(result.checks) ? result.checks : [];
		if (!checks.length) lines.push("No check was recorded.");
		for (const check of checks) {
			lines.push(`- Command: ${line(check?.command) || "not recorded"}.`);
			lines.push(`  Result: ${block(check?.result) || "not recorded"}`);
		}
	}
	if (section === "effects") {
		const effects = Array.isArray(result.external_effects) ? result.external_effects : [];
		if (!effects.length) lines.push("No external effect was recorded.");
		for (const effect of effects) {
			lines.push(`- Kind: ${line(effect?.kind) || "unknown"}. Target: ${line(effect?.target) || "unknown"}. Identifier: ${line(effect?.identifier) || "unknown"}.`);
			if (effect?.detail) lines.push(`  Detail: ${block(effect.detail)}`);
		}
	}
	if (section === "runs") {
		const runs = Array.isArray(job?.externalRuns) ? job.externalRuns : [];
		if (!runs.length) lines.push("No external run was recorded.");
		for (const run of runs) lines.push(`- ${line(run.id)} [${line(run.status)}] target=${line(run.target)} external=${line(run.externalId)}`);
	}
	return lines.join("\n");
}

export function runtimeDirectedMessageCard(message, actors = []) {
	const actor = actors.find((candidate) => candidate?.id === message?.from);
	const source = line(actor?.label ?? message?.from) || "unknown";
	const metadata = message?.metadata && typeof message.metadata === "object" ? message.metadata : {};
	return [
		"RUNTIME MESSAGE",
		`Message: ${line(message?.id) || "unknown"}.`,
		`Type: ${line(message?.type) || "notify"}.`,
		`From: ${source}.`,
		metadata.jobId ? `Job: ${line(metadata.jobId)}.` : undefined,
		metadata.requestId ? `Request: ${line(metadata.requestId)}.` : undefined,
		metadata.kind ? `Purpose: ${line(metadata.kind)}.` : undefined,
		metadata.kind === "research_discussion" ? `Audience: ${line(metadata.audience) || "leader"}. Reply through the subagent mailbox only if an answer or change of direction is needed. No acknowledgement is required; the sender may still be working.` : undefined,
		message?.type === "ask"
			? "Reply to the sender only if a decision or answer is needed. This participant message is not a structured subagent approval request."
			: "No acknowledgement or status lookup is required. Act only on information relevant to the current task.",
		message?.payloadRef ? `Payload: ${line(message.payloadRef)}.` : undefined,
		"Content:",
		block(message?.body),
	].filter(Boolean).join("\n");
}

export function legacyRuntimeMessageCard(message) {
	if (message?.metadata?.kind === "research_discussion") return runtimeDirectedMessageCard(message);
	const jobId = line(message?.metadata?.jobId);
	const messageId = line(message?.id) || "unknown";
	// Participant messages have always been valid without backend request IDs.
	// Only actual backend lifecycle records need the legacy retrieval fallback.
	// In particular, never replace an ordinary ask's body with jobId=unknown.
	if (!jobId || jobId === "unknown") return runtimeDirectedMessageCard(message);
	const requestId = line(message?.metadata?.requestId);
	if (message?.type === "ask" && requestId) {
		return [
			"RUNTIME REQUEST",
			`Message: ${messageId}.`,
			`Job: ${jobId}.`,
			`Request: ${requestId}.`,
			"This legacy request has no structured model card.",
			`Content: ${block(message?.body)}`,
			`Required action: Call subagent with action=status and jobId=${jobId}. Read the current request before you respond.`,
		].join("\n");
	}
	if (message?.metadata?.status === "outcome_unknown") {
		return [
			"RUNTIME RECONCILIATION",
			`Message: ${messageId}.`,
			`Job: ${jobId}.`,
			"State: outcome_unknown.",
			`Content: ${block(message?.body)}`,
			"Required action: Inspect external state. Then reconcile this job with evidence.",
			"Do not start overlapping work before reconciliation.",
		].join("\n");
	}
	if (message?.type === "result" && message?.metadata?.status) {
		return [
			"RUNTIME RESULT",
			`Message: ${messageId}.`,
			`Job: ${jobId}.`,
			`State: ${line(message?.metadata?.status) || "terminal"}.`,
			`Content: ${block(message?.body)}`,
			`Required action: Call subagent with action=result and jobId=${jobId} to read the structured result.`,
			"No acknowledgement is required.",
		].join("\n");
	}
	return runtimeDirectedMessageCard(message);
}

function fullRuntimeMessageCard(message) {
	if (message?.metadata?.modelCardVersion === 1) return block(message?.body);
	return legacyRuntimeMessageCard(message);
}

function summarizeMailboxMessageBody(message, limit = 240) {
	const raw = block(message?.body);
	if (!raw) return "No content.";
	const extracted = raw.match(/(?:^|\n)(?:Result|Question|Summary|Error):\s*([^\n]+)/)?.[1]
		?? raw.match(/(?:^|\n)Content:\s*\n?([^\n]+)/)?.[1]
		?? raw.match(/(?:^|\n)Outcome:\s*([^\n]+)/)?.[1]
		?? raw;
	const concise = line(extracted);
	return concise.length <= limit ? concise : `${concise.slice(0, limit - 3)}...`;
}

export function formatLeaderMailboxDigest(messages = [], options = {}) {
	const list = Array.isArray(messages) ? messages : [];
	const actors = Array.isArray(options?.actors) ? options.actors : [];
	const currentSessionId = line(options?.currentSessionId ?? options?.sessionId);
	const lines = [`RUNTIME MAILBOX DIGEST (${list.length} update${list.length === 1 ? "" : "s"})`];
	let hasBlockingOrReconcile = false;
	for (const [index, message] of list.entries()) {
		const metadata = message?.metadata && typeof message.metadata === "object" ? message.metadata : {};
		const actor = actors.find((candidate) => candidate?.id === message?.from);
		const fromId = line(message?.from) || "unknown";
		const actorName = actor?.label && line(actor.label) !== fromId ? `${line(actor.label)} (${fromId})` : fromId;
		const type = line(message?.type) || "notify";
		const kind = line(metadata.kind);
		const typeLabel = kind && type === "notify" ? `${type}/${kind}` : type;
		const jobId = line(metadata.jobId);
		const requestId = line(metadata.requestId);
		const status = line(metadata.status);
		const originSessionId = line(metadata.originSessionId ?? metadata.sourceSessionId);
		const researchTrackRef = line(metadata.researchTrackRef ?? message?.researchTrackRef);
		const tags = [
			typeLabel,
			status ? `state=${status}` : undefined,
			jobId ? `job=${jobId}` : undefined,
			requestId ? `request=${requestId}` : undefined,
			`msg=${line(message?.id) || "unknown"}`,
		].filter(Boolean);
		const provenance = [
			originSessionId && currentSessionId && originSessionId !== currentSessionId
				? `originSession=${originSessionId}`
				: undefined,
			researchTrackRef ? `track=${researchTrackRef}` : undefined,
		].filter(Boolean);
		const provenanceSuffix = provenance.length ? ` [${provenance.join(", ")}]` : "";
		lines.push(`${index + 1}. [${tags.join(" | ")}] ${actorName}${provenanceSuffix}`);
		if (type === "ask" || status === "outcome_unknown") {
			hasBlockingOrReconcile = true;
			const cardText = fullRuntimeMessageCard(message) || "No content.";
			for (const cardLine of cardText.split("\n")) {
				lines.push(cardLine ? `   ${cardLine}` : "");
			}
		} else {
			lines.push(`   ${summarizeMailboxMessageBody(message)}`);
		}
	}
	lines.push(hasBlockingOrReconcile
		? "No acknowledgement is required for results or notifications. Follow the exact required action on each open request or reconciliation card above."
		: "No acknowledgement is required. Act only on information relevant to the current task.");
	return lines.join("\n");
}
