import { isReadOnlySubagent } from "./subagent-access.mjs";
import { mkdir } from "node:fs/promises";
import { applyResearchStatePatch, RESEARCH_COMPACTION_KIND, RESEARCH_COMPACTION_VERSION } from "./research-compact.mjs";
import { subagentModelCard } from "./subagent-message.mjs";
import { extractWorkstreamMemoryFromCompaction, normalizeWorkstreamId } from "./research-workstreams.mjs";
import {
	RESEARCH_LEADER_ACTOR_ID,
	RuntimeAttachmentChangedError,
	appendRuntimeEvent,
	appendRuntimeEventAtRevision,
	boundedRuntimeText,
	createEventId,
	ensureRuntimeActor,
	findRuntimeEventById,
	now,
	prepareRuntimeEvent,
	readRuntimeSnapshot,
	resolveRuntimeResearchTrack,
	runtimeResearchTrack,
	runtimeTrackLabel,
	runtimeTrackStatus,
	shortHash,
	subagentActorId,
	upsertRuntimeAction,
	validateMessageId,
	withRuntimeActorAttachment,
	writeRuntimeEvent,
} from "./research-runtime.mjs";
import {
	consumeRuntimeMessagesForAttachment,
	createRuntimeMessage,
	reconcileSubagentRuntimeAsks,
} from "./research-runtime-mailbox.mjs";

function boundedRuntimeBlock(value, max) {
	const text = String(value ?? "")
		.replace(/\r\n/g, "\n")
		.replace(/[\t ]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (text.length > max) {
		throw new Error(`Runtime block is ${text.length} characters. Rewrite the complete block in at most ${max} characters; Research Pi will not cut it.`);
	}
	return text;
}

export const HANDOFF_SUMMARY_EXCERPT_CHARS = 2400; // ProjectView consumers compact to <=1400 anyway
export const HANDOFF_TASK_EXCERPT_CHARS = 1600;

export function excerptRuntimeBlock(value, max, { block = true, note = "" } = {}) {
	const raw = String(value ?? "");
	const text = block
		? raw.replace(/\r\n/g, "\n").replace(/[\t ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim()
		: raw.replace(/\s+/g, " ").trim();
	const fullLength = text.length;
	const limit = Math.max(0, Number.isFinite(max) ? Math.floor(max) : 0);
	if (fullLength <= limit) {
		return { text, truncated: false, fullLength };
	}
	const buildMarker = (omitted) => (
		block
			? `\n…[truncated ${omitted} of ${fullLength} chars${note ? `; ${note}` : ""}]…\n`
			: ` …[truncated ${omitted} of ${fullLength} chars${note ? `; ${note}` : ""}]… `
	);
	const worstMarker = buildMarker(fullLength);
	if (limit <= worstMarker.length) {
		return { text: text.slice(0, limit), truncated: true, fullLength };
	}
	const contentBudget = limit - worstMarker.length;
	const headBudget = Math.floor(contentBudget * 0.6);
	const tailBudget = contentBudget - headBudget;

	let headEnd = headBudget;
	if (headBudget > 0) {
		const headFloor = Math.floor(headBudget * 0.8);
		const headWindow = text.slice(headFloor, headBudget);
		let bestOffset = -1;
		if (block) {
			const nlIdx = headWindow.lastIndexOf("\n");
			if (nlIdx !== -1) bestOffset = nlIdx;
		}
		if (bestOffset === -1) {
			for (const punct of ["。", ". ", "！", "？"]) {
				const idx = headWindow.lastIndexOf(punct);
				if (idx !== -1) {
					const candidate = idx + (punct === ". " ? 1 : punct.length);
					if (candidate > bestOffset) bestOffset = candidate;
				}
			}
		}
		if (bestOffset !== -1) headEnd = headFloor + bestOffset;
	}

	let tailStartIdx = fullLength - tailBudget;
	if (block && tailBudget > 0) {
		const tailWindowLen = Math.floor(tailBudget * 0.2);
		const tailWindow = text.slice(tailStartIdx, tailStartIdx + tailWindowLen);
		const nlIdx = tailWindow.indexOf("\n");
		if (nlIdx !== -1) tailStartIdx += nlIdx + 1;
	}

	const head = text.slice(0, headEnd).trimEnd();
	const tail = text.slice(tailStartIdx).trimStart();
	const omitted = Math.max(0, fullLength - head.length - tail.length);
	const marker = buildMarker(omitted);
	return { text: `${head}${marker}${tail}`, truncated: true, fullLength };
}

function conciseRuntimeField(value, max) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text && text.length <= max ? text : null;
}

function sanitizeRuntimeMetrics(metrics) {
	if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) return undefined;
	const out = {};
	let count = 0;
	for (const [rawKey, rawVal] of Object.entries(metrics)) {
		const key = String(rawKey).trim();
		if (!key || key.length > 64 || key === "__proto__" || key === "constructor" || key === "prototype") continue;
		let val;
		if (typeof rawVal === "number") {
			if (!Number.isFinite(rawVal)) continue;
			val = Object.is(rawVal, -0) ? 0 : rawVal;
		} else if (typeof rawVal === "string") {
			const trimmed = rawVal.trim();
			if (!trimmed || trimmed.length > 64) continue;
			val = trimmed;
		} else {
			continue;
		}
		if (!Object.hasOwn(out, key)) {
			if (count >= 32) break;
			count += 1;
		}
		out[key] = val;
	}
	return count > 0 ? out : undefined;
}

export async function recordRuntimeEvidence(runtime, record, options = {}) {
	if (runtime.branchId) {
		if (!record?.id || !record.contentFingerprint) throw new Error("Branch evidence requires an id and content fingerprint");
		return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
			sessionId: options.sessionId ?? record.source?.sessionId ?? record.sessionId,
		}, async ({ snapshot }) => {
			const existing = snapshot.evidence.find(item => item.id === record.id);
			if (existing) {
				if (existing.contentFingerprint && existing.contentFingerprint !== record.contentFingerprint) throw new Error(`Experiment idempotency conflict: ${record.id}`);
				return { duplicate: true, data: existing };
			}
			const track = resolveRuntimeResearchTrack(snapshot, record.trackRef);
			const { metrics: rawMetrics, ...restRecord } = record;
			const metrics = sanitizeRuntimeMetrics(rawMetrics);
			const event = prepareRuntimeEvent(runtime, "evidence.recorded", {
				...restRecord, ...(metrics ? { metrics } : {}), projectKey: runtime.projectKey, branchId: runtime.branchId,
				projectRevision: snapshot.revision, trackRef: track.trackRef, trackLabel: record.trackLabel ?? track.trackLabel,
			}, { id: `evidence:${record.id}` });
			await writeRuntimeEvent(runtime, event);
			return event;
		});
	}
	if (!record?.id) throw new Error("Project evidence id is required");
	const snapshot = await readRuntimeSnapshot(runtime);
	const resolvedTrack = resolveRuntimeResearchTrack(snapshot, record.trackRef);
	const trackRef = resolvedTrack.trackRef;
	const trackLabel = record.trackLabel ?? resolvedTrack.trackLabel;
	const metrics = sanitizeRuntimeMetrics(record.metrics);
	const data = {
		id: String(record.id),
		timestamp: record.timestamp ?? now(),
		question: boundedRuntimeText(record.question, 1200),
		...(record.frontierRef ? {frontierRef:record.frontierRef} : {}),
		hypothesis: boundedRuntimeText(record.hypothesis, 1200),
		intervention: boundedRuntimeText(record.intervention, 1200),
		prediction: boundedRuntimeText(record.prediction, 1200),
		predictionStatus: ["preregistered", "recorded_before_observation", "not_recorded", "not_applicable", "unspecified"].includes(record.predictionStatus)
			? record.predictionStatus
			: record.prediction ? "unspecified" : "not_recorded",
		evidenceMode: ["confirmatory", "exploratory", "diagnostic", "validity_failure"].includes(record.evidenceMode)
			? record.evidenceMode
			: "exploratory",
		registrationRef: boundedRuntimeText(record.registrationRef, 1000) || null,
		validityChecks: Array.isArray(record.validityChecks)
			? record.validityChecks.map((item) => boundedRuntimeText(item, 700)).filter(Boolean).slice(0, 20)
			: [],
		validityJudgment: ["valid", "invalid", "inconclusive"].includes(record.validityJudgment)
			? record.validityJudgment
			: "inconclusive",
		observation: boundedRuntimeText(record.observation, 2400),
		conclusion: boundedRuntimeText(record.conclusion, 2000),
		nextStep: boundedRuntimeText(record.nextStep, 1200),
		runId: boundedRuntimeText(record.runId, 300) || null,
		runGitCommit: boundedRuntimeText(record.runGitCommit, 160) || null,
		recordedAtGit: record.recordedAtGit ? {
			root: boundedRuntimeText(record.recordedAtGit.root, 4000) || null,
			commit: boundedRuntimeText(record.recordedAtGit.commit, 160) || null,
			dirty: record.recordedAtGit.dirty ?? null,
		} : null,
		artifacts: Array.isArray(record.artifacts) ? record.artifacts.map((item) => boundedRuntimeText(item, 1000)).filter(Boolean).slice(0, 12) : [],
		...(metrics ? { metrics } : {}),
		source: {
			workspaceKey: runtime.workspaceKey,
			workspaceRoot: boundedRuntimeText(record.source?.workspaceRoot, 4000) || null,
			ledgerPath: boundedRuntimeText(record.source?.ledgerPath, 4000) || null,
			sessionId: boundedRuntimeText(record.source?.sessionId, 200) || null,
		},
		projectRevision: snapshot.revision,
		trackRef,
		trackLabel,
	};
	return await appendRuntimeEvent(runtime, "evidence.recorded", data, { id: `evidence:${data.id}` });
}

export async function recordRuntimeHandoff(runtime, input, options = {}) {
	const snapshot = await readRuntimeSnapshot(runtime);
	const resolvedTrack = resolveRuntimeResearchTrack(snapshot, input.trackRef);
	const id = validateMessageId(input.id ?? createEventId("handoff"));
	const workstreamId = input.workstreamId ? normalizeWorkstreamId(input.workstreamId, null) : null;
	const excerpt = Boolean(options?.excerpt);
	const fitText = (value, max) => (
		excerpt ? excerptRuntimeBlock(value, max, { block: false }).text : boundedRuntimeText(value, max)
	);
	const sessionId = fitText(input.sessionId, 200) || null;
	const taskResult = excerpt
		? excerptRuntimeBlock(input.task, HANDOFF_TASK_EXCERPT_CHARS, { block: false })
		: { text: boundedRuntimeText(input.task, 1600), truncated: false, fullLength: 0 };
	const summaryNote = sessionId ? `full reply in session ${sessionId}` : "";
	const summaryResult = excerpt
		? excerptRuntimeBlock(input.summary, HANDOFF_SUMMARY_EXCERPT_CHARS, { block: true, note: summaryNote })
		: { text: boundedRuntimeBlock(input.summary, 6000), truncated: false, fullLength: 0 };
	let sourceRef = null;
	if (input.sourceRef && typeof input.sourceRef === "object") {
		const cleaned = {};
		for (const [key, rawVal] of Object.entries(input.sourceRef)) {
			if (rawVal === null || rawVal === undefined) continue;
			const val = fitText(rawVal, 200);
			if (val) cleaned[key] = val;
		}
		if (Object.keys(cleaned).length > 0) sourceRef = cleaned;
	}
	const data = {
		id,
		kind: fitText(input.kind, 80) || "leader-task",
		task: taskResult.text,
		summary: summaryResult.text,
		...(taskResult.truncated ? { taskTruncated: true, taskFullLength: taskResult.fullLength } : {}),
		...(summaryResult.truncated ? { summaryTruncated: true, summaryFullLength: summaryResult.fullLength } : {}),
		...(sourceRef ? { sourceRef } : {}),
		sessionId,
		actorId: fitText(input.actorId, 200) || RESEARCH_LEADER_ACTOR_ID,
		toolNames: Array.isArray(input.toolNames)
			? input.toolNames.map((item) => fitText(item, 120)).filter(Boolean).slice(0, 24)
			: [],
		git: input.git ? {
			branch: fitText(input.git.branch, 300) || null,
			commit: fitText(input.git.commit, 160) || null,
			dirty: input.git.dirty ?? null,
		} : null,
		trackRef: resolvedTrack.trackRef,
		trackLabel: input.trackLabel ?? resolvedTrack.trackLabel,
		...(workstreamId ? { workstreamId } : {}),
	};
	if (!data.task && !data.summary) throw new Error("Runtime work handoff requires a task or summary");
	return await appendRuntimeEvent(runtime, "work.handoff.recorded", data, { id: `work-handoff:${id}` });
}

export async function recordResearchTransition(runtime, transition) {
	const id = validateMessageId(transition.id ?? createEventId("transition"));
	const to = boundedRuntimeText(transition.to, 240);
	const reason = boundedRuntimeText(transition.reason, 3000);
	if (!to || !reason) throw new Error("Research transition requires the new active track and a reason");
	const authorityRefs = Array.isArray(transition.authorityRefs)
		? transition.authorityRefs.map((item) => boundedRuntimeText(item, 1000)).filter(Boolean).slice(0, 16)
		: [];
	if (!authorityRefs.length) throw new Error("Research transition requires at least one authority reference");
	const sessionId = boundedRuntimeText(transition.sessionId, 200);
	const attachmentEpoch = boundedRuntimeText(transition.attachmentEpoch, 200);
	if (!sessionId || !attachmentEpoch) throw new Error("Research transition requires the current Leader attachment");
	const snapshot = await readRuntimeSnapshot(runtime);
	const basedOnRevision = Number.isInteger(transition.basedOnRevision) ? transition.basedOnRevision : snapshot.revision;
	const previousTrack = runtimeResearchTrack(snapshot);
	const fromTrackRef = boundedRuntimeText(transition.fromTrackRef, 300) || previousTrack.ref;
	if (runtimeTrackStatus(snapshot, fromTrackRef) === "retired") {
		throw new Error(`Research transition source ${fromTrackRef} is not a current or parallel track`);
	}
	const data = {
		id,
		from: boundedRuntimeText(transition.from, 240) || null,
		to,
		reason,
		oldDisposition: ["archived", "superseded", "parallel"].includes(transition.oldDisposition)
			? transition.oldDisposition
			: "superseded",
		nextDecision: boundedRuntimeText(transition.nextDecision, 2000) || null,
		authorityRefs,
		trackRef: `transition:${id}`,
		fromTrackRef,
		basedOnRevision,
		sessionId,
		attachmentEpoch,
		workspaceRoot: transition.workspaceRoot ?? runtime.workspaceRoot,
		git: transition.git ? {
			root: boundedRuntimeText(transition.git.root, 4000) || null,
			branch: boundedRuntimeText(transition.git.branch, 500) || null,
			commit: boundedRuntimeText(transition.git.commit, 160) || null,
			dirty: transition.git.dirty ?? null,
		} : null,
	};
	const result = await appendRuntimeEventAtRevision(runtime, "research.transition.recorded", data, basedOnRevision, {
		id: `research-transition:${id}`,
		expectedAttachment: {
			actorId: RESEARCH_LEADER_ACTOR_ID,
			sessionId,
			attachmentEpoch,
		},
	});
	if (result.status === "stale_attachment") {
		throw new RuntimeAttachmentChangedError(RESEARCH_LEADER_ACTOR_ID);
	}
	if (result.status === "conflict") {
		throw new Error(`Research transition was based on Project revision ${basedOnRevision}, but revision ${result.revision} is current; refresh ProjectView and record the intended route change again.`);
	}
	return { ...data, revision: result.revision };
}

export async function upsertRuntimeWorkstream(runtime, input = {}) {
	const sessionId = boundedRuntimeText(input.leaderSessionId ?? input.sessionId, 200);
	if (!sessionId) throw new Error("Workstream update requires the current Leader Session id");
	const id = normalizeWorkstreamId(input.id ?? input.workstreamId, null);
	if (!id) throw new Error("A valid workstream id is required");
	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
		sessionId,
		attachmentEpoch: input.attachmentEpoch,
	}, async ({ snapshot, attachment }) => {
		if (Number.isInteger(input.basedOnRevision) && snapshot.revision !== input.basedOnRevision) {
			return { status: "conflict", revision: snapshot.revision, workstream: null };
		}
		const current = (snapshot.workstreams ?? []).find((item) => item.id === id) ?? null;
		const data = {
			id,
			label: boundedRuntimeText(input.label ?? current?.label ?? id, 240) || id,
			goal: input.goal !== undefined ? boundedRuntimeText(input.goal, 2_000) : (current?.goal ?? ""),
			nextStep: input.nextStep !== undefined ? boundedRuntimeText(input.nextStep, 2_000) : (current?.nextStep ?? ""),
			summary: input.summary !== undefined ? boundedRuntimeBlock(input.summary, 4_000) : (current?.summary ?? ""),
			sessionId,
			attachmentEpoch: attachment.epoch ?? null,
		};
		const eventId = input.eventId ?? `workstream-upsert:${id}:${snapshot.ledgerEventCount}:${shortHash(JSON.stringify(data), 12)}`;
		const existing = await findRuntimeEventById(runtime, eventId);
		if (existing) {
			return {
				status: "existing",
				...existing.data,
				updatedAt: existing.at,
				revision: snapshot.revision,
				eventId: existing.id,
			};
		}
		const event = prepareRuntimeEvent(runtime, "workstream.upserted", data, { id: eventId });
		await writeRuntimeEvent(runtime, event);
		return {
			status: "appended",
			...data,
			updatedAt: event.at,
			revision: snapshot.revision,
			eventId: event.id,
		};
	});
}

export async function commitWorkstreamMemory(runtime, input = {}) {
	const entry = input.compactionEntry;
	if (entry) {
		if (
			entry.type !== "compaction"
			|| (entry.details?.kind !== undefined && entry.details.kind !== RESEARCH_COMPACTION_KIND)
			|| (entry.details?.version !== undefined && entry.details.version !== RESEARCH_COMPACTION_VERSION)
		) return null;
	}
	const researchState = input.researchState ?? entry?.details?.researchState ?? null;
	if (!researchState && !input.memory) return null;

	const sessionId = boundedRuntimeText(input.leaderSessionId ?? input.sessionId, 200);
	if (!sessionId) throw new Error("Workstream memory commit requires the current Leader Session id");
	const workstreamId = normalizeWorkstreamId(input.workstreamId ?? input.id, null);
	if (!workstreamId) throw new Error("A valid workstream id is required");

	const memory = input.memory
		? extractWorkstreamMemoryFromCompaction(input.memory, workstreamId)
		: extractWorkstreamMemoryFromCompaction(researchState, workstreamId);

	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
		sessionId,
		attachmentEpoch: input.attachmentEpoch,
	}, async ({ snapshot, attachment }) => {
		if (Number.isInteger(input.basedOnRevision) && snapshot.revision !== input.basedOnRevision) {
			return { status: "conflict", revision: snapshot.revision, workstream: null };
		}
		const current = (snapshot.workstreams ?? []).find((item) => item.id === workstreamId) ?? null;
		const track = runtimeResearchTrack(snapshot);
		const entryId = entry?.id ? String(entry.id) : (input.entryId ? String(input.entryId) : null);
		const source = {
			sessionId,
			entryId,
			contentHash: shortHash(JSON.stringify(memory), 20),
			generatedAt: entry?.details?.generatedAt ?? null,
			basedOnRevision: Number.isInteger(input.basedOnRevision)
				? input.basedOnRevision
				: (Number.isInteger(entry?.details?.projectRevision) ? entry.details.projectRevision : snapshot.revision),
			git: input.git ? {
				root: input.git.root ?? null,
				branch: input.git.branch ?? null,
				commit: input.git.commit ?? null,
				dirty: input.git.dirty ?? null,
			} : null,
			trackRef: track.ref,
			trackLabel: track.label,
		};
		const data = {
			workstreamId,
			id: workstreamId,
			label: boundedRuntimeText(input.label ?? current?.label ?? workstreamId, 240) || workstreamId,
			memory,
			goal: boundedRuntimeText(memory.goal, 2_000),
			nextStep: boundedRuntimeText(memory.nextStep, 2_000),
			summary: boundedRuntimeBlock(memory.summary, 4_000),
			sessionId,
			attachmentEpoch: attachment.epoch ?? null,
			source,
		};
		const eventId = input.eventId
			?? (entryId
				? `workstream-compacted:${workstreamId}:${sessionId}:${entryId}`
				: `workstream-compacted:${workstreamId}:${snapshot.ledgerEventCount}:${shortHash(JSON.stringify(data), 12)}`);
		const existing = await findRuntimeEventById(runtime, eventId);
		if (existing) {
			return {
				status: "existing",
				workstreamId,
				id: workstreamId,
				memory: existing.data?.memory ?? memory,
				source: existing.data?.source ?? source,
				updatedAt: existing.at,
				revision: snapshot.revision,
				eventId: existing.id,
			};
		}
		const event = prepareRuntimeEvent(runtime, "workstream.compacted", data, { id: eventId });
		await writeRuntimeEvent(runtime, event);
		return {
			status: "appended",
			workstreamId,
			id: workstreamId,
			memory,
			source,
			updatedAt: event.at,
			revision: snapshot.revision,
			eventId: event.id,
		};
	});
}

export async function amendRuntimeProjectState(runtime, input) {
	const sessionId = boundedRuntimeText(input.sessionId, 200);
	if (!sessionId) throw new Error("Project State amendment requires the current Session id");
	if (!Number.isInteger(input.basedOnRevision) || input.basedOnRevision < 0) {
		throw new Error("Project State amendment requires a non-negative basedOnRevision copied from ProjectView");
	}
	const reason = boundedRuntimeText(input.reason, 3_000);
	if (!reason) throw new Error("Project State amendment requires a reason");
	const authorityRefs = Array.isArray(input.authorityRefs)
		? input.authorityRefs.map((item) => boundedRuntimeText(item, 1_000)).filter(Boolean).slice(0, 16)
		: [];
	if (!authorityRefs.length) throw new Error("Project State amendment requires at least one authority reference");
	const id = validateMessageId(input.id ?? createEventId("state-amendment"));

	await mkdir(runtime.scopeDir ?? runtime.projectDir, { recursive: true, mode: 0o700 });
	return await withRuntimeActorAttachment(runtime, RESEARCH_LEADER_ACTOR_ID, {
		sessionId,
		attachmentEpoch: input.attachmentEpoch,
	}, async ({ snapshot, attachment }) => {
		if (snapshot.revision !== input.basedOnRevision) {
			throw new Error(`Project State amendment was based on Project revision ${input.basedOnRevision}, but revision ${snapshot.revision} is current; refresh ProjectView and apply the intended correction again.`);
		}
		if (!snapshot.projectState?.state) {
			throw new Error("No structured Project State exists yet; use /compact to establish one before applying a narrow amendment");
		}
		const previousSource = snapshot.projectState.source ?? {};
		const trackRef = previousSource.trackRef ?? "project:initial";
		const trackStatus = runtimeTrackStatus(snapshot, trackRef);
		if (trackStatus !== "current") {
			throw new Error(`The stored Project State belongs to a ${trackStatus} research track; use /compact on the active track instead of amending non-current state`);
		}
		const state = applyResearchStatePatch(snapshot.projectState.state, input.patch);
		const track = runtimeResearchTrack(snapshot);
		const source = {
			kind: "amendment",
			sessionId,
			entryId: id,
			contentHash: shortHash(JSON.stringify(state), 20),
			patchHash: shortHash(JSON.stringify(input.patch), 20),
			basedOnRevision: input.basedOnRevision,
			previousStateRevision: snapshot.projectState.revision ?? 0,
			reason,
			authorityRefs,
			trackRef,
			trackLabel: previousSource.trackLabel ?? (track.ref === trackRef ? track.label : runtimeTrackLabel(snapshot, trackRef)),
			git: input.git ? {
				root: boundedRuntimeText(input.git.root, 4_000) || null,
				branch: boundedRuntimeText(input.git.branch, 500) || null,
				commit: boundedRuntimeText(input.git.commit, 160) || null,
				dirty: input.git.dirty ?? null,
			} : previousSource.git ?? null,
		};
		const data = {
			state,
			source,
			amendment: {
				id,
				reason,
				authorityRefs,
				patchKeys: Object.keys(input.patch),
				previousStateRef: {
					revision: snapshot.projectState.revision ?? 0,
					sessionId: previousSource.sessionId ?? null,
					entryId: previousSource.entryId ?? null,
					contentHash: previousSource.contentHash ?? null,
				},
			},
		};
		const event = prepareRuntimeEvent(runtime, "project.state.amended", data, {
			id: `project-state-amendment:${id}`,
		});
		await writeRuntimeEvent(runtime, event);
		return {
			...data,
			attachmentEpoch: attachment.epoch ?? null,
			revision: snapshot.revision + 1,
			eventId: event.id,
		};
	});
}


export async function registerSubagentRuntimeJob(runtime, job) {
	if ((job.branchId ?? null) !== (runtime.branchId ?? null)
		|| (job.projectKey && job.projectKey !== runtime.projectKey)) {
		throw new Error("Subagent job belongs to another research branch");
	}
	const snapshot = await readRuntimeSnapshot(runtime);
	const currentTrack = runtimeResearchTrack(snapshot);
	const trackRef = job.researchTrackRef ?? currentTrack.ref;
	const trackLabel = job.researchTrackLabel ?? currentTrack.label;
	const backend = String(job.backend ?? "codex").toLowerCase();
	const role = String(job.role ?? job.mode ?? "general").toLowerCase();
	const thinking = job.thinking ?? job.reasoningEffort ?? null;
	const actorId = job.actorId ?? subagentActorId({ ...job, jobId: job.id, backend, role });
	await ensureRuntimeActor(runtime, {
		id: actorId,
		kind: "subagent",
		label: job.mission ? `${backend} · ${job.mission}` : `${backend} · ${String(job.id).slice(-8)}`,
		provider: backend,
		backend,
		role,
		model: job.model ?? null,
		thinking,
		metadata: {
			backend,
			cwd: job.cwd ?? null,
			workspaceKey: job.workspaceKey ?? null,
			branchId: job.branchId ?? null,
			activityPath: job.activityPath ?? null,
			residency: job.residency ?? null,
			nativeTerminal: job.nativeTerminal ?? null,
			mission: job.mission ?? null,
			missionKey: job.missionKey ?? null,
			role,
			mode: job.mode ?? role,
			model: job.model,
			thinking,
			readOnly: isReadOnlySubagent(job),
			writeScope: Array.isArray(job.writeScope) ? job.writeScope : null,
			backendSessionId: job.backendSessionId ?? job.threadId ?? job.conversationId ?? job.sessionId ?? null,
			threadId: job.threadId ?? null,
			latestJobId: job.id,
			researchTrackRef: trackRef,
			researchTrackLabel: trackLabel,
		},
	});
	const design = job.experiment;
	const newProbe = design?.probeRef && !snapshot.frontierEvents?.some(e=>e.probe?.probeRef===design.probeRef);
	const rawWorkstreamId = job.workstreamId ?? job.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	await upsertRuntimeAction(runtime, {
		id: job.actionId ?? `action:${job.id}`,
		kind: "subagent",
		...(newProbe ? {probe:design} : {}),
		actorId,
		status: job.status,
		label: boundedRuntimeText(job.mission ?? `${role} ${String(job.id).slice(-8)}`, 240),
		externalId: job.id,
		metadata: {
			backend,
			...(design?.probeRef ? {probeRef:design.probeRef} : {}),
			cwd: job.cwd ?? null,
			workspaceKey: job.workspaceKey ?? runtime.workspaceKey ?? null,
			branchId: job.branchId ?? null,
			activityPath: job.activityPath ?? null,
			residency: job.residency ?? null,
			nativeTerminal: job.nativeTerminal ?? null,
			turn: job.turn ?? null,
			role,
			readOnly: isReadOnlySubagent(job),
			writeScope: Array.isArray(job.writeScope) ? job.writeScope : null,
			...(job.waveId ? { waveId: job.waveId, waitForWave: job.waitForWave ?? null } : {}),
			...(Number.isFinite(job.waveStartedAt) ? { waveStartedAt: job.waveStartedAt } : {}),
			stalled: Boolean(job.stalled),
			stallReason: job.stallReason ? conciseRuntimeField(job.stallReason, 400) : null,
			threadId: job.threadId ?? null,
			backendSessionId: job.backendSessionId ?? job.threadId ?? job.conversationId ?? job.sessionId ?? null,
			...(job.contextUsage ? {contextUsage:job.contextUsage} : {}),
			...(job.result?.usage ? {usage:job.result.usage} : {}),
			mode: job.mode ?? role,
			model: job.model,
			thinking,
			progress: conciseRuntimeField(job.progress, 1_000),
			outcome: job.result?.outcome ?? null,
			goalSatisfied: job.result?.goal_satisfied ?? null,
			externalRuns: (job.externalRuns ?? []).map((run) => ({ id: run.id, status: run.status, target: run.target, externalId: run.externalId, resources: run.resources })),
			summary: conciseRuntimeField(job.result?.summary ?? job.result?.working_synthesis ?? job.result?.shared_understanding, 1_200),
			resultRef: `subagent:${job.id}`,
			resultPath: job.resultPath ?? null,
			...(workstreamId ? { workstreamId } : {}),
		},
		projectRevision: Number.isInteger(job.projectRevision) ? job.projectRevision : snapshot.revision,
		trackRef,
		trackLabel,
		...(workstreamId ? { workstreamId } : {}),
	});
	return actorId;
}

export async function registerCodexRuntimeJob(runtime, job) {
	return await registerSubagentRuntimeJob(runtime, {
		...job,
		backend: "codex",
		role: job.role ?? job.mode,
		thinking: job.thinking ?? job.reasoningEffort,
	});
}

export async function recordSubagentRuntimeEvent(runtime, job, options = {}) {
	const actorId = await registerSubagentRuntimeJob(runtime, job);
	// Always reconcile prior open asks when leaving input_required or replacing a pendingRequest.
	if (job.status !== "input_required" || job.pendingRequest) {
		await reconcileSubagentRuntimeAsks(runtime, { ...job, actorId }, {
			reason: options.reason ?? (job.cancelledByShutdown ? "session_closed" : undefined),
		});
	}
	if (options.suppressMailboxResult === true) return null;
	// User-started discussions still update visible status/history, but must not
	// enqueue a Leader result or input request merely because the turn settled.
	if (job.reportToLeader === false) return null;
	const turnSuffix = Number.isInteger(job.turn) ? `:turn-${job.turn}` : "";
	const isStall = job.status === "running" && job.stalled === true;
	const eventKey = job.status === "input_required"
		? `request:${job.pendingRequest?.id ?? `turn-${job.turn ?? "current"}`}`
		: ["completed", "failed", "cancelled", "outcome_unknown"].includes(job.status)
			? `terminal:${job.status}${turnSuffix}`
			: isStall
				? `stall${turnSuffix}`
				: null;
	if (!eventKey) return null;
	const backend = String(job.backend ?? "codex").toLowerCase();
	const messageId = `msg-${backend}-${shortHash(`${job.id}:${eventKey}`, 24)}`;
	const modelCard = subagentModelCard(job, { messageId });
	const rawWorkstreamId = job.workstreamId ?? job.metadata?.workstreamId ?? null;
	const workstreamId = rawWorkstreamId ? normalizeWorkstreamId(rawWorkstreamId, null) : null;
	const actionId = job.actionId ?? `action:${job.id}`;
	const isNonRespondableInput = job.status === "input_required"
		&& (job.pendingRequest?.deliveryMode === "notify" || job.pendingRequest?.respondable === false);
	if (isNonRespondableInput) {
		return await createRuntimeMessage(runtime, {
			id: messageId,
			type: "notify",
			from: actorId,
			to: RESEARCH_LEADER_ACTOR_ID,
			body: modelCard,
			relatesTo: actionId,
			metadata: {
				backend,
				jobId: job.id,
				actionId,
				status: job.status,
				stalled: false,
				kind: "native_blocked",
				respondable: false,
				requestId: null,
				requestKind: job.pendingRequest?.kind ?? "native_blocked",
				secret: job.pendingRequest?.secret === true,
				modelCardVersion: 1,
				resultRef: `subagent:${job.id}`,
				...(workstreamId ? { workstreamId } : {}),
			},
			projectRevision: job.projectRevision,
			trackRef: job.researchTrackRef,
			...(workstreamId ? { workstreamId } : {}),
		});
	}
	return await createRuntimeMessage(runtime, {
		id: messageId,
		type: job.status === "input_required" ? "ask" : isStall ? "notify" : "result",
		from: actorId,
		to: RESEARCH_LEADER_ACTOR_ID,
		body: modelCard,
		relatesTo: job.pendingRequest?.id ?? actionId,
		metadata: {
			backend,
			jobId: job.id,
			actionId,
			status: job.status,
			outcome: job.result?.outcome ?? null,
			stalled: isStall,
			requestId: job.pendingRequest?.id ?? null,
			requestKind: job.pendingRequest?.kind ?? null,
			...(typeof job.pendingRequest?.respondable === "boolean" ? { respondable: job.pendingRequest.respondable } : {}),
			secret: job.pendingRequest?.secret === true,
			modelCardVersion: 1,
			resultRef: `subagent:${job.id}`,
			...(job.waveId ? { waveId: job.waveId, waitForWave: job.waitForWave ?? null } : {}),
			...(Number.isFinite(job.waveStartedAt) ? { waveStartedAt: job.waveStartedAt } : {}),
			...(workstreamId ? { workstreamId } : {}),
		},
		projectRevision: job.projectRevision,
		trackRef: job.researchTrackRef,
		...(workstreamId ? { workstreamId } : {}),
	});
}

export async function recordCodexRuntimeEvent(runtime, job, options = {}) {
	return await recordSubagentRuntimeEvent(runtime, {
		...job,
		backend: "codex",
		role: job.role ?? job.mode,
		thinking: job.thinking ?? job.reasoningEffort,
	}, options);
}

// A synchronous tool result is already a model delivery. Mark that exact turn
// consumed for the current attachment so the mailbox does not repeat it later.
export async function acknowledgeDirectSubagentTerminalResult({ runtime, job, sessionId, attachmentEpoch }) {
	if (!["completed", "failed", "cancelled", "outcome_unknown"].includes(job.status)) return null;
	await reconcileSubagentRuntimeAsks(runtime, job);
	const message = await recordSubagentRuntimeEvent(runtime, job);
	if (!message) return null;
	return (await consumeRuntimeMessagesForAttachment(runtime, [message.id], {
		sessionId, actorId: RESEARCH_LEADER_ACTOR_ID, attachmentEpoch,
	}))[0];
}
